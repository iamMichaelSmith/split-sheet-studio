const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { startApp } = require("./helpers/isolated-app.cjs");
const {
  detectLicenseConflicts,
  detectMimeFromBuffer,
  parseTermsInput,
  collectAttachmentInputs,
  licensePacketChecksum,
  assertClientSawCurrentLicensePacket,
  createLicenseAttachmentService
} = require("../services/license-attachment-service");
const { createDatabaseService } = require("../services/database-service");

const MINIMAL_PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "utf8");
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);
const SIGNATURE_DATA = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAI0lEQVR42mMQERH5f2KLxn9yaQZKNINohlEXjLpg1AWDxAUAAHPvELQ+St8AAAAASUVORK5CYII=";

function cookieHeader(response) {
  const raw = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
  const list = raw.length ? raw : String(response.headers.get("set-cookie") || "").split(/,(?=[^;]+?=)/);
  return list.map((row) => String(row).split(";")[0]).filter(Boolean).join("; ");
}

async function loginWeb(app, email, password) {
  const page = await fetch(`${app.baseUrl}/login`);
  assert.equal(page.status, 200);
  let cookies = cookieHeader(page);
  const response = await fetch(`${app.baseUrl}/login`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: app.baseUrl,
      cookie: cookies
    },
    body: new URLSearchParams({ email, password, next: "/account" }),
    redirect: "manual"
  });
  assert.equal(response.status, 302);
  cookies = [cookies, cookieHeader(response)].filter(Boolean).join("; ");
  return cookies;
}

async function createPendingSheet(app, token, extras = {}) {
  const create = await fetch(`${app.baseUrl}/api/split-sheets`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      songTitle: extras.songTitle || "Neon Lease Trap",
      date: "2026-03-21",
      rightsScope: "composition-and-master",
      allPartiesAgree: true,
      collectSignaturesByInvite: true,
      contributors: [
        {
          legalName: "Nova Keys",
          role: "Producer",
          email: "nova.producer@example.test",
          pro: "ASCAP",
          ipi: "111",
          publisherName: "Nova Pub",
          publisherIpi: "222",
          writerShare: 50,
          publisherShare: 50,
          masterShare: 50
        },
        {
          legalName: "Riley Verse",
          role: "Artist",
          email: "riley.artist@example.test",
          pro: "BMI",
          ipi: "333",
          publisherName: "Riley Pub",
          publisherIpi: "444",
          writerShare: 50,
          publisherShare: 50,
          masterShare: 50
        }
      ],
      ...extras
    })
  });
  const body = await create.text();
  assert.equal(create.status, 201, body);
  const json = JSON.parse(body);
  assert.equal(json.ok, true);
  assert.ok(json.splitSheet?.id);
  return json.splitSheet;
}

function pdfDataUrl(buffer = MINIMAL_PDF) {
  return `data:application/pdf;base64,${buffer.toString("base64")}`;
}

test("license helpers validate terms, mime, create inputs, and advisory conflicts", () => {
  assert.equal(detectMimeFromBuffer(MINIMAL_PDF), "application/pdf");
  assert.equal(detectMimeFromBuffer(PNG_1X1), "image/png");

  const parsed = parseTermsInput({
    documentType: "beat_license",
    exclusivity: "nonexclusive",
    publishingAllocation: "50",
    masterParticipation: "25",
    producerCredit: "Prod. by Nova Keys"
  });
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.terms.publishingAllocation, 50);

  const flags = detectLicenseConflicts(
    { exclusivity: "nonexclusive", publishingAllocation: 80, masterParticipation: 10, sampleRestrictions: "uncleared chop" },
    [
      { role: "Producer", publisherShare: 50, masterShare: 50, writerShare: 50 },
      { role: "Artist", publisherShare: 50, masterShare: 50, writerShare: 50 }
    ],
    { rightsScope: "composition-and-master" }
  );
  assert.ok(flags.some((flag) => flag.code === "PUBLISHING_MISMATCH"));
  assert.ok(flags.some((flag) => flag.code === "MASTER_MISMATCH"));
  assert.ok(flags.some((flag) => flag.code === "SAMPLE_RESTRICTIONS_PRESENT"));
  assert.ok(flags.every((flag) => flag.severity === "advisory" || flag.severity === "info"));

  // Hidden exclusivity selects must not attach a license when the checkbox is off.
  assert.equal(collectAttachmentInputs({
    licenseBeatExclusivity: "nonexclusive",
    licenseProducerExclusivity: "exclusive"
  }).length, 0);
  assert.equal(collectAttachmentInputs({
    licenseBeatEnabled: "yes",
    licenseBeatExclusivity: "nonexclusive",
    licenseBeatDataUrl: pdfDataUrl()
  }).length, 1);
  assert.equal(collectAttachmentInputs({
    licenseBeatEnabled: "yes",
    licenseBeatExclusivity: "nonexclusive",
    licenseBeatDataUrl: pdfDataUrl(),
    licenseProducerEnabled: "yes",
    licenseProducerExclusivity: "nonexclusive",
    licenseProducerDataUrl: pdfDataUrl()
  }).length, 2);
});

