const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { startApp } = require("./helpers/isolated-app.cjs");

const MINIMAL_PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "utf8");

async function loadPlaywright() {
  try {
    return require("playwright");
  } catch {
    try {
      return require("playwright-core");
    } catch {
      return null;
    }
  }
}

test("real browser native form submit with CSRF saves license attachment", async (t) => {
  const playwright = await loadPlaywright();
  if (!playwright) {
    t.skip("playwright is not installed");
    return;
  }

  const app = await startApp({
    OWNER_EMAIL: "browser-owner@example.test",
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
    body: JSON.stringify({
      email: "browser-owner@example.test",
      password: "Owner-test-password-123!"
    })
  });
  assert.equal(login.status, 200);
  const { accessToken } = await login.json();

  const created = await fetch(`${app.baseUrl}/api/split-sheets`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${accessToken}`
    },
    body: JSON.stringify({
      songTitle: "Midnight Chrome Lease",
      date: "2026-03-22",
      rightsScope: "composition-and-master",
      allPartiesAgree: true,
      collectSignaturesByInvite: true,
      contributors: [
        {
          legalName: "Jalen Forge",
          role: "Producer",
          email: "jalen.producer@example.test",
          writerShare: 40,
          publisherShare: 40,
          masterShare: 40
        },
        {
          legalName: "Aria Lane",
          role: "Artist",
          email: "aria.artist@example.test",
          writerShare: 60,
          publisherShare: 60,
          masterShare: 60
        }
      ]
    })
  });
  const createdBody = await created.text();
  assert.equal(created.status, 201, createdBody);
  const sheetId = JSON.parse(createdBody).splitSheet.id;

  const tmpPdf = path.join(os.tmpdir(), `sss-license-${Date.now()}.pdf`);
  fs.writeFileSync(tmpPdf, MINIMAL_PDF);
  t.after(() => {
    try { fs.unlinkSync(tmpPdf); } catch {}
  });

  const launchOptions = { headless: true };
  if (process.env.PLAYWRIGHT_CHROME_CHANNEL) {
    launchOptions.channel = process.env.PLAYWRIGHT_CHROME_CHANNEL;
  }
  let browser;
  try {
    browser = await playwright.chromium.launch(launchOptions);
  } catch (error) {
    t.skip(`Playwright Chromium unavailable: ${error.message}`);
    return;
  }
  t.after(async () => browser.close());

  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 }
  });
  const page = await context.newPage();

  await page.goto(`${app.baseUrl}/login`);
  await page.fill('input[name="email"]', "browser-owner@example.test");
  await page.fill('input[name="password"]', "Owner-test-password-123!");
  await Promise.all([
    page.waitForURL(/\/account/),
    page.click('button[type="submit"]')
  ]);

  await page.goto(`${app.baseUrl}/split-sheet/${sheetId}/license`);
  await page.waitForSelector("#licenseAttachmentForm");
  await page.selectOption('select[name="documentType"]', "beat_license");
  await page.selectOption('select[name="exclusivity"]', "nonexclusive");
  await page.fill('input[name="producerCredit"]', "Prod. by Jalen Forge");
  await page.fill('input[name="producerFee"]', "$500 lease");
  await page.fill('input[name="publishingAllocation"]', "40");
  await page.fill('input[name="masterParticipation"]', "40");
  await page.fill('input[name="licenseExpiration"]', "2028-06-01");
  await page.fill('textarea[name="sampleRestrictions"]', "Cleared guitar loop only — no vocal samples");
  await page.fill('textarea[name="usageRestrictions"]', "Socials + streaming OK; paid ads need buyout");
  await page.setInputFiles("#licenseFileInput", tmpPdf);

  await Promise.all([
    page.waitForURL(new RegExp(`/split-sheet/${sheetId}/license\\?[^#]*notice=`)),
    page.click('button[type="submit"]')
  ]);

  const body = await page.textContent("body");
  assert.match(body, /License terms and file saved|Locked license record|saved/i);
  assert.match(body, /Jalen Forge|beat license|Advisory|Sample restrictions/i);

  const apiGet = await fetch(`${app.baseUrl}/api/split-sheets/${sheetId}/license`, {
    headers: { authorization: `Bearer ${accessToken}` }
  });
  assert.equal(apiGet.status, 200);
  const json = await apiGet.json();
  assert.equal(json.license.hasFile, true);
  assert.equal(json.license.producerCredit, "Prod. by Jalen Forge");
  assert.equal(json.license.publishingAllocation, 40);
});
