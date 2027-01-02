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
const { extractPdfPlainText } = require("./helpers/pdf-text.cjs");

const SIGNATURE_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAI0lEQVR42mMQERH5f2KLxn9yaQZKNINohlEXjLpg1AWDxAUAAHPvELQ+St8AAAAASUVORK5CYII=";
const PDF_SECRET = "release-test-pdf-link-secret-never-production";
const USE_POSTGRES = process.env.RELEASE_TEST_POSTGRES === "1";

async function startRevisionApp(overrides = {}) {
  const reuseDatabaseUrl = overrides.DATABASE_URL || null;
  const database = USE_POSTGRES && !reuseDatabaseUrl ? await startTemporaryPostgres() : null;
  const app = await startApp({
    ...(database?.environment || {}),
    ...overrides
  });
  app.databaseUrl = reuseDatabaseUrl || database?.environment?.DATABASE_URL || null;
  app.database = database;
  const originalStop = app.stop.bind(app);
  app.stop = async ({ keepDatabase = false } = {}) => {
    await originalStop();
    if (database && !keepDatabase) await database.stop();
  };
  app.restart = async (nextOverrides = {}) => {
    const keptDatabase = database;
    await app.stop({ keepDatabase: true });
    const next = await startRevisionApp({
      ...overrides,
      ...nextOverrides,
      DATA_DIR: app.directory,
      DB_PATH: path.join(app.directory, "app.db"),
      ...(app.databaseUrl ? { DATABASE_URL: app.databaseUrl, DB_PROVIDER: "postgres" } : {})
    });
    if (keptDatabase) {
      const nextStop = next.stop.bind(next);
      next.database = keptDatabase;
      next.stop = async () => {
        await nextStop({ keepDatabase: true });
        await keptDatabase.stop();
      };
    }
    return next;
  };
  return app;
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
    assert.ok(previous.splitSheet.payload.supersededAt);
    assert.match(String(previous.splitSheet.payload.revisionAuthorityNote || ""), /superseded by a completed revision/i);

    // Owner vault must keep the superseded completed packet visible with PDF actions.
    const loginPage = await fetch(`${app.baseUrl}/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: app.baseUrl },
      body: new URLSearchParams({
        email: "rev-done@example.test",
        password: "Revision-Done-Password-123!"
      }).toString(),
      redirect: "manual"
    });
    assert.equal(loginPage.status, 302);
    const cookie = loginPage.headers.get("set-cookie").split(";")[0];
    const vault = await fetch(`${app.baseUrl}/account?tab=vault`, { headers: { cookie } });
    assert.equal(vault.status, 200);
    const vaultHtml = await vault.text();
    assert.match(vaultHtml, /Completed Revision Song/);
    assert.match(vaultHtml, /Superseded by a newer revision/);
    assert.match(vaultHtml, new RegExp(`/split-sheet/pdf/${source.id}`));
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
    const pdfDeadline = Date.now() + 15000;
    while (!fs.existsSync(pdfPath) && Date.now() < pdfDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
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

async function mutateSubmissionPayload(app, sheetId, mutate) {
  if (USE_POSTGRES) {
    const { Client } = require("pg");
    const client = new Client({ connectionString: app.databaseUrl });
    await client.connect();
    try {
      const result = await client.query("SELECT payload_json FROM submissions WHERE id = $1", [sheetId]);
      const payload = JSON.parse(result.rows[0].payload_json);
      mutate(payload);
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
  mutate(payload);
  db.prepare("UPDATE submissions SET payload_json = ? WHERE id = ?").run(JSON.stringify(payload), sheetId);
  db.close();
}

test("pdf refresh-link source uses sendEmail and structured failure logging", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  const start = source.indexOf('app.post("/split-sheet/pdf/:id/refresh-link"');
  assert.ok(start > 0, "refresh-link route missing");
  const chunk = source.slice(start, start + 2500);
  assert.match(chunk, /await sendEmail\s*\(/);
  assert.doesNotMatch(chunk, /\bsendMail\s*\(/);
  assert.match(chunk, /pdf_refresh_email_failed/);
});

test("pre-release pending completion marks legacy signatures unverified and keeps them distinguishable", async () => {
  const mail = await startSmtpSink();
  const app = await startRevisionApp({
    ...mail.environment,
    OWNER_EMAIL: "legacy-mark@example.test",
    OWNER_PASSWORD: "Legacy-Mark-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false",
    PDF_LINK_SECRET: PDF_SECRET
  });
  try {
    const token = await login(app.baseUrl, "legacy-mark@example.test", "Legacy-Mark-Password-123!");
    const created = await createInviteSheet(app.baseUrl, token, {
      songTitle: "Legacy Mark Song",
      contributors: [
        {
          legalName: "Legacy One",
          role: "Producer",
          email: "legacy-mark-one@example.test",
          writerShare: 50,
          publisherShare: 50,
          typedSignatureName: "Legacy One",
          signatureData: SIGNATURE_PNG
        },
        { legalName: "Legacy Two", role: "Writer", email: "legacy-mark-two@example.test", writerShare: 50, publisherShare: 50 }
      ]
    });
    await seedLegacyUnboundSignatures(app, created.id);
    // Simulate ownership change after the earlier unbound signature (pre-release behavior).
    await mutateSubmissionPayload(app, created.id, (payload) => {
      payload.contributors[0].writerShare = 55;
      payload.contributors[0].publisherShare = 55;
      payload.contributors[1].writerShare = 45;
      payload.contributors[1].publisherShare = 45;
    });
    let current = (await (await fetch(`${app.baseUrl}/api/split-sheets/${created.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    await signInvite(app.baseUrl, current, "legacy-mark-two@example.test", "Legacy Two", { mailMessages: mail.messages });
    const completed = (await (await fetch(`${app.baseUrl}/api/split-sheets/${created.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    assert.equal(completed.status, "completed");
    const legacy = completed.payload.contributors.find((c) => /legacy-mark-one@/i.test(c.email));
    const fresh = completed.payload.contributors.find((c) => /legacy-mark-two@/i.test(c.email));
    assert.ok(legacy?.signedIdentityRecord?.migratedFromLegacy);
    assert.equal(legacy.signedIdentityRecord.historicalTermsUnverified, true);
    assert.equal(legacy.signedIdentityRecord.serverMigrated, true);
    assert.equal(String(legacy.signedAgreementChecksum || ""), "");
    assert.ok(fresh?.signedAgreementChecksum);
    assert.equal(fresh.signedIdentityRecord?.historicalTermsUnverified || false, false);
    assert.ok(completed.payload.auditTrail.some((e) => e.type === "legacy-signature-marked-unverified"));
    const pdfRes = await fetch(`${app.baseUrl}/split-sheet/pdf/${completed.id}?token=${encodeURIComponent(
      (await (async () => {
        // Prefer vault-style path via issued token from detail payload when present.
        return require("node:crypto")
          .createHmac("sha256", PDF_SECRET)
          .update(`${completed.id}`)
          .digest("hex");
      })())
    )}`).catch(() => null);
    // Download with a fresh link from the completion email instead.
    let downloadUrl = null;
    for (const message of mail.messages) {
      const decoded = String(message.raw || "").replace(/=\r\n/g, "").replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      const match = decoded.match(new RegExp(`/split-sheet/pdf/${completed.id}\\?token=([^\\s"'<>]+)`));
      if (match) {
        downloadUrl = `${app.baseUrl}/split-sheet/pdf/${completed.id}?token=${match[1]}`;
        break;
      }
    }
    assert.ok(downloadUrl, "completion email should include PDF link");
    const pdf = await fetch(downloadUrl);
    assert.equal(pdf.status, 200);
    const bytes = Buffer.from(await pdf.arrayBuffer());
    const text = extractPdfPlainText(bytes);
    assert.match(text, /not independently verified|Earlier signature/i);
    assert.match(text, /bound to ownership terms captured at signing/i);
    const pdfHash = crypto.createHash("sha256").update(bytes).digest("hex");

    const webLogin = await fetch(`${app.baseUrl}/login`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: app.baseUrl },
      body: new URLSearchParams({
        email: "legacy-mark@example.test",
        password: "Legacy-Mark-Password-123!",
        next: "/account?tab=vault"
      }).toString()
    });
    const cookie = (webLogin.headers.getSetCookie?.() || [])
      .map((row) => row.split(";")[0])
      .join("; ")
      || String(webLogin.headers.get("set-cookie") || "").split(",").map((p) => p.split(";")[0].trim()).filter(Boolean).join("; ");
    const vault = await fetch(`${app.baseUrl}/account?tab=vault`, { headers: { cookie } });
    const vaultHtml = await vault.text();
    assert.equal(vault.status, 200);
    assert.match(vaultHtml, /Earlier signature/i);
    assert.match(vaultHtml, /not independently verified/i);

    const pdfAgain = await fetch(downloadUrl);
    const againBytes = Buffer.from(await pdfAgain.arrayBuffer());
    assert.equal(crypto.createHash("sha256").update(againBytes).digest("hex"), pdfHash, "issued PDF must not be rewritten");
  } finally {
    await app.stop();
    await mail.stop();
  }
});

test("legacy permanent PDF links honor persisted rollout grace and survive ensurePdfAccessToken", async () => {
  const mail = await startSmtpSink();
  // Rollout "now" so the default 90-day grace still covers today.
  const rolloutAt = new Date().toISOString();
  const app = await startRevisionApp({
    ...mail.environment,
    OWNER_EMAIL: "legacy-pdf@example.test",
    OWNER_PASSWORD: "Legacy-Pdf-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false",
    PDF_LINK_SECRET: PDF_SECRET,
    PDF_LEGACY_LINK_ROLLOUT_AT: rolloutAt,
    PDF_LEGACY_LINK_GRACE_DAYS: "90"
  });
  try {
    const token = await login(app.baseUrl, "legacy-pdf@example.test", "Legacy-Pdf-Password-123!");
    const created = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        songTitle: "Legacy Pdf Song",
        date: "2026-05-01",
        allPartiesAgree: true,
        collectSignaturesByInvite: false,
        contributors: [
          {
            legalName: "A",
            role: "Producer",
            email: "a-legacypdf@example.test",
            writerShare: 50,
            publisherShare: 50,
            typedSignatureName: "A",
            signatureData: SIGNATURE_PNG
          },
          {
            legalName: "B",
            role: "Writer",
            email: "b-legacypdf@example.test",
            writerShare: 50,
            publisherShare: 50,
            typedSignatureName: "B",
            signatureData: SIGNATURE_PNG
          }
        ]
      })
    });
    const sheet = JSON.parse(await created.text()).splitSheet;
    assert.equal(sheet.status, "completed");
    const permanentToken = "legacy-permanent-token-fixture";
    await mutateSubmissionPayload(app, sheet.id, (payload) => {
      delete payload.pdfLinkVersion;
      payload.pdfAccessToken = permanentToken;
      delete payload.pdfLegacyLinksExpireAt;
      delete payload.pdfAccessRevokedAt;
      payload.pdfLinkEpoch = "1";
    });

    // During grace (rollout + 90d): permanent token works; ensurePdfAccessToken must not bump to v2.
    let ok = await fetch(`${app.baseUrl}/split-sheet/pdf/${sheet.id}?token=${encodeURIComponent(permanentToken)}`);
    assert.equal(ok.status, 200, await ok.text());
    // Re-read stored payload (API detail redacts token secrets).
    let storedVersion = null;
    let storedToken = null;
    await mutateSubmissionPayload(app, sheet.id, (payload) => {
      storedVersion = payload.pdfLinkVersion;
      storedToken = payload.pdfAccessToken;
      // Persist the grace timestamp that scheduleLegacyPdfExpiration would apply from rollout.
      if (!payload.pdfLegacyLinksExpireAt) {
        payload.pdfLegacyLinksExpireAt = new Date(Date.parse(rolloutAt) + 90 * 24 * 60 * 60 * 1000).toISOString();
      }
    });
    assert.ok(storedVersion == null || Number(storedVersion) === 0, `version stayed legacy, got ${storedVersion}`);
    assert.equal(storedToken, permanentToken);
    // Still downloadable while inside grace.
    assert.equal((await fetch(`${app.baseUrl}/split-sheet/pdf/${sheet.id}?token=${encodeURIComponent(permanentToken)}`)).status, 200);

    // v1 and v2 remain valid while not revoked.
    const v1 = mintV1Token(sheet.id);
    assert.equal((await fetch(`${app.baseUrl}/split-sheet/pdf/${sheet.id}?token=${encodeURIComponent(v1)}`)).status, 200);
    const v2 = mintV2Token(sheet.id, "1");
    assert.equal((await fetch(`${app.baseUrl}/split-sheet/pdf/${sheet.id}?token=${encodeURIComponent(v2)}`)).status, 200);

    // After grace: permanent token denied; recovery form available.
    await mutateSubmissionPayload(app, sheet.id, (payload) => {
      payload.pdfLegacyLinksExpireAt = "2020-01-01T00:00:00.000Z";
      delete payload.pdfLinkVersion;
      payload.pdfAccessToken = permanentToken;
    });
    const expired = await fetch(`${app.baseUrl}/split-sheet/pdf/${sheet.id}?token=${encodeURIComponent(permanentToken)}`);
    assert.equal(expired.status, 403);
    assert.match(await expired.text(), /fresh link|Email me a fresh link/i);

    // Issued final PDF bytes must not be rewritten by token/version bookkeeping.
    const pdfPath = path.join(app.directory, "pdfs", `split-sheet-${sheet.id}-final.pdf`);
    const altPdfPath = path.join(app.directory, `split-sheet-${sheet.id}-final.pdf`);
    const existingPdf = [pdfPath, altPdfPath].find((p) => fs.existsSync(p));
    assert.ok(existingPdf, "final PDF should exist on disk");
    const beforeHash = crypto.createHash("sha256").update(fs.readFileSync(existingPdf)).digest("hex");
    await mutateSubmissionPayload(app, sheet.id, (payload) => {
      payload.pdfLinkVersion = 0;
      payload.pdfAccessToken = permanentToken;
    });
    // Touch ensurePdfAccessToken via refresh-link path bookkeeping without regenerating PDF.
    await fetch(`${app.baseUrl}/api/split-sheets/${sheet.id}`, {
      headers: { authorization: `Bearer ${token}` }
    });
    assert.equal(crypto.createHash("sha256").update(fs.readFileSync(existingPdf)).digest("hex"), beforeHash);

    // Fresh recovery email after grace.
    const beforeMail = mail.messages.length;
    const refresh = await fetch(`${app.baseUrl}/split-sheet/pdf/${sheet.id}/refresh-link`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: app.baseUrl },
      body: new URLSearchParams({ email: "a-legacypdf@example.test" }).toString()
    });
    assert.equal(refresh.status, 200);
    assert.match(await refresh.text(), /Check your email|fresh download link/i);
    let recoveryMessage = null;
    for (let i = 0; i < 40 && !recoveryMessage; i += 1) {
      recoveryMessage = mail.messages.slice(beforeMail).find((row) => /Fresh download link/i.test(row.raw));
      if (!recoveryMessage) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(recoveryMessage, "replacement email must be delivered after grace");
    const decoded = String(recoveryMessage.raw || "").replace(/=\r\n/g, "").replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    const recovered = decoded.match(new RegExp(`/split-sheet/pdf/${sheet.id}\\?token=([^\\s"'<>]+)`));
    assert.ok(recovered, "recovery email must include a fresh token");
    assert.equal(
      (await fetch(`${app.baseUrl}/split-sheet/pdf/${sheet.id}?token=${recovered[1]}`)).status,
      200,
      "fresh recovery link must download after grace"
    );
  } finally {
    await app.stop();
    await mail.stop();
  }
});