test("license packet checksum binds what the signer saw", () => {
  const a = [{ id: "1", documentType: "beat_license", exclusivity: "nonexclusive", contentSha256: "aaa" }];
  const b = [{ id: "1", documentType: "beat_license", exclusivity: "exclusive", contentSha256: "aaa" }];
  const checksum = licensePacketChecksum(a);
  assert.equal(assertClientSawCurrentLicensePacket(a, checksum), true);
  assert.throws(
    () => assertClientSawCurrentLicensePacket(b, checksum),
    (error) => error.code === "LICENSE_VERSION_STALE" && error.statusCode === 409
  );
  assert.throws(
    () => assertClientSawCurrentLicensePacket(a, ""),
    (error) => error.code === "LICENSE_VERSION_REQUIRED"
  );
});

test("license attachment service stores dual docs, freezes, and copies on revision", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sss-license-unit-"));
  const databaseService = createDatabaseService({
    provider: "sqlite",
    dbPath: path.join(directory, "app.db")
  });
  const service = createLicenseAttachmentService({
    databaseService,
    dataDir: directory,
    storageMode: "local"
  });

  const doc = {
    id: "sheetLicense1",
    status: "pending-signatures",
    ownerUserId: "user-1",
    payload: {
      rightsScope: "composition-and-master",
      contributors: [
        { role: "Producer", publisherShare: 50, masterShare: 50, writerShare: 50 },
        { role: "Artist", publisherShare: 50, masterShare: 50, writerShare: 50 }
      ]
    }
  };

  const beat = await service.upsertForSubmission(doc, {
    documentType: "beat_license",
    exclusivity: "nonexclusive",
    producerCredit: "Prod. by Nova Keys",
    producerFee: "$350 lease",
    publishingAllocation: 50,
    masterParticipation: 50,
    sampleRestrictions: "No uncleared vocals",
    usageRestrictions: "No paid ads without buyout",
    licenseExpiration: "2027-12-31"
  }, {
    ownerUserId: "user-1",
    file: { buffer: MINIMAL_PDF, filename: "nova-beat-license.pdf", mimeType: "application/pdf" }
  });
  assert.equal(beat.documentType, "beat_license");

  const producer = await service.upsertForSubmission(doc, {
    documentType: "producer_agreement",
    exclusivity: "nonexclusive",
    producerCredit: "Nova Keys",
    producerFee: "$2,000",
    publishingAllocation: 50,
    masterParticipation: 50
  }, {
    ownerUserId: "user-1",
    file: { buffer: MINIMAL_PDF, filename: "nova-producer.pdf", mimeType: "application/pdf" }
  });
  assert.equal(producer.documentType, "producer_agreement");

  const listed = await service.listForSubmission(doc.id);
  assert.equal(listed.length, 2);

  const views = await service.buildViews(doc, { canDownload: true, canEdit: true });
  assert.equal(views.length, 2);
  assert.ok(views.some((row) => row.conflicts.some((flag) => flag.code === "SAMPLE_RESTRICTIONS_PRESENT")));

  doc.payload.contributors[0].signedAt = "2026-03-21T12:00:00.000Z";
  await assert.rejects(
    () => service.upsertForSubmission(doc, {
      documentType: "beat_license",
      exclusivity: "exclusive",
      publishingAllocation: 50,
      masterParticipation: 50
    }, {
      file: { buffer: Buffer.from("%PDF-1.4\nswapped\n%%EOF\n"), filename: "swap.pdf", mimeType: "application/pdf" }
    }),
    (error) => error.statusCode === 409 && /cannot be replaced|locked/i.test(error.message)
  );

  const frozen = await service.freezeIfNeeded(doc.id, doc);
  assert.ok(frozen.every((row) => row.frozenAt));

  const revision = {
    id: "sheetLicense2",
    status: "pending-signatures",
    ownerUserId: "user-1",
    payload: { ...doc.payload, contributors: doc.payload.contributors.map((row) => ({ ...row, signedAt: null })) }
  };
  const copied = await service.copyAttachmentsToSubmission(doc, revision, { ownerUserId: "user-1" });
  assert.equal(copied.length, 2);
  assert.ok(copied.every((row) => !row.frozenAt));
  assert.ok(copied.every((row) => row.submissionId === revision.id));
  assert.notEqual(copied[0].storagePath, beat.storagePath);

  const prefill = service.prefillFromAttachments(copied);
  assert.ok(prefill.licenseBeat?.enabled);
  assert.ok(prefill.licenseProducer?.enabled);

  await databaseService.close();
});

