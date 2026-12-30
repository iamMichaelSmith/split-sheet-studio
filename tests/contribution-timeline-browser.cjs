const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { startApp } = require('./helpers/isolated-app.cjs');
const { startSmtpSink, emailToken } = require('./helpers/smtp-sink.cjs');

const password = 'Timeline-browser-password-123';

function chromePath() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium'
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

function cookieHeader(response) {
  const raw = response.headers.getSetCookie?.() || [];
  if (raw.length) return raw.map((value) => value.split(';')[0]).join('; ');
  const single = response.headers.get('set-cookie');
  return single ? single.split(';')[0] : '';
}

function encodeForm(body) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(body || {})) {
    if (Array.isArray(value)) {
      for (const item of value) params.append(key, String(item));
    } else if (value !== undefined && value !== null) {
      params.append(key, String(value));
    }
  }
  return params;
}

test('real browser native form submit with CSRF shows timeline on review', async (suite) => {
  let puppeteer;
  try {
    puppeteer = require('puppeteer-core');
  } catch {
    suite.diagnostic('Skipping real-browser test: puppeteer-core missing');
    return;
  }
  const binary = chromePath();
  if (!binary) {
    suite.diagnostic('Skipping real-browser test: Chrome/Chromium missing');
    return;
  }

  const mail = await startSmtpSink();
  const app = await startApp({
    ...mail.environment,
    CONTRIBUTION_TIMELINE_ENABLED: 'true',
    CSRF_PROTECTION_ENABLED: 'true'
  });
  suite.after(async () => {
    await app.stop();
    await mail.stop();
  });

  const email = `timeline-browser-${Date.now()}@example.test`;
  const registerResponse = await fetch(app.baseUrl + '/api/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, displayName: 'Browser Timeline' })
  });
  const registered = await registerResponse.json();
  assert.equal(registerResponse.status, 201);
  await fetch(app.baseUrl + '/api/auth/verify-email', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: emailToken(mail.messages.at(-1), 'verify-email') })
  });

  const adminLogin = await fetch(app.baseUrl + '/admin/login', {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: app.baseUrl },
    body: new URLSearchParams({
      username: app.environment.ADMIN_USER,
      password: app.environment.ADMIN_PASS
    })
  });
  const adminCookie = cookieHeader(adminLogin);
  await fetch(app.baseUrl + `/admin/users/${registered.user.id}/plan`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: app.baseUrl,
      cookie: adminCookie
    },
    body: new URLSearchParams({ planKey: 'creator' })
  });

  const webLogin = await fetch(app.baseUrl + '/login', {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: app.baseUrl },
    body: new URLSearchParams({ email, password, next: '/split-sheet' })
  });
  assert.equal(webLogin.status, 302);
  const webCookie = cookieHeader(webLogin);

  // Native browser form navigation: load create page, build a real HTML form, submit it.
  const browser = await puppeteer.launch({
    executablePath: binary,
    headless: 'new',
    protocolTimeout: 120000,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
  });
  suite.after(async () => {
    await browser.close();
  });

  const page = await browser.newPage();
  page.setDefaultTimeout(60000);
  await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });

  await page.setCookie(...webCookie.split('; ').filter(Boolean).map((pair) => {
    const [name, ...rest] = pair.split('=');
    return {
      name,
      value: rest.join('='),
      url: app.baseUrl
    };
  }));

  await page.goto(app.baseUrl + '/split-sheet', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#contributionTimelineEditor', { timeout: 15000 });

  const artifactDir = '/opt/cursor/artifacts';
  fs.mkdirSync(artifactDir, { recursive: true });
  const createShot = path.join(artifactDir, 'contribution-timeline-create-desktop.png');
  await page.screenshot({ path: createShot, fullPage: true });

  // Inject and submit a native HTML form (application/x-www-form-urlencoded) under CSRF.
  const submitResult = await page.evaluate(async (baseUrl) => {
    const form = document.createElement('form');
    form.method = 'POST';
    form.action = baseUrl + '/split-sheet';
    form.acceptCharset = 'UTF-8';

    const fields = {
      songTitle: 'Neon Alley After Hours',
      date: '2026-08-24',
      allPartiesAgree: 'yes',
      collectSignaturesByInvite: 'yes',
      contributionSessionTime: ['00:00', '00:42', '01:18', '02:05', '02:47'],
      contributionContributor: ['Blak Marigold', 'Avery Stone', 'Jordan Reed', 'Sam Okonkwo', 'Riley Chen'],
      contributionDescription: [
        'Laid down the original instrumental bed',
        'First verse melody and lyric pass',
        'Chorus hook rewrite',
        'Guitar fill into the bridge',
        'Ad-lib stack on final chorus'
      ],
      legalName: ['Avery Stone', 'Jordan Reed'],
      role: ['Writer', 'Producer'],
      email: ['avery-browser@example.test', 'jordan-browser@example.test'],
      writerShare: ['50', '50'],
      publisherShare: ['50', '50'],
      recipientEmails: ['avery-browser@example.test']
    };

    for (const [name, value] of Object.entries(fields)) {
      const values = Array.isArray(value) ? value : [value];
      for (const item of values) {
        const input = document.createElement('input');
        input.type = 'hidden';
        input.name = name;
        input.value = item;
        form.appendChild(input);
      }
    }

    document.body.appendChild(form);
    form.submit();
    return true;
  }, app.baseUrl);

  assert.equal(submitResult, true);
  await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60000 });
  const successHtml = await page.content();
  assert.match(successHtml, /Neon Alley After Hours|Signature invites|Split Sheet/i);

  const invites = [];
  const pattern = /\/split-sheet\/sign\/([^/"'\s]+)\/([^/"'\s]+)/g;
  for (const message of mail.messages) {
    const raw = String(message.raw || '')
      .replace(/=\r\n/g, '')
      .replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    let match;
    while ((match = pattern.exec(raw))) {
      invites.push({ id: match[1], token: match[2] });
    }
  }
  assert.ok(invites.length, 'invite email should include sign link');

  const signUrl = `${app.baseUrl}/split-sheet/sign/${invites[0].id}/${invites[0].token}`;
  const desktopShot = path.join(artifactDir, 'contribution-timeline-review-desktop.png');
  const mobileShot = path.join(artifactDir, 'contribution-timeline-review-mobile.png');

  // Signer review is capability-based; open it in an isolated context without the owner session.
  const signerContext = await browser.createBrowserContext();
  const signerPage = await signerContext.newPage();
  await signerPage.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
  await signerPage.goto(signUrl, { waitUntil: 'domcontentloaded' });
  const reviewHtml = await signerPage.content();
  assert.match(reviewHtml, /Contribution timeline/i);
  assert.match(reviewHtml, /Laid down the original instrumental bed/);
  assert.match(reviewHtml, /Ad-lib stack on final chorus/);
  assert.match(reviewHtml, /do not set ownership percentages/i);
  await signerPage.screenshot({ path: desktopShot, fullPage: true });

  await signerPage.setViewport({ width: 390, height: 844, deviceScaleFactor: 2 });
  await signerPage.goto(signUrl, { waitUntil: 'domcontentloaded' });
  await signerPage.screenshot({ path: mobileShot, fullPage: true });
  await signerContext.close();

  assert.ok(fs.existsSync(createShot));
  assert.ok(fs.existsSync(desktopShot));
  assert.ok(fs.existsSync(mobileShot));

  // Also prove a foreign-origin browser POST is blocked (CSRF).
  const blocked = await fetch(app.baseUrl + '/split-sheet', {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: 'https://attacker.example',
      cookie: webCookie
    },
    body: encodeForm({
      songTitle: 'Should Fail',
      date: '2026-08-24',
      allPartiesAgree: 'yes',
      collectSignaturesByInvite: 'yes',
      legalName: ['A', 'B'],
      role: ['Writer', 'Producer'],
      email: ['a@example.test', 'b@example.test'],
      writerShare: ['50', '50'],
      publisherShare: ['50', '50']
    })
  });
  assert.equal(blocked.status, 403);
});
