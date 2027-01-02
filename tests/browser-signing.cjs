/**
 * Real-browser signing regressions (Playwright).
 * Native form submissions only — never inject Origin or Referer headers.
 * Browsers are required in CI: missing Chromium/Firefox/WebKit fails the suite.
 *
 * Playwright Docker repro (Debian hosts that cannot launch WebKit locally):
 * docker run --rm -it -v "$PWD:/work" -w /work mcr.microsoft.com/playwright:v1.49.1-jammy bash -lc 'npm ci && npx playwright install webkit && APP_BUILD_COMMIT=$(git rev-parse HEAD) npm run test:browser'
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { startApp } = require("./helpers/isolated-app.cjs");
const { startSmtpSink, emailToken } = require("./helpers/smtp-sink.cjs");
const { extractPdfPlainText } = require("./helpers/pdf-text.cjs");

const BUILD_COMMIT = process.env.APP_BUILD_COMMIT
  || require("node:child_process").execSync("git rev-parse HEAD", { encoding: "utf8" }).trim();

const PDF_SECRET = "release-test-pdf-link-secret-never-production";

const SIGNATURE_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAI0lEQVR42mMQERH5f2KLxn9yaQZKNINohlEXjLpg1AWDxAUAAHPvELQ+St8AAAAASUVORK5CYII=";

function browserArtifactDir(label = "browser-signing") {
  const root = String(process.env.BROWSER_TEST_ARTIFACT_DIR || "").trim()
    || path.join(os.tmpdir(), "split-sheet-browser-signing");
  const dir = path.join(root, label);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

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

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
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

function storedFinalPdfPath(appDirectory, sheetId) {
  return path.join(appDirectory, "pdfs", `split-sheet-${sheetId}-final.pdf`);
}

function assertPdfChecksumMatchesRecord(pdfBuffer, recordedChecksum) {
  assert.ok(recordedChecksum && /^[a-f0-9]{64}$/i.test(recordedChecksum), "recorded auditChecksum required");
  const text = extractPdfPlainText(pdfBuffer);
  assert.match(text, /Record checksum/i);
  assert.ok(
    text.toLowerCase().includes(String(recordedChecksum).toLowerCase()),
    "delivered PDF must print the stored auditChecksum"
  );
}

function pdfBytesFromMimeMessage(raw) {
  const decoded = decodeMail(raw);
  const inline = decoded.match(/Content-Type:\s*application\/pdf[\s\S]*?\r?\n\r?\n([A-Za-z0-9+/=\r\n]+)/i);
  if (inline) {
    const stripped = inline[1].replace(/\s/g, "");
    if (stripped.startsWith("JVBERi")) {
      const buf = Buffer.from(stripped, "base64");
      if (buf.slice(0, 5).toString() === "%PDF-") return buf;
    }
  }
  const embedded = decoded.match(/(JVBERi0[a-zA-Z0-9+/=\r\n]+)/);
  if (embedded) {
    const buf = Buffer.from(embedded[1].replace(/\s/g, ""), "base64");
    if (buf.slice(0, 5).toString() === "%PDF-") return buf;
  }
  return null;
}

function pdfDownloadPathFromMail(messages, opts = {}) {
  const { sheetId, email, subjectIncludes } = opts;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    const decoded = decodeMail(message.raw).replace(/&amp;/g, "&");
    if (email) {
      const hitRecipient = message.recipients?.some((row) => row.toLowerCase() === email.toLowerCase());
      if (!hitRecipient && !decoded.toLowerCase().includes(email.toLowerCase())) continue;
    }
    if (subjectIncludes && !decoded.includes(subjectIncludes)) continue;
    if (sheetId && !decoded.includes(sheetId)) continue;
    const href = decoded.match(/href="([^"]*\/split-sheet\/pdf\/[^"]+)"/i)?.[1]
      || decoded.match(/(\/split-sheet\/pdf\/[A-Za-z0-9_-]+\?token=[^"\s<>]+)/)?.[1];
    if (href) return href.replace(/&amp;/g, "&");
    const absolute = decoded.match(/(https?:\/\/[^\s"<>]+\/split-sheet\/pdf\/[^\s"<>]+)/i)?.[1];
    if (absolute) return absolute.replace(/&amp;/g, "&");
  }
  return null;
}

async function waitFor(condition, { timeoutMs = 8000, intervalMs = 100, label = "condition" } = {}) {
  for (let elapsed = 0; elapsed < timeoutMs; elapsed += intervalMs) {
    const value = await condition();
    if (value) return value;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function apiLogin(baseUrl, email, password) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password })
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body.accessToken;
}

async function signInviteApi(baseUrl, sheetId, token, { legalName, role, email }) {
  const pageRes = await fetch(`${baseUrl}/split-sheet/sign/${sheetId}/${token}`);
  const html = await pageRes.text();
  const checksum = html.match(/name=["']agreementTermsChecksum["'][^>]*value=["']([^"']+)/)?.[1]
    || html.match(/value=["']([^"']+)["'][^>]*name=["']agreementTermsChecksum["']/)?.[1];
  assert.ok(checksum, "signing page checksum missing");
  const submit = await fetch(`${baseUrl}/split-sheet/sign/${sheetId}/${token}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: baseUrl },
    body: new URLSearchParams({
      legalName,
      role,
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
  assert.equal(submit.status, 200, (await submit.text()).slice(0, 300));
}

async function downloadPdfBytesInBrowser(page, absoluteUrl) {
  // Prefer the browser request context so attachment downloads don't abort navigation.
  const response = await page.request.get(absoluteUrl);
  assert.equal(response.status(), 200, `PDF download HTTP ${response.status()}`);
  const bytes = Buffer.from(await response.body());
  assert.match(bytes.toString("utf8", 0, 5), /^%PDF/, "expected PDF bytes");
  return bytes;
}

async function drawSignature(page, canvasLocatorOrSelector = "canvas") {
  const canvas = typeof canvasLocatorOrSelector === "string"
    ? page.locator(canvasLocatorOrSelector).first()
    : canvasLocatorOrSelector;
  await canvas.waitFor({ state: "visible" });
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  assert.ok(box, "signature canvas missing");
  // SignaturePad throttles pointer moves to 16ms. Playwright can deliver a
  // stepped drag inside one throttle window; WebKit then keeps only the first
  // dot. Space the moves so the pad records a real stroke.
  const points = [
    { x: box.x + 18, y: box.y + box.height / 2 },
    { x: box.x + Math.max(48, box.width * 0.35), y: box.y + 28 },
    { x: box.x + Math.max(72, box.width * 0.62), y: box.y + box.height - 32 },
    { x: box.x + Math.min(box.width - 24, Math.max(96, box.width * 0.8)), y: box.y + 36 }
  ];
  await page.mouse.move(points[0].x, points[0].y);
  await page.mouse.down();
  for (const point of points.slice(1)) {
    await page.mouse.move(point.x, point.y, { steps: 3 });
    await page.waitForTimeout(24);
  }
  await page.mouse.up();
  await page.waitForTimeout(40);
}

async function canvasInkCount(page, canvasLocatorOrSelector = "canvas") {
  const canvas = typeof canvasLocatorOrSelector === "string"
    ? page.locator(canvasLocatorOrSelector).first()
    : canvasLocatorOrSelector;
  return canvas.evaluate((el) => {
    const ctx = el.getContext("2d");
    const data = ctx.getImageData(0, 0, el.width, el.height).data;
    let painted = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 20 && data[i] < 80 && data[i + 1] < 80 && data[i + 2] < 80) painted += 1;
    }
    return painted;
  });
}

async function assertDrawnSignature(page, canvasLocatorOrSelector = "#sig") {
  const painted = await canvasInkCount(page, canvasLocatorOrSelector);
  assert.ok(painted > 20, `signature pad must record drawn ink, painted pixels=${painted}`);
  const field = page.locator("#signatureData");
  if (await field.count()) {
    const value = await field.inputValue();
    assert.match(value, /^data:image\//, "signatureData must be filled from the pad before submit");
  }
}

async function drawSignatureWithChromiumTouch(page, canvasLocatorOrSelector = "canvas") {
  const canvas = typeof canvasLocatorOrSelector === "string"
    ? page.locator(canvasLocatorOrSelector).first()
    : canvasLocatorOrSelector;
  await canvas.waitFor({ state: "visible" });
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  assert.ok(box, "signature canvas missing");
  const client = await page.context().newCDPSession(page);
  const points = [
    { x: box.x + 18, y: box.y + box.height / 2 },
    { x: box.x + Math.max(60, box.width - 24), y: box.y + 20 },
    { x: box.x + 36, y: box.y + box.height - 18 }
  ];
  try {
    await client.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: points[0].x, y: points[0].y, id: 1 }]
    });
    for (const point of points.slice(1)) {
      await page.waitForTimeout(24);
      await client.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: point.x, y: point.y, id: 1 }]
      });
    }
    await page.waitForTimeout(24);
    await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await client.detach().catch(() => {});
  }
}

async function drawSignaturePreferTouch(page, canvasLocatorOrSelector = "canvas") {
  const browserName = page.context().browser()?.browserType()?.name() || "";
  if (browserName === "chromium") {
    await drawSignatureWithChromiumTouch(page, canvasLocatorOrSelector);
  } else {
    // Playwright WebKit/Firefox have no touch-drag API. Pointer strokes are used
    // and the pad must still record ink; this is not labelled as touch drawing.
    await drawSignature(page, canvasLocatorOrSelector);
  }
  await assertDrawnSignature(page, canvasLocatorOrSelector);
}

async function fillInviteSignForm(page, { legalName, role = "Writer" }, { preferTouch = false } = {}) {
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
  if (preferTouch) await drawSignaturePreferTouch(page);
  else {
    await drawSignature(page);
    await assertDrawnSignature(page);
  }
}

async function fillQrSignForm(page, { legalName, role, email }, { preferTouch = false } = {}) {
  assert.equal(await page.locator('meta[name="referrer"]').getAttribute("content"), "strict-origin");
  await page.fill('input[name="legalName"]', legalName);
  await page.fill('input[name="role"]', role);
  await page.fill('input[name="email"]', email);
  for (const name of ["proMode", "ipiMode", "publisherMode"]) {
    const select = page.locator(`select[name="${name}"]`);
    if (await select.count()) await select.selectOption({ index: 1 });
  }
  const agree = page.locator('input[name="agreeToSplits"]');
  if (await agree.count()) await agree.check();
  await page.fill('input[name="typedSignatureName"]', legalName);
  if (preferTouch) await drawSignaturePreferTouch(page);
  else {
    await drawSignature(page);
    await assertDrawnSignature(page);
  }
}

async function completeQrSlotSign(page, values, options) {
  await fillQrSignForm(page, values, options);
  await page.locator('button[type="submit"]').first().click();
  await page.waitForTimeout(1500);
  const body = await page.locator("body").innerText();
  assert.doesNotMatch(body, /Request blocked|could not be verified/i);
  return body;
}

/** Sign a QR slot using already pre-filled PRO/IPI/publisher from check-in. */
async function completeQrSlotSignPreservingChoices(page, { legalName, email }) {
  assert.equal(await page.locator('meta[name="referrer"]').getAttribute("content"), "strict-origin");
  assert.equal(await page.inputValue("#qr-signer-proMode"), "ASCAP");
  assert.equal(await page.inputValue("#qr-signer-ipiMode"), "Entered");
  assert.ok(await page.inputValue("#qr-signer-ipi"));
  assert.equal(await page.inputValue("#qr-signer-publisherMode"), "Self-published");
  await page.fill('input[name="email"]', email);
  const agree = page.locator('input[name="agreeToSplits"]');
  if (await agree.count()) await agree.check();
  await page.fill('input[name="typedSignatureName"]', legalName);
  await drawSignature(page);
  await assertDrawnSignature(page);
  await page.locator('button[type="submit"]').first().click();
  await page.waitForTimeout(1500);
  const body = await page.locator("body").innerText();
  assert.doesNotMatch(body, /Request blocked|could not be verified|Enter your IPI|publisher name/i);
  return body;
}

