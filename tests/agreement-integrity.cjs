const test = require("node:test");
const assert = require("node:assert/strict");
const {
  agreementTermsChecksum,
  assertDocumentMutable,
  assertQrJoinAllowed,
  bindSignatureToAgreement,
  ownershipTermsEqual,
  sharesAreFrozen,
  signatureMatchesAgreement
} = require("../services/agreement-integrity");
const { buildSplitSheetPayload, hasInStudioSignature } = require("../services/split-sheet-service");
const { startApp } = require("./helpers/isolated-app.cjs");

const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAI0lEQVR42mMQERH5f2KLxn9yaQZKNINohlEXjLpg1AWDxAUAAHPvELQ+St8AAAAASUVORK5CYII=";

test("agreement checksum changes when ownership shares change", () => {
  const base = {
    songTitle: "Frozen Terms",
    rightsScope: "composition",
    contributors: [
      { email: "a@example.com", legalName: "A", writerShare: 60, publisherShare: 60, masterShare: 0 },
      { email: "b@example.com", legalName: "B", writerShare: 40, publisherShare: 40, masterShare: 0 }
    ]
  };
  const changed = {
    ...base,
    contributors: [
      { ...base.contributors[0], writerShare: 50, publisherShare: 50 },
      { ...base.contributors[1], writerShare: 50, publisherShare: 50 }
    ]
  };
  assert.notEqual(agreementTermsChecksum(base), agreementTermsChecksum(changed));
  assert.equal(ownershipTermsEqual(base, { ...base }), true);
});

test("later legalName edits do not change ownership checksum", () => {
  const base = {
    songTitle: "Frozen Terms",
    rightsScope: "composition",
    contributors: [
      { email: "a@example.com", legalName: "", writerShare: 60, publisherShare: 60, masterShare: 0 },
      { email: "b@example.com", legalName: "", writerShare: 40, publisherShare: 40, masterShare: 0 }
    ]
  };
  const renamed = {
    ...base,
    contributors: [
      { ...base.contributors[0], legalName: "Avery Stone" },
      { ...base.contributors[1], legalName: "Jordan Reed" }
    ]
  };
  assert.equal(agreementTermsChecksum(base), agreementTermsChecksum(renamed));
});

test("legacy signatures without checksum match when the document lacks a binding version stamp", () => {
  const payload = {
    songTitle: "Legacy",
    rightsScope: "composition",
    contributors: [
      { email: "a@example.com", legalName: "A", writerShare: 100, publisherShare: 100, masterShare: 0, signedAt: "2026-01-01T00:00:00.000Z" }
    ]
  };
  assert.equal(signatureMatchesAgreement(payload.contributors[0], payload), true);
  assert.equal(signatureMatchesAgreement(payload.contributors[0], {
    ...payload,
    agreementBindingVersion: 2
  }), false);
});

test("server migration marks legacy signatures unverified without inventing a verified checksum", () => {
  const {
    stampAgreementBinding,
    isServerLegacyMigratedSignature,
    legacySignatureEvidenceLabel,
    AGREEMENT_BINDING_VERSION
  } = require("../services/agreement-integrity");
  const payload = {
    songTitle: "Legacy Migrate",
    rightsScope: "composition",
    contributors: [
      {
        email: "a@example.com",
        legalName: "A",
        writerShare: 60,
        publisherShare: 60,
        signedAt: "2026-01-01T00:00:00.000Z"
      },
      { email: "b@example.com", legalName: "B", writerShare: 40, publisherShare: 40 }
    ]
  };
  stampAgreementBinding(payload);
  assert.equal(payload.agreementBindingVersion, AGREEMENT_BINDING_VERSION);
  const legacy = payload.contributors[0];
  assert.equal(String(legacy.signedAgreementChecksum || ""), "");
  assert.equal(isServerLegacyMigratedSignature(legacy), true);
  assert.equal(legacy.signedIdentityRecord.historicalTermsUnverified, true);
  assert.match(legacySignatureEvidenceLabel(legacy, payload), /not independently verified/i);
  assert.equal(signatureMatchesAgreement(legacy, payload), true);
  assert.ok(payload.auditTrail.some((event) => event.type === "legacy-signature-marked-unverified"));
});

test("client-supplied legacySignatureBinding cannot force legacy on stamped documents", () => {
  const {
    assertAllSignaturesMatchAgreement,
    AGREEMENT_BINDING_VERSION
  } = require("../services/agreement-integrity");
  const payload = {
    songTitle: "Bound Song",
    rightsScope: "composition",
    agreementBindingVersion: AGREEMENT_BINDING_VERSION,
    legacySignatureBinding: true,
    contributors: [
      {
        email: "a@example.com",
        writerShare: 100,
        publisherShare: 100,
        signedAt: "2026-12-30T00:00:00.000Z",
        legacySignatureBinding: true,
        signedIdentityRecord: {
          migratedFromLegacy: true,
          historicalTermsUnverified: true
          // missing serverMigrated — must not count
        }
      }
    ]
  };
  assert.throws(() => assertAllSignaturesMatchAgreement(payload), /signature|checksum|terms/i);
});