test("create-time attach, dual docs, checksum reject, QR download lock, revision carry", async (t) => {
  const app = await startApp({
    OWNER_EMAIL: "owner@example.test",
    OWNER_PASSWORD: "Owner-test-password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false",
    LICENSE_ATTACHMENTS_ENABLED: "true",
    CSRF_PROTECTION_ENABLED: "true"
  });
  t.after(async () => app.stop());

  const login = await fetch(`${app.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "owner@example.test", password: "Owner-test-password-123!" })
  });
  assert.equal(login.status, 200);
  const { accessToken } = await login.json();

  const createPage = await fetch(`${app.baseUrl}/split-sheet`, {
    headers: { cookie: await loginWeb(app, "owner@example.test", "Owner-test-password-123!") }
  });
  assert.equal(createPage.status, 200);
  const createHtml = await createPage.text();
  assert.match(createHtml, /licenseCreatePanel|Beat license/);
  assert.match(createHtml, /Attach a beat license|producer agreement/i);

  const created = await createPendingSheet(app, accessToken, {
    songTitle: "Create-Time Lease",
    licenseBeatEnabled: "yes",
    licenseBeatExclusivity: "nonexclusive",
    licenseBeatProducerCredit: "Prod. by Nova Keys",
    licenseBeatProducerFee: "$350",
    licenseBeatPublishingAllocation: "80",
    licenseBeatMasterParticipation: "10",
    licenseBeatSampleRestrictions: "Uncleared vocal chop",
    licenseBeatDataUrl: pdfDataUrl(),
    licenseBeatFilename: "create-beat.pdf",
    licenseProducerEnabled: "yes",
    licenseProducerExclusivity: "nonexclusive",
    licenseProducerProducerCredit: "Nova Keys",
    licenseProducerProducerFee: "$2k buyout",
    licenseProducerPublishingAllocation: "50",
    licenseProducerMasterParticipation: "50",
    licenseProducerDataUrl: pdfDataUrl(),
    licenseProducerFilename: "create-producer.pdf"
  });
  const sheetId = created.id;

  const apiGet = await fetch(`${app.baseUrl}/api/split-sheets/${sheetId}/license`, {
    headers: { authorization: `Bearer ${accessToken}` }
  });
  assert.equal(apiGet.status, 200);
  const apiJson = await apiGet.json();
  assert.equal(apiJson.ok, true);
  assert.equal(apiJson.licenses.length, 2);
  assert.ok(apiJson.licensePacketChecksum);
  assert.ok(apiJson.licenses.some((row) => row.documentType === "beat_license"));
  assert.ok(apiJson.licenses.some((row) => row.documentType === "producer_agreement"));
  assert.ok(apiJson.licenses.some((row) => row.conflicts?.some((flag) => flag.code === "PUBLISHING_MISMATCH")));

  const cookies = await loginWeb(app, "owner@example.test", "Owner-test-password-123!");
  const manage = await fetch(`${app.baseUrl}/split-sheet/${sheetId}/license`, { headers: { cookie: cookies } });
  assert.equal(manage.status, 200);
  assert.match(await manage.text(), /Beat license|Producer agreement/);

  const Database = require("better-sqlite3");
  const dbPath = path.join(app.directory, "app.db");
  assert.ok(fs.existsSync(dbPath), "isolated app sqlite db");
  const readPayload = (id) => {
    const db = new Database(dbPath, { readonly: true });
    const row = db.prepare("SELECT payload_json FROM submissions WHERE id = ?").get(id);
    db.close();
    assert.ok(row, `submission ${id} missing`);
    return JSON.parse(row.payload_json);
  };
  const payload = readPayload(sheetId);
  const signerToken = payload.contributors[0].signerToken;
  const sessionSignToken = payload.sessionSignToken;
  assert.ok(signerToken);

  const signerDownload = await fetch(
    `${app.baseUrl}/split-sheet/${sheetId}/license/file?type=beat_license&signerToken=${encodeURIComponent(signerToken)}`
  );
  assert.equal(signerDownload.status, 200);
  assert.equal(signerDownload.headers.get("content-type"), "application/pdf");

  assert.ok(sessionSignToken, "session QR token should exist for invite sheets");

  const sessionDownload = await fetch(
    `${app.baseUrl}/split-sheet/${sheetId}/license/file?type=beat_license&sessionToken=${encodeURIComponent(sessionSignToken)}`,
    { redirect: "manual" }
  );
  assert.ok(sessionDownload.status === 302 || sessionDownload.status === 404, `sessionToken download status ${sessionDownload.status}`);
  if (sessionDownload.status === 302) {
    assert.match(String(sessionDownload.headers.get("location") || ""), /login/);
  }

  const sessionAsSigner = await fetch(
    `${app.baseUrl}/split-sheet/${sheetId}/license/file?type=beat_license&signerToken=${encodeURIComponent(sessionSignToken)}`,
    { redirect: "manual" }
  );
  assert.ok(sessionAsSigner.status === 302 || sessionAsSigner.status === 404, `session-as-signerToken status ${sessionAsSigner.status}`);

  const ownerDownload = await fetch(`${app.baseUrl}/split-sheet/${sheetId}/license/file?type=producer_agreement`, {
    headers: { cookie: cookies }
  });
  assert.equal(ownerDownload.status, 200);

  const signPage = await fetch(`${app.baseUrl}/split-sheet/sign/${sheetId}/${signerToken}`);
  assert.equal(signPage.status, 200);
  const signHtml = await signPage.text();
  assert.match(signHtml, /licensePacketChecksum/);
  assert.match(signHtml, /Beat license|Producer agreement|Attached deal/);
  const checksumMatch = signHtml.match(/name="licensePacketChecksum" value="([a-f0-9]{64})"/);
  const agreementMatch = signHtml.match(/name="agreementTermsChecksum" value="([^"]+)"/);
  assert.ok(checksumMatch && agreementMatch);

  // Change the packet after the signer opened the page.
  const putChanged = await fetch(`${app.baseUrl}/api/split-sheets/${sheetId}/license`, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${accessToken}`
    },
    body: JSON.stringify({
      documentType: "beat_license",
      exclusivity: "exclusive",
      producerCredit: "Prod. by Nova Keys",
      producerFee: "$350",
      publishingAllocation: 50,
      masterParticipation: 50,
      sampleRestrictions: "Uncleared vocal chop",
      usageRestrictions: "No TV sync",
      licenseExpiration: "2027-01-01"
    })
  });
  assert.equal(putChanged.status, 200);

  const staleSign = await fetch(`${app.baseUrl}/split-sheet/sign/${sheetId}/${signerToken}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: app.baseUrl
    },
    body: new URLSearchParams({
      legalName: "Nova Keys",
      role: "Producer",
      pro: "ASCAP",
      ipi: "111",
      publisherName: "Nova Pub",
      publisherIpi: "222",
      agreeToSplits: "yes",
      typedSignatureName: "Nova Keys",
      signatureData: SIGNATURE_DATA,
      agreementTermsChecksum: agreementMatch[1],
      licensePacketChecksum: checksumMatch[1]
    }),
    redirect: "manual"
  });
  assert.equal(staleSign.status, 409, await staleSign.text());

  // Sign with the current checksum, then confirm freeze blocks further edits.
  const freshSignPage = await fetch(`${app.baseUrl}/split-sheet/sign/${sheetId}/${signerToken}`);
  const freshHtml = await freshSignPage.text();
  const freshChecksum = freshHtml.match(/name="licensePacketChecksum" value="([a-f0-9]{64})"/);
  const agreementChecksum = freshHtml.match(/name="agreementTermsChecksum" value="([^"]+)"/);
  assert.ok(freshChecksum && agreementChecksum);

  const signOk = await fetch(`${app.baseUrl}/split-sheet/sign/${sheetId}/${signerToken}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: app.baseUrl
    },
    body: new URLSearchParams({
      legalName: "Nova Keys",
      role: "Producer",
      pro: "ASCAP",
      ipi: "111",
      publisherName: "Nova Pub",
      publisherIpi: "222",
      agreeToSplits: "yes",
      typedSignatureName: "Nova Keys",
      signatureData: SIGNATURE_DATA,
      agreementTermsChecksum: agreementChecksum[1],
      licensePacketChecksum: freshChecksum[1]
    }),
    redirect: "manual"
  });
  assert.ok(signOk.status === 200 || signOk.status === 302, await signOk.text());

  const frozenPut = await fetch(`${app.baseUrl}/api/split-sheets/${sheetId}/license`, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${accessToken}`
    },
    body: JSON.stringify({
      documentType: "beat_license",
      exclusivity: "nonexclusive",
      publishingAllocation: 50,
      masterParticipation: 50,
      dataUrl: pdfDataUrl(Buffer.from("%PDF-1.4\nchanged\n%%EOF\n")),
      filename: "changed.pdf"
    })
  });
  assert.equal(frozenPut.status, 409);

  // Revision carries both attachments forward unlocked.
  assert.ok(readPayload(sheetId).revisionToken);

  const revise = await fetch(`${app.baseUrl}/api/split-sheets`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${accessToken}`
    },
    body: JSON.stringify({
      songTitle: "Create-Time Lease (rev)",
      date: "2026-03-22",
      rightsScope: "composition-and-master",
      allPartiesAgree: true,
      collectSignaturesByInvite: true,
      revisionOfId: sheetId,
      contributors: [
        {
          legalName: "Nova Keys",
          role: "Producer",
          email: "nova.producer@example.test",
          pro: "ASCAP",
          ipi: "111",
          publisherName: "Nova Pub",
          publisherIpi: "222",
          writerShare: 50,
          publisherShare: 50,
          masterShare: 50
        },
        {
          legalName: "Riley Verse",
          role: "Artist",
          email: "riley.artist@example.test",
          pro: "BMI",
          ipi: "333",
          publisherName: "Riley Pub",
          publisherIpi: "444",
          writerShare: 50,
          publisherShare: 50,
          masterShare: 50
        }
      ]
    })
  });
  const reviseBody = await revise.text();
  assert.equal(revise.status, 201, reviseBody);
  const revised = JSON.parse(reviseBody).splitSheet;
  const revisedLicenses = await fetch(`${app.baseUrl}/api/split-sheets/${revised.id}/license`, {
    headers: { authorization: `Bearer ${accessToken}` }
  });
  const revisedJson = await revisedLicenses.json();
  assert.equal(revisedJson.licenses.length, 2);
  assert.ok(revisedJson.licenses.every((row) => !row.frozen));
});

