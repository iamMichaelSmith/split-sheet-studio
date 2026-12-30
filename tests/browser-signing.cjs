/**
 * Real-browser signing regressions (Playwright).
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

test("Chromium native forms: CSRF, mixed signing, passwordless invite, verification", async (t) => {
  const playwright = await loadPlaywright(t);
  if (!playwright) return;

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
  assert.equal(health.commit, BUILD_COMMIT);
  assert.ok(health.release && !["development", "null", ""].includes(String(health.release)));

  const artifactDir = process.env.BROWSER_TEST_ARTIFACT_DIR
    || path.join("/opt/cursor/artifacts", `browser-signing-${Date.now()}`);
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

  // 1) Signup + verification from SMTP (path-form link)
  {
    const { context, page } = await openPage();
    await page.goto(`${app.baseUrl}/signup`);
    await page.fill('input[name="displayName"]', "Browser Producer");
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
    const token = emailToken(message, "verify-email");
    const verifyUrl = `${app.baseUrl}/verify-email/${encodeURIComponent(token)}?next=%2Fsplit-sheet`;

    // Diagnose retest failure mode: naive whole-file scrapers can truncate QP soft-wrapped tokens.
    const smashed = message.raw.replace(/=\r?\n/g, "");
    const naiveQuery = smashed.match(/token=([A-Za-z0-9]+)/);
    if (naiveQuery) {
      // Path-form emails may still include query in older builds; when present, compare lengths.
      assert.ok(naiveQuery[1].length >= 8);
    }
    await page.goto(verifyUrl);
    await page.waitForTimeout(500);
    assert.doesNotMatch(await page.locator("body").innerText(), /invalid or expired/i);
    await page.screenshot({ path: path.join(outDir, "01-email-verified.png"), fullPage: true });
    await context.close();
  }

  // 2) Create mixed sheet through browser UI (producer signs here, collab invited)
  let sheetId = null;
  let inviteToken = null;
  let qrUrl = null;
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
      legalName: "Browser Producer",
      role: "Producer",
      email: "browser-producer@example.test",
      share: 60
    });
    await fillBasics(1, {
      legalName: "Browser Collab",
      role: "Writer",
      email: "browser-collab@example.test",
      share: 40
    });

    await cards.nth(0).locator('input[name="typedSignatureName"]').fill("Browser Producer");
    await drawSignature(page, cards.nth(0).locator("canvas.sig"));

    await page.locator('[data-step-btn="3"]').click();
    await page.waitForTimeout(200);
    await page.locator("#collectByInvite").check();
    await page.waitForTimeout(200);
    // Method controls live on the (now hidden) people step cards.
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

    // Success page proves create worked; scrape the submission id from the UI.
    const bodyText = await page.locator("body").innerText();
    assert.match(bodyText, /Split Sheet created|Signature invites sent/i);
    assert.match(bodyText, /Pending:\s*1/i, "mixed signing should leave exactly one remote invitee pending");
    const idMatch = bodyText.match(/\bID:\s*([A-Za-z0-9_-]+)/i) || (await page.content()).match(/split-sheet\/qr\/([^/"'\s]+)/);
    assert.ok(idMatch, "created sheet id should appear on the success page");
    sheetId = idMatch[1];

    const cookie = (await context.cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
    const apiHeaders = { cookie, origin: app.baseUrl };
    const detail = await (await fetch(`${app.baseUrl}/api/split-sheets/${sheetId}`, { headers: apiHeaders })).json();
    assert.equal(detail.ok, true, JSON.stringify(detail));
    const doc = detail.splitSheet;
    const producer = doc.payload.contributors.find((c) => /browser-producer/i.test(c.email));
    const collab = doc.payload.contributors.find((c) => /browser-collab/i.test(c.email));
    assert.ok(producer?.signedAt, "creator in-studio signature must remain");
    assert.equal(collab?.signedAt || null, null);
    assert.equal(collab?.hasSignerToken || Boolean(collab?.signerTokenExpiresAt), true);

    for (let i = 0; i < 40 && !inviteToken; i += 1) {
      inviteToken = inviteTokenFromMail(mail.messages, sheetId, "browser-collab@example.test");
      if (!inviteToken) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(inviteToken, "collaborator invite token missing from SMTP");

    const qr = await (await fetch(`${app.baseUrl}/api/split-sheets/${sheetId}/qr`, { headers: apiHeaders })).json();
    qrUrl = qr.url;
    assert.ok(qrUrl);
    await context.close();
  }

  // 3) Passwordless invite — native Chromium submit
  {
    const { context, page } = await openPage();
    const signUrl = `${app.baseUrl}/split-sheet/sign/${sheetId}/${inviteToken}`;
    await page.goto(signUrl);
    assert.equal(await page.locator('meta[name="referrer"]').getAttribute("content"), "strict-origin");
    assert.match(await page.locator("body").innerText(), /No account is required/i);
    await page.fill('input[name="legalName"]', "Browser Collab");
    await page.fill('input[name="role"]', "Writer");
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
    await page.fill('input[name="typedSignatureName"]', "Browser Collab");
    await drawSignature(page);
    await page.locator('button[type="submit"]').first().click();
    await page.waitForTimeout(1500);
    const body = await page.locator("body").innerText();
    assert.doesNotMatch(body, /Request blocked|could not be verified/i);
    assert.match(body, /Submitted|saved|completed|final|waiting/i);
    await page.screenshot({ path: path.join(outDir, "03-passwordless-signed.png"), fullPage: true });
    await context.close();
  }

  // 4) Mobile Chrome emulation — open QR join page and confirm referrer meta + form POST origin
  {
    const { context, page } = await openPage(playwright.devices["Pixel 7"]);
    await page.goto(`${qrUrl}?join=1`);
    assert.equal(await page.locator('meta[name="referrer"]').getAttribute("content"), "strict-origin");
    if (await page.locator("#joinForm").count()) {
      await page.fill('input[name="legalName"]', "Mobile Joiner");
      await page.fill('input[name="role"]', "Artist");
      await page.fill('input[name="email"]', "mobile-joiner@example.test");
      for (const name of ["proMode", "ipiMode", "publisherMode"]) {
        const select = page.locator(`#joinForm select[name="${name}"]`);
        if (await select.count()) await select.selectOption({ index: 1 });
      }
      const agree = page.locator('#joinForm input[name="agreeToSplits"]');
      if (await agree.count()) await agree.check();
      // Sheet may already be completed; accept either join success or freeze message, but never CSRF block.
      await page.locator('#joinForm button[type="submit"]').click();
      await page.waitForTimeout(1000);
      assert.doesNotMatch(await page.locator("body").innerText(), /Request blocked|could not be verified/i);
    }
    await page.screenshot({ path: path.join(outDir, "04-mobile-qr.png"), fullPage: true });
    await context.close();
  }

  const sensitivePosts = posts.filter((row) => /\/split-sheet\/(sign|qr)\//.test(row.url));
  assert.ok(sensitivePosts.length >= 1, "expected native signing/QR POSTs");
  for (const post of sensitivePosts) {
    assert.notEqual(post.origin, "null", `Origin:null on ${post.url}`);
    if (post.origin) assert.equal(post.origin, app.baseUrl);
  }

  fs.writeFileSync(path.join(outDir, "summary.json"), JSON.stringify({
    buildCommit: BUILD_COMMIT,
    health,
    sheetId,
    sensitivePosts,
    artifactDir: outDir
  }, null, 2));
  console.log(`browser-signing artifacts: ${outDir}`);
});

test("Firefox and WebKit native invite submit", async (t) => {
  const playwright = await loadPlaywright(t);
  if (!playwright) return;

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
    try {
      const browser = await playwright[name].launch({ headless: true });
      engines.push({ name, browser });
    } catch (error) {
      console.warn(`${name} unavailable: ${error.message}`);
    }
  }
  if (!engines.length) {
    t.skip("Firefox/WebKit browsers not installed");
    return;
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

    const page = await engine.browser.newPage();
    const origins = [];
    page.on("request", (req) => {
      if (req.method() === "POST") origins.push(req.headers().origin || null);
    });
    await page.goto(`${app.baseUrl}/split-sheet/sign/${sheetN.id}/${tokenN}`);
    assert.equal(await page.locator('meta[name="referrer"]').getAttribute("content"), "strict-origin");
    await page.fill('input[name="legalName"]', "Guest");
    await page.fill('input[name="role"]', "Writer");
    for (const name of ["proMode", "ipiMode", "publisherMode"]) {
      const select = page.locator(`select[name="${name}"]`);
      if (await select.count()) await select.selectOption({ index: 1 });
    }
    const agree = page.locator('input[name="agreeToSplits"]');
    if (await agree.count()) await agree.check();
    await page.fill('input[name="typedSignatureName"]', "Guest");
    await drawSignature(page);
    await page.locator('button[type="submit"]').first().click();
    await page.waitForTimeout(1200);
    assert.doesNotMatch(await page.locator("body").innerText(), /Request blocked|could not be verified/i);
    for (const origin of origins) assert.notEqual(origin, "null");
    await page.close();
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