async function createCompletedInStudio(baseUrl, token, songTitle, emails) {
  const created = await fetch(`${baseUrl}/api/split-sheets`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({
      songTitle,
      date: "2026-12-30",
      allPartiesAgree: true,
      collectSignaturesByInvite: false,
      contributors: [
        {
          legalName: "A",
          role: "Producer",
          email: emails[0],
          writerShare: 50,
          publisherShare: 50,
          typedSignatureName: "A",
          signatureData: SIGNATURE_PNG
        },
        {
          legalName: "B",
          role: "Writer",
          email: emails[1],
          writerShare: 50,
          publisherShare: 50,
          typedSignatureName: "B",
          signatureData: SIGNATURE_PNG
        }
      ]
    })
  });
  const body = await created.text();
  assert.equal(created.status, 201, body.slice(0, 300));
  return JSON.parse(body).splitSheet;
}

async function createInviteRevision(baseUrl, token, sourceId, songTitle, emails) {
  const revised = await fetch(`${baseUrl}/api/split-sheets`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({
      songTitle,
      date: "2026-12-30",
      allPartiesAgree: true,
      collectSignaturesByInvite: true,
      revisionOfId: sourceId,
      contributors: [
        { legalName: "A", role: "Producer", email: emails[0], writerShare: 60, publisherShare: 60 },
        { legalName: "B", role: "Writer", email: emails[1], writerShare: 40, publisherShare: 40 }
      ]
    })
  });
  const body = await revised.text();
  assert.equal(revised.status, 201, body.slice(0, 300));
  return JSON.parse(body).splitSheet;
}

