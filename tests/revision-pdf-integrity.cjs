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
const { startTemporaryPostgres } = require("./helpers/temporary-postgres.cjs");

const SIGNATURE_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAI0lEQVR42mMQERH5f2KLxn9yaQZKNINohlEXjLpg1AWDxAUAAHPvELQ+St8AAAAASUVORK5CYII=";
const PDF_SECRET = "release-test-pdf-link-secret-never-production";
const USE_POSTGRES = process.env.RELEASE_TEST_POSTGRES === "1";

async function startRevisionApp(overrides = {}) {
  const database = USE_POSTGRES ? await startTemporaryPostgres() : null;
  const app = await startApp({
    ...(database?.environment || {}),
    ...overrides
  });
  app.databaseUrl = database?.environment?.DATABASE_URL || null;
  const originalStop = app.stop.bind(app);
  app.stop = async () => {
    await originalStop();
    if (database) await database.stop();
  };
  return app;
}

function extractPdfPlainText(buffer) {
  const zlib = require("node:zlib");
  const raw = Buffer.from(buffer).toString("binary");
  const bodies = [];
  const re = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match;
  while ((match = re.exec(raw))) {
    const body = Buffer.from(match[1], "binary");
    try {
      bodies.push(zlib.inflateSync(body).toString("latin1"));
    } catch {
      bodies.push(body.toString("latin1"));
    }
  }
  if (!bodies.length) bodies.push(Buffer.from(buffer).toString("latin1"));
  const pieces = [];
  for (const body of bodies) {
    for (const hex of body.matchAll(/<([0-9A-Fa-f]+)>/g)) {
      let decoded = "";
      for (let i = 0; i < hex[1].length; i += 2) {
        decoded += String.fromCharCode(parseInt(hex[1].slice(i, i + 2), 16));
      }
      pieces.push(decoded);
    }
  }
  return pieces.join("");
}

function assertPdfChecksumMatchesRecord(pdfBuffer, recordedChecksum) {
  assert.ok(recordedChecksum && /^[a-f0-9]{64}$/i.test(recordedChecksum), "recorded auditChecksum required");
  const text = extractPdfPlainText(pdfBuffer);
  assert.match(text, /Record checksum/i);
  assert.ok(
    text.toLowerCase().includes(String(recordedChecksum).toLowerCase()),
    "delivered PDF must print the stored auditChecksum"
  );
  const printed = [...text.toLowerCase().matchAll(/[a-f0-9]{64}/g)].map((row) => row[0]);
  assert.ok(printed.includes(String(recordedChecksum).toLowerCase()), `printed checksums=${printed.join(",")}`);
}