async function joinQrContributor(page, { legalName, role, email }) {
  await page.fill('input[name="legalName"]', legalName);
  await page.fill('input[name="role"]', role);
  await page.fill('input[name="email"]', email);
  for (const name of ["proMode", "ipiMode", "publisherMode"]) {
    const select = page.locator(`#joinForm select[name="${name}"]`);
    if (await select.count()) await select.selectOption({ index: 1 });
  }
  const agreeJoin = page.locator('#joinForm input[name="agreeToSplits"]');
  if (await agreeJoin.count()) await agreeJoin.check();
  await page.locator('#joinForm button[type="submit"]').click();
  await page.waitForTimeout(1200);
  const body = await page.locator("body").innerText();
  assert.doesNotMatch(body, /Request blocked|could not be verified/i);
  return body;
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

async function completeInviteSign(page, { legalName, role = "Writer" }, formOptions) {
  await fillInviteSignForm(page, { legalName, role }, formOptions);
  await assertDrawnSignature(page);
  await page.locator("#signButton, button[type='submit']").first().scrollIntoViewIfNeeded();
  await Promise.all([
    page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => null),
    page.locator("#signButton").click({ noWaitAfter: false })
  ]);
  await page.waitForTimeout(1000);
  const body = await page.locator("body").innerText();
  assert.doesNotMatch(body, /Request blocked|could not be verified/i);
  assert.match(body, /Submitted|signature is saved|completed|final packet|already submitted/i);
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

  const outDir = browserArtifactDir("chromium-mixed");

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
    await assertDrawnSignature(page, cards.nth(0).locator("canvas.sig"));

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
    await drawSignaturePreferTouch(page);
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
    await drawSignaturePreferTouch(page);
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
    for (const origin of origins) assert.notEqual(origin, "null", `${engine.name} Origin:null`);
    await context.close();

    const detail = await apiSheet(app.baseUrl, sheetN.id, accessToken);
    assert.equal(detail.status, "completed", `${engine.name} must complete the sheet`);
    const guest = detail.payload.contributors.find((c) => c.email === `fx-guest-${engine.name}@example.test`);
    assert.ok(guest?.signedAt, `${engine.name} guest signedAt missing`);
    assert.ok(guest?.signedIdentityRecord?.agreementTermsChecksum);
  }
});

