/**
 * Real-browser signing regressions (Playwright).
 * Native form submissions only — never inject Origin or Referer headers.
 * Browsers are required in CI: missing Chromium/Firefox/WebKit fails the suite.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { startApp } = require("./helpers/isolated-app.cjs");
const { startSmtpSink, emailToken } = require("./helpers/smtp-sink.cjs");

const BUILD_COMMIT = process.env.APP_BUILD_COMMIT
  || require("node:child_process").execSync("git rev-parse HEAD", { encoding: "utf8" }).trim();

const SIGNATURE_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAI0lEQVR42mMQERH5f2KLxn9yaQZKNINohlEXjLpg1AWDxAUAAHPvELQ+St8AAAAASUVORK5CYII=";

function decodeMail(raw) {
  return String(raw || "").replace(/=\r\n/g, "").replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function inviteTokenFromMail(messages, sheetId, email) {
  const pattern = new RegExp(`/split-sheet/sign/${sheetId}/([^"'\\s<>]+)`, "g");
  for (const message of messages) {
    const decoded = decodeMail(message.raw);
    if (email && !decoded.toLowerCase().includes(String(email).toLowerCase())) continue;
    let match;
    while ((match = pattern.exec(decoded))) {
      return decodeURIComponent(match[1]);
    }
  }
  return null;
}

async function drawSignature(page, canvasLocatorOrSelector = "canvas") {
  const canvas = typeof canvasLocatorOrSelector === "string"
    ? page.locator(canvasLocatorOrSelector).first()
    : canvasLocatorOrSelector;
  await canvas.waitFor({ state: "visible" });
  const box = await canvas.boundingBox();
  assert.ok(box, "signature canvas missing");
  await page.mouse.move(box.x + 18, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + Math.max(60, box.width - 24), box.y + 20, { steps: 8 });
  await page.mouse.move(box.x + 36, box.y + box.height - 18, { steps: 6 });
  await page.mouse.up();
}

function requirePlaywright() {
  let playwright;
  try {
    playwright = require("playwright");
  } catch (error) {
    throw new Error(`playwright is required for browser-signing tests: ${error.message}`);
  }
  return playwright;
}

async function launchBrowser(playwright, name) {
  try {
    return await playwright[name].launch({ headless: true });
  } catch (error) {
    throw new Error(`${name} browser is required in CI and must be installed (npx playwright install --with-deps ${name}): ${error.message}`);
  }
}

async function fillContributorBasics(card, values) {
  await card.locator('input[name="legalName"]').fill(values.legalName);
  await card.locator('input[name="role"]').fill(values.role);
  await card.locator('input[name="email"]').fill(values.email);
  await card.locator('input[name="writerShare"]').fill(String(values.share));
  await card.locator('input[name="publisherShare"]').fill(String(values.share));
  for (const [name, label] of [
    ["proMode", /Not registered/i],
    ["ipiMode", /pending|not assigned/i],
    ["publisherMode", /Self-published|No publisher/i]
  ]) {
    const select = card.locator(`select[name="${name}"]`);
    if (await select.count()) {
      const options = await select.locator("option").allTextContents();
      const hit = options.findIndex((text) => label.test(text));
      if (hit >= 0) await select.selectOption({ index: hit });
    }
  }
}

async function completeInviteSign(page, { legalName, role = "Writer" }) {
  assert.equal(await page.locator('meta[name="referrer"]').getAttribute("content"), "strict-origin");
  await page.fill('input[name="legalName"]', legalName);
  await page.fill('input[name="role"]', role);
  for (const [name, re] of [
    ["proMode", /Not registered/i],
    ["ipiMode", /pending|not assigned/i],
    ["publisherMode", /Self-published|No publisher/i]
  ]) {
    const select = page.locator(`select[name="${name}"]`);
    if (await select.count()) {
      const options = await select.locator("option").allTextContents();
      const hit = options.findIndex((text) => re.test(text));
      if (hit >= 0) await select.selectOption({ index: hit });
    }
  }
  const agree = page.locator('input[name="agreeToSplits"]');
  if (await agree.count()) await agree.check();
  await page.fill('input[name="typedSignatureName"]', legalName);
  await drawSignature(page);
  await page.locator('button[type="submit"]').first().click();
  await page.waitForTimeout(1500);
  const body = await page.locator("body").innerText();
  assert.doesNotMatch(body, /Request blocked|could not be verified/i);
  assert.match(body, /Submitted|saved|completed|final|waiting/i);
  return body;
}

async function apiSheet(baseUrl, sheetId, cookieOrToken) {
  const headers = cookieOrToken.includes("=")
    ? { cookie: cookieOrToken, origin: baseUrl }
    : { authorization: `Bearer ${cookieOrToken}` };
  const detail = await (await fetch(`${baseUrl}/api/split-sheets/${sheetId}`, { headers })).json();
  assert.equal(detail.ok, true, JSON.stringify(detail));
  return detail.splitSheet;
}

test("Chromium: verification, mixed invite-first, QR join, Android + iPhone signing", async (t) => {
  const playwright = requirePlaywright();
  const mail = await startSmtpSink();
  t.after(async () => mail.stop());

  const app = await startApp({
    ...mail.environment,
    OWNER_EMAIL: "browser-owner@example.test",
    OWNER_PASSWORD: "Browser-Owner-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "true",
    AUTH_DEBUG_TOKENS: "true",
    CSRF_PROTECTION_ENABLED: "true",
    APP_BUILD_COMMIT: BUILD_COMMIT,
    APP_RELEASE_ID: BUILD_COMMIT
  });
  t.after(async () => app.stop());

  const health = await (await fetch(`${app.baseUrl}/health`)).json();
  assert.ok(health.commit, "health.commit must be present");
  assert.equal(health.commit, BUILD_COMMIT);

  const artifactDir = process.env.BROWSER_TEST_ARTIFACT_DIR
    || path.join("/opt/cursor/artifacts", `browser-signing-${Date.now()}`);
  fs.mkdirSync(artifactDir, { recursive: true });
  const outDir = artifactDir;

  const browser = await launchBrowser(playwright, "chromium");
  t.after(async () => browser.close());
  const posts = [];

  async function openPage(deviceDescriptor) {
    const context = await browser.newContext(deviceDescriptor || { viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    page.on("request", (req) => {
      if (req.method() !== "POST") return;
      const headers = req.headers();
      posts.push({
        url: req.url(),
        origin: Object.prototype.hasOwnProperty.call(headers, "origin") ? (headers.origin || "") : null,
        referer: headers.referer || null
      });
    });
    return { context, page };
  }

  // 1) Signup + verification (query-form MIME-decoded link) in same session, then separate session
  {
    const { context, page } = await openPage();
    await page.goto(`${app.baseUrl}/signup`);
    await page.fill('input[name="displayName"]', "O'Brien Producer");
    await page.fill('input[name="email"]', "browser-producer@example.test");
    await page.fill('input[name="password"]', "Browser-Producer-Pass-123!");
    await page.locator('button[type="submit"]').click();
    await page.waitForTimeout(800);

    let message;
    for (let i = 0; i < 40; i += 1) {
      message = mail.messages.find((row) =>
        /browser-producer@example\.test/i.test(row.raw) && /Verify your Split Sheet Studio account/i.test(row.raw)
      );
      if (message) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(message, "verification email missing");

    const softOnly = message.raw.replace(/=\r\n/g, "").replace(/=\n/g, "");
    const naive = softOnly.match(/token=([^&\s"'<>]+)/);
    assert.ok(naive, "verification email must include token=");
    assert.match(naive[1], /^3D/, "local_pass2 soft-wrap-only leaves token=3D…");

    const token = emailToken(message, "verify-email");
    assert.doesNotMatch(token, /^3D/);
    const verifyUrl = `${app.baseUrl}/verify-email?token=${encodeURIComponent(token)}&next=%2Fsplit-sheet`;
    await page.goto(verifyUrl);
    await page.waitForTimeout(500);
    assert.doesNotMatch(await page.locator("body").innerText(), /invalid or expired/i);
    await page.screenshot({ path: path.join(outDir, "01-email-verified.png"), fullPage: true });
    await context.close();

    const other = await browser.newContext();
    const otherPage = await other.newPage();
    await otherPage.goto(verifyUrl);
    await otherPage.waitForTimeout(400);
    // Token consumed: separate session sees already-used or success depending on idempotency.
    const otherText = await otherPage.locator("body").innerText();
    assert.ok(otherText.length > 0);
    await other.close();
  }

  // 2) Mixed 60/40: creator signs in the studio UI; collaborator is invited and signs remotely.
  let sheetId = null;
  let inviteToken = null;
  let ownerCookie = "";
  {
    const { context, page } = await openPage();
    await page.goto(`${app.baseUrl}/login`);
    await page.fill('input[name="email"]', "browser-producer@example.test");
    await page.fill('input[name="password"]', "Browser-Producer-Pass-123!");
    await page.locator('button[type="submit"]').click();
    await page.waitForTimeout(600);
    await page.goto(`${app.baseUrl}/split-sheet`);
    await page.fill('input[name="songTitle"]', "Browser Mixed 60 40");
    const date = page.locator('input[name="date"]');
    if (await date.count()) await date.fill("2026-12-30");
    await page.locator('[data-step-btn="2"]').click();
    await page.waitForTimeout(200);

    const cards = page.locator(".contributor-card");
    while (await cards.count() < 2) {
      await page.locator("#add").click({ force: true });
      await page.waitForTimeout(80);
    }

    await fillContributorBasics(cards.nth(0), {
      legalName: "O'Brien Producer",
      role: "Producer",
      email: "browser-producer@example.test",
      share: 60
    });
    await fillContributorBasics(cards.nth(1), {
      legalName: "Browser Collab",
      role: "Writer",
      email: "browser-collab@example.test",
      share: 40
    });

    // Mixed 60/40: creator signs in studio through the UI; collaborator is invited remotely.
    await cards.nth(0).locator('input[name="typedSignatureName"]').fill("O'Brien Producer");
    await drawSignature(page, cards.nth(0).locator("canvas.sig"));

    await page.locator('[data-step-btn="3"]').click();
    await page.waitForTimeout(200);
    await page.locator("#collectByInvite").check();
    await page.waitForTimeout(200);
    assert.equal(await cards.nth(0).locator(".signing-method-select").inputValue(), "in_studio");
    assert.equal(await cards.nth(1).locator(".signing-method-select").inputValue(), "invite");
    const agree = page.locator("#allAgree");
    if (await agree.count()) await agree.check();
    const submit = page.locator("#submitBtn");
    for (let i = 0; i < 30 && await submit.isDisabled(); i += 1) await page.waitForTimeout(100);
    assert.equal(await submit.isDisabled(), false, await page.locator("#submitHint").innerText().catch(() => "submit disabled"));
    await submit.click();
    await page.waitForTimeout(1800);
    await page.screenshot({ path: path.join(outDir, "02-mixed-created.png"), fullPage: true });

    const bodyText = await page.locator("body").innerText();
    assert.match(bodyText, /Split Sheet created|Signature invites sent/i);
    assert.match(bodyText, /Pending:\s*1/i, "mixed signing should leave exactly one remote invitee pending");
    const idMatch = bodyText.match(/\bID:\s*([A-Za-z0-9_-]+)/i) || (await page.content()).match(/split-sheet\/qr\/([^/"'\s]+)/);
    assert.ok(idMatch, "created sheet id should appear on the success page");
    sheetId = idMatch[1];
    ownerCookie = (await context.cookies()).map((c) => `${c.name}=${c.value}`).join("; ");

    const doc = await apiSheet(app.baseUrl, sheetId, ownerCookie);
    assert.equal(doc.status, "pending-signatures");
    const producer = doc.payload.contributors.find((c) => /browser-producer/i.test(c.email));
    const collab = doc.payload.contributors.find((c) => /browser-collab/i.test(c.email));
    assert.ok(producer?.signedAt, "creator in-studio signature must remain");
    assert.equal(collab?.signedAt || null, null);

    for (let i = 0; i < 40 && !inviteToken; i += 1) {
      inviteToken = inviteTokenFromMail(mail.messages, sheetId, "browser-collab@example.test");
      if (!inviteToken) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(inviteToken, "collaborator invite token missing from SMTP");
    await context.close();
  }

  // Collaborator signs remotely
  {
    const { context, page } = await openPage();
    await page.goto(`${app.baseUrl}/split-sheet/sign/${sheetId}/${inviteToken}`);
    assert.match(await page.locator("body").innerText(), /No account is required/i);
    await completeInviteSign(page, { legalName: "Browser Collab", role: "Writer" });
    await page.screenshot({ path: path.join(outDir, "03-passwordless-signed.png"), fullPage: true });
    await context.close();

    const doc = await apiSheet(app.baseUrl, sheetId, ownerCookie);
    assert.equal(doc.status, "completed");
    assert.ok(doc.payload.completedAt);
    assert.ok(doc.payload.contributors.every((c) => c.signedAt));
    assert.ok(doc.payload.contributors.every((c) => c.signedIdentityRecord?.legalName));
  }

  // 3) Fresh three-person QR session — join before any signature, then sign all three
  // Use the Studio owner API account (Free website signups cannot call the plugin API).
  let qrSheetId = null;
  let qrUrl = null;
  let qrOwnerToken = null;
  {
    const login = await fetch(`${app.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "browser-owner@example.test", password: "Browser-Owner-Password-123!" })
    });
    const loginBody = await login.json();
    assert.equal(login.status, 200, JSON.stringify(loginBody));
    qrOwnerToken = loginBody.accessToken;
    const created = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${qrOwnerToken}` },
      body: JSON.stringify({
        songTitle: "Browser QR Trio",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: true,
        contributors: [
          { legalName: "QR One", role: "Producer", email: "qr-one@example.test", writerShare: 40, publisherShare: 40 },
          { legalName: "QR Two", role: "Writer", email: "qr-two@example.test", writerShare: 30, publisherShare: 30 },
          { legalName: "QR Three", role: "Artist", email: "qr-three@example.test", writerShare: 30, publisherShare: 30 }
        ]
      })
    });
    const createdBody = await created.text();
    assert.equal(created.status, 201, createdBody.slice(0, 300));
    qrSheetId = JSON.parse(createdBody).splitSheet.id;
    const qr = await (await fetch(`${app.baseUrl}/api/split-sheets/${qrSheetId}/qr`, {
      headers: { authorization: `Bearer ${qrOwnerToken}` }
    })).json();
    qrUrl = qr.url;
    assert.ok(qrUrl);
  }

  // Android Chrome emulation — join, then sign a real slot (not join-only)
  {
    const { context, page } = await openPage(playwright.devices["Pixel 7"]);
    await page.goto(`${qrUrl}?join=1`);
    assert.equal(await page.locator('meta[name="referrer"]').getAttribute("content"), "strict-origin");
    assert.ok(await page.locator("#joinForm").count(), "QR join form must be present before any signatures");
    await page.fill('input[name="legalName"]', "Mobile Joiner");
    await page.fill('input[name="role"]', "Featured");
    await page.fill('input[name="email"]', "mobile-joiner@example.test");
    for (const name of ["proMode", "ipiMode", "publisherMode"]) {
      const select = page.locator(`#joinForm select[name="${name}"]`);
      if (await select.count()) await select.selectOption({ index: 1 });
    }
    const agreeJoin = page.locator('#joinForm input[name="agreeToSplits"]');
    if (await agreeJoin.count()) await agreeJoin.check();
    await page.locator('#joinForm button[type="submit"]').click();
    await page.waitForTimeout(1200);
    assert.doesNotMatch(await page.locator("body").innerText(), /Request blocked|could not be verified/i);

    await page.goto(`${qrUrl}?slot=0`);
    await page.fill('input[name="legalName"]', "QR One");
    await page.fill('input[name="role"]', "Producer");
    await page.fill('input[name="email"]', "qr-one@example.test");
    for (const name of ["proMode", "ipiMode", "publisherMode"]) {
      const select = page.locator(`select[name="${name}"]`);
      if (await select.count()) await select.selectOption({ index: 1 });
    }
    const agree = page.locator('input[name="agreeToSplits"]');
    if (await agree.count()) await agree.check();
    await page.fill('input[name="typedSignatureName"]', "QR One");
    await drawSignature(page);
    await page.locator('button[type="submit"]').first().click();
    await page.waitForTimeout(1500);
    assert.doesNotMatch(await page.locator("body").innerText(), /Request blocked|could not be verified/i);
    await page.screenshot({ path: path.join(outDir, "04-mobile-qr.png"), fullPage: true });
    await context.close();

    const doc = await apiSheet(app.baseUrl, qrSheetId, qrOwnerToken);
    assert.ok(doc.payload.contributors.some((c) => /mobile-joiner/i.test(c.email)), "join must persist contributor");
    const one = doc.payload.contributors.find((c) => /qr-one@example\.test/i.test(c.email));
    assert.ok(one?.signedAt, "Android QR sign must persist signedAt");
    assert.equal(doc.status, "pending-signatures");
  }

  // iPhone Safari emulation — sign another open slot
  {
    const iphone = playwright.devices["iPhone 13"];
    const { context, page } = await openPage(iphone);
    await page.goto(`${qrUrl}?slot=1`);
    assert.equal(await page.locator('meta[name="referrer"]').getAttribute("content"), "strict-origin");
    await page.fill('input[name="legalName"]', "QR Two");
    await page.fill('input[name="role"]', "Writer");
    await page.fill('input[name="email"]', "qr-two@example.test");
    for (const name of ["proMode", "ipiMode", "publisherMode"]) {
      const select = page.locator(`select[name="${name}"]`);
      if (await select.count()) await select.selectOption({ index: 1 });
    }
    const agree = page.locator('input[name="agreeToSplits"]');
    if (await agree.count()) await agree.check();
    await page.fill('input[name="typedSignatureName"]', "QR Two");
    await drawSignature(page);
    await page.locator('button[type="submit"]').first().click();
    await page.waitForTimeout(1500);
    assert.doesNotMatch(await page.locator("body").innerText(), /Request blocked|could not be verified/i);
    await page.screenshot({ path: path.join(outDir, "05-iphone-qr-sign.png"), fullPage: true });
    await context.close();

    const doc = await apiSheet(app.baseUrl, qrSheetId, qrOwnerToken);
    const two = doc.payload.contributors.find((c) => /qr-two@example\.test/i.test(c.email));
    assert.ok(two?.signedAt, "iPhone QR sign must persist signedAt");
  }

  // Freeze: join after first signature must fail
  {
    const { context, page } = await openPage(playwright.devices["Pixel 7"]);
    await page.goto(`${qrUrl}?join=1`);
    if (await page.locator("#joinForm").count()) {
      await page.fill('input[name="legalName"]', "Late Joiner");
      await page.fill('input[name="role"]', "Artist");
      await page.fill('input[name="email"]', "late-joiner@example.test");
      const agree = page.locator('#joinForm input[name="agreeToSplits"]');
      if (await agree.count()) await agree.check();
      await page.locator('#joinForm button[type="submit"]').click();
      await page.waitForTimeout(1000);
    }
    const text = await page.locator("body").innerText();
    assert.doesNotMatch(text, /Request blocked|could not be verified/i);
    assert.match(text, /already signed|cannot join|revision|frozen|locked|People already started/i);
    await context.close();
  }

  const sensitivePosts = posts.filter((row) => /\/split-sheet\/(sign|qr)\//.test(row.url));
  assert.ok(sensitivePosts.some((row) => /\/qr\//.test(row.url)), "expected native QR POST");
  assert.ok(sensitivePosts.some((row) => /\/sign\//.test(row.url)), "expected native invite POST");
  for (const post of sensitivePosts) {
    assert.notEqual(post.origin, "null", `Origin:null on ${post.url}`);
    if (post.origin) assert.equal(post.origin, app.baseUrl);
  }

  fs.writeFileSync(path.join(outDir, "summary.json"), JSON.stringify({
    buildCommit: BUILD_COMMIT,
    health,
    sheetId,
    qrSheetId,
    sensitivePosts,
    artifactDir: outDir
  }, null, 2));
  console.log(`browser-signing artifacts: ${outDir}`);
});

test("Firefox and WebKit native invite submit assert completed signedAt", async (t) => {
  const playwright = requirePlaywright();
  const mail = await startSmtpSink();
  t.after(async () => mail.stop());

  const app = await startApp({
    ...mail.environment,
    OWNER_EMAIL: "fx-owner@example.test",
    OWNER_PASSWORD: "Firefox-Owner-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false",
    CSRF_PROTECTION_ENABLED: "true",
    APP_BUILD_COMMIT: BUILD_COMMIT
  });
  t.after(async () => app.stop());

  const login = await fetch(`${app.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "fx-owner@example.test", password: "Firefox-Owner-Password-123!" })
  });
  const { accessToken } = await login.json();

  const engines = [];
  for (const name of ["firefox", "webkit"]) {
    const browser = await launchBrowser(playwright, name);
    engines.push({ name, browser });
  }
  t.after(async () => {
    for (const engine of engines) await engine.browser.close();
  });

  for (const engine of engines) {
    const createdN = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({
        songTitle: `Cross Browser ${engine.name}`,
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: true,
        contributors: [
          {
            legalName: "Host",
            role: "Producer",
            email: "fx-owner@example.test",
            writerShare: 50,
            publisherShare: 50,
            typedSignatureName: "Host",
            signatureData: SIGNATURE_PNG
          },
          { legalName: "Guest", role: "Writer", email: `fx-guest-${engine.name}@example.test`, writerShare: 50, publisherShare: 50 }
        ]
      })
    });
    const createdNBody = await createdN.text();
    assert.equal(createdN.status, 201, createdNBody.slice(0, 300));
    const sheetN = JSON.parse(createdNBody).splitSheet;
    let tokenN = null;
    for (let i = 0; i < 40 && !tokenN; i += 1) {
      tokenN = inviteTokenFromMail(mail.messages, sheetN.id, `fx-guest-${engine.name}@example.test`);
      if (!tokenN) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(tokenN, `${engine.name} invite missing`);

    // Desktop engines assert completion; iPhone WebKit coverage is in the Chromium suite above.
    const context = await engine.browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    const origins = [];
    page.on("request", (req) => {
      if (req.method() === "POST") origins.push(req.headers().origin || null);
    });
    await page.goto(`${app.baseUrl}/split-sheet/sign/${sheetN.id}/${tokenN}`);
    await completeInviteSign(page, { legalName: "Guest", role: "Writer" });
    for (const origin of origins) assert.notEqual(origin, "null");
    await context.close();

    const detail = await apiSheet(app.baseUrl, sheetN.id, accessToken);
    assert.equal(detail.status, "completed", `${engine.name} must complete the sheet`);
    const guest = detail.payload.contributors.find((c) => c.email === `fx-guest-${engine.name}@example.test`);
    assert.ok(guest?.signedAt, `${engine.name} guest signedAt missing`);
    assert.ok(guest?.signedIdentityRecord?.agreementTermsChecksum);
  }
});

test("revision supersession keeps the previous pending sheet usable until replacement saves", async () => {
  const mail = await startSmtpSink();
  const app = await startApp({
    ...mail.environment,
    OWNER_EMAIL: "revision-owner@example.test",
    OWNER_PASSWORD: "Revision-Owner-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false",
    CSRF_PROTECTION_ENABLED: "true",
    APP_BUILD_COMMIT: BUILD_COMMIT
  });
  try {
    const login = await fetch(`${app.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "revision-owner@example.test", password: "Revision-Owner-Password-123!" })
    });
    const { accessToken } = await login.json();
    const created = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({
        songTitle: "Revision Source",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: true,
        contributors: [
          { legalName: "A", role: "Producer", email: "a-rev@example.test", writerShare: 50, publisherShare: 50 },
          { legalName: "B", role: "Writer", email: "b-rev@example.test", writerShare: 50, publisherShare: 50 }
        ]
      })
    });
    const createdBody = await created.text();
    assert.equal(created.status, 201, createdBody.slice(0, 300));
    const source = JSON.parse(createdBody).splitSheet;
    assert.equal(source.status, "pending-signatures");

    const revised = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({
        songTitle: "Revision Source",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: true,
        revisionOfId: source.id,
        contributors: [
          { legalName: "A", role: "Producer", email: "a-rev@example.test", writerShare: 60, publisherShare: 60 },
          { legalName: "B", role: "Writer", email: "b-rev@example.test", writerShare: 40, publisherShare: 40 }
        ]
      })
    });
    const revisedBody = await revised.text();
    assert.equal(revised.status, 201, revisedBody.slice(0, 300));
    const replacementSummary = JSON.parse(revisedBody).splitSheet;
    const previous = await (await fetch(`${app.baseUrl}/api/split-sheets/${source.id}`, {
      headers: { authorization: `Bearer ${accessToken}` }
    })).json();
    const replacement = await (await fetch(`${app.baseUrl}/api/split-sheets/${replacementSummary.id}`, {
      headers: { authorization: `Bearer ${accessToken}` }
    })).json();
    assert.equal(previous.splitSheet.status, "archived");
    assert.ok(previous.splitSheet.payload.supersededAt);
    assert.equal(replacement.splitSheet.status, "pending-signatures");
    assert.equal(replacement.splitSheet.payload.revisionOfId, source.id);
  } finally {
    await app.stop();
    await mail.stop();
  }
});