async function seedLegacyUnboundSignatures(app, sheetId) {
  // Drop binding stamps to simulate a pre-release pending sheet that already has one signature.
  if (USE_POSTGRES) {
    assert.ok(app.databaseUrl, "postgres test app missing DATABASE_URL");
    const { Client } = require("pg");
    const client = new Client({ connectionString: app.databaseUrl });
    await client.connect();
    try {
      const result = await client.query("SELECT payload_json FROM submissions WHERE id = $1", [sheetId]);
      assert.ok(result.rows[0], "legacy seed row missing");
      const payload = JSON.parse(result.rows[0].payload_json);
      delete payload.agreementBindingVersion;
      for (const contributor of payload.contributors || []) {
        delete contributor.signedAgreementChecksum;
        delete contributor.signedIdentityRecord;
        delete contributor.legacySignatureBinding;
      }
      await client.query("UPDATE submissions SET payload_json = $1 WHERE id = $2", [JSON.stringify(payload), sheetId]);
    } finally {
      await client.end();
    }
    return;
  }
  const dbPath = path.join(app.directory, "app.db");
  const Database = require("better-sqlite3");
  const db = new Database(dbPath);
  const row = db.prepare("SELECT payload_json FROM submissions WHERE id = ?").get(sheetId);
  const payload = JSON.parse(row.payload_json);
  delete payload.agreementBindingVersion;
  for (const contributor of payload.contributors || []) {
    delete contributor.signedAgreementChecksum;
    delete contributor.signedIdentityRecord;
    delete contributor.legacySignatureBinding;
  }
  db.prepare("UPDATE submissions SET payload_json = ? WHERE id = ?").run(JSON.stringify(payload), sheetId);
  db.close();
}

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
  const app = await startRevisionApp({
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
  const app = await startRevisionApp({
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
  const app = await startRevisionApp({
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
  const app = await startRevisionApp({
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
    assert.equal(mid.splitSheet.payload.pdfAccessRevokedAt || null, null, "completed source PDF links stay valid while revision is pending");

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
  const app = await startRevisionApp({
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

test("completed-source PDF links stay valid during pending revision; revoke after completion; expired offers recovery", async () => {
  const mail = await startSmtpSink();
  const app = await startRevisionApp({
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
    const detail = await (await fetch(`${app.baseUrl}/api/split-sheets/${sheet.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    const epoch = String(detail.splitSheet.payload?.pdfLinkEpoch || "1");
    const v2 = mintV2Token(sheet.id, epoch);
    assert.equal((await fetch(`${app.baseUrl}/split-sheet/pdf/${sheet.id}?token=${encodeURIComponent(v2)}`)).status, 200);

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
    const revisedText = await revised.text();
    assert.equal(revised.status, 201, revisedText.slice(0, 300));
    const replacement = JSON.parse(revisedText).splitSheet;
    assert.equal(
      (await fetch(`${app.baseUrl}/split-sheet/pdf/${sheet.id}?token=${encodeURIComponent(v2)}`)).status,
      200,
      "completed source PDF links stay valid while revision is pending"
    );

    let current = (await (await fetch(`${app.baseUrl}/api/split-sheets/${replacement.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    await signInvite(app.baseUrl, current, "one-v1@example.test", "One", { mailMessages: mail.messages });
    current = (await (await fetch(`${app.baseUrl}/api/split-sheets/${replacement.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    await signInvite(app.baseUrl, current, "two-v1@example.test", "Two", { mailMessages: mail.messages });

    const previous = await (await fetch(`${app.baseUrl}/api/split-sheets/${sheet.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    assert.equal(previous.splitSheet.status, "archived");
    const afterArchive = await fetch(`${app.baseUrl}/split-sheet/pdf/${sheet.id}?token=${encodeURIComponent(v2)}`);
    assert.equal(afterArchive.status, 403);
    assert.match(await afterArchive.text(), /fresh link|restricted|expired|revoked/i);
    assert.equal(afterArchive.headers.get("referrer-policy"), "strict-origin");

    const expired = mintExpiredV2Token(sheet.id, String(Number(epoch) + 1));
    const expiredRes = await fetch(`${app.baseUrl}/split-sheet/pdf/${sheet.id}?token=${encodeURIComponent(expired)}`);
    assert.equal(expiredRes.status, 403);
    assert.match(await expiredRes.text(), /fresh link|Email me a fresh link|restricted/i);
  } finally {
    await app.stop();
    await mail.stop();
  }
});

test("pre-release pending sheet with unbound signature can still complete", async () => {
  const mail = await startSmtpSink();
  const app = await startRevisionApp({
    ...mail.environment,
    OWNER_EMAIL: "legacy-owner@example.test",
    OWNER_PASSWORD: "Legacy-Owner-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false"
  });
  try {
    const token = await login(app.baseUrl, "legacy-owner@example.test", "Legacy-Owner-Password-123!");
    const created = await createInviteSheet(app.baseUrl, token, {
      songTitle: "Legacy Pending Song",
      contributors: [
        {
          legalName: "Legacy One",
          role: "Producer",
          email: "legacy-one@example.test",
          writerShare: 50,
          publisherShare: 50,
          typedSignatureName: "Legacy One",
          signatureData: SIGNATURE_PNG
        },
        { legalName: "Legacy Two", role: "Writer", email: "legacy-two@example.test", writerShare: 50, publisherShare: 50 }
      ]
    });
    await seedLegacyUnboundSignatures(app, created.id);

    let current = (await (await fetch(`${app.baseUrl}/api/split-sheets/${created.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    assert.equal(current.payload.agreementBindingVersion || null, null);
    assert.ok(current.payload.contributors[0].signedAt);
    assert.equal(current.payload.contributors[0].signedAgreementChecksum || null, null);

    await signInvite(app.baseUrl, current, "legacy-two@example.test", "Legacy Two", { mailMessages: mail.messages });
    const completed = await (await fetch(`${app.baseUrl}/api/split-sheets/${created.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    assert.equal(completed.splitSheet.status, "completed");
    assert.ok(completed.splitSheet.payload.contributors.every((c) => c.signedAt));
  } finally {
    await app.stop();
    await mail.stop();
  }
});

test("owner can abandon an in-progress revision of a completed agreement", async () => {
  const mail = await startSmtpSink();
  const app = await startRevisionApp({
    ...mail.environment,
    OWNER_EMAIL: "abandon-owner@example.test",
    OWNER_PASSWORD: "Abandon-Owner-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false"
  });
  try {
    const token = await login(app.baseUrl, "abandon-owner@example.test", "Abandon-Owner-Password-123!");
    const created = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        songTitle: "Abandon Song",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: false,
        contributors: [
          {
            legalName: "A",
            role: "Producer",
            email: "a-abandon@example.test",
            writerShare: 50,
            publisherShare: 50,
            typedSignatureName: "A",
            signatureData: SIGNATURE_PNG
          },
          {
            legalName: "B",
            role: "Writer",
            email: "b-abandon@example.test",
            writerShare: 50,
            publisherShare: 50,
            typedSignatureName: "B",
            signatureData: SIGNATURE_PNG
          }
        ]
      })
    });
    const source = JSON.parse(await created.text()).splitSheet;
    const revised = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        songTitle: "Abandon Song",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: true,
        revisionOfId: source.id,
        contributors: [
          { legalName: "A", role: "Producer", email: "a-abandon@example.test", writerShare: 60, publisherShare: 60 },
          { legalName: "B", role: "Writer", email: "b-abandon@example.test", writerShare: 40, publisherShare: 40 }
        ]
      })
    });
    const replacement = JSON.parse(await revised.text()).splitSheet;
    const webLogin = await fetch(`${app.baseUrl}/login`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: app.baseUrl },
      body: new URLSearchParams({
        email: "abandon-owner@example.test",
        password: "Abandon-Owner-Password-123!",
        next: "/account"
      }).toString()
    });
    const cookie = (webLogin.headers.getSetCookie?.() || [])
      .map((row) => row.split(";")[0])
      .join("; ")
      || String(webLogin.headers.get("set-cookie") || "").split(",").map((p) => p.split(";")[0].trim()).filter(Boolean).join("; ");
    const abandon = await fetch(`${app.baseUrl}/account/split-sheets/${source.id}/abandon-revision`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie, origin: app.baseUrl }
    });
    assert.ok([302, 303].includes(abandon.status), `abandon status ${abandon.status}`);
    const after = await (await fetch(`${app.baseUrl}/api/split-sheets/${source.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    assert.equal(after.splitSheet.status, "completed");
    assert.equal(after.splitSheet.payload.activeRevisionId || null, null);
    const abandoned = await (await fetch(`${app.baseUrl}/api/split-sheets/${replacement.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    assert.equal(abandoned.splitSheet.status, "archived");
    assert.ok(abandoned.splitSheet.payload.revisionAbandonedAt);

    // A new revision can start after abandon.
    const again = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        songTitle: "Abandon Song",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: true,
        revisionOfId: source.id,
        contributors: [
          { legalName: "A", role: "Producer", email: "a-abandon@example.test", writerShare: 55, publisherShare: 55 },
          { legalName: "B", role: "Writer", email: "b-abandon@example.test", writerShare: 45, publisherShare: 45 }
        ]
      })
    });
    assert.equal(again.status, 201, await again.text());
  } finally {
    await app.stop();
    await mail.stop();
  }
});

test("contributor account claim surfaces the signed sheet in the vault", async () => {
  const mail = await startSmtpSink();
  const app = await startRevisionApp({
    ...mail.environment,
    OWNER_EMAIL: "claim-owner@example.test",
    OWNER_PASSWORD: "Claim-Owner-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false",
    ALLOW_PUBLIC_REGISTRATION: "true"
  });
  try {
    const token = await login(app.baseUrl, "claim-owner@example.test", "Claim-Owner-Password-123!");
    const created = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        songTitle: "Claim Song",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: true,
        contributors: [
          {
            legalName: "Host",
            role: "Producer",
            email: "claim-owner@example.test",
            writerShare: 50,
            publisherShare: 50,
            typedSignatureName: "Host",
            signatureData: SIGNATURE_PNG
          },
          { legalName: "Guest", role: "Writer", email: "claim-guest@example.test", writerShare: 50, publisherShare: 50 }
        ]
      })
    });
    const createdText = await created.text();
    assert.equal(created.status, 201, createdText.slice(0, 400));
    const createdSheet = JSON.parse(createdText).splitSheet;
    assert.ok(createdSheet?.id);
    const sheet = (await (await fetch(`${app.baseUrl}/api/split-sheets/${createdSheet.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    assert.ok(sheet?.payload?.contributors);
    await signInvite(app.baseUrl, sheet, "claim-guest@example.test", "Guest", { mailMessages: mail.messages });
    const signup = await fetch(`${app.baseUrl}/signup`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: app.baseUrl },
      body: new URLSearchParams({
        email: "claim-guest@example.test",
        password: "Claim-Guest-Password-123!",
        displayName: "Claim Guest",
        next: "/account/claim-sheets?claim=1&tab=vault"
      }).toString()
    });
    const cookie = (signup.headers.getSetCookie?.() || [])
      .map((row) => row.split(";")[0])
      .join("; ")
      || String(signup.headers.get("set-cookie") || "").split(",").map((p) => p.split(";")[0].trim()).filter(Boolean).join("; ");
    await fetch(`${app.baseUrl}/account/claim-sheets?claim=1&tab=vault`, { headers: { cookie }, redirect: "manual" });
    const vault = await fetch(`${app.baseUrl}/account?tab=vault`, { headers: { cookie } });
    const vaultHtml = await vault.text();
    assert.equal(vault.status, 200);
    assert.match(vaultHtml, /Claim Song/i);
  } finally {
    await app.stop();
    await mail.stop();
  }
});

test("final PDF printed checksum matches stored auditChecksum for in-studio, invite, and regen", async () => {
  const mail = await startSmtpSink();
  const app = await startRevisionApp({
    ...mail.environment,
    OWNER_EMAIL: "checksum-owner@example.test",
    OWNER_PASSWORD: "Checksum-Owner-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false",
    PDF_LINK_SECRET: PDF_SECRET
  });
  try {
    const token = await login(app.baseUrl, "checksum-owner@example.test", "Checksum-Owner-Password-123!");

    // In-studio completion (previously generated the PDF twice).
    const inStudio = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        songTitle: "Checksum In Studio",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: false,
        contributors: [
          {
            legalName: "One",
            role: "Producer",
            email: "one-check@example.test",
            writerShare: 50,
            publisherShare: 50,
            typedSignatureName: "One",
            signatureData: SIGNATURE_PNG
          },
          {
            legalName: "Two",
            role: "Writer",
            email: "two-check@example.test",
            writerShare: 50,
            publisherShare: 50,
            typedSignatureName: "Two",
            signatureData: SIGNATURE_PNG
          }
        ]
      })
    });
    const inStudioBody = await inStudio.text();
    assert.equal(inStudio.status, 201, inStudioBody.slice(0, 300));
    const inStudioSheet = JSON.parse(inStudioBody).splitSheet;
    const inStudioDetail = await (await fetch(`${app.baseUrl}/api/split-sheets/${inStudioSheet.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    const inStudioChecksum = inStudioDetail.splitSheet.payload.auditChecksum;
    const inStudioPdfPath = path.join(app.directory, "pdfs", `split-sheet-${inStudioSheet.id}-final.pdf`);
    assert.ok(fs.existsSync(inStudioPdfPath));
    assertPdfChecksumMatchesRecord(fs.readFileSync(inStudioPdfPath), inStudioChecksum);

    // Invite completion path.
    const invited = await createInviteSheet(app.baseUrl, token, {
      songTitle: "Checksum Invite",
      contributors: [
        {
          legalName: "Host",
          role: "Producer",
          email: "checksum-owner@example.test",
          writerShare: 50,
          publisherShare: 50,
          typedSignatureName: "Host",
          signatureData: SIGNATURE_PNG
        },
        { legalName: "Guest", role: "Writer", email: "invite-check@example.test", writerShare: 50, publisherShare: 50 }
      ]
    });
    let current = (await (await fetch(`${app.baseUrl}/api/split-sheets/${invited.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    await signInvite(app.baseUrl, current, "invite-check@example.test", "Guest", { mailMessages: mail.messages });
    const inviteDetail = await (await fetch(`${app.baseUrl}/api/split-sheets/${invited.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    assert.equal(inviteDetail.splitSheet.status, "completed");
    const inviteChecksum = inviteDetail.splitSheet.payload.auditChecksum;
    const invitePdfPath = path.join(app.directory, "pdfs", `split-sheet-${invited.id}-final.pdf`);
    assertPdfChecksumMatchesRecord(fs.readFileSync(invitePdfPath), inviteChecksum);

    // Regenerated final must keep and print the same recorded checksum.
    fs.unlinkSync(inStudioPdfPath);
    const epoch = String(inStudioDetail.splitSheet.payload.pdfLinkEpoch || "1");
    const downloadToken = mintV2Token(inStudioSheet.id, epoch);
    const regenerated = await fetch(`${app.baseUrl}/split-sheet/pdf/${inStudioSheet.id}?token=${encodeURIComponent(downloadToken)}`);
    assert.equal(regenerated.status, 200);
    const regenBytes = Buffer.from(await regenerated.arrayBuffer());
    const after = await (await fetch(`${app.baseUrl}/api/split-sheets/${inStudioSheet.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    assert.equal(after.splitSheet.payload.auditChecksum, inStudioChecksum);
    assertPdfChecksumMatchesRecord(regenBytes, inStudioChecksum);
  } finally {
    await app.stop();
    await mail.stop();
  }
});

test("expired revision cannot be signed and is retired when a newer revision replaces it", async () => {
  const mail = await startSmtpSink();
  const app = await startRevisionApp({
    ...mail.environment,
    OWNER_EMAIL: "expire-rev@example.test",
    OWNER_PASSWORD: "Expire-Rev-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false"
  });
  try {
    const token = await login(app.baseUrl, "expire-rev@example.test", "Expire-Rev-Password-123!");
    const created = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        songTitle: "Expire Source",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: false,
        contributors: [
          {
            legalName: "A",
            role: "Producer",
            email: "a-expire@example.test",
            writerShare: 50,
            publisherShare: 50,
            typedSignatureName: "A",
            signatureData: SIGNATURE_PNG
          },
          {
            legalName: "B",
            role: "Writer",
            email: "b-expire@example.test",
            writerShare: 50,
            publisherShare: 50,
            typedSignatureName: "B",
            signatureData: SIGNATURE_PNG
          }
        ]
      })
    });
    const source = JSON.parse(await created.text()).splitSheet;
    const revised = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        songTitle: "Expire Source",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: true,
        revisionOfId: source.id,
        contributors: [
          { legalName: "A", role: "Producer", email: "a-expire@example.test", writerShare: 60, publisherShare: 60 },
          { legalName: "B", role: "Writer", email: "b-expire@example.test", writerShare: 40, publisherShare: 40 }
        ]
      })
    });
    const expiredRev = JSON.parse(await revised.text()).splitSheet;
    let inviteToken = null;
    for (let i = 0; i < 40 && !inviteToken; i += 1) {
      inviteToken = inviteTokenFromMail(mail.messages, expiredRev.id, "a-expire@example.test");
      if (!inviteToken) await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(inviteToken, "expired-revision invite token missing");
    // Force expiry in storage while leaving the invite token present.
    if (app.databaseUrl) {
      const { Client } = require("pg");
      const client = new Client({ connectionString: app.databaseUrl });
      await client.connect();
      const row = await client.query("SELECT payload_json FROM submissions WHERE id = $1", [expiredRev.id]);
      const payload = JSON.parse(row.rows[0].payload_json);
      payload.revisionExpiresAt = new Date(Date.now() - 60_000).toISOString();
      await client.query("UPDATE submissions SET payload_json = $1 WHERE id = $2", [JSON.stringify(payload), expiredRev.id]);
      await client.end();
    } else {
      const Database = require("better-sqlite3");
      const db = new Database(path.join(app.directory, "app.db"));
      const row = db.prepare("SELECT payload_json FROM submissions WHERE id = ?").get(expiredRev.id);
      const payload = JSON.parse(row.payload_json);
      payload.revisionExpiresAt = new Date(Date.now() - 60_000).toISOString();
      db.prepare("UPDATE submissions SET payload_json = ? WHERE id = ?").run(JSON.stringify(payload), expiredRev.id);
      db.close();
    }

    const signPage = await fetch(`${app.baseUrl}/split-sheet/sign/${expiredRev.id}/${inviteToken}`);
    assert.equal(signPage.status, 410);
    assert.match(await signPage.text(), /expired|abandoned|unavailable/i);

    // Owner can clear the expired pointer.
    const webLogin = await fetch(`${app.baseUrl}/login`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: app.baseUrl },
      body: new URLSearchParams({
        email: "expire-rev@example.test",
        password: "Expire-Rev-Password-123!",
        next: "/account"
      }).toString()
    });
    const cookie = (webLogin.headers.getSetCookie?.() || [])
      .map((row) => row.split(";")[0])
      .join("; ")
      || String(webLogin.headers.get("set-cookie") || "").split(",").map((p) => p.split(";")[0].trim()).filter(Boolean).join("; ");

    // Creating a newer revision retires the expired one.
    const newer = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        songTitle: "Expire Source",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: true,
        revisionOfId: source.id,
        contributors: [
          { legalName: "A", role: "Producer", email: "a-expire@example.test", writerShare: 55, publisherShare: 55 },
          { legalName: "B", role: "Writer", email: "b-expire@example.test", writerShare: 45, publisherShare: 45 }
        ]
      })
    });
    assert.equal(newer.status, 201, await newer.text());
    const retired = await (await fetch(`${app.baseUrl}/api/split-sheets/${expiredRev.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    assert.equal(retired.splitSheet.status, "archived");
    assert.ok(retired.splitSheet.payload.revisionAbandonedAt || retired.splitSheet.payload.archivedAt);

    // Abandon/clear still works on the source after retirement.
    const clear = await fetch(`${app.baseUrl}/account/split-sheets/${source.id}/abandon-revision`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie, origin: app.baseUrl }
    });
    assert.ok([302, 303].includes(clear.status));
  } finally {
    await app.stop();
    await mail.stop();
  }
});

test("abandoning an old revision does not clear a different activeRevisionId; clears completed root", async () => {
  const mail = await startSmtpSink();
  const app = await startRevisionApp({
    ...mail.environment,
    OWNER_EMAIL: "abandon-chain@example.test",
    OWNER_PASSWORD: "Abandon-Chain-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false"
  });
  try {
    const token = await login(app.baseUrl, "abandon-chain@example.test", "Abandon-Chain-Password-123!");
    const created = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        songTitle: "Chain Root",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: false,
        contributors: [
          {
            legalName: "A",
            role: "Producer",
            email: "a-chain@example.test",
            writerShare: 50,
            publisherShare: 50,
            typedSignatureName: "A",
            signatureData: SIGNATURE_PNG
          },
          {
            legalName: "B",
            role: "Writer",
            email: "b-chain@example.test",
            writerShare: 50,
            publisherShare: 50,
            typedSignatureName: "B",
            signatureData: SIGNATURE_PNG
          }
        ]
      })
    });
    const root = JSON.parse(await created.text()).splitSheet;
    const first = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        songTitle: "Chain Root",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: true,
        revisionOfId: root.id,
        contributors: [
          { legalName: "A", role: "Producer", email: "a-chain@example.test", writerShare: 60, publisherShare: 60 },
          { legalName: "B", role: "Writer", email: "b-chain@example.test", writerShare: 40, publisherShare: 40 }
        ]
      })
    });
    const firstRev = JSON.parse(await first.text()).splitSheet;

    // Mark first revision expired so a second revision can replace it.
    if (app.databaseUrl) {
      const { Client } = require("pg");
      const client = new Client({ connectionString: app.databaseUrl });
      await client.connect();
      const row = await client.query("SELECT payload_json FROM submissions WHERE id = $1", [firstRev.id]);
      const payload = JSON.parse(row.rows[0].payload_json);
      payload.revisionExpiresAt = new Date(Date.now() - 60_000).toISOString();
      await client.query("UPDATE submissions SET payload_json = $1 WHERE id = $2", [JSON.stringify(payload), firstRev.id]);
      await client.end();
    } else {
      const Database = require("better-sqlite3");
      const db = new Database(path.join(app.directory, "app.db"));
      const row = db.prepare("SELECT payload_json FROM submissions WHERE id = ?").get(firstRev.id);
      const payload = JSON.parse(row.payload_json);
      payload.revisionExpiresAt = new Date(Date.now() - 60_000).toISOString();
      db.prepare("UPDATE submissions SET payload_json = ? WHERE id = ?").run(JSON.stringify(payload), firstRev.id);
      db.close();
    }

    const second = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        songTitle: "Chain Root",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: true,
        revisionOfId: root.id,
        contributors: [
          { legalName: "A", role: "Producer", email: "a-chain@example.test", writerShare: 70, publisherShare: 70 },
          { legalName: "B", role: "Writer", email: "b-chain@example.test", writerShare: 30, publisherShare: 30 }
        ]
      })
    });
    const secondBody = await second.text();
    assert.equal(second.status, 201, secondBody.slice(0, 300));
    const secondRev = JSON.parse(secondBody).splitSheet;
    const rootMid = await (await fetch(`${app.baseUrl}/api/split-sheets/${root.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    assert.equal(rootMid.splitSheet.payload.activeRevisionId, secondRev.id);

    const webLogin = await fetch(`${app.baseUrl}/login`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: app.baseUrl },
      body: new URLSearchParams({
        email: "abandon-chain@example.test",
        password: "Abandon-Chain-Password-123!",
        next: "/account"
      }).toString()
    });
    const cookie = (webLogin.headers.getSetCookie?.() || [])
      .map((row) => row.split(";")[0])
      .join("; ")
      || String(webLogin.headers.get("set-cookie") || "").split(",").map((p) => p.split(";")[0].trim()).filter(Boolean).join("; ");

    // Abandoning the old/retired revision must not clear the newer activeRevisionId.
    const abandonOld = await fetch(`${app.baseUrl}/account/split-sheets/${firstRev.id}/abandon-revision`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie, origin: app.baseUrl }
    });
    assert.ok([302, 303].includes(abandonOld.status));
    const rootAfterOld = await (await fetch(`${app.baseUrl}/api/split-sheets/${root.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    assert.equal(rootAfterOld.splitSheet.payload.activeRevisionId, secondRev.id);

    // Abandoning the active chained revision clears the completed root pointer.
    const abandonActive = await fetch(`${app.baseUrl}/account/split-sheets/${secondRev.id}/abandon-revision`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie, origin: app.baseUrl }
    });
    assert.ok([302, 303].includes(abandonActive.status));
    const rootAfter = await (await fetch(`${app.baseUrl}/api/split-sheets/${root.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    assert.equal(rootAfter.splitSheet.payload.activeRevisionId || null, null);
    const abandoned = await (await fetch(`${app.baseUrl}/api/split-sheets/${secondRev.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    assert.equal(abandoned.splitSheet.status, "archived");
  } finally {
    await app.stop();
    await mail.stop();
  }
});

test("verification: QP scrape artifact vs MIME-decoded query link; dual browser sessions", async () => {
  const mail = await startSmtpSink();
  const app = await startRevisionApp({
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