test("Chromium: expired final PDF recovery E2E (native refresh-link form)", async (t) => {
  const playwright = requirePlaywright();
  const mail = await startSmtpSink();
  t.after(async () => mail.stop());

  const app = await startApp({
    ...mail.environment,
    OWNER_EMAIL: "pdf-recovery-owner@example.test",
    OWNER_PASSWORD: "Pdf-Recovery-Owner-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false",
    CSRF_PROTECTION_ENABLED: "true",
    PDF_LINK_SECRET: PDF_SECRET,
    APP_BUILD_COMMIT: BUILD_COMMIT
  });
  t.after(async () => app.stop());

  const outDir = browserArtifactDir("round4");

  const ownerToken = await apiLogin(app.baseUrl, "pdf-recovery-owner@example.test", "Pdf-Recovery-Owner-123!");
  const created = await fetch(`${app.baseUrl}/api/split-sheets`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      songTitle: "Browser PDF Recovery",
      date: "2026-12-30",
      allPartiesAgree: true,
      collectSignaturesByInvite: true,
      contributors: [
        {
          legalName: "Recovery Host",
          role: "Producer",
          email: "pdf-recovery-owner@example.test",
          writerShare: 50,
          publisherShare: 50,
          typedSignatureName: "Recovery Host",
          signatureData: SIGNATURE_PNG
        },
        { legalName: "Recovery Guest", role: "Writer", email: "recovery-guest@example.test", writerShare: 50, publisherShare: 50 }
      ]
    })
  });
  const createdBody = await created.text();
  assert.equal(created.status, 201, createdBody.slice(0, 300));
  const sheet = JSON.parse(createdBody).splitSheet;

  const guestToken = await waitFor(
    () => inviteTokenFromMail(mail.messages, sheet.id, "recovery-guest@example.test"),
    { label: "guest invite" }
  );
  await signInviteApi(app.baseUrl, sheet.id, guestToken, {
    legalName: "Recovery Guest",
    role: "Writer",
    email: "recovery-guest@example.test"
  });

  const detail = await apiSheet(app.baseUrl, sheet.id, ownerToken);
  assert.equal(detail.status, "completed");
  const auditChecksum = detail.payload.auditChecksum;
  const epoch = String(detail.payload.pdfLinkEpoch || "1");
  const expiredToken = mintExpiredV2Token(sheet.id, epoch);
  const expiredUrl = `${app.baseUrl}/split-sheet/pdf/${sheet.id}?token=${encodeURIComponent(expiredToken)}`;
  assert.equal((await fetch(expiredUrl)).status, 403);

  const browser = await launchBrowser(playwright, "chromium");
  t.after(async () => browser.close());
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();

  await page.goto(expiredUrl);
  await page.screenshot({ path: path.join(outDir, "recovery-01-expired-pdf.png"), fullPage: true });
  assert.match(await page.locator("body").innerText(), /Email me a fresh link|fresh link/i);
  assert.ok(await page.locator('form[action*="/refresh-link"]').count());

  const mailBefore = mail.messages.length;
  await page.fill('input[name="email"]', "recovery-guest@example.test");
  await page.locator('form[action*="/refresh-link"] button[type="submit"]').click();
  await page.waitForTimeout(800);
  await page.screenshot({ path: path.join(outDir, "recovery-02-generic-success.png"), fullPage: true });
  const relatedRecoveryText = await page.locator("body").innerText();
  assert.match(relatedRecoveryText, /Check your email|If that address is on this split sheet/i);

  const freshMessage = await waitFor(() => {
    return mail.messages.slice(mailBefore).find((row) => {
      const decoded = decodeMail(row.raw);
      return /Fresh download link/i.test(decoded) && decoded.includes(sheet.id);
    });
  }, { label: "fresh PDF link email" });
  assert.ok(freshMessage, "SMTP sink must receive replacement fresh-link email");

  const unrelatedPage = await context.newPage();
  const mailBeforeUnrelated = mail.messages.length;
  await unrelatedPage.goto(expiredUrl);
  await unrelatedPage.fill('input[name="email"]', "not-on-sheet@example.test");
  await unrelatedPage.locator('form[action*="/refresh-link"] button[type="submit"]').click();
  await unrelatedPage.waitForTimeout(800);
  await unrelatedPage.screenshot({ path: path.join(outDir, "recovery-03-unrelated-email.png"), fullPage: true });
  const unrelatedRecoveryText = await unrelatedPage.locator("body").innerText();
  assert.equal(unrelatedRecoveryText, relatedRecoveryText, "related and unrelated recovery responses must match");
  assert.equal(mail.messages.length, mailBeforeUnrelated, "unrelated email must not receive recovery mail");
  await unrelatedPage.close();

  const freshDecoded = decodeMail(freshMessage.raw).replace(/&amp;/g, "&");
  const freshPath = freshDecoded.match(/href="([^"]*\/split-sheet\/pdf\/[^"]+)"/i)?.[1]
    || freshDecoded.match(/(https?:\/\/[^\s"<>]+\/split-sheet\/pdf\/[^\s"<>]+)/i)?.[1]
    || freshDecoded.match(/(\/split-sheet\/pdf\/[A-Za-z0-9_-]+\?token=[^"\s<>]+)/)?.[1]
    || pdfDownloadPathFromMail(mail.messages, {
      sheetId: sheet.id,
      subjectIncludes: "Fresh download link"
    });
  assert.ok(freshPath, "replacement email must include a PDF download link");
  const freshUrl = freshPath.startsWith("http") ? freshPath : `${app.baseUrl}${freshPath}`;
  const downloaded = await downloadPdfBytesInBrowser(page, freshUrl);
  await page.screenshot({ path: path.join(outDir, "recovery-04-replacement-pdf.png"), fullPage: true });

  const onDisk = fs.readFileSync(storedFinalPdfPath(app.directory, sheet.id));
  assert.equal(sha256Hex(downloaded), sha256Hex(onDisk), "replacement PDF bytes must match stored final file");
  assertPdfChecksumMatchesRecord(downloaded, auditChecksum);

  assert.equal((await fetch(expiredUrl)).status, 403, "original expired link stays forbidden");

  async function recoveryResponseBody(email) {
    const pageResponse = await fetch(expiredUrl);
    const html = await pageResponse.text();
    const csrf = html.match(/name=["']_csrf["'][^>]*value=["']([^"']+)/)?.[1]
      || html.match(/value=["']([^"']+)["'][^>]*name=["']_csrf["']/)?.[1]
      || "";
    const cookie = (pageResponse.headers.getSetCookie?.() || []).map((row) => row.split(";")[0]).join("; ");
    const posted = await fetch(`${app.baseUrl}/split-sheet/pdf/${sheet.id}/refresh-link`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: app.baseUrl,
        ...(cookie ? { cookie } : {})
      },
      body: new URLSearchParams({ email, ...(csrf ? { _csrf: csrf } : {}) }).toString()
    });
    assert.equal(posted.status, 200);
    return (await posted.text()).replace(/nonce="[^"]+"/g, 'nonce=""');
  }
  const relatedBody = await recoveryResponseBody("recovery-guest@example.test");
  const unrelatedBody = await recoveryResponseBody("not-on-sheet@example.test");
  assert.equal(unrelatedBody, relatedBody, "related and unrelated recovery response bodies must match");
  await context.close();
});

test("Chromium: stale invite page rejected after QR join redistributes shares", async (t) => {
  const playwright = requirePlaywright();
  const mail = await startSmtpSink();
  t.after(async () => mail.stop());

  const app = await startApp({
    ...mail.environment,
    OWNER_EMAIL: "stale-page-owner@example.test",
    OWNER_PASSWORD: "Stale-Page-Owner-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false",
    CSRF_PROTECTION_ENABLED: "true",
    APP_BUILD_COMMIT: BUILD_COMMIT
  });
  t.after(async () => app.stop());

  const outDir = browserArtifactDir("round4");

  const ownerToken = await apiLogin(app.baseUrl, "stale-page-owner@example.test", "Stale-Page-Owner-123!");
  const created = await fetch(`${app.baseUrl}/api/split-sheets`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      songTitle: "Stale Invite After QR Join",
      date: "2026-12-30",
      allPartiesAgree: true,
      collectSignaturesByInvite: true,
      contributors: [
        { legalName: "Stale A", role: "Producer", email: "stale-a@example.test", writerShare: 50, publisherShare: 50 },
        { legalName: "Stale B", role: "Writer", email: "stale-b@example.test", writerShare: 50, publisherShare: 50 }
      ]
    })
  });
  const createdBody = await created.text();
  assert.equal(created.status, 201, createdBody.slice(0, 300));
  const sheet = JSON.parse(createdBody).splitSheet;
  const inviteA = await waitFor(
    () => inviteTokenFromMail(mail.messages, sheet.id, "stale-a@example.test"),
    { label: "stale-a invite" }
  );
  const qr = await (await fetch(`${app.baseUrl}/api/split-sheets/${sheet.id}/qr`, {
    headers: { authorization: `Bearer ${ownerToken}` }
  })).json();
  assert.ok(qr.url);

  const browser = await launchBrowser(playwright, "chromium");
  t.after(async () => browser.close());

  const inviteContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const invitePage = await inviteContext.newPage();
  await invitePage.goto(`${app.baseUrl}/split-sheet/sign/${sheet.id}/${inviteA}`);
  await fillInviteSignForm(invitePage, { legalName: "Stale A", role: "Producer" });
  await invitePage.screenshot({ path: path.join(outDir, "stale-01-invite-opened.png"), fullPage: true });

  const joinContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const joinPage = await joinContext.newPage();
  await joinPage.goto(`${qr.url}?join=1`);
  await joinQrContributor(joinPage, {
    legalName: "Stale Third",
    role: "Artist",
    email: "stale-third@example.test"
  });
  await joinPage.screenshot({ path: path.join(outDir, "stale-02-qr-join-third.png"), fullPage: true });
  await joinContext.close();

  await invitePage.locator('button[type="submit"]').first().click();
  await invitePage.waitForTimeout(1200);
  const staleBody = await invitePage.locator("body").innerText();
  await invitePage.screenshot({ path: path.join(outDir, "stale-03-stale-submit-rejected.png"), fullPage: true });
  assert.match(staleBody, /ownership terms changed|Reload and review|Split sheet locked/i);

  // Explicit navigation picks up the current checksum after redistribution.
  await invitePage.goto(`${app.baseUrl}/split-sheet/sign/${sheet.id}/${inviteA}`);
  await completeInviteSign(invitePage, { legalName: "Stale A", role: "Producer" });
  await invitePage.screenshot({ path: path.join(outDir, "stale-04-reload-sign-success.png"), fullPage: true });
  await inviteContext.close();

  const afterA = await apiSheet(app.baseUrl, sheet.id, ownerToken);
  assert.ok(afterA.payload.contributors.find((c) => /stale-a@/i.test(c.email))?.signedAt);
});

test("Chromium: full three-person QR session completes in browser; completion PDF SHA consistency", async (t) => {
  const playwright = requirePlaywright();
  const mail = await startSmtpSink();
  t.after(async () => mail.stop());

  const app = await startApp({
    ...mail.environment,
    OWNER_EMAIL: "trio-qr-owner@example.test",
    OWNER_PASSWORD: "Trio-Qr-Owner-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false",
    CSRF_PROTECTION_ENABLED: "true",
    APP_BUILD_COMMIT: BUILD_COMMIT
  });
  t.after(async () => app.stop());

  const outDir = browserArtifactDir("round4");

  const ownerToken = await apiLogin(app.baseUrl, "trio-qr-owner@example.test", "Trio-Qr-Owner-123!");
  const created = await fetch(`${app.baseUrl}/api/split-sheets`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      songTitle: "Browser QR Trio Complete",
      date: "2026-12-30",
      allPartiesAgree: true,
      collectSignaturesByInvite: true,
      contributors: [
        { legalName: "Trio One", role: "Producer", email: "trio-one@example.test", writerShare: 50, publisherShare: 50 },
        { legalName: "Trio Two", role: "Writer", email: "trio-two@example.test", writerShare: 50, publisherShare: 50 }
      ]
    })
  });
  const createdBody = await created.text();
  assert.equal(created.status, 201, createdBody.slice(0, 300));
  const sheet = JSON.parse(createdBody).splitSheet;
  const qr = await (await fetch(`${app.baseUrl}/api/split-sheets/${sheet.id}/qr`, {
    headers: { authorization: `Bearer ${ownerToken}` }
  })).json();
  assert.ok(qr.url);

  const browser = await launchBrowser(playwright, "chromium");
  t.after(async () => browser.close());

  async function withPage(run) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    try {
      return await run(page);
    } finally {
      await context.close();
    }
  }

  await withPage(async (page) => {
    await page.goto(`${qr.url}?join=1`);
    await joinQrContributor(page, {
      legalName: "Trio Three",
      role: "Artist",
      email: "trio-three@example.test"
    });
    await page.screenshot({ path: path.join(outDir, "trio-01-join-third.png"), fullPage: true });
  });

  const slots = [
    { slot: 0, legalName: "Trio One", role: "Producer", email: "trio-one@example.test", shot: "trio-02-sign-one.png" },
    { slot: 1, legalName: "Trio Two", role: "Writer", email: "trio-two@example.test", shot: "trio-03-sign-two.png" },
    { slot: 2, legalName: "Trio Three", role: "Artist", email: "trio-three@example.test", shot: "trio-04-sign-three.png" }
  ];

  for (const row of slots) {
    await withPage(async (page) => {
      await page.goto(`${qr.url}?slot=${row.slot}`);
      const body = await completeQrSlotSign(page, row);
      assert.match(body, /Submitted|saved|completed|final|waiting/i);
      await page.screenshot({ path: path.join(outDir, row.shot), fullPage: true });
    });
  }

  const completed = await apiSheet(app.baseUrl, sheet.id, ownerToken);
  assert.equal(completed.status, "completed");
  assert.ok(completed.payload.auditChecksum);

  await waitFor(() => mail.messages.find((row) => {
    const decoded = decodeMail(row.raw);
    return /Content-Type:\s*application\/pdf/i.test(decoded)
      && /Completed Split Sheet|Split Sheet Complete/i.test(decoded)
      && decoded.includes(sheet.id);
  }), { label: "completion email with PDF" });

  const contributorEmails = ["trio-one@example.test", "trio-two@example.test", "trio-three@example.test"];
  const diskBytes = fs.readFileSync(storedFinalPdfPath(app.directory, sheet.id));
  const diskSha = sha256Hex(diskBytes);
  const recipientHashes = [];
  for (const email of contributorEmails) {
    const completionMail = mail.messages.find((row) => {
      const decoded = decodeMail(row.raw);
      const delivered = row.recipients?.some((recipient) => recipient.toLowerCase() === email.toLowerCase());
      return delivered
        && /Content-Type:\s*application\/pdf/i.test(decoded)
        && /Completed Split Sheet|Split Sheet Complete/i.test(decoded)
        && decoded.includes(sheet.id);
    });
    assert.ok(completionMail, `completion email must be delivered to ${email}`);
    const attachmentBytes = pdfBytesFromMimeMessage(completionMail.raw);
    assert.ok(attachmentBytes, `completion email for ${email} must attach PDF bytes`);
    const attachmentSha = sha256Hex(attachmentBytes);
    assert.equal(attachmentSha, diskSha, `completion attachment for ${email} must match stored final PDF`);
    const downloadRel = pdfDownloadPathFromMail([completionMail], { sheetId: sheet.id, email });
    assert.ok(downloadRel, `completion email for ${email} must include that recipient's PDF link`);
    const downloadUrl = downloadRel.startsWith("http") ? downloadRel : `${app.baseUrl}${downloadRel}`;
    await withPage(async (page) => {
      const bytes = await downloadPdfBytesInBrowser(page, downloadUrl);
      const downloadSha = sha256Hex(bytes);
      assert.equal(downloadSha, diskSha, `downloaded PDF for ${email} must match stored final file`);
      assert.equal(downloadSha, attachmentSha, `downloaded PDF for ${email} must match that recipient's attachment`);
      assertPdfChecksumMatchesRecord(bytes, completed.payload.auditChecksum);
      recipientHashes.push(downloadSha);
    });
  }
  assert.equal(new Set(recipientHashes).size, 1, "all recipient downloads must share one final PDF hash");
  await withPage(async (page) => {
    await page.goto(`${app.baseUrl}/split-sheet`);
    await page.screenshot({ path: path.join(outDir, "trio-05-completed.png"), fullPage: true });
  });
});