test("new stamped signatures without checksum fail closed", () => {
  const {
    assertAllSignaturesMatchAgreement,
    AGREEMENT_BINDING_VERSION
  } = require("../services/agreement-integrity");
  const payload = {
    songTitle: "Bound Song",
    rightsScope: "composition",
    agreementBindingVersion: AGREEMENT_BINDING_VERSION,
    contributors: [
      { email: "a@example.com", writerShare: 100, publisherShare: 100, signedAt: "2026-12-30T00:00:00.000Z" }
    ]
  };
  assert.throws(() => assertAllSignaturesMatchAgreement(payload), /signature|checksum|terms/i);
});

test("QR join is rejected after the first signature", () => {
  const payload = {
    contributors: [
      { email: "a@example.com", signedAt: "2026-12-30T00:00:00.000Z", writerShare: 50 },
      { email: "b@example.com", writerShare: 50 }
    ]
  };
  assert.equal(sharesAreFrozen(payload), true);
  assert.throws(() => assertQrJoinAllowed(payload), /already signed|revision/i);
});

test("completed documents are immutable", () => {
  assert.throws(
    () => assertDocumentMutable({ status: "completed", payload: { completedAt: "2026-12-30T00:00:00.000Z" } }),
    /finalized|immutable|revision/i
  );
  assert.doesNotThrow(() => assertDocumentMutable({ status: "pending-signatures", payload: {} }));
});

test("signatures bind to the agreement checksum", () => {
  const payload = {
    songTitle: "Bound Song",
    rightsScope: "composition",
    contributors: [
      { email: "a@example.com", writerShare: 50, publisherShare: 50 },
      { email: "b@example.com", writerShare: 50, publisherShare: 50 }
    ]
  };
  const signed = bindSignatureToAgreement({ email: "a@example.com", signedAt: "now" }, payload);
  assert.match(signed.signedAgreementChecksum, /^[a-f0-9]{64}$/);
  assert.equal(signatureMatchesAgreement(signed, payload), true);
  assert.equal(signatureMatchesAgreement(signed, {
    ...payload,
    contributors: [
      { ...payload.contributors[0], writerShare: 70, publisherShare: 70 },
      { ...payload.contributors[1], writerShare: 30, publisherShare: 30 }
    ]
  }), false);
});

test("invite mode keeps in-studio signatures per contributor", async () => {
  const prepared = await buildSplitSheetPayload({
    songTitle: "Mixed Signing",
    date: "2026-12-30",
    allPartiesAgree: true,
    collectSignaturesByInvite: true,
    contributors: [
      {
        legalName: "Producer",
        role: "Producer",
        email: "producer@example.com",
        writerShare: 60,
        publisherShare: 60,
        typedSignatureName: "Producer",
        signatureData: tinyPng
      },
      {
        legalName: "Writer",
        role: "Writer",
        email: "writer@example.com",
        writerShare: 40,
        publisherShare: 40
      }
    ]
  }, {
    nextVersion: async () => 1,
    createSignerToken: () => "token-writer",
    signerLinkExpiresAt: () => "2099-01-01T00:00:00.000Z",
    nowIso: () => "2026-12-30T12:00:00.000Z"
  });

  assert.equal(prepared.collectByInvite, true);
  assert.equal(prepared.payload.contributors[0].signedAt, "2026-12-30T12:00:00.000Z");
  assert.equal(prepared.payload.contributors[0].signingMethod, "in_studio");
  assert.equal(prepared.payload.contributors[0].signerToken, null);
  assert.ok(prepared.payload.contributors[0].signedAgreementChecksum);
  assert.equal(prepared.payload.contributors[1].signedAt, null);
  assert.equal(prepared.payload.contributors[1].signerToken, "token-writer");
  assert.equal(hasInStudioSignature(prepared.payload.contributors[0]), true);
});