test("5MB license upload is accepted when feature body limit is raised", async (t) => {
  const app = await startApp({
    OWNER_EMAIL: "bigfile@example.test",
    OWNER_PASSWORD: "Owner-test-password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false",
    LICENSE_ATTACHMENTS_ENABLED: "true",
    CSRF_PROTECTION_ENABLED: "true"
  });
  t.after(async () => app.stop());

  const login = await fetch(`${app.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "bigfile@example.test", password: "Owner-test-password-123!" })
  });
  const { accessToken } = await login.json();
  const created = await createPendingSheet(app, accessToken, { songTitle: "Five Meg Lease" });

  // ~5MB PDF-shaped payload as a data URL (base64 expands ~4/3 → body under 16mb limit).
  const big = Buffer.alloc(5 * 1024 * 1024, 0x41);
  big.write("%PDF-1.4\n", 0);
  big.write("\n%%EOF\n", big.length - 7);
  const dataUrl = `data:application/pdf;base64,${big.toString("base64")}`;
  assert.ok(dataUrl.length > 6 * 1024 * 1024);
  assert.ok(dataUrl.length < 16 * 1024 * 1024);

  const put = await fetch(`${app.baseUrl}/api/split-sheets/${created.id}/license`, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${accessToken}`
    },
    body: JSON.stringify({
      documentType: "beat_license",
      exclusivity: "nonexclusive",
      producerCredit: "Big File Prod",
      publishingAllocation: 50,
      masterParticipation: 50,
      dataUrl,
      filename: "five-meg.pdf"
    })
  });
  const putBody = await put.text();
  assert.equal(put.status, 200, putBody.slice(0, 500));
  const json = JSON.parse(putBody);
  assert.equal(json.license.sizeBytes, 5 * 1024 * 1024);
});