test("WebKit desktop and WebKit iPhone 13 profile: invite signing and QR slot signing", async (t) => {
  const playwright = requirePlaywright();
  const mail = await startSmtpSink();
  t.after(async () => mail.stop());

  const app = await startApp({
    ...mail.environment,
    OWNER_EMAIL: "webkit-owner@example.test",
    OWNER_PASSWORD: "Webkit-Owner-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false",
    CSRF_PROTECTION_ENABLED: "true",
    APP_BUILD_COMMIT: BUILD_COMMIT
  });
  t.after(async () => app.stop());

  const outDir = browserArtifactDir("round4");

  const ownerToken = await apiLogin(app.baseUrl, "webkit-owner@example.test", "Webkit-Owner-Password-123!");

  const webkit = await launchBrowser(playwright, "webkit");
  t.after(async () => webkit.close());

  // WebKit desktop: passwordless invite completes the sheet.
  {
    const created = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        songTitle: "WebKit Desktop Invite",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: true,
        contributors: [
          {
            legalName: "WebKit Host",
            role: "Producer",
            email: "webkit-owner@example.test",
            writerShare: 50,
            publisherShare: 50,
            typedSignatureName: "WebKit Host",
            signatureData: SIGNATURE_PNG
          },
          { legalName: "WebKit Guest", role: "Writer", email: "webkit-guest@example.test", writerShare: 50, publisherShare: 50 }
        ]
      })
    });
    const createdBody = await created.text();
    assert.equal(created.status, 201, createdBody.slice(0, 300));
    const sheet = JSON.parse(createdBody).splitSheet;
    const guestToken = await waitFor(
      () => inviteTokenFromMail(mail.messages, sheet.id, "webkit-guest@example.test"),
      { label: "webkit guest invite" }
    );
    const context = await webkit.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    await page.goto(`${app.baseUrl}/split-sheet/sign/${sheet.id}/${guestToken}`);
    await completeInviteSign(page, { legalName: "WebKit Guest", role: "Writer" });
    await page.screenshot({ path: path.join(outDir, "webkit-desktop-invite-signed.png"), fullPage: true });
    await context.close();
    const detail = await apiSheet(app.baseUrl, sheet.id, ownerToken);
    assert.equal(detail.status, "completed", "WebKit desktop invite must complete sheet");
  }

  // WebKit desktop: QR slot signature persists signedAt.
  let qrUrl = null;
  let qrSheetId = null;
  {
    const created = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        songTitle: "WebKit Desktop QR",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: true,
        contributors: [
          { legalName: "QR A", role: "Producer", email: "webkit-qr-a@example.test", writerShare: 50, publisherShare: 50 },
          { legalName: "QR B", role: "Writer", email: "webkit-qr-b@example.test", writerShare: 50, publisherShare: 50 }
        ]
      })
    });
    const createdBody = await created.text();
    assert.equal(created.status, 201, createdBody.slice(0, 300));
    qrSheetId = JSON.parse(createdBody).splitSheet.id;
    const qr = await (await fetch(`${app.baseUrl}/api/split-sheets/${qrSheetId}/qr`, {
      headers: { authorization: `Bearer ${ownerToken}` }
    })).json();
    qrUrl = qr.url;
    const context = await webkit.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    await page.goto(`${qrUrl}?slot=0`);
    await completeQrSlotSign(page, {
      legalName: "QR A",
      role: "Producer",
      email: "webkit-qr-a@example.test"
    });
    await page.screenshot({ path: path.join(outDir, "webkit-desktop-qr-signed.png"), fullPage: true });
    await context.close();
    const doc = await apiSheet(app.baseUrl, qrSheetId, ownerToken);
    assert.ok(doc.payload.contributors.find((c) => /webkit-qr-a@/i.test(c.email))?.signedAt, "WebKit desktop QR sign must persist");
  }

  // WebKit iPhone 13 device profile (not physical iPhone). Playwright WebKit has no
  // touch-drag API, so this case draws with pointer input and asserts the pad recorded ink.
  {
    const iphone = playwright.devices["iPhone 13"];
    const created = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        songTitle: "WebKit iPhone Profile Invite",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: true,
        contributors: [
          {
            legalName: "Touch Host",
            role: "Producer",
            email: "webkit-owner@example.test",
            writerShare: 50,
            publisherShare: 50,
            typedSignatureName: "Touch Host",
            signatureData: SIGNATURE_PNG
          },
          { legalName: "Touch Guest", role: "Writer", email: "webkit-touch-guest@example.test", writerShare: 50, publisherShare: 50 }
        ]
      })
    });
    const createdBody = await created.text();
    assert.equal(created.status, 201, createdBody.slice(0, 300));
    const sheet = JSON.parse(createdBody).splitSheet;
    const guestToken = await waitFor(
      () => inviteTokenFromMail(mail.messages, sheet.id, "webkit-touch-guest@example.test"),
      { label: "webkit iPhone profile invite" }
    );
    const context = await webkit.newContext(iphone);
    const page = await context.newPage();
    await page.goto(`${app.baseUrl}/split-sheet/sign/${sheet.id}/${guestToken}`);
    await completeInviteSign(page, { legalName: "Touch Guest", role: "Writer" }, { preferTouch: true });
    await page.screenshot({ path: path.join(outDir, "webkit-iphone13-profile-invite-signed.png"), fullPage: true });
    await context.close();
    const detail = await apiSheet(app.baseUrl, sheet.id, ownerToken);
    assert.equal(detail.status, "completed", "WebKit iPhone 13 profile invite must complete sheet");
  }

  // WebKit iPhone 13 profile: QR slot signing. Playwright WebKit has no touch-drag
  // API, so this case uses pointer drawing and asserts the pad recorded ink.
  {
    const iphone = playwright.devices["iPhone 13"];
    const created = await fetch(`${app.baseUrl}/api/split-sheets`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        songTitle: "WebKit iPhone Profile QR",
        date: "2026-12-30",
        allPartiesAgree: true,
        collectSignaturesByInvite: true,
        contributors: [
          { legalName: "Touch QR A", role: "Producer", email: "webkit-touch-qr-a@example.test", writerShare: 50, publisherShare: 50 },
          { legalName: "Touch QR B", role: "Writer", email: "webkit-touch-qr-b@example.test", writerShare: 50, publisherShare: 50 }
        ]
      })
    });
    const createdBody = await created.text();
    assert.equal(created.status, 201, createdBody.slice(0, 300));
    const sheet = JSON.parse(createdBody).splitSheet;
    const qr = await (await fetch(`${app.baseUrl}/api/split-sheets/${sheet.id}/qr`, {
      headers: { authorization: `Bearer ${ownerToken}` }
    })).json();
    const context = await webkit.newContext(iphone);
    const page = await context.newPage();
    await page.goto(`${qr.url}?slot=0`);
    await completeQrSlotSign(page, {
      legalName: "Touch QR A",
      role: "Producer",
      email: "webkit-touch-qr-a@example.test"
    }, { preferTouch: true });
    await page.screenshot({ path: path.join(outDir, "webkit-iphone13-profile-qr-signed.png"), fullPage: true });
    await context.close();
    const doc = await apiSheet(app.baseUrl, sheet.id, ownerToken);
    assert.ok(doc.payload.contributors.find((c) => /webkit-touch-qr-a@/i.test(c.email))?.signedAt, "WebKit iPhone 13 profile QR sign must persist");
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