test("QR POST rejects completed sheets and frozen joins", async (t) => {
  const app = await startApp({
    OWNER_EMAIL: "owner-integrity@example.test",
    OWNER_PASSWORD: "Owner-test-password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false",
    AUTH_DEBUG_TOKENS: "true"
  });
  t.after(async () => app.stop());

  const login = await fetch(`${app.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: "owner-integrity@example.test",
      password: "Owner-test-password-123!"
    })
  });
  const { accessToken } = await login.json();

  const created = await fetch(`${app.baseUrl}/api/split-sheets`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${accessToken}`
    },
    body: JSON.stringify({
      songTitle: "Integrity QR Track",
      date: "2026-12-30",
      allPartiesAgree: true,
      collectSignaturesByInvite: true,
      contributors: [
        { legalName: "One", role: "Producer", email: "one@example.test", writerShare: 50, publisherShare: 50 },
        { legalName: "Two", role: "Writer", email: "two@example.test", writerShare: 50, publisherShare: 50 }
      ]
    })
  });
  const createdBody = await created.text();
  assert.equal(created.status, 201, createdBody);
  const sheet = JSON.parse(createdBody).splitSheet;
  const qr = await fetch(`${app.baseUrl}/api/split-sheets/${sheet.id}/qr`, {
    headers: { authorization: `Bearer ${accessToken}` }
  });
  const qrJson = await qr.json();
  assert.equal(qrJson.ok, true);

  const formHeaders = {
    "content-type": "application/x-www-form-urlencoded",
    origin: app.baseUrl,
    referer: qrJson.url
  };
  async function checksumForSlot(slot) {
    const page = await fetch(`${qrJson.url}?slot=${slot}`);
    const html = await page.text();
    const match = html.match(/name=["']agreementTermsChecksum["'][^>]*value=["']([^"']+)/)
      || html.match(/value=["']([^"']+)["'][^>]*name=["']agreementTermsChecksum["']/);
    assert.ok(match, `slot ${slot} must include agreementTermsChecksum`);
    return match[1];
  }
  // Join-only before anyone signs keeps the QR usable for additional people.
  const joinOk = await fetch(qrJson.url, {
    method: "POST",
    headers: formHeaders,
    body: new URLSearchParams({
      joinMode: "1",
      joinOnly: "1",
      action: "join",
      legalName: "Three",
      role: "Artist",
      email: "three@example.test",
      proMode: "None",
      ipiMode: "Pending",
      publisherMode: "Self-published",
      agreeToSplits: "yes",
      agreementTermsChecksum: await checksumForSlot(0)
    }).toString()
  });
  assert.equal(joinOk.status, 200, (await joinOk.text()).slice(0, 200));

  const firstSign = await fetch(qrJson.url, {
    method: "POST",
    headers: formHeaders,
    body: new URLSearchParams({
      slotIndex: "0",
      legalName: "One",
      role: "Producer",
      email: "one@example.test",
      phone: "555-0100",
      address: "1 Studio",
      pro: "None",
      ipi: "Pending",
      publisherName: "Self-published",
      publisherIpi: "N/A",
      agreeToSplits: "yes",
      typedSignatureName: "One",
      signatureData: tinyPng,
      agreementTermsChecksum: await checksumForSlot(0)
    }).toString()
  });
  assert.equal(firstSign.status, 200, (await firstSign.text()).slice(0, 200));

  const joinBlocked = await fetch(qrJson.url, {
    method: "POST",
    headers: formHeaders,
    body: new URLSearchParams({
      joinMode: "1",
      joinOnly: "1",
      legalName: "Four",
      role: "Artist",
      email: "four@example.test",
      agreeToSplits: "yes"
    }).toString()
  });
  assert.equal(joinBlocked.status, 409);

  const impersonate = await fetch(qrJson.url, {
    method: "POST",
    headers: formHeaders,
    body: new URLSearchParams({
      slotIndex: "1",
      legalName: "Imposter",
      role: "Writer",
      email: "imposter@example.test",
      pro: "None",
      ipi: "Pending",
      publisherName: "Self-published",
      publisherIpi: "N/A",
      agreeToSplits: "yes",
      typedSignatureName: "Imposter",
      signatureData: tinyPng,
      agreementTermsChecksum: await checksumForSlot(1)
    }).toString()
  });
  assert.equal(impersonate.status, 403);

  const secondSign = await fetch(qrJson.url, {
    method: "POST",
    headers: formHeaders,
    body: new URLSearchParams({
      slotIndex: "1",
      legalName: "Two",
      role: "Writer",
      email: "two@example.test",
      phone: "555-0101",
      address: "2 Studio",
      pro: "None",
      ipi: "Pending",
      publisherName: "No publisher",
      publisherIpi: "N/A",
      agreeToSplits: "yes",
      typedSignatureName: "Two",
      signatureData: tinyPng,
      agreementTermsChecksum: await checksumForSlot(1)
    }).toString()
  });
  assert.equal(secondSign.status, 200, (await secondSign.text()).slice(0, 200));

  const thirdSign = await fetch(qrJson.url, {
    method: "POST",
    headers: formHeaders,
    body: new URLSearchParams({
      slotIndex: "2",
      legalName: "Three",
      role: "Artist",
      email: "three@example.test",
      pro: "None",
      ipi: "Pending",
      publisherName: "Self-published",
      publisherIpi: "N/A",
      agreeToSplits: "yes",
      typedSignatureName: "Three",
      signatureData: tinyPng,
      agreementTermsChecksum: await checksumForSlot(2)
    }).toString()
  });
  assert.equal(thirdSign.status, 200, (await thirdSign.text()).slice(0, 200));

  const afterComplete = await fetch(qrJson.url, {
    method: "POST",
    headers: formHeaders,
    body: new URLSearchParams({
      slotIndex: "0",
      legalName: "One",
      role: "Producer",
      email: "one@example.test",
      phone: "555-0100",
      address: "1 Studio",
      pro: "None",
      ipi: "Pending",
      publisherName: "Self-published",
      publisherIpi: "N/A",
      agreeToSplits: "yes",
      typedSignatureName: "One",
      signatureData: tinyPng,
      agreementTermsChecksum: "stale"
    }).toString()
  });
  assert.ok([409, 410].includes(afterComplete.status), `expected locked status, got ${afterComplete.status}`);
});