async function postInviteSign(baseUrl, sheet, email, legalName, mailMessages) {
  const contributor = (sheet.payload?.contributors || []).find((row) => row.email === email) || { email };
  let signerToken = contributor.signerToken || null;
  if (!signerToken) {
    for (let i = 0; i < 40 && !signerToken; i += 1) {
      signerToken = inviteTokenFromMail(mailMessages, sheet.id, email);
      if (!signerToken) await new Promise((r) => setTimeout(r, 50));
    }
  }
  assert.ok(signerToken, `missing invite for ${email}`);
  const page = await fetch(`${baseUrl}/split-sheet/sign/${sheet.id}/${signerToken}`);
  const html = await page.text();
  const checksum = html.match(/name=["']agreementTermsChecksum["'][^>]*value=["']([^"']+)/)?.[1]
    || html.match(/value=["']([^"']+)["'][^>]*name=["']agreementTermsChecksum["']/)?.[1]
    || "";
  const submit = await fetch(`${baseUrl}/split-sheet/sign/${sheet.id}/${signerToken}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: baseUrl },
    body: new URLSearchParams({
      legalName,
      role: "Writer",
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
  return { status: submit.status, body: await submit.text(), signerToken };
}

async function runInterruptedRevisionCase(injectPoint) {
  const mail = await startSmtpSink();
  const emails = [`a-${injectPoint}@example.test`, `b-${injectPoint}@example.test`];
  const app = await startRevisionApp({
    ...mail.environment,
    OWNER_EMAIL: `${injectPoint}@example.test`,
    OWNER_PASSWORD: "Interrupt-Owner-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false",
    PDF_LINK_SECRET: PDF_SECRET,
    TEST_INJECT_ARCHIVE_FAILURE: injectPoint
  });
  try {
    const token = await login(app.baseUrl, `${injectPoint}@example.test`, "Interrupt-Owner-Password-123!");
    const source = await createCompletedInStudio(app.baseUrl, token, `Interrupt ${injectPoint}`, emails);
    let predecessor = source;
    if (injectPoint === "mid-chain") {
      // Complete the middle revision in-studio so the later invite completion is the injected step.
      const midRes = await fetch(`${app.baseUrl}/api/split-sheets`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          songTitle: `Interrupt ${injectPoint}`,
          date: "2026-12-30",
          allPartiesAgree: true,
          collectSignaturesByInvite: false,
          revisionOfId: source.id,
          contributors: [
            {
              legalName: "A",
              role: "Producer",
              email: emails[0],
              writerShare: 55,
              publisherShare: 55,
              typedSignatureName: "A",
              signatureData: SIGNATURE_PNG
            },
            {
              legalName: "B",
              role: "Writer",
              email: emails[1],
              writerShare: 45,
              publisherShare: 45,
              typedSignatureName: "B",
              signatureData: SIGNATURE_PNG
            }
          ]
        })
      });
      const midBody = await midRes.text();
      assert.equal(midRes.status, 201, midBody.slice(0, 300));
      predecessor = JSON.parse(midBody).splitSheet;
      assert.equal(predecessor.status, "completed");
    }
    const revision = await createInviteRevision(app.baseUrl, token, predecessor.id, `Interrupt ${injectPoint}`, emails);
    let current = (await (await fetch(`${app.baseUrl}/api/split-sheets/${revision.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    await signInvite(app.baseUrl, current, emails[0], "A", { mailMessages: mail.messages });
    current = (await (await fetch(`${app.baseUrl}/api/split-sheets/${revision.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    const first = await postInviteSign(app.baseUrl, current, emails[1], "B", mail.messages);
    const emailInterrupted = injectPoint === "after-archive-before-email";
    assert.equal(first.status, emailInterrupted ? 200 : 500, first.body.slice(0, 300));

    if (!emailInterrupted) {
      const retry = await postInviteSign(app.baseUrl, current, emails[1], "B", mail.messages);
      assert.equal(retry.status, 200, retry.body.slice(0, 300));
    }

    const completed = (await (await fetch(`${app.baseUrl}/api/split-sheets/${revision.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    assert.equal(completed.status, "completed");
    const sourceAfter = (await (await fetch(`${app.baseUrl}/api/split-sheets/${source.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    assert.equal(sourceAfter.status, "archived");
    assert.ok(sourceAfter.payload.pdfAccessRevokedAt);
    if (predecessor.id !== source.id) {
      const midAfter = (await (await fetch(`${app.baseUrl}/api/split-sheets/${predecessor.id}`, {
        headers: { authorization: `Bearer ${token}` }
      })).json()).splitSheet;
      assert.equal(midAfter.status, "archived");
      assert.ok(midAfter.payload.pdfAccessRevokedAt);
    }
    const list = await (await fetch(`${app.baseUrl}/api/split-sheets`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
    const authoritative = (list.splitSheets || []).filter((row) => String(row.status).toLowerCase() === "completed");
    assert.equal(authoritative.length, 1, "exactly one authoritative completed agreement");
    assert.equal(authoritative[0].id, revision.id);

    const completionMailCount = () => mail.messages.filter((row) => {
      const decoded = String(row.raw || "").replace(/=\r\n/g, "").replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      return decoded.includes(revision.id) && /Completed Split Sheet|All Signatures Completed/i.test(decoded);
    }).length;
    const mailDeadline = Date.now() + 15000;
    while (completionMailCount() < 1 && Date.now() < mailDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(completionMailCount(), 1, "retries must send the completion email once");
  } finally {
    await app.stop();
    await mail.stop();
  }
}

test("interrupted revision archival converges without duplicate completion email", async () => {
  await runInterruptedRevisionCase("before-archive-first");
});

test("mid-chain archive interruption converges predecessors and revokes links", async () => {
  await runInterruptedRevisionCase("mid-chain");
});

test("archive success before email interruption retries without duplicate completion mail", async () => {
  await runInterruptedRevisionCase("after-archive-before-email");
});

test("PDF text extract still finds the printed checksum when a compressed stream ends with CR", () => {
  const zlib = require("node:zlib");
  const checksum = "ab".repeat(32);
  const plain = Buffer.from(
    `BT <${Buffer.from("Record checksum").toString("hex")}> Tj ET\nBT <${Buffer.from(checksum).toString("hex")}> Tj ET\n`,
    "latin1"
  );
  let compressed = null;
  for (let pad = 0; pad < 4000; pad += 1) {
    const candidate = zlib.deflateSync(Buffer.concat([plain, Buffer.from(` ${pad}`)]));
    if (candidate[candidate.length - 1] === 0x0d) {
      compressed = candidate;
      break;
    }
  }
  assert.ok(compressed, "need a deflate payload whose last byte is CR to lock the extractor regression");
  const pdf = Buffer.concat([
    Buffer.from("%PDF-1.4\n1 0 obj\n<< /Length ", "latin1"),
    Buffer.from(String(compressed.length), "latin1"),
    Buffer.from(" /Filter /FlateDecode >>\nstream\n", "latin1"),
    compressed,
    Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1")
  ]);
  const text = extractPdfPlainText(pdf);
  assert.match(text, /Record checksum/i);
  assert.ok(text.toLowerCase().includes(checksum), "checksum page must survive a compressed stream that ends with CR");
});

async function readSubmissionRecord(app, sheetId) {
  if (USE_POSTGRES || app.databaseUrl) {
    const { Client } = require("pg");
    const client = new Client({ connectionString: app.databaseUrl });
    await client.connect();
    try {
      const result = await client.query("SELECT status, payload_json FROM submissions WHERE id = $1", [sheetId]);
      return { status: result.rows[0].status, payload: JSON.parse(result.rows[0].payload_json) };
    } finally {
      await client.end();
    }
  }
  const Database = require("better-sqlite3");
  const db = new Database(path.join(app.directory, "app.db"), { readonly: true });
  const row = db.prepare("SELECT status, payload_json FROM submissions WHERE id = ?").get(sheetId);
  db.close();
  return { status: row.status, payload: JSON.parse(row.payload_json) };
}

async function waitUntil(predicate, { timeoutMs = 8000, label = "condition" } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function loginCookie(baseUrl, email, password) {
  const webLogin = await fetch(`${baseUrl}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: baseUrl },
    body: new URLSearchParams({ email, password, next: "/account?tab=vault" }).toString()
  });
  await webLogin.arrayBuffer();
  return (webLogin.headers.getSetCookie?.() || [])
    .map((row) => row.split(";")[0])
    .join("; ")
    || String(webLogin.headers.get("set-cookie") || "").split(",").map((part) => part.split(";")[0].trim()).filter(Boolean).join("; ");
}

async function prepareInterruptedRevision(injectPoint, { midChain = false } = {}) {
  const mail = await startSmtpSink();
  const emails = [`a-${injectPoint}-restart@example.test`, `b-${injectPoint}-restart@example.test`];
  const ownerEmail = `${injectPoint}-restart@example.test`;
  let app = await startRevisionApp({
    ...mail.environment,
    OWNER_EMAIL: ownerEmail,
    OWNER_PASSWORD: "Interrupt-Restart-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false",
    PDF_LINK_SECRET: PDF_SECRET,
    TEST_INJECT_ARCHIVE_FAILURE: injectPoint,
    COMPLETION_OUTBOX_SWEEP: "false"
  });
  const token = await login(app.baseUrl, ownerEmail, "Interrupt-Restart-Password-123!");
  const source = await createCompletedInStudio(app.baseUrl, token, `Restart ${injectPoint}`, emails);
  let predecessor = source;
  if (midChain) {
    const midRes = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        songTitle: `Restart ${injectPoint}`,
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: false,
        revisionOfId: source.id,
        contributors: [
          { legalName: "A", role: "Producer", email: emails[0], writerShare: 55, publisherShare: 55, typedSignatureName: "A", signatureData: SIGNATURE_PNG },
          { legalName: "B", role: "Writer", email: emails[1], writerShare: 45, publisherShare: 45, typedSignatureName: "B", signatureData: SIGNATURE_PNG }
        ]
      })
    });
    const midBody = await midRes.text();
    assert.equal(midRes.status, 201, midBody.slice(0, 300));
    predecessor = JSON.parse(midBody).splitSheet;
  }
  const revision = await createInviteRevision(app.baseUrl, token, predecessor.id, `Restart ${injectPoint}`, emails);
  let current = (await (await fetch(`${app.baseUrl}/api/split-sheets/${revision.id}`, {
    headers: { authorization: `Bearer ${token}` }
  })).json()).splitSheet;
  await signInvite(app.baseUrl, current, emails[0], "A", { mailMessages: mail.messages });
  current = (await (await fetch(`${app.baseUrl}/api/split-sheets/${revision.id}`, {
    headers: { authorization: `Bearer ${token}` }
  })).json()).splitSheet;
  const first = await postInviteSign(app.baseUrl, current, emails[1], "B", mail.messages);
  const emailInterrupted = injectPoint === "after-archive-before-email";
  assert.equal(first.status, emailInterrupted ? 200 : 500, first.body.slice(0, 300));
  if (!emailInterrupted) {
    await (await fetch(`${app.baseUrl}/api/split-sheets/${source.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json();
  }
  return { mail, app, token, source, predecessor, revision, emails, ownerEmail };
}


test("restart sweep converges interrupted archival without opening the new revision", async () => {
  const ctx = await prepareInterruptedRevision("before-archive-first");
  try {
    const stuck = (await (await fetch(`${ctx.app.baseUrl}/api/split-sheets/${ctx.source.id}`, {
      headers: { authorization: `Bearer ${ctx.token}` }
    })).json()).splitSheet;
    assert.equal(stuck.status, "completed", "predecessor stays completed until convergence");
    ctx.app = await ctx.app.restart({
      COMPLETION_OUTBOX_SWEEP: "true",
      COMPLETION_OUTBOX_SWEEP_INTERVAL_MS: "250",
      TEST_INJECT_ARCHIVE_FAILURE: ""
    });
    await waitUntil(async () => {
      const source = await readSubmissionRecord(ctx.app, ctx.source.id);
      return source.status === "archived" && Boolean(source.payload.pdfAccessRevokedAt);
    }, { timeoutMs: 15000, label: "restart sweep archives predecessor" });
    const list = await (await fetch(`${ctx.app.baseUrl}/api/split-sheets`, {
      headers: { authorization: `Bearer ${ctx.token}` }
    })).json();
    const authoritative = (list.splitSheets || []).filter((row) => String(row.status).toLowerCase() === "completed");
    assert.equal(authoritative.length, 1);
    assert.equal(authoritative[0].id, ctx.revision.id);
    await waitUntil(() => ctx.mail.messages.filter((row) => {
      const decoded = String(row.raw || "").replace(/=\r\n/g, "").replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      return decoded.includes(ctx.revision.id) && /Completed Split Sheet|All Signatures Completed|Split Sheet Complete/i.test(decoded);
    }).length === 1, { timeoutMs: 15000, label: "sweep sends the missing completion email once" });
    const completionMails = ctx.mail.messages.filter((row) => {
      const decoded = String(row.raw || "").replace(/=\r\n/g, "").replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      return decoded.includes(ctx.revision.id) && /Completed Split Sheet|All Signatures Completed|Split Sheet Complete/i.test(decoded);
    });
    assert.equal(completionMails.length, 1, "sweep must send the missing completion email once");
  } finally {
    await ctx.app.stop();
    await ctx.mail.stop();
  }
});

test("predecessor PDF access finishes a flagged interrupted revision without the sweep", async () => {
  const ctx = await prepareInterruptedRevision("before-archive-first");
  try {
    const stuck = (await (await fetch(`${ctx.app.baseUrl}/api/split-sheets/${ctx.source.id}`, {
      headers: { authorization: `Bearer ${ctx.token}` }
    })).json()).splitSheet;
    assert.equal(stuck.status, "completed");
    ctx.app = await ctx.app.restart({
      COMPLETION_OUTBOX_SWEEP: "false",
      TEST_INJECT_ARCHIVE_FAILURE: ""
    });
    const before = await readSubmissionRecord(ctx.app, ctx.source.id);
    assert.equal(before.status, "completed");
    const token = mintV2Token(ctx.source.id, String(before.payload.pdfLinkEpoch || "1"));
    const download = await fetch(`${ctx.app.baseUrl}/split-sheet/pdf/${ctx.source.id}?token=${encodeURIComponent(token)}`);
    await download.arrayBuffer();
    assert.ok([200, 403].includes(download.status), `predecessor link access returned ${download.status}`);
    const after = await readSubmissionRecord(ctx.app, ctx.source.id);
    assert.equal(after.status, "archived");
    assert.ok(after.payload.pdfAccessRevokedAt);
    await waitUntil(() => ctx.mail.messages.some((row) => {
      const decoded = String(row.raw || "").replace(/=\r\n/g, "").replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      return decoded.includes(ctx.revision.id) && /Completed Split Sheet|All Signatures Completed/i.test(decoded);
    }), { timeoutMs: 8000, label: "predecessor access sends the missing completion email" });
  } finally {
    await ctx.app.stop();
    await ctx.mail.stop();
  }
});

test("restart sweep finishes a multi-revision chain and a missing completion email", async () => {
  const chain = await prepareInterruptedRevision("mid-chain", { midChain: true });
  try {
    chain.app = await chain.app.restart({
      COMPLETION_OUTBOX_SWEEP: "true",
      COMPLETION_OUTBOX_SWEEP_INTERVAL_MS: "250",
      TEST_INJECT_ARCHIVE_FAILURE: ""
    });
    await waitUntil(async () => {
      const source = await readSubmissionRecord(chain.app, chain.source.id);
      const mid = await readSubmissionRecord(chain.app, chain.predecessor.id);
      return source.status === "archived" && mid.status === "archived";
    }, { timeoutMs: 15000, label: "restart sweep archives the revision chain" });
  } finally {
    await chain.app.stop();
    await chain.mail.stop();
  }

  const missing = await prepareInterruptedRevision("after-archive-before-email");
  try {
    const completionCount = () => missing.mail.messages.filter((row) => {
      const decoded = String(row.raw || "").replace(/=\r\n/g, "").replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      return decoded.includes(missing.revision.id) && /Completed Split Sheet|All Signatures Completed/i.test(decoded);
    }).length;
    // Email delivery is retried by the background packet job. A restart sweep is the fallback
    // if the process stops before that retry finishes.
    if (completionCount() === 0) {
      missing.app = await missing.app.restart({
        COMPLETION_OUTBOX_SWEEP: "true",
        COMPLETION_OUTBOX_SWEEP_INTERVAL_MS: "250",
        TEST_INJECT_ARCHIVE_FAILURE: ""
      });
    }
    await waitUntil(() => completionCount() >= 1, { label: "completion email arrives once after the injected interruption" });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(completionCount(), 1);
  } finally {
    await missing.app.stop();
    await missing.mail.stop();
  }
});

test("completion sweep ignores historical completed revisions that were never flagged", async () => {
  const mail = await startSmtpSink();
  const emails = ["a-historical-sweep@example.test", "b-historical-sweep@example.test"];
  let app = await startRevisionApp({
    ...mail.environment,
    OWNER_EMAIL: "historical-sweep@example.test",
    OWNER_PASSWORD: "Historical-Sweep-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false",
    PDF_LINK_SECRET: PDF_SECRET,
    COMPLETION_OUTBOX_SWEEP: "false"
  });
  try {
    const token = await login(app.baseUrl, "historical-sweep@example.test", "Historical-Sweep-Password-123!");
    const source = await createCompletedInStudio(app.baseUrl, token, "Historical Sweep", emails);
    const revisionRes = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        songTitle: "Historical Sweep",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: false,
        revisionOfId: source.id,
        contributors: [
          { legalName: "A", role: "Producer", email: emails[0], writerShare: 55, publisherShare: 55, typedSignatureName: "A", signatureData: SIGNATURE_PNG },
          { legalName: "B", role: "Writer", email: emails[1], writerShare: 45, publisherShare: 45, typedSignatureName: "B", signatureData: SIGNATURE_PNG }
        ]
      })
    });
    const revisionBody = await revisionRes.text();
    assert.equal(revisionRes.status, 201, revisionBody.slice(0, 300));
    const revision = JSON.parse(revisionBody).splitSheet;
    await waitUntil(() => mail.messages.some((row) => {
      const decoded = String(row.raw || "").replace(/=\r\n/g, "").replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      return decoded.includes(revision.id) && /Completed Split Sheet|Split Sheet Complete/i.test(decoded);
    }), { timeoutMs: 15000, label: "original completion email before historical flag strip" });
    await mutateSubmissionPayload(app, source.id, (payload) => {
      delete payload.pdfAccessRevokedAt;
    });
    await mutateSubmissionPayload(app, revision.id, (payload) => {
      delete payload.completionOutbox;
    });
    const Database = USE_POSTGRES ? null : require("better-sqlite3");
    if (!USE_POSTGRES) {
      const db = new Database(path.join(app.directory, "app.db"));
      db.prepare("UPDATE submissions SET status = ? WHERE id = ?").run("completed", source.id);
      db.close();
    } else {
      const { Client } = require("pg");
      const client = new Client({ connectionString: app.databaseUrl });
      await client.connect();
      await client.query("UPDATE submissions SET status = $1 WHERE id = $2", ["completed", source.id]);
      await client.end();
    }
    app = await app.restart({
      COMPLETION_OUTBOX_SWEEP: "true",
      COMPLETION_OUTBOX_SWEEP_INTERVAL_MS: "200"
    });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const sourceAfter = await readSubmissionRecord(app, source.id);
    assert.equal(sourceAfter.status, "completed", "unflagged historical predecessor must stay completed");
    const mails = mail.messages.filter((row) => {
      const decoded = String(row.raw || "").replace(/=\r\n/g, "").replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      return decoded.includes(revision.id) && /Completed Split Sheet|Split Sheet Complete/i.test(decoded);
    });
    assert.ok(mails.length >= 1, "the original completion email already sent before the flag was stripped");
    const afterCount = mails.length;
    await new Promise((resolve) => setTimeout(resolve, 800));
    const later = mail.messages.filter((row) => {
      const decoded = String(row.raw || "").replace(/=\r\n/g, "").replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      return decoded.includes(revision.id) && /Completed Split Sheet|Split Sheet Complete/i.test(decoded);
    });
    assert.equal(later.length, afterCount, "sweep must not resend completion mail for unflagged historical sheets");
  } finally {
    await app.stop();
    await mail.stop();
  }
});

function pdfLinkFromMail(messages, sheetId) {
  for (const message of messages) {
    const decoded = String(message.raw || "").replace(/=\r\n/g, "").replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))).replace(/&amp;/g, "&");
    const match = decoded.match(new RegExp(`/split-sheet/pdf/${sheetId}\\?token=([^\\s"'<>]+)`));
    if (match) return `/split-sheet/pdf/${sheetId}?token=${match[1]}`;
  }
  return null;
}

function completionMailCount(messages, sheetId) {
  return messages.filter((row) => {
    const decoded = String(row.raw || "").replace(/=\r\n/g, "").replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    return decoded.includes(sheetId) && /Completed Split Sheet|Split Sheet Complete|All Signatures Completed/i.test(decoded);
  }).length;
}

async function registerVerifiedMainSigner(baseUrl, email, password) {
  const registered = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password, displayName: email.split("@")[0] })
  });
  const body = await registered.json();
  assert.equal(registered.status, 201, JSON.stringify(body).slice(0, 300));
  assert.ok(body.verificationToken, "main register must return a verification token when AUTH_DEBUG_TOKENS is on");
  const verified = await fetch(`${baseUrl}/api/auth/verify-email`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: body.verificationToken })
  });
  assert.equal(verified.status, 200, (await verified.text()).slice(0, 200));
}

test("historical main revision chain stays completed across API, PDF, and repeat signing access", async () => {
  const {
    startMainApp,
    login: loginMain,
    createSheet,
    signInviteMain,
    webLoginCookie
  } = require("./helpers/main-legacy-fixtures.cjs");
  const mail = await startSmtpSink();
  const ownerEmail = "historical-access@example.test";
  const password = "Historical-Access-Password-123!";
  const studioEmails = ["hist-studio-a@example.test", "hist-studio-b@example.test"];
  const inviteEmails = ["hist-a@example.test", "hist-b@example.test"];
  const database = USE_POSTGRES ? await startTemporaryPostgres() : null;
  const mainApp = await startMainApp({
    ...mail.environment,
    ...(database?.environment || {}),
    OWNER_EMAIL: ownerEmail,
    OWNER_PASSWORD: password,
    OWNER_PLAN_KEY: "studio_pro",
    PDF_LINK_SECRET: PDF_SECRET,
    AUTH_DEBUG_TOKENS: "true"
  });
  let studioRootId = null;
  let studioRevisionId = null;
  let inviteRootId = null;
  let inviteRevisionId = null;
  let signerToken = null;
  let studioRootPdfPath = null;
  let studioRevisionPdfPath = null;
  let inviteRootPdfPath = null;
  let inviteRevisionPdfPath = null;
  try {
    const token = await loginMain(mainApp.baseUrl, ownerEmail, password);
    const studioRoot = await createSheet(mainApp.baseUrl, token, {
      songTitle: "Historical Studio Root",
      date: "2026-12-30",
      allPartiesAgree: true,
      collectSignaturesByInvite: false,
      contributors: [
        { legalName: "A", role: "Producer", email: studioEmails[0], writerShare: 50, publisherShare: 50, typedSignatureName: "A", signatureData: SIGNATURE_PNG },
        { legalName: "B", role: "Writer", email: studioEmails[1], writerShare: 50, publisherShare: 50, typedSignatureName: "B", signatureData: SIGNATURE_PNG }
      ]
    });
    studioRootId = studioRoot.id;
    const studioRevision = await createSheet(mainApp.baseUrl, token, {
      songTitle: "Historical Studio Root",
      date: "2026-12-30",
      allPartiesAgree: true,
      collectSignaturesByInvite: false,
      revisionOfId: studioRoot.id,
      contributors: [
        { legalName: "A", role: "Producer", email: studioEmails[0], writerShare: 60, publisherShare: 60, typedSignatureName: "A", signatureData: SIGNATURE_PNG },
        { legalName: "B", role: "Writer", email: studioEmails[1], writerShare: 40, publisherShare: 40, typedSignatureName: "B", signatureData: SIGNATURE_PNG }
      ]
    });
    studioRevisionId = studioRevision.id;
    const studioRootAfter = (await (await fetch(`${mainApp.baseUrl}/api/split-sheets/${studioRoot.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    const studioRevisionAfter = (await (await fetch(`${mainApp.baseUrl}/api/split-sheets/${studioRevision.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    assert.equal(studioRootAfter.status, "completed", "main leaves the in-studio predecessor completed");
    assert.equal(studioRevisionAfter.status, "completed");

    const inviteRoot = await createSheet(mainApp.baseUrl, token, {
      songTitle: "Historical Invite Root",
      date: "2026-12-30",
      allPartiesAgree: true,
      collectSignaturesByInvite: false,
      contributors: [
        { legalName: "A", role: "Producer", email: inviteEmails[0], writerShare: 50, publisherShare: 50, typedSignatureName: "A", signatureData: SIGNATURE_PNG },
        { legalName: "B", role: "Writer", email: inviteEmails[1], writerShare: 50, publisherShare: 50, typedSignatureName: "B", signatureData: SIGNATURE_PNG }
      ]
    });
    inviteRootId = inviteRoot.id;
    const inviteRevision = await createSheet(mainApp.baseUrl, token, {
      songTitle: "Historical Invite Root",
      date: "2026-12-30",
      allPartiesAgree: true,
      collectSignaturesByInvite: true,
      revisionOfId: inviteRoot.id,
      contributors: [
        { legalName: "A", role: "Producer", email: inviteEmails[0], writerShare: 60, publisherShare: 60 },
        { legalName: "B", role: "Writer", email: inviteEmails[1], writerShare: 40, publisherShare: 40 }
      ]
    });
    inviteRevisionId = inviteRevision.id;
    await registerVerifiedMainSigner(mainApp.baseUrl, inviteEmails[0], password);
    await registerVerifiedMainSigner(mainApp.baseUrl, inviteEmails[1], password);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const pending = (await (await fetch(`${mainApp.baseUrl}/api/split-sheets/${inviteRevision.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    const signerACookie = await webLoginCookie(mainApp.baseUrl, inviteEmails[0], password);
    const signerBCookie = await webLoginCookie(mainApp.baseUrl, inviteEmails[1], password);
    await signInviteMain(mainApp.baseUrl, pending, inviteEmails[0], "A", mail.messages, signerACookie);
    await signInviteMain(mainApp.baseUrl, pending, inviteEmails[1], "B", mail.messages, signerBCookie);
    const inviteRootAfter = (await (await fetch(`${mainApp.baseUrl}/api/split-sheets/${inviteRoot.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    const inviteRevisionAfter = (await (await fetch(`${mainApp.baseUrl}/api/split-sheets/${inviteRevision.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    assert.equal(inviteRootAfter.status, "completed", "main leaves the invite predecessor completed");
    assert.equal(inviteRevisionAfter.status, "completed");
    signerToken = inviteTokenFromMail(mail.messages, inviteRevision.id, inviteEmails[0]);
    assert.ok(signerToken, "main invite token required for the repeat signing POST");

    studioRootPdfPath = pdfLinkFromMail(mail.messages, studioRoot.id);
    studioRevisionPdfPath = pdfLinkFromMail(mail.messages, studioRevision.id);
    inviteRootPdfPath = pdfLinkFromMail(mail.messages, inviteRoot.id);
    inviteRevisionPdfPath = pdfLinkFromMail(mail.messages, inviteRevision.id);
    assert.ok(studioRootPdfPath, "main must email the in-studio predecessor PDF link");
    assert.ok(studioRevisionPdfPath, "main must email the in-studio revision PDF link");
    assert.ok(inviteRootPdfPath, "main must email the invite predecessor PDF link");
    assert.ok(inviteRevisionPdfPath, "main must email the invite revision PDF link");
    for (const pdfPath of [studioRootPdfPath, inviteRootPdfPath]) {
      const rootDownload = await fetch(`${mainApp.baseUrl}${pdfPath}`);
      assert.equal(rootDownload.status, 200, "main predecessor PDF link must work before upgrade");
      await rootDownload.arrayBuffer();
    }
  } finally {
    await mainApp.stop();
  }

  const app = await startRevisionApp({
    ...mail.environment,
    ...(database?.environment || {}),
    DATA_DIR: mainApp.directory,
    DB_PATH: path.join(mainApp.directory, "app.db"),
    OWNER_EMAIL: ownerEmail,
    OWNER_PASSWORD: password,
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false",
    PDF_LINK_SECRET: PDF_SECRET,
    COMPLETION_OUTBOX_SWEEP: "false"
  });
  try {
    const token = await login(app.baseUrl, ownerEmail, password);
    for (const revisionId of [studioRevisionId, inviteRevisionId]) {
      await mutateSubmissionPayload(app, revisionId, (payload) => {
        delete payload.completionEmailDelivery;
        delete payload.completionOutbox;
      });
    }
    const studioBefore = await readSubmissionRecord(app, studioRootId);
    const inviteBefore = await readSubmissionRecord(app, inviteRootId);
    assert.equal(studioBefore.status, "completed");
    assert.equal(inviteBefore.status, "completed");
    assert.equal(studioBefore.payload.pdfAccessRevokedAt || null, null);
    assert.equal(inviteBefore.payload.pdfAccessRevokedAt || null, null);
    const studioMailBefore = completionMailCount(mail.messages, studioRevisionId);
    const inviteMailBefore = completionMailCount(mail.messages, inviteRevisionId);

    for (const revisionId of [studioRevisionId, inviteRevisionId]) {
      const detail = await fetch(`${app.baseUrl}/api/split-sheets/${revisionId}`, {
        headers: { authorization: `Bearer ${token}` }
      });
      assert.equal(detail.status, 200);
      await detail.arrayBuffer();

      const barePdf = await fetch(`${app.baseUrl}/split-sheet/pdf/${revisionId}`);
      assert.equal(barePdf.status, 403);
      await barePdf.arrayBuffer();
    }

    const studioRevisionPdf = await fetch(`${app.baseUrl}${studioRevisionPdfPath}`);
    assert.equal(studioRevisionPdf.status, 200, "historical in-studio revision PDF link must still download");
    await studioRevisionPdf.arrayBuffer();
    const inviteRevisionPdf = await fetch(`${app.baseUrl}${inviteRevisionPdfPath}`);
    assert.equal(inviteRevisionPdf.status, 200, "historical invite revision PDF link must still download");
    await inviteRevisionPdf.arrayBuffer();

    const repeat = await fetch(`${app.baseUrl}/split-sheet/sign/${inviteRevisionId}/${signerToken}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: app.baseUrl },
      body: new URLSearchParams({
        legalName: "A",
        role: "Producer",
        email: inviteEmails[0],
        agreeToSplits: "yes",
        typedSignatureName: "A",
        signatureData: SIGNATURE_PNG
      }).toString()
    });
    const repeatBody = await repeat.text();
    assert.equal(repeat.status, 200, repeatBody.slice(0, 300));
    assert.match(repeatBody, /already submitted|already saved/i);

    const cookie = await loginCookie(app.baseUrl, ownerEmail, password);
    const vault = await fetch(`${app.baseUrl}/account?tab=vault`, { headers: { cookie } });
    assert.equal(vault.status, 200);
    await vault.arrayBuffer();

    for (const pdfPath of [studioRootPdfPath, inviteRootPdfPath]) {
      const predecessorPdf = await fetch(`${app.baseUrl}${pdfPath}`);
      assert.equal(predecessorPdf.status, 200, "historical predecessor PDF link must still download");
      await predecessorPdf.arrayBuffer();
    }

    const studioRootAfter = await readSubmissionRecord(app, studioRootId);
    const inviteRootAfter = await readSubmissionRecord(app, inviteRootId);
    assert.equal(studioRootAfter.status, "completed", "access must not archive a historical in-studio predecessor");
    assert.equal(inviteRootAfter.status, "completed", "access must not archive a historical invite predecessor");
    assert.equal(studioRootAfter.payload.pdfAccessRevokedAt || null, null, "access must not revoke historical in-studio predecessor links");
    assert.equal(inviteRootAfter.payload.pdfAccessRevokedAt || null, null, "access must not revoke historical invite predecessor links");
    assert.equal(completionMailCount(mail.messages, studioRevisionId), studioMailBefore, "access must not resend a historical in-studio completion email");
    assert.equal(completionMailCount(mail.messages, inviteRevisionId), inviteMailBefore, "access must not resend a historical invite completion email");
  } finally {
    await app.stop();
    if (database) await database.stop();
    await mail.stop();
  }
});

test("revision pending before upgrade archives pre-upgrade ancestors when it completes", async () => {
  const {
    startMainApp,
    login: loginMain,
    createSheet
  } = require("./helpers/main-legacy-fixtures.cjs");
  const mail = await startSmtpSink();
  const ownerEmail = "pending-upgrade@example.test";
  const password = "Pending-Upgrade-Password-123!";
  const emails = ["pend-a@example.test", "pend-b@example.test"];
  const database = USE_POSTGRES ? await startTemporaryPostgres() : null;
  const mainApp = await startMainApp({
    ...mail.environment,
    ...(database?.environment || {}),
    OWNER_EMAIL: ownerEmail,
    OWNER_PASSWORD: password,
    OWNER_PLAN_KEY: "studio_pro",
    PDF_LINK_SECRET: PDF_SECRET
  });
  let rootId = null;
  let revisionId = null;
  try {
    const token = await loginMain(mainApp.baseUrl, ownerEmail, password);
    const root = await createSheet(mainApp.baseUrl, token, {
      songTitle: "Pending Upgrade Root",
      date: "2026-12-30",
      allPartiesAgree: true,
      collectSignaturesByInvite: false,
      contributors: [
        { legalName: "A", role: "Producer", email: emails[0], writerShare: 50, publisherShare: 50, typedSignatureName: "A", signatureData: SIGNATURE_PNG },
        { legalName: "B", role: "Writer", email: emails[1], writerShare: 50, publisherShare: 50, typedSignatureName: "B", signatureData: SIGNATURE_PNG }
      ]
    });
    rootId = root.id;
    const revision = await createSheet(mainApp.baseUrl, token, {
      songTitle: "Pending Upgrade Root",
      date: "2026-12-30",
      allPartiesAgree: true,
      collectSignaturesByInvite: true,
      revisionOfId: root.id,
      contributors: [
        { legalName: "A", role: "Producer", email: emails[0], writerShare: 60, publisherShare: 60 },
        { legalName: "B", role: "Writer", email: emails[1], writerShare: 40, publisherShare: 40 }
      ]
    });
    revisionId = revision.id;
    assert.equal(revision.status, "pending-signatures");
  } finally {
    await mainApp.stop();
  }

  const app = await startRevisionApp({
    ...mail.environment,
    ...(database?.environment || {}),
    DATA_DIR: mainApp.directory,
    DB_PATH: path.join(mainApp.directory, "app.db"),
    OWNER_EMAIL: ownerEmail,
    OWNER_PASSWORD: password,
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false",
    PDF_LINK_SECRET: PDF_SECRET,
    COMPLETION_OUTBOX_SWEEP: "false"
  });
  try {
    const token = await login(app.baseUrl, ownerEmail, password);
    const pending = (await (await fetch(`${app.baseUrl}/api/split-sheets/${revisionId}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    assert.equal(pending.status, "pending-signatures");
    await signInvite(app.baseUrl, pending, emails[0], "A", { mailMessages: mail.messages });
    const mid = (await (await fetch(`${app.baseUrl}/api/split-sheets/${revisionId}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    await signInvite(app.baseUrl, mid, emails[1], "B", { mailMessages: mail.messages });
    const finished = (await (await fetch(`${app.baseUrl}/api/split-sheets/${revisionId}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    assert.equal(finished.status, "completed");
    assert.ok(finished.payload.completionOutbox, "completion on this release must flag the revision");
    const rootAfter = await readSubmissionRecord(app, rootId);
    assert.equal(rootAfter.status, "archived", "a revision completed on this release archives its pre-upgrade predecessor");
    assert.ok(rootAfter.payload.pdfAccessRevokedAt);
    assert.ok(completionMailCount(mail.messages, revisionId) >= 1, "completion on this release must email the final packet");
  } finally {
    await app.stop();
    if (database) await database.stop();
    await mail.stop();
  }
});

test("completed sheets from main stay unmarked in storage, show vault evidence, and keep issued PDF bytes", async () => {
  const {
    startMainApp,
    login: loginMain,
    createSheet,
    signInviteMain,
    webLoginCookie,
    SIGNATURE_PNG: MAIN_PNG
  } = require("./helpers/main-legacy-fixtures.cjs");
  const mail = await startSmtpSink();
  const ownerEmail = "legacy-main@example.test";
  const password = "Legacy-Main-Password-123!";
  const database = USE_POSTGRES ? await startTemporaryPostgres() : null;
  const mainApp = await startMainApp({
    ...mail.environment,
    ...(database?.environment || {}),
    OWNER_EMAIL: ownerEmail,
    OWNER_PASSWORD: password,
    OWNER_PLAN_KEY: "studio_pro",
    PDF_LINK_SECRET: PDF_SECRET
  });
  let completedId = null;
  let issuedBytes = null;
  let chainRootId = null;
  let chainTipId = null;
  let chainTipIssuedBytes = null;
  let pendingChangedId = null;
  try {
    const token = await loginMain(mainApp.baseUrl, ownerEmail, password);
    const completed = await createSheet(mainApp.baseUrl, token, {
      songTitle: "Main Completed Legacy",
      date: "2026-12-30",
      allPartiesAgree: true,
      collectSignaturesByInvite: false,
      contributors: [
        { legalName: "A", role: "Producer", email: "legacy-a@example.test", writerShare: 50, publisherShare: 50, typedSignatureName: "A", signatureData: MAIN_PNG },
        { legalName: "B", role: "Writer", email: "legacy-b@example.test", writerShare: 50, publisherShare: 50, typedSignatureName: "B", signatureData: MAIN_PNG }
      ]
    });
    completedId = completed.id;
    const pdfPath = path.join(mainApp.directory, "pdfs", `split-sheet-${completed.id}-final.pdf`);
    assert.ok(fs.existsSync(pdfPath), "main must issue a final PDF");
    issuedBytes = fs.readFileSync(pdfPath);

    const root = await createSheet(mainApp.baseUrl, token, {
      songTitle: "Main Chain Root",
      date: "2026-12-30",
      allPartiesAgree: true,
      collectSignaturesByInvite: false,
      contributors: [
        { legalName: "A", role: "Producer", email: "chain-a@example.test", writerShare: 50, publisherShare: 50, typedSignatureName: "A", signatureData: MAIN_PNG },
        { legalName: "B", role: "Writer", email: "chain-b@example.test", writerShare: 50, publisherShare: 50, typedSignatureName: "B", signatureData: MAIN_PNG }
      ]
    });
    chainRootId = root.id;
    const revised = await createSheet(mainApp.baseUrl, token, {
      songTitle: "Main Chain Root",
      date: "2026-12-30",
      allPartiesAgree: true,
      collectSignaturesByInvite: false,
      revisionOfId: root.id,
      contributors: [
        { legalName: "A", role: "Producer", email: "chain-a@example.test", writerShare: 60, publisherShare: 60, typedSignatureName: "A", signatureData: MAIN_PNG },
        { legalName: "B", role: "Writer", email: "chain-b@example.test", writerShare: 40, publisherShare: 40, typedSignatureName: "B", signatureData: MAIN_PNG }
      ]
    });
    chainTipId = revised.id;
    const chainTipPdf = path.join(mainApp.directory, "pdfs", `split-sheet-${revised.id}-final.pdf`);
    assert.ok(fs.existsSync(chainTipPdf), "main must issue the revision-chain final PDF");
    chainTipIssuedBytes = fs.readFileSync(chainTipPdf);

    const pending = await createSheet(mainApp.baseUrl, token, {
      songTitle: "Main Ownership Changed",
      date: "2026-12-30",
      allPartiesAgree: true,
      collectSignaturesByInvite: true,
      contributors: [
        { legalName: "A", role: "Producer", email: ownerEmail, writerShare: 50, publisherShare: 50, typedSignatureName: "A", signatureData: MAIN_PNG },
        { legalName: "B", role: "Writer", email: "changed-b@example.test", writerShare: 50, publisherShare: 50 }
      ]
    });
    pendingChangedId = pending.id;
    await new Promise((resolve) => setTimeout(resolve, 400));
    const pendingDetail = (await (await fetch(`${mainApp.baseUrl}/api/split-sheets/${pending.id}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    const mainCookie = await webLoginCookie(mainApp.baseUrl, ownerEmail, password);
    await signInviteMain(mainApp.baseUrl, pendingDetail, ownerEmail, "A", mail.messages, mainCookie);
    await mutateSubmissionPayload({ directory: mainApp.directory, databaseUrl: database?.environment?.DATABASE_URL || null }, pending.id, (payload) => {
      payload.contributors[0].writerShare = 40;
      payload.contributors[0].publisherShare = 40;
      payload.contributors[1].writerShare = 60;
      payload.contributors[1].publisherShare = 60;
    });
  } finally {
    await mainApp.stop();
  }

  const app = await startRevisionApp({
    ...mail.environment,
    ...(database?.environment || {}),
    DATA_DIR: mainApp.directory,
    DB_PATH: path.join(mainApp.directory, "app.db"),
    OWNER_EMAIL: ownerEmail,
    OWNER_PASSWORD: password,
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false",
    PDF_LINK_SECRET: PDF_SECRET
  });
  try {
    const token = await login(app.baseUrl, ownerEmail, password);
    const detail = (await (await fetch(`${app.baseUrl}/api/split-sheets/${completedId}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    assert.equal(detail.status, "completed");
    for (const contributor of detail.payload.contributors) {
      assert.ok(contributor.signedAt);
      assert.equal(String(contributor.signedAgreementChecksum || ""), "");
      assert.equal(Boolean(contributor.signedIdentityRecord?.serverMigrated), false, "completed legacy rows must not be rewritten on read");
    }
    const cookie = await loginCookie(app.baseUrl, ownerEmail, password);
    const vault = await fetch(`${app.baseUrl}/account?tab=vault`, { headers: { cookie } });
    const vaultHtml = await vault.text();
    assert.equal(vault.status, 200);
    assert.match(vaultHtml, /Earlier signature/i);
    assert.match(vaultHtml, /not independently verified/i);

    const storedPath = path.join(app.directory, "pdfs", `split-sheet-${completedId}-final.pdf`);
    assert.equal(
      crypto.createHash("sha256").update(fs.readFileSync(storedPath)).digest("hex"),
      crypto.createHash("sha256").update(issuedBytes).digest("hex"),
      "issued PDF bytes must stay unchanged after upgrade"
    );

    fs.unlinkSync(storedPath);
    let downloadUrl = null;
    for (const message of mail.messages) {
      const decoded = String(message.raw || "").replace(/=\r\n/g, "").replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      const match = decoded.match(new RegExp(`/split-sheet/pdf/${completedId}\\?token=([^\\s"'<>]+)`));
      if (match) {
        downloadUrl = `${app.baseUrl}/split-sheet/pdf/${completedId}?token=${match[1]}`;
        break;
      }
    }
    if (!downloadUrl) {
      const legacyToken = crypto.createHmac("sha256", PDF_SECRET).update(`${completedId}`).digest("hex");
      downloadUrl = `${app.baseUrl}/split-sheet/pdf/${completedId}?token=${encodeURIComponent(legacyToken)}`;
    }
    const regenerated = await fetch(downloadUrl);
    assert.equal(regenerated.status, 200, "missing issued PDF must regenerate after upgrade");
    const regenText = extractPdfPlainText(Buffer.from(await regenerated.arrayBuffer()));
    assert.match(regenText, /not independently verified|Earlier signature/i);

    assert.match(vaultHtml, /Main Chain Root/);
    const tip = (await (await fetch(`${app.baseUrl}/api/split-sheets/${chainTipId}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    assert.equal(tip.status, "completed");
    assert.equal(String(tip.payload.contributors[0].signedAgreementChecksum || ""), "");
    assert.equal(Boolean(tip.payload.contributors[0].signedIdentityRecord?.serverMigrated), false);
    const chainStored = path.join(app.directory, "pdfs", `split-sheet-${chainTipId}-final.pdf`);
    assert.equal(
      crypto.createHash("sha256").update(fs.readFileSync(chainStored)).digest("hex"),
      crypto.createHash("sha256").update(chainTipIssuedBytes).digest("hex"),
      "revision-chain issued PDF bytes must stay unchanged after upgrade"
    );
    fs.unlinkSync(chainStored);
    let chainDownload = null;
    for (const message of mail.messages) {
      const decoded = String(message.raw || "").replace(/=\r\n/g, "").replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      const match = decoded.match(new RegExp(`/split-sheet/pdf/${chainTipId}\\?token=([^\\s"'<>]+)`));
      if (match) {
        chainDownload = `${app.baseUrl}/split-sheet/pdf/${chainTipId}?token=${match[1]}`;
        break;
      }
    }
    assert.ok(chainDownload, "main completion mail must include the revision-chain PDF link");
    const chainRegen = await fetch(chainDownload);
    assert.equal(chainRegen.status, 200, "missing chain PDF must regenerate after upgrade");
    const chainText = extractPdfPlainText(Buffer.from(await chainRegen.arrayBuffer()));
    assert.match(chainText, /not independently verified|Earlier signature/i);

    // Ownership changed after an earlier signature, still pending on main.
    const pending = (await (await fetch(`${app.baseUrl}/api/split-sheets/${pendingChangedId}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    assert.equal(pending.status, "pending-signatures");
    assert.ok(pending.payload.contributors.some((row) => row.signedAt && !row.signedAgreementChecksum));
    assert.equal(Number(pending.payload.contributors[0].writerShare), 40);
    assert.match(vaultHtml, /Main Ownership Changed/);
    await signInvite(app.baseUrl, pending, "changed-b@example.test", "B", { mailMessages: mail.messages });
    const finished = (await (await fetch(`${app.baseUrl}/api/split-sheets/${pendingChangedId}`, {
      headers: { authorization: `Bearer ${token}` }
    })).json()).splitSheet;
    assert.equal(finished.status, "completed");
    const changedSigner = finished.payload.contributors.find((row) => row.email === ownerEmail);
    assert.ok(changedSigner?.signedAt);
    assert.equal(String(changedSigner.signedAgreementChecksum || ""), "");
    const changedPdf = path.join(app.directory, "pdfs", `split-sheet-${pendingChangedId}-final.pdf`);
    assert.ok(fs.existsSync(changedPdf), "completion after the upgrade must issue a final PDF");
    const changedText = extractPdfPlainText(fs.readFileSync(changedPdf));
    assert.match(changedText, /not independently verified|Earlier signature/i);
    const vaultAfter = await fetch(`${app.baseUrl}/account?tab=vault`, { headers: { cookie } });
    const vaultAfterHtml = await vaultAfter.text();
    assert.match(vaultAfterHtml, /Earlier signature/i);
    assert.match(vaultAfterHtml, /Main Ownership Changed/);
  } finally {
    await app.stop();
    if (database) await database.stop();
    await mail.stop();
  }
});