test("Chromium mobile: QR check-in with 3 phones then signing", async (t) => {
  const playwright = requirePlaywright();
  const mail = await startSmtpSink();
  t.after(async () => mail.stop());

  const app = await startApp({
    ...mail.environment,
    OWNER_EMAIL: "checkin-browser-owner@example.test",
    OWNER_PASSWORD: "Checkin-Browser-Owner-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "false",
    CSRF_PROTECTION_ENABLED: "true",
    APP_BUILD_COMMIT: BUILD_COMMIT
  });
  t.after(async () => app.stop());

  const browser = await launchBrowser(playwright, "chromium");
  t.after(async () => browser.close());
  const outDir = browserArtifactDir("checkin-flow");
  fs.mkdirSync(outDir, { recursive: true });

  const ownerContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const ownerPage = await ownerContext.newPage();
  await ownerPage.goto(`${app.baseUrl}/login`);
  await ownerPage.fill("#email, input[name='email']", "checkin-browser-owner@example.test");
  await ownerPage.fill("#password, input[name='password']", "Checkin-Browser-Owner-123!");
  await ownerPage.click("button[type='submit']");
  await ownerPage.waitForURL(/\/account|\/split-sheet/);

  await ownerPage.goto(`${app.baseUrl}/split-sheet/check-in`);
  await ownerPage.fill("#checkin-songTitle", "Room Check-In Song");
  await ownerPage.fill("#checkin-date", "2026-12-30");
  await ownerPage.click("button[type='submit']");
  await ownerPage.waitForURL(/\/split-sheet\/check-in\//);
  await ownerPage.screenshot({ path: path.join(outDir, "owner-board-empty.png"), fullPage: true });

  const shortLink = await ownerPage.inputValue("#checkinShortLink");
  assert.match(shortLink, /\/split-sheet\/check-in\//);
  const xssName = "<img src=x onerror=alert(1)>";
  const people = [
    { name: "Phone Ada", email: "phone-ada@example.test", role: "songwriter" },
    { name: "Phone Bea", email: "phone-bea@example.test", role: "producer" },
    { name: xssName, email: "phone-cy@example.test", role: "writer" }
  ];
  for (const [index, person] of people.entries()) {
    const mobile = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const page = await mobile.newPage();
    await page.goto(shortLink);
    await page.fill("#checkin-legalName", person.name);
    await page.fill("#checkin-email", person.email);
    await page.fill("#checkin-role", person.role);
    await page.fill("#checkin-pro", "ASCAP");
    await page.fill("#checkin-ipi", "123456");
    await page.screenshot({ path: path.join(outDir, `mobile-checkin-form-${index + 1}.png`), fullPage: true });
    await page.click("button.checkin-submit");
    await page.getByText(/checked in/i).waitFor();
    await mobile.close();
  }

  // Live poll path must render XSS payload as text, never as HTML.
  const xssDeadline = Date.now() + 12000;
  let rosterText = "";
  while (Date.now() < xssDeadline) {
    rosterText = await ownerPage.locator("#checkinRoster").innerText();
    if (rosterText.includes("<img src=x onerror=alert(1)>")) break;
    await ownerPage.waitForTimeout(500);
  }
  assert.match(rosterText, /<img src=x onerror=alert\(1\)>/);
  assert.equal(await ownerPage.locator("#checkinRoster img").count(), 0);
  await ownerPage.screenshot({ path: path.join(outDir, "owner-board-three.png"), fullPage: true });

  // Ensure lock form fieldsets match the full roster (poll may trigger a reload).
  await ownerPage.reload();
  await ownerPage.locator("#checkinRoster").getByText("Phone Ada").waitFor();
  assert.equal(await ownerPage.locator("#checkinRoster img").count(), 0);
  const shareInputs = await ownerPage.locator("input[id^='writer-']").all();
  assert.equal(shareInputs.length, 3);
  const ids = [];
  for (const input of shareInputs) {
    const id = (await input.getAttribute("id")).replace("writer-", "");
    ids.push(id);
  }
  await ownerPage.fill(`#writer-${ids[0]}`, "34");
  await ownerPage.fill(`#publisher-${ids[0]}`, "34");
  await ownerPage.fill(`#writer-${ids[1]}`, "33");
  await ownerPage.fill(`#publisher-${ids[1]}`, "33");
  await ownerPage.fill(`#writer-${ids[2]}`, "33");
  await ownerPage.fill(`#publisher-${ids[2]}`, "33");
  await ownerPage.click("#checkinLockForm button[type='submit']");
  await ownerPage.waitForURL(/notice=locked|check-in\//);
  await ownerPage.getByText(/Locked|Signing|signing/i).first().waitFor();

  const ownerToken = await apiLogin(app.baseUrl, "checkin-browser-owner@example.test", "Checkin-Browser-Owner-123!");
  const sheetId = shortLink.split("/split-sheet/check-in/")[1].split("/")[0];
  const qr = await (await fetch(`${app.baseUrl}/api/split-sheets/${sheetId}/qr`, {
    headers: { authorization: `Bearer ${ownerToken}` }
  })).json();
  assert.ok(qr.url);

  for (const [index, person] of people.entries()) {
    const mobile = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const page = await mobile.newPage();
    await page.goto(`${qr.url}?slot=${index}`);
    await page.screenshot({ path: path.join(outDir, `mobile-sign-${index + 1}.png`), fullPage: true });
    await completeQrSlotSignPreservingChoices(page, {
      legalName: person.name,
      email: person.email
    });
    await mobile.close();
  }

  const detail = await (await fetch(`${app.baseUrl}/api/split-sheets/${sheetId}`, {
    headers: { authorization: `Bearer ${ownerToken}` }
  })).json();
  assert.equal(detail.splitSheet.status, "completed");
  await ownerContext.close();
});
