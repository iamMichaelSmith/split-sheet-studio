/**
 * Revision atomicity, PDF regenerate, and legacy/v1 token policy.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { startApp } = require("./helpers/isolated-app.cjs");
const { startSmtpSink, emailToken } = require("./helpers/smtp-sink.cjs");

const SIGNATURE_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAI0lEQVR42mMQERH5f2KLxn9yaQZKNINohlEXjLpg1AWDxAUAAHPvELQ+St8AAAAASUVORK5CYII=";
const PDF_SECRET = "release-test-pdf-link-secret-never-production";

function mintV1Token(docId, { ttlMs = 3600_000 } = {}) {
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  const nonce = "legacyv1nonce";
  const signature = crypto
    .createHmac("sha256", PDF_SECRET)
    .update(`${docId}:${expiresAt}:${nonce}`)
    .digest("hex");
  return `${Buffer.from(expiresAt).toString("base64url")}.${nonce}.${signature}`;
}

function mintV2Token(docId, epoch = "1", { ttlMs = 3600_000 } = {}) {
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  const nonce = "freshv2nonce1";
  const purpose = "final";
  const signature = crypto
    .createHmac("sha256", PDF_SECRET)
    .update(`${docId}:${expiresAt}:${nonce}:${epoch}:${purpose}`)
    .digest("hex");
  return `${Buffer.from(expiresAt).toString("base64url")}.${nonce}.${purpose}.${signature}`;
}

function mintExpiredV2Token(docId, epoch = "1") {
  const expiresAt = new Date(Date.now() - 60_000).toISOString();
  const nonce = "expirednonce1";
  const purpose = "final";
  const signature = crypto
    .createHmac("sha256", PDF_SECRET)
    .update(`${docId}:${expiresAt}:${nonce}:${epoch}:${purpose}`)
    .digest("hex");
  return `${Buffer.from(expiresAt).toString("base64url")}.${nonce}.${purpose}.${signature}`;
}

async function login(baseUrl, email, password) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password })
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body.accessToken;
}

async function createInviteSheet(baseUrl, token, overrides = {}) {
  const response = await fetch(`${baseUrl}/api/split-sheets`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({
      songTitle: overrides.songTitle || "Integrity Source",
      date: "2026-12-30",
      allPartiesAgree: true,
      collectSignaturesByInvite: true,
      contributors: overrides.contributors || [
        { legalName: "Alpha", role: "Producer", email: "alpha-rev@example.test", writerShare: 50, publisherShare: 50 },
        { legalName: "Beta", role: "Writer", email: "beta-rev@example.test", writerShare: 50, publisherShare: 50 }
      ],
      ...overrides.extra
    })
  });
  const text = await response.text();
  assert.equal(response.status, 201, text.slice(0, 400));
  return JSON.parse(text).splitSheet;
}

async function signInvite(baseUrl, sheet, email, legalName, { mailMessages = null, signerToken = null } = {}) {
  const contributor = sheet.payload.contributors.find((row) => row.email === email);
  assert.ok(contributor, `missing contributor ${email}`);
  let token = signerToken || contributor.signerToken || null;
  if (!token && mailMessages) {
    for (let i = 0; i < 40 && !token; i += 1) {
      token = inviteTokenFromMail(mailMessages, sheet.id, email);
      if (!token) await new Promise((r) => setTimeout(r, 50));
    }
  }
  assert.ok(token, `missing invite for ${email}`);
  const page = await fetch(`${baseUrl}/split-sheet/sign/${sheet.id}/${token}`);
  const html = await page.text();
  const checksum = html.match(/name=["']agreementTermsChecksum["'][^>]*value=["']([^"']+)/)?.[1]
    || html.match(/value=["']([^"']+)["'][^>]*name=["']agreementTermsChecksum["']/)?.[1];
  assert.ok(checksum, "signing page checksum missing");
  const submit = await fetch(`${baseUrl}/split-sheet/sign/${sheet.id}/${token}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: baseUrl
    },
    body: new URLSearchParams({
      legalName,
      role: contributor.role || "Writer",
      email,
      proMode: "None",
      ipiMode: "Pending",
      publisherMode: "Self-published",
      agreeToSplits: "yes",
      typedSignatureName: legalName,
      signatureData: SIGNATURE_PNG,
      agreementTermsChecksum: checksum
    }).toString()
  });
  const body = await submit.text();
  assert.equal(submit.status, 200, body.slice(0, 300));
  return body;
}

test("injected revision failure rolls back and keeps the original usable", async () => {
  const mail = await startSmtpSink();
  const app = await startApp({
    ...mail.environment,
    OWNER_EMAIL: "rev-fail@example.test",
    OWNER_PASSWORD: "Revision-Fail-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false",
    CSRF_PROTECTION_ENABLED: "true",
    TEST_INJECT_REVISION_FAILURE: "before-supersede"
  });
  try {
    const token = await login(app.baseUrl, "rev-fail@example.test", "Revision-Fail-Password-123!");
    const source = await createInviteSheet(app.baseUrl, token, { songTitle: "Fail Injection Song" });
    const before = await (await fetch(`${app.baseUrl}/api/split-sheets/${source.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    assert.equal(before.splitSheet.status, "pending-signatures");

    const revised = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        songTitle: "Fail Injection Song",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: true,
        revisionOfId: source.id,
        contributors: [
          { legalName: "Alpha", role: "Producer", email: "alpha-rev@example.test", writerShare: 60, publisherShare: 60 },
          { legalName: "Beta", role: "Writer", email: "beta-rev@example.test", writerShare: 40, publisherShare: 40 }
        ]
      })
    });
    assert.ok(revised.status >= 500, `expected injected failure, got ${revised.status}`);

    const after = await (await fetch(`${app.baseUrl}/api/split-sheets/${source.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    assert.equal(after.splitSheet.status, "pending-signatures");
    assert.equal(after.splitSheet.payload.activeRevisionId || null, null);
    assert.ok(!after.splitSheet.payload.supersededAt);

    const inviteStillWorks = after.splitSheet.payload.contributors.every((row) =>
      row.hasSignerToken && row.signerTokenExpiresAt && Date.parse(row.signerTokenExpiresAt) > Date.now()
    );
    assert.equal(inviteStillWorks, true, "original invite tokens must remain usable after failed revision");

    // Prove the invite link from the original creation email still opens.
    let inviteToken = null;
    for (let i = 0; i < 40 && !inviteToken; i += 1) {
      inviteToken = inviteTokenFromMail(mail.messages, source.id, "alpha-rev@example.test");
      if (!inviteToken) await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(inviteToken, "original invite email token missing");
    const open = await fetch(`${app.baseUrl}/split-sheet/sign/${source.id}/${inviteToken}`);
    assert.equal(open.status, 200, (await open.text()).slice(0, 200));
  } finally {
    await app.stop();
    await mail.stop();
  }
});

function inviteTokenFromMail(messages, sheetId, email) {
  const pattern = new RegExp(`/split-sheet/sign/${sheetId}/([^"'\\s<>]+)`, "g");
  for (const message of messages) {
    const decoded = String(message.raw || "").replace(/=\r\n/g, "").replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    if (email && !decoded.toLowerCase().includes(String(email).toLowerCase())) continue;
    let match;
    while ((match = pattern.exec(decoded))) return decodeURIComponent(match[1]);
  }
  return null;
}

test("concurrent revisions of the same source: one wins, one conflicts", async () => {
  const mail = await startSmtpSink();
  const app = await startApp({
    ...mail.environment,
    OWNER_EMAIL: "rev-race@example.test",
    OWNER_PASSWORD: "Revision-Race-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false"
  });
  try {
    const token = await login(app.baseUrl, "rev-race@example.test", "Revision-Race-Password-123!");
    const source = await createInviteSheet(app.baseUrl, token, { songTitle: "Race Song" });
    const body = {
      songTitle: "Race Song",
      date: "2026-12-30",
      allPartiesAgree: true,
      collectSignaturesByInvite: true,
      revisionOfId: source.id,
      contributors: [
        { legalName: "Alpha", role: "Producer", email: "alpha-rev@example.test", writerShare: 55, publisherShare: 55 },
        { legalName: "Beta", role: "Writer", email: "beta-rev@example.test", writerShare: 45, publisherShare: 45 }
      ]
    };
    const [a, b] = await Promise.all([
      fetch(`${app.baseUrl}/api/split-sheets`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(body)
      }),
      fetch(`${app.baseUrl}/api/split-sheets`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ ...body, contributors: [
          { legalName: "Alpha", role: "Producer", email: "alpha-rev@example.test", writerShare: 70, publisherShare: 70 },
          { legalName: "Beta", role: "Writer", email: "beta-rev@example.test", writerShare: 30, publisherShare: 30 }
        ] })
      })
    ]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [201, 409]);
    const previous = await (await fetch(`${app.baseUrl}/api/split-sheets/${source.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    assert.equal(previous.splitSheet.status, "archived");
    assert.ok(previous.splitSheet.payload.activeRevisionId);
  } finally {
    await app.stop();
    await mail.stop();
  }
});

test("signature landing mid-revision leaves one coherent authoritative document", async () => {
  const mail = await startSmtpSink();
  const app = await startApp({
    ...mail.environment,
    OWNER_EMAIL: "rev-mid@example.test",
    OWNER_PASSWORD: "Revision-Mid-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false"
  });
  try {
    const token = await login(app.baseUrl, "rev-mid@example.test", "Revision-Mid-Password-123!");
    const source = await createInviteSheet(app.baseUrl, token, { songTitle: "Mid Sign Song" });
    const detail = await (await fetch(`${app.baseUrl}/api/split-sheets/${source.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    const sheet = detail.splitSheet;

    const revisionBody = {
      songTitle: "Mid Sign Song",
      date: "2026-12-30",
      allPartiesAgree: true,
      collectSignaturesByInvite: true,
      revisionOfId: source.id,
      contributors: [
        { legalName: "Alpha", role: "Producer", email: "alpha-rev@example.test", writerShare: 60, publisherShare: 60 },
        { legalName: "Beta", role: "Writer", email: "beta-rev@example.test", writerShare: 40, publisherShare: 40 }
      ]
    };

    const signPromise = signInvite(app.baseUrl, sheet, "alpha-rev@example.test", "Alpha", {
      mailMessages: mail.messages
    }).then(
      () => ({ ok: true }),
      (error) => ({ ok: false, error: String(error.message || error) })
    );
    const revisePromise = fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(revisionBody)
    }).then(async (response) => ({ status: response.status, body: await response.text() }));

    const [signed, revised] = await Promise.all([signPromise, revisePromise]);
    assert.ok(signed.ok || revised.status === 201, `expected sign or revision to succeed: sign=${JSON.stringify(signed)} rev=${revised.status}`);

    const after = await (await fetch(`${app.baseUrl}/api/split-sheets/${source.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    const sourceStatus = after.splitSheet.status;
    if (revised.status === 201) {
      // Source pending sheets are archived when a revision saves.
      assert.equal(sourceStatus, "archived");
      const replacement = JSON.parse(revised.body).splitSheet;
      assert.equal(replacement.status, "pending-signatures");
      assert.equal(after.splitSheet.payload.activeRevisionId, replacement.id);
    } else {
      assert.equal(revised.status, 409);
      assert.equal(sourceStatus, "pending-signatures");
      assert.ok(after.splitSheet.payload.contributors.find((c) => c.email === "alpha-rev@example.test")?.signedAt);
    }
  } finally {
    await app.stop();
    await mail.stop();
  }
});

test("completed revision archives the previous completed agreement", async () => {
  const mail = await startSmtpSink();
  const app = await startApp({
    ...mail.environment,
    OWNER_EMAIL: "rev-done@example.test",
    OWNER_PASSWORD: "Revision-Done-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false"
  });
  try {
    const token = await login(app.baseUrl, "rev-done@example.test", "Revision-Done-Password-123!");
    const created = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        songTitle: "Completed Revision Song",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: false,
        contributors: [
          {
            legalName: "Alpha",
            role: "Producer",
            email: "alpha-done@example.test",
            writerShare: 50,
            publisherShare: 50,
            typedSignatureName: "Alpha",
            signatureData: SIGNATURE_PNG
          },
          {
            legalName: "Beta",
            role: "Writer",
            email: "beta-done@example.test",
            writerShare: 50,
            publisherShare: 50,
            typedSignatureName: "Beta",
            signatureData: SIGNATURE_PNG
          }
        ]
      })
    });
    const createdBody = await created.text();
    assert.equal(created.status, 201, createdBody.slice(0, 300));
    const source = JSON.parse(createdBody).splitSheet;
    assert.equal(source.status, "completed");

    const revised = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        songTitle: "Completed Revision Song",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: true,
        revisionOfId: source.id,
        contributors: [
          { legalName: "Alpha", role: "Producer", email: "alpha-done@example.test", writerShare: 60, publisherShare: 60 },
          { legalName: "Beta", role: "Writer", email: "beta-done@example.test", writerShare: 40, publisherShare: 40 }
        ]
      })
    });
    const revisedBody = await revised.text();
    assert.equal(revised.status, 201, revisedBody.slice(0, 300));
    const replacement = JSON.parse(revisedBody).splitSheet;

    const mid = await (await fetch(`${app.baseUrl}/api/split-sheets/${source.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    assert.equal(mid.splitSheet.status, "completed", "pending revision must leave completed source authoritative");
    assert.match(String(mid.splitSheet.payload.revisionAuthorityNote || ""), /authoritative/i);
    assert.ok(mid.splitSheet.payload.pdfAccessRevokedAt);

    let current = (await (await fetch(`${app.baseUrl}/api/split-sheets/${replacement.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    await signInvite(app.baseUrl, current, "alpha-done@example.test", "Alpha", { mailMessages: mail.messages });
    current = (await (await fetch(`${app.baseUrl}/api/split-sheets/${replacement.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    await signInvite(app.baseUrl, current, "beta-done@example.test", "Beta", { mailMessages: mail.messages });

    const previous = await (await fetch(`${app.baseUrl}/api/split-sheets/${source.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    const next = await (await fetch(`${app.baseUrl}/api/split-sheets/${replacement.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    assert.equal(next.splitSheet.status, "completed");
    assert.equal(previous.splitSheet.status, "archived");
    assert.equal(previous.splitSheet.payload.archivedFromStatus, "completed");
    assert.match(String(previous.splitSheet.payload.revisionAuthorityNote || ""), /superseded by a completed revision/i);
  } finally {
    await app.stop();
    await mail.stop();
  }
});

test("missing final PDF regenerates from stored signed data", async () => {
  const mail = await startSmtpSink();
  const app = await startApp({
    ...mail.environment,
    OWNER_EMAIL: "pdf-regen@example.test",
    OWNER_PASSWORD: "Pdf-Regen-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false"
  });
  try {
    const token = await login(app.baseUrl, "pdf-regen@example.test", "Pdf-Regen-Password-123!");
    const created = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        songTitle: "Regen Song",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: false,
        contributors: [
          {
            legalName: "One",
            role: "Producer",
            email: "one-regen@example.test",
            writerShare: 50,
            publisherShare: 50,
            typedSignatureName: "One",
            signatureData: SIGNATURE_PNG
          },
          {
            legalName: "Two",
            role: "Writer",
            email: "two-regen@example.test",
            writerShare: 50,
            publisherShare: 50,
            typedSignatureName: "Two",
            signatureData: SIGNATURE_PNG
          }
        ]
      })
    });
    const createdBody = await created.text();
    assert.equal(created.status, 201, createdBody.slice(0, 300));
    const sheet = JSON.parse(createdBody).splitSheet;
    assert.equal(sheet.status, "completed");

    const pdfPath = path.join(app.directory, "pdfs", `split-sheet-${sheet.id}-final.pdf`);
    assert.ok(fs.existsSync(pdfPath), "final PDF should exist after completion");
    fs.unlinkSync(pdfPath);
    assert.equal(fs.existsSync(pdfPath), false);

    const detail = await (await fetch(`${app.baseUrl}/api/split-sheets/${sheet.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    const epoch = String(detail.splitSheet.payload?.pdfLinkEpoch || "1");
    const downloadToken = mintV2Token(sheet.id, epoch);
    const regenerated = await fetch(`${app.baseUrl}/split-sheet/pdf/${sheet.id}?token=${encodeURIComponent(downloadToken)}`);
    assert.equal(regenerated.status, 200, (await regenerated.text()).slice(0, 200));
    assert.match(regenerated.headers.get("content-type") || "", /pdf/i);
    assert.ok(fs.existsSync(pdfPath), "regeneration must rewrite the final PDF file");
  } finally {
    await app.stop();
    await mail.stop();
  }
});

test("v1 PDF tokens fail after revocation; expired token offers recovery form", async () => {
  const mail = await startSmtpSink();
  const app = await startApp({
    ...mail.environment,
    OWNER_EMAIL: "pdf-v1@example.test",
    OWNER_PASSWORD: "Pdf-V1-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false",
    PDF_LINK_SECRET: PDF_SECRET
  });
  try {
    const token = await login(app.baseUrl, "pdf-v1@example.test", "Pdf-V1-Password-123!");
    const created = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        songTitle: "V1 Revoke Song",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: false,
        contributors: [
          {
            legalName: "One",
            role: "Producer",
            email: "one-v1@example.test",
            writerShare: 50,
            publisherShare: 50,
            typedSignatureName: "One",
            signatureData: SIGNATURE_PNG
          },
          {
            legalName: "Two",
            role: "Writer",
            email: "two-v1@example.test",
            writerShare: 50,
            publisherShare: 50,
            typedSignatureName: "Two",
            signatureData: SIGNATURE_PNG
          }
        ]
      })
    });
    const createdText = await created.text();
    assert.equal(created.status, 201, createdText.slice(0, 300));
    const sheet = JSON.parse(createdText).splitSheet;
    const v1 = mintV1Token(sheet.id);
    const before = await fetch(`${app.baseUrl}/split-sheet/pdf/${sheet.id}?token=${encodeURIComponent(v1)}`);
    // Fresh completed docs are pdfLinkVersion 2, so v1 minted tokens are rejected even before revoke
    // unless we force a pre-v2 document. Force via revision revoke path on an epoch bump.
    assert.ok([403, 200].includes(before.status));

    // Create a revision to bump epoch / revoke prior links, then assert v1 is rejected.
    const revised = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        songTitle: "V1 Revoke Song",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: true,
        revisionOfId: sheet.id,
        contributors: [
          { legalName: "One", role: "Producer", email: "one-v1@example.test", writerShare: 50, publisherShare: 50 },
          { legalName: "Two", role: "Writer", email: "two-v1@example.test", writerShare: 50, publisherShare: 50 }
        ]
      })
    });
    assert.equal(revised.status, 201, await revised.text());
    const afterRevoke = await fetch(`${app.baseUrl}/split-sheet/pdf/${sheet.id}?token=${encodeURIComponent(v1)}`);
    assert.equal(afterRevoke.status, 403);
    const html = await afterRevoke.text();
    assert.match(html, /fresh link|restricted|expired|revoked/i);
    assert.match(html, /refresh-link/);
    assert.equal(afterRevoke.headers.get("referrer-policy"), "strict-origin");

    const expired = mintExpiredV2Token(sheet.id, "2");
    const expiredRes = await fetch(`${app.baseUrl}/split-sheet/pdf/${sheet.id}?token=${encodeURIComponent(expired)}`);
    assert.equal(expiredRes.status, 403);
    assert.match(await expiredRes.text(), /fresh link|Email me a fresh link|restricted/i);
  } finally {
    await app.stop();
    await mail.stop();
  }
});

test("verification: QP scrape artifact vs MIME-decoded query link; dual browser sessions", async () => {
  const mail = await startSmtpSink();
  const app = await startApp({
    ...mail.environment,
    OWNER_EMAIL: "verify-owner@example.test",
    OWNER_PASSWORD: "Verify-Owner-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "true",
    AUTH_DEBUG_TOKENS: "true",
    ALLOW_PUBLIC_REGISTRATION: "true"
  });
  try {
    const form = await fetch(`${app.baseUrl}/signup`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: app.baseUrl },
      body: new URLSearchParams({
        email: "verify-dual@example.test",
        password: "Verify-Dual-Password-123!",
        displayName: "O'Brien Dual",
        next: "/split-sheet"
      }).toString()
    });
    assert.ok([200, 303].includes(form.status), await form.text());

    let message;
    for (let i = 0; i < 50 && !message; i += 1) {
      message = mail.messages.find((row) =>
        /verify-dual@example\.test/i.test(row.raw) && /Verify your Split Sheet Studio account/i.test(row.raw)
      );
      if (!message) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(message, "verification email missing");

    // Prove local_pass1/2 failure mode: soft-wrap only (pass2) leaves =3D in the token value.
    const softOnly = message.raw.replace(/=\r\n/g, "").replace(/=\n/g, "");
    const naive = softOnly.match(/token=([^&\s"'<>]+)/);
    assert.ok(naive, "email should contain token=");
    assert.match(naive[1], /^3D/, "quoted-printable leaves token=3D… when only soft wraps are removed");

    const mimeDecoded = softOnly.replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    const good = mimeDecoded.match(/token=([^&\s"'<>]+)/);
    assert.ok(good);
    assert.doesNotMatch(good[1], /^3D/);
    assert.ok(good[1].length > 20);

    // Greeting must keep apostrophes (plainTextName no longer strips them).
    assert.match(mimeDecoded, /O'Brien Dual|Hi O'Brien/);

    const token = emailToken(message, "verify-email");
    const sameSession = await fetch(`${app.baseUrl}/verify-email?token=${encodeURIComponent(token)}&next=%2Fsplit-sheet`, {
      redirect: "manual"
    });
    assert.ok([200, 302, 303].includes(sameSession.status), await sameSession.text());
    const sameBody = sameSession.status === 200 ? await sameSession.text() : "";
    if (sameBody) assert.doesNotMatch(sameBody, /invalid or expired/i);

    // Separate browser session: new request with no cookies.
    const other = await fetch(`${app.baseUrl}/verify-email?token=${encodeURIComponent(token)}&next=%2Faccount`, {
      redirect: "manual"
    });
    // Token is single-use; second open should be invalid/expired OR already verified depending on first result.
    assert.ok([200, 302, 303, 400].includes(other.status));
  } finally {
    await app.stop();
    await mail.stop();
  }
});

test("bindSignatureToAgreement stores immutable identity wording record", () => {
  const { bindSignatureToAgreement, signatureMatchesAgreement } = require("../services/agreement-integrity");
  const payload = {
    songTitle: "Identity Record",
    rightsScope: "composition",
    contributors: [
      { email: "a@example.com", legalName: "Ann", writerShare: 100, publisherShare: 100 }
    ]
  };
  const signed = bindSignatureToAgreement(payload.contributors[0], payload, {
    signedAt: "2026-12-30T12:00:00.000Z",
    legalName: "Ann Example",
    identityMethod: "invite_link"
  });
  assert.equal(signed.signedIdentityRecord.legalName, "Ann Example");
  assert.equal(signed.signedIdentityRecord.email, "a@example.com");
  assert.equal(signed.signedIdentityRecord.songTitle, "Identity Record");
  assert.equal(signed.signedIdentityRecord.agreementTermsChecksum, signed.signedAgreementChecksum);
  assert.equal(signatureMatchesAgreement(signed, payload), true);
});
