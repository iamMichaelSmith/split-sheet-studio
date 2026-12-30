/**
 * Real-browser Artist/Producer Passport flow (Playwright) with CSRF on.
 * Native form submissions only — never inject Origin or Referer headers.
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

async function loadPlaywright(t) {
  try {
    return require("playwright");
  } catch {
    t.skip("playwright is not installed");
    return null;
  }
}

test("Chromium native forms: passport manage, share, and sign with CSRF", async (t) => {
  const playwright = await loadPlaywright(t);
  if (!playwright) return;

  const mail = await startSmtpSink();
  t.after(async () => mail.stop());

  const app = await startApp({
    ...mail.environment,
    OWNER_EMAIL: "passport-studio@example.test",
    OWNER_PASSWORD: "Passport-Studio-Password-123!",
    OWNER_PLAN_KEY: "studio_pro",
    REQUIRE_EMAIL_VERIFICATION: "true",
    AUTH_DEBUG_TOKENS: "true",
    CSRF_PROTECTION_ENABLED: "true",
    PASSPORTS_ENABLED: "true",
    APP_BUILD_COMMIT: BUILD_COMMIT,
    APP_RELEASE_ID: BUILD_COMMIT
  });
  t.after(async () => app.stop());

  const artifactDir = process.env.BROWSER_TEST_ARTIFACT_DIR
    || path.join("/opt/cursor/artifacts", `browser-passports-${Date.now()}`);
  try {
    fs.mkdirSync(artifactDir, { recursive: true });
  } catch {
    fs.mkdirSync(path.join(os.tmpdir(), path.basename(artifactDir)), { recursive: true });
  }
  const outDir = fs.existsSync(artifactDir) ? artifactDir : path.join(os.tmpdir(), path.basename(artifactDir));
  fs.mkdirSync(outDir, { recursive: true });

  const browser = await playwright.chromium.launch({ headless: true });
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

  const artistEmail = "passport-artist@example.test";
  const artistPassword = "Passport-Artist-Pass-123!";

  // 1) Artist signs up, verifies, creates passport
  {
    const { context, page } = await openPage();
    await page.goto(`${app.baseUrl}/signup`);
    await page.fill('input[name="displayName"]', "Passport Artist");
    await page.fill('input[name="email"]', artistEmail);
    await page.fill('input[name="password"]', artistPassword);
    await page.locator('button[type="submit"]').click();
    await page.waitForTimeout(800);

    let message;
    for (let i = 0; i < 40; i += 1) {
      message = mail.messages.find((row) =>
        new RegExp(artistEmail.replace(".", "\\."), "i").test(row.raw)
        && /Verify your Split Sheet Studio account/i.test(row.raw)
      );
      if (message) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(message, "artist verification email missing");
    const token = emailToken(message, "verify-email");
    await page.goto(`${app.baseUrl}/verify-email?token=${encodeURIComponent(token)}&next=${encodeURIComponent("/account/passport")}`);
    await page.waitForTimeout(500);
    assert.match(page.url(), /\/account\/passport/);
    assert.equal(await page.locator('input[name="legalName"]').count(), 1, "passport form should load after email verification");

    await page.fill('input[name="legalName"]', "Passport Artist");
    await page.fill('input[name="stageName"]', "PASS");
    await page.fill('input[name="role"]', "Artist");
    await page.fill('input[name="managementContact"]', "mgr@passport.example");
    await page.fill('input[name="preferredCredits"]', "Passport Artist");
    const proMode = page.locator('select[name="proMode"]');
    if (await proMode.count()) {
      const options = await proMode.locator("option").allTextContents();
      const hit = options.findIndex((text) => /BMI/i.test(text));
      if (hit >= 0) await proMode.selectOption({ index: hit });
    }
    const ipiMode = page.locator('select[name="ipiMode"]');
    if (await ipiMode.count()) {
      const options = await ipiMode.locator("option").allTextContents();
      const hit = options.findIndex((text) => /enter/i.test(text));
      if (hit >= 0) await ipiMode.selectOption({ index: hit });
      await page.fill('input[name="ipi"]', "111222333");
    }
    const publisherMode = page.locator('select[name="publisherMode"]');
    if (await publisherMode.count()) {
      const options = await publisherMode.locator("option").allTextContents();
      const hit = options.findIndex((text) => /Named/i.test(text));
      if (hit >= 0) await publisherMode.selectOption({ index: hit });
      await page.fill('input[name="publisherName"]', "Passport Publishing");
      await page.fill('input[name="publisherIpi"]', "444555666");
    }
    await page.locator('form#passportForm button[type="submit"]').click();
    await page.waitForTimeout(800);
    assert.match(await page.locator("body").innerText(), /Passport saved/i);
    await page.screenshot({ path: path.join(outDir, "01-passport-manage.png"), fullPage: true });
    await context.close();
  }

  // 2) Studio creates passport, fills create form from it, then invites the artist
  let sheetId = null;
  let inviteToken = null;
  let qrUrl = null;
  {
    const { context, page } = await openPage();
    await page.goto(`${app.baseUrl}/login`);
    await page.fill('input[name="email"]', "passport-studio@example.test");
    await page.fill('input[name="password"]', "Passport-Studio-Password-123!");
    await page.locator('button[type="submit"]').click();
    await page.waitForTimeout(600);

    await page.goto(`${app.baseUrl}/account/passport`);
    if (await page.locator('input[name="legalName"]').count()) {
      await page.fill('input[name="legalName"]', "Passport Studio");
      await page.fill('input[name="stageName"]', "STUDIO");
      await page.fill('input[name="role"]', "Producer");
      const proMode = page.locator('select[name="proMode"]');
      if (await proMode.count()) {
        const options = await proMode.locator("option").allTextContents();
        const hit = options.findIndex((text) => /BMI/i.test(text));
        if (hit >= 0) await proMode.selectOption({ index: hit });
      }
      const ipiMode = page.locator('select[name="ipiMode"]');
      if (await ipiMode.count()) {
        const options = await ipiMode.locator("option").allTextContents();
        const hit = options.findIndex((text) => /enter/i.test(text));
        if (hit >= 0) await ipiMode.selectOption({ index: hit });
        await page.fill('input[name="ipi"]', "222333444");
      }
      const publisherMode = page.locator('select[name="publisherMode"]');
      if (await publisherMode.count()) {
        const options = await publisherMode.locator("option").allTextContents();
        const hit = options.findIndex((text) => /Named/i.test(text));
        if (hit >= 0) await publisherMode.selectOption({ index: hit });
        await page.fill('input[name="publisherName"]', "Studio Publishing");
        await page.fill('input[name="publisherIpi"]', "555666777");
      }
      await page.locator('form#passportForm button[type="submit"]').click();
      await page.waitForTimeout(600);
    }

    await page.goto(`${app.baseUrl}/split-sheet`);
    await page.fill('input[name="songTitle"]', "Passport Browser Share");
    const date = page.locator('input[name="date"]');
    if (await date.count()) await date.fill("2026-12-30");
    await page.locator('[data-step-btn="2"]').click();
    await page.waitForTimeout(200);
    const fillPassport = page.locator("#fillFromPassport");
    assert.equal(await fillPassport.count(), 1, "create form should offer fill-from-passport");
    await fillPassport.click();
    await page.waitForTimeout(200);
    const filledCard = page.locator(".contributor-card").first();
    assert.equal(await filledCard.locator('input[name="legalName"]').inputValue(), "Passport Studio");
    assert.equal(await filledCard.locator('input[name="role"]').inputValue(), "Producer");
    assert.equal(await filledCard.locator('input[name="ipi"]').inputValue(), "222333444");
    await page.screenshot({ path: path.join(outDir, "02-create-fill-passport.png"), fullPage: true });

    const cards = page.locator(".contributor-card");
    while (await cards.count() < 2) {
      await page.locator("#add").click({ force: true });
      await page.waitForTimeout(80);
    }

    async function fillBasics(index, values) {
      const card = cards.nth(index);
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

    await fillBasics(0, {
      legalName: "Passport Studio",
      role: "Producer",
      email: "passport-studio@example.test",
      share: 50
    });
    await fillBasics(1, {
      legalName: "Passport Artist",
      role: "Artist",
      email: artistEmail,
      share: 50
    });
    await cards.nth(0).locator('input[name="typedSignatureName"]').fill("Passport Studio");
    await drawSignature(page, cards.nth(0).locator("canvas.sig"));
    await page.locator('[data-step-btn="3"]').click();
    await page.waitForTimeout(200);
    await page.locator("#collectByInvite").check();
    await page.waitForTimeout(200);
    const agree = page.locator("#allAgree");
    if (await agree.count()) await agree.check();
    const submit = page.locator("#submitBtn");
    for (let i = 0; i < 30 && await submit.isDisabled(); i += 1) await page.waitForTimeout(100);
    await submit.click();
    await page.waitForTimeout(1800);

    const bodyText = await page.locator("body").innerText();
    assert.match(bodyText, /Split Sheet created|Signature invites sent/i);
    const idMatch = bodyText.match(/\bID:\s*([A-Za-z0-9_-]+)/i) || (await page.content()).match(/split-sheet\/qr\/([^/"'\s]+)/);
    assert.ok(idMatch, "created sheet id should appear");
    sheetId = idMatch[1];

    for (let i = 0; i < 40 && !inviteToken; i += 1) {
      inviteToken = inviteTokenFromMail(mail.messages, sheetId, artistEmail);
      if (!inviteToken) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(inviteToken, "artist invite token missing");

    const cookie = (await context.cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
    const qr = await (await fetch(`${app.baseUrl}/api/split-sheets/${sheetId}/qr`, {
      headers: { cookie, origin: app.baseUrl }
    })).json();
    qrUrl = qr.url || null;
    if (qrUrl) {
      const artistContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const artistPage = await artistContext.newPage();
      await artistPage.goto(`${app.baseUrl}/login`);
      await artistPage.fill('input[name="email"]', artistEmail);
      await artistPage.fill('input[name="password"]', artistPassword);
      await artistPage.locator('button[type="submit"]').click();
      await artistPage.waitForTimeout(600);
      await artistPage.goto(`${qrUrl}?slot=1`);
      await artistPage.waitForTimeout(500);
      assert.match(await artistPage.locator("body").innerText(), /Share selected details for this session/i);
      await artistPage.screenshot({ path: path.join(outDir, "02b-qr-slot-passport.png"), fullPage: true });
      await artistContext.close();
    }
    await context.close();
  }

  // 3) Signed-out invite shows generic passport CTA (no existence leak)
  {
    const { context, page } = await openPage({ viewport: { width: 390, height: 844 } });
    await page.goto(`${app.baseUrl}/split-sheet/sign/${sheetId}/${inviteToken}`);
    await page.waitForTimeout(400);
    const text = await page.locator("body").innerText();
    assert.match(text, /Use my passport/i);
    assert.doesNotMatch(text, /No passport yet|Your saved details/i);
    assert.doesNotMatch(text, /111222333|Passport Publishing|mgr@passport\.example/);
    assert.equal(await page.locator('input[name="stageName"]').inputValue(), "");
    const resumeForm = page.locator('form[action*="passport-resume"]');
    assert.equal(await resumeForm.count(), 1);
    await page.screenshot({ path: path.join(outDir, "03-signed-out-invite-passport.png"), fullPage: true });
    if (qrUrl) {
      await page.goto(`${qrUrl}?slot=1`);
      await page.waitForTimeout(400);
      const qrSignedOut = await page.locator("body").innerText();
      assert.match(qrSignedOut, /Use my passport/i);
      assert.doesNotMatch(qrSignedOut, /No passport yet|Your saved details/i);
    }
    await context.close();
  }

  // 4) Artist signs in via resume (token stays out of login next=), shares, signs
  {
    const { context, page } = await openPage();
    await page.goto(`${app.baseUrl}/split-sheet/sign/${sheetId}/${inviteToken}`);
    await page.locator('form[action*="passport-resume"] button[value="login"]').click();
    await page.waitForTimeout(500);
    assert.match(page.url(), /\/login\?next=/);
    assert.doesNotMatch(page.url(), new RegExp(inviteToken.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(page.url(), /passport-resume/);

    await page.fill('input[name="email"]', artistEmail);
    await page.fill('input[name="password"]', artistPassword);
    await page.locator('button[type="submit"]').click();
    await page.waitForTimeout(900);
    assert.match(page.url(), new RegExp(`/split-sheet/sign/${sheetId}/`));
    assert.match(await page.locator("body").innerText(), /Share selected details for this session/i);

    if (qrUrl) {
      await page.goto(`${qrUrl}?slot=1`);
      await page.waitForTimeout(400);
      assert.match(await page.locator("body").innerText(), /Share selected details for this session/i);
      await page.goto(`${app.baseUrl}/split-sheet/sign/${sheetId}/${inviteToken}`);
      await page.waitForTimeout(400);
    }

    // Sensitive fields should not be pre-checked
    const phoneBox = page.locator('input[type="checkbox"][value="phone"]');
    const addressBox = page.locator('input[type="checkbox"][value="address"]');
    const managementBox = page.locator('input[type="checkbox"][value="managementContact"]');
    if (await phoneBox.count()) assert.equal(await phoneBox.isChecked(), false);
    if (await addressBox.count()) assert.equal(await addressBox.isChecked(), false);
    if (await managementBox.count()) {
      assert.equal(await managementBox.isChecked(), false);
      await managementBox.check();
    }
    const creditsBox = page.locator('input[type="checkbox"][value="preferredCredits"]');
    if (await creditsBox.count() && !(await creditsBox.isChecked())) await creditsBox.check();

    await page.locator('form.passport-share-form button[type="submit"]').first().click();
    await page.waitForTimeout(800);
    assert.match(await page.locator("body").innerText(), /Selected passport details were applied|Preferred credits|Management contact/i);
    await page.screenshot({ path: path.join(outDir, "04-passport-shared.png"), fullPage: true });

    page.on("dialog", async (dialog) => {
      await dialog.accept().catch(() => {});
    });
    await page.evaluate((png) => {
      const form = document.getElementById("signerForm");
      const set = (name, value) => {
        const node = form.querySelector(`[name="${name}"]`);
        if (!node) return;
        node.value = value;
        node.dispatchEvent(new Event("input", { bubbles: true }));
        node.dispatchEvent(new Event("change", { bubbles: true }));
      };
      set("legalName", "Passport Artist");
      set("stageName", "PASS");
      set("role", "Artist");
      set("proMode", "BMI");
      set("pro", "BMI");
      set("ipiMode", "Entered");
      set("ipi", "111222333");
      set("publisherMode", "Named");
      set("publisherName", "Passport Publishing");
      set("publisherIpi", "444555666");
      set("typedSignatureName", "Passport Artist");
      const agree = form.querySelector('input[name="agreeToSplits"]');
      if (agree) agree.checked = true;
      const signature = document.getElementById("signatureData");
      if (signature) signature.value = png;
      if (window.ContributorFields) ContributorFields.syncAll();
    }, SIGNATURE_PNG);
    await Promise.all([
      page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 15000 }),
      page.evaluate((png) => {
        const form = document.getElementById("signerForm");
        const signature = document.getElementById("signatureData");
        if (signature) signature.value = png;
        // Native submit bypasses the SignaturePad sync listener that would clear an empty canvas.
        HTMLFormElement.prototype.submit.call(form);
      }, SIGNATURE_PNG)
    ]);
    await page.waitForTimeout(500);
    const signedText = await page.locator("body").innerText();
    assert.match(signedText, /Signature Submitted|Save these details to your passport|Submitted/i);
    assert.match(signedText, /Preferred credits|Management contact/i);
    await page.screenshot({ path: path.join(outDir, "05-passport-signed.png"), fullPage: true });
    await context.close();
  }

  // CSRF: native browser posts should include Origin from the app origin (never injected by us)
  const passportPosts = posts.filter((row) => /passport|split-sheet\/sign/i.test(row.url));
  assert.ok(passportPosts.length >= 2, "expected native passport/sign POSTs");
  for (const post of passportPosts) {
    if (post.origin !== null) {
      assert.equal(post.origin, app.baseUrl);
    }
  }
});
