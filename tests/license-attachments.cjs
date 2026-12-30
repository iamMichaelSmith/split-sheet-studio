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
  createLicenseAttachmentService
} = require("../services/license-attachment-service");
const { createDatabaseService } = require("../services/database-service");

const MINIMAL_PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "utf8");
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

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

async function createPendingSheet(app, token) {
  const create = await fetch(`${app.baseUrl}/api/split-sheets`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      songTitle: "Neon Lease Trap",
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
      ]
    })
  });
  const body = await create.text();
  assert.equal(create.status, 201, body);
  const json = JSON.parse(body);
  assert.equal(json.ok, true);
  assert.ok(json.splitSheet?.id);
  return json.splitSheet;
}

test("license helpers validate terms, mime, and advisory conflicts", () => {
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
});

test("license attachment service stores privately and freezes after signatures", async () => {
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

  const saved = await service.upsertForSubmission(doc, {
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

  assert.equal(saved.documentType, "beat_license");
  assert.ok(saved.contentSha256);
  assert.ok(fs.existsSync(path.join(directory, saved.storagePath)));

  const view = await service.buildView(doc, { canDownload: true, canEdit: true });
  assert.equal(view.hasFile, true);
  assert.equal(view.canEdit, true);
  assert.ok(view.conflicts.some((flag) => flag.code === "SAMPLE_RESTRICTIONS_PRESENT"));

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
  assert.ok(frozen.frozenAt);
  await databaseService.close();
});

test("license attachment web + API flows stay authorized and advisory", async (t) => {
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
  const created = await createPendingSheet(app, accessToken);
  const sheetId = created.id;
  assert.ok(sheetId);

  const cookies = await loginWeb(app, "owner@example.test", "Owner-test-password-123!");
  const manage = await fetch(`${app.baseUrl}/split-sheet/${sheetId}/license`, {
    headers: { cookie: cookies }
  });
  assert.equal(manage.status, 200);
  const manageHtml = await manage.text();
  assert.match(manageHtml, /Beat license/);
  assert.match(manageHtml, /Advisory review flags|conflict|producer/i);

  const dataUrl = `data:application/pdf;base64,${MINIMAL_PDF.toString("base64")}`;
  const save = await fetch(`${app.baseUrl}/split-sheet/${sheetId}/license`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: app.baseUrl,
      cookie: cookies
    },
    body: new URLSearchParams({
      documentType: "beat_license",
      exclusivity: "nonexclusive",
      producerCredit: "Prod. by Nova Keys",
      producerFee: "$350",
      publishingAllocation: "80",
      masterParticipation: "10",
      sampleRestrictions: "Uncleared vocal chop — clear before release",
      usageRestrictions: "No TV sync on lease",
      licenseExpiration: "2027-01-01",
      dataUrl,
      filename: "nova-beat-license.pdf"
    }),
    redirect: "manual"
  });
  assert.equal(save.status, 302);
  assert.match(String(save.headers.get("location") || ""), /notice=/);

  const foreign = await fetch(`${app.baseUrl}/split-sheet/${sheetId}/license`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: "https://evil.example",
      cookie: cookies
    },
    body: new URLSearchParams({
      documentType: "beat_license",
      exclusivity: "exclusive",
      dataUrl,
      filename: "evil.pdf"
    }),
    redirect: "manual"
  });
  assert.equal(foreign.status, 403);

  const apiGet = await fetch(`${app.baseUrl}/api/split-sheets/${sheetId}/license`, {
    headers: { authorization: `Bearer ${accessToken}` }
  });
  assert.equal(apiGet.status, 200);
  const apiJson = await apiGet.json();
  assert.equal(apiJson.ok, true);
  assert.equal(apiJson.license.documentType, "beat_license");
  assert.ok(apiJson.license.conflicts.some((flag) => flag.code === "PUBLISHING_MISMATCH"));

  const download = await fetch(`${app.baseUrl}/split-sheet/${sheetId}/license/file`, {
    headers: { cookie: cookies }
  });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-type"), "application/pdf");
  assert.match(String(download.headers.get("cache-control") || ""), /private/);
  const bytes = Buffer.from(await download.arrayBuffer());
  assert.equal(bytes.slice(0, 4).toString("utf8"), "%PDF");

  const anon = await fetch(`${app.baseUrl}/split-sheet/${sheetId}/license/file`, { redirect: "manual" });
  assert.ok(anon.status === 302 || anon.status === 404);

  const putOk = await fetch(`${app.baseUrl}/api/split-sheets/${sheetId}/license`, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${accessToken}`
    },
    body: JSON.stringify({
      documentType: "beat_license",
      exclusivity: "nonexclusive",
      producerCredit: "Prod. by Nova Keys",
      publishingAllocation: 50,
      masterParticipation: 50,
      sampleRestrictions: "Uncleared vocal chop — clear before release",
      usageRestrictions: "No TV sync on lease",
      licenseExpiration: "2027-01-01"
    })
  });
  assert.equal(putOk.status, 200);
});
