const assert = require('node:assert/strict');
const test = require('node:test');
const { startApp } = require('./helpers/isolated-app.cjs');
const { startSmtpSink, emailToken } = require('./helpers/smtp-sink.cjs');
const {
  createPassportService,
  pickSharedFields,
  sanitizeSharedFieldKeys,
  emailsMatchConstantTime
} = require('../services/passport-service');
const { createDatabaseService } = require('../services/database-service');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const password = 'Passport-test-password-123';
const signature = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAI0lEQVR42mMQERH5f2KLxn9yaQZKNINohlEXjLpg1AWDxAUAAHPvELQ+St8AAAAASUVORK5CYII=';

test('passport service privacy helpers and dual-sqlite persistence', async () => {
  assert.deepEqual(sanitizeSharedFieldKeys(['legalName', 'email', 'secret', 'pro']), ['legalName', 'email', 'pro']);
  assert.equal(emailsMatchConstantTime('A@Example.COM', 'a@example.com'), true);
  assert.equal(emailsMatchConstantTime('a@example.com', 'b@example.com'), false);

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sss-passport-unit-'));
  const database = createDatabaseService({
    provider: 'sqlite',
    dbPath: path.join(directory, 'app.db')
  });
  const service = createPassportService({ db: database.client, provider: 'sqlite' });

  const lookupMissing = await service.publicEmailLookup('ghost@example.test');
  assert.deepEqual(lookupMissing, { available: false, reason: 'passport_lookup_not_permitted' });

  const created = await service.upsertOwnedPassport({
    ownerUserId: 'user-1',
    verifiedEmail: 'nova@example.test',
    passport: {
      legalName: 'Nova Blake',
      stageName: 'N0VA',
      pro: 'ASCAP',
      ipi: '991122334',
      publisherName: 'Blake House',
      publisherIpi: '556677889',
      managementContact: 'mgr@example.test',
      preferredCredits: 'Nova Blake',
      role: 'Producer'
    }
  });
  assert.equal(created.legalName, 'Nova Blake');
  assert.equal(created.email, 'nova@example.test');

  const lookupPresent = await service.publicEmailLookup('nova@example.test');
  assert.deepEqual(lookupPresent, { available: false, reason: 'passport_lookup_not_permitted' });

  const owned = await service.getOwnedPassport('user-1');
  assert.equal(owned.stageName, 'N0VA');
  assert.equal(await service.getOwnedPassport('other-user'), null);

  const shared = pickSharedFields(owned, ['legalName', 'pro', 'managementContact']);
  assert.deepEqual(shared, {
    legalName: 'Nova Blake',
    pro: 'ASCAP',
    managementContact: 'mgr@example.test'
  });

  const grant = await service.approveShare({
    ownerUserId: 'user-1',
    submissionId: 'sheet-1',
    recipientOwnerUserId: 'studio-9',
    sharedFields: ['legalName', 'pro']
  });
  assert.ok(grant.grant.id);
  assert.deepEqual(grant.sharedProfile, { legalName: 'Nova Blake', pro: 'ASCAP' });

  await assert.rejects(
    () => service.approveShare({
      ownerUserId: 'user-1',
      submissionId: 'sheet-2',
      sharedFields: []
    }),
    /Select at least one/
  );

  const merged = await service.upsertOwnedPassport({
    ownerUserId: 'user-1',
    verifiedEmail: 'nova@example.test',
    merge: true,
    passport: {
      legalName: 'Nova Blake',
      stageName: '',
      pro: 'BMI',
      managementContact: '',
      preferredCredits: 'N0VA'
    }
  });
  assert.equal(merged.stageName, 'N0VA', 'merge keeps existing non-blank values');
  assert.equal(merged.pro, 'BMI');
  assert.equal(merged.managementContact, 'mgr@example.test');
  assert.equal(merged.preferredCredits, 'N0VA');

  const applied = service.applyShareToContributor(
    { legalName: 'Keep Prefill', phone: '555', passportSharedFields: ['legalName', 'phone'] },
    { sharedProfile: { legalName: 'Nova Blake' }, sharedFields: ['legalName'] }
  );
  assert.equal(applied.legalName, 'Nova Blake');
  assert.equal(applied.phone, '', 'unchecked previously shared field is cleared');
  assert.deepEqual(applied.passportSharedFields, ['legalName']);

  const preserved = service.preservePassportExtras(
    { managementContact: 'mgr@example.test', preferredCredits: 'Nova Blake', legalName: 'Old' },
    { legalName: 'Nova Blake', pro: 'ASCAP' }
  );
  assert.equal(preserved.managementContact, 'mgr@example.test');
  assert.equal(preserved.preferredCredits, 'Nova Blake');
  assert.equal(preserved.legalName, 'Nova Blake');

  assert.equal(await service.deleteOwnedPassport('user-1'), true);
  assert.equal(await service.getOwnedPassport('user-1'), null);
  if (typeof database.close === 'function') await database.close();
});

test('passport HTTP: feature flag, CSRF forms, share approval, no email enumeration', async (suite) => {
  const mail = await startSmtpSink();
  let app;
  let disabledApp;
  suite.after(async () => {
    try {
      if (app) await app.stop();
    } finally {
      try {
        if (disabledApp) await disabledApp.stop();
      } finally {
        await new Promise((resolve) => setTimeout(resolve, 50));
        await mail.stop();
      }
    }
  });

  app = await startApp({
    ...mail.environment,
    PASSPORTS_ENABLED: 'true',
    REQUIRE_EMAIL_VERIFICATION: 'true',
    CSRF_PROTECTION_ENABLED: 'true',
    ALLOW_PUBLIC_REGISTRATION: 'true',
    AUTO_SIGNER_REMINDERS: 'false'
  });

  async function json(route, { method = 'GET', body, token, status = 200, cookie } = {}) {
    const response = await fetch(app.baseUrl + route, {
      method,
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(cookie ? { cookie } : {})
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await response.text();
    let result = {};
    try {
      result = text ? JSON.parse(text) : {};
    } catch {
      result = { raw: text };
    }
    assert.equal(response.status, status, `${method} ${route}: ${text}`);
    return { response, result, text };
  }

  async function form(route, body, cookie, origin = app.baseUrl) {
    return fetch(app.baseUrl + route, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin,
        ...(cookie ? { cookie } : {})
      },
      body: new URLSearchParams(body)
    });
  }

  function cookieFrom(response) {
    return String(response.headers.get('set-cookie') || '').split(';')[0];
  }

  async function registerAndVerify(email, displayName) {
    await json('/api/auth/register', {
      method: 'POST',
      status: 201,
      body: { email, password, displayName }
    });
    const token = emailToken(mail.messages.at(-1), 'verify-email');
    await json('/api/auth/verify-email', { method: 'POST', body: { token } });
    const login = await json('/api/auth/login', { method: 'POST', body: { email, password } });
    const browserLogin = await form('/login', { email, password });
    assert.equal(browserLogin.status, 302);
    return {
      accessToken: login.result.accessToken,
      user: login.result.user,
      cookie: cookieFrom(browserLogin)
    };
  }

  const artistEmail = 'kai-passport@example.test';
  const studioEmail = 'studio-host@example.test';
  const artist = await registerAndVerify(artistEmail, 'Kai Rivers');
  const studio = await registerAndVerify(studioEmail, 'Gold Room Studio');

  await suite.test('flag-off paths 404 when disabled on a fresh app', async () => {
    disabledApp = await startApp({
      PASSPORTS_ENABLED: 'false',
      REQUIRE_EMAIL_VERIFICATION: 'false',
      CSRF_PROTECTION_ENABLED: 'true',
      ALLOW_PUBLIC_REGISTRATION: 'true',
      AUTO_SIGNER_REMINDERS: 'false',
      SESSION_SECRET: 'disabled-passport-session-secret-never-production',
      API_TOKEN_SECRET: 'disabled-passport-api-secret-never-production',
      PDF_LINK_SECRET: 'disabled-passport-pdf-link-secret-never-production',
      ADMIN_USER: 'release-admin',
      ADMIN_PASS: 'Release-test-admin-only-123'
    });
    const page = await fetch(`${disabledApp.baseUrl}/account/passport`, { redirect: 'manual' });
    // Unauthenticated redirect to login is also acceptable; when authed, feature returns 404.
    assert.ok([302, 404].includes(page.status));
    const lookup = await fetch(`${disabledApp.baseUrl}/api/passport/lookup?email=anyone@example.test`);
    assert.equal(lookup.status, 404);
    await disabledApp.stop();
    disabledApp = null;
  });

  await suite.test('email lookup never reveals passport existence', async () => {
    const missing = await json('/api/passport/lookup?email=nobody@example.test', { status: 404 });
    assert.deepEqual(missing.result, { available: false, reason: 'passport_lookup_not_permitted' });

    // Create passport then probe again — identical response.
    const save = await form('/account/passport', {
      legalName: 'Kai Rivers',
      stageName: 'KAI',
      role: 'Artist',
      proMode: 'BMI',
      ipiMode: 'Entered',
      ipi: '123456789',
      publisherMode: 'Named',
      publisherName: 'Rivers Publishing',
      publisherIpi: '987654321',
      managementContact: 'team@kai.example',
      preferredCredits: 'Kai Rivers'
    }, artist.cookie);
    assert.equal(save.status, 302, await save.text());
    assert.match(save.headers.get('location') || '', /notice=saved/);

    const present = await json('/api/passport/lookup?email=kai-passport@example.test', { status: 404 });
    assert.deepEqual(present.result, missing.result);

    const owned = await json('/api/passport', { token: artist.accessToken });
    assert.equal(owned.result.passport.legalName, 'Kai Rivers');
    assert.equal(owned.result.passport.stageName, 'KAI');

    const studioProbe = await json('/api/passport', { token: studio.accessToken, status: 404 });
    assert.match(studioProbe.result.error || '', /not found/i);
  });

  await suite.test('CSRF blocks cross-origin passport form posts', async () => {
    const blocked = await form('/account/passport', {
      legalName: 'Attacker',
      role: 'Producer'
    }, artist.cookie, 'https://attacker.example');
    assert.equal(blocked.status, 403);
  });

  await suite.test('native browser form manage page + share into invite with CSRF origin', async () => {
    const manage = await fetch(`${app.baseUrl}/account/passport`, { headers: { cookie: artist.cookie } });
    assert.equal(manage.status, 200);
    const manageHtml = await manage.text();
    assert.match(manageHtml, /Artist \/ Producer Passport/);
    assert.match(manageHtml, /Kai Rivers/);
    assert.match(manageHtml, /Management contact/);

    // Upgrade studio so invite create + roster path behaves like Creator.
    const adminLogin = await form('/admin/login', {
      username: 'release-admin',
      password: 'Release-test-admin-only-123'
    });
    assert.equal(adminLogin.status, 302);
    const adminCookie = cookieFrom(adminLogin);
    const upgrade = await form(`/admin/users/${studio.user.id}/plan`, { planKey: 'creator' }, adminCookie);
    assert.equal(upgrade.status, 302);

    const created = await json('/api/split-sheets', {
      method: 'POST',
      token: studio.accessToken,
      status: 201,
      body: {
        songTitle: 'Night Drive Passport',
        date: '2026-03-30',
        allPartiesAgree: true,
        collectSignaturesByInvite: true,
        contributors: [
          {
            legalName: 'Kai Rivers',
            role: 'Artist',
            email: artistEmail,
            writerShare: 50,
            publisherShare: 50
          },
          {
            legalName: 'Studio Host',
            role: 'Producer',
            email: studioEmail,
            writerShare: 50,
            publisherShare: 50
          }
        ]
      }
    });
    const sheetId = created.result.splitSheet.id;
    assert.ok(sheetId, JSON.stringify(created.result));

    await new Promise((resolve) => setTimeout(resolve, 250));
    const inviteMail = [...mail.messages].reverse().find((message) => {
      const recipients = (message.recipients || []).map((email) => String(email || '').toLowerCase());
      return recipients.includes(artistEmail) && String(message.raw || '').includes(`/split-sheet/sign/${sheetId}/`);
    });
    assert.ok(inviteMail, 'artist invite email should be captured');
    const decodedInvite = String(inviteMail.raw || '').replace(/=\r\n/g, '').replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    const tokenMatch = decodedInvite.match(new RegExp(`/split-sheet/sign/${sheetId}/([^"'\\s<>]+)`));
    assert.ok(tokenMatch, 'invite token should be emailed');
    const signerToken = tokenMatch[1];

    const signPage = await fetch(`${app.baseUrl}/split-sheet/sign/${sheetId}/${signerToken}`, {
      headers: { cookie: artist.cookie }
    });
    assert.equal(signPage.status, 200);
    const signHtml = await signPage.text();
    assert.match(signHtml, /Share selected details for this session/);
    assert.match(signHtml, /Rivers Publishing|BMI|Kai Rivers/);
    // Sensitive optional fields stay unchecked until the artist opts in.
    assert.doesNotMatch(signHtml, /value="phone"[^>]*checked|checked[^>]*value="phone"/);
    assert.doesNotMatch(signHtml, /value="address"[^>]*checked|checked[^>]*value="address"/);
    assert.doesNotMatch(signHtml, /value="managementContact"[^>]*checked|checked[^>]*value="managementContact"/);

    const shareFields = ['legalName', 'stageName', 'pro', 'ipi', 'publisherName', 'publisherIpi', 'managementContact', 'preferredCredits', 'role'];
    const shareBody = new URLSearchParams();
    for (const field of shareFields) shareBody.append('shareField', field);
    const share = await fetch(`${app.baseUrl}/split-sheet/sign/${sheetId}/${signerToken}/passport-share`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: app.baseUrl,
        cookie: artist.cookie
      },
      body: shareBody
    });
    assert.equal(share.status, 302);
    const shareLocation = share.headers.get('location') || '';
    assert.match(shareLocation, /passport=shared/);
    const afterShareUrl = shareLocation.startsWith('http') ? shareLocation : `${app.baseUrl}${shareLocation}`;

    const afterShare = await fetch(afterShareUrl, {
      headers: { cookie: artist.cookie }
    });
    const afterHtml = await afterShare.text();
    assert.match(afterHtml, /Selected passport details were applied/);
    assert.match(afterHtml, /value="Kai Rivers"/);
    assert.match(afterHtml, /value="KAI"/);
    assert.match(afterHtml, /name="pro"[^>]*value="BMI"|value="BMI"/);
    assert.match(afterHtml, /Preferred credits|Management contact/);
    assert.match(afterHtml, /team@kai\.example|Kai Rivers/);

    // Signed-out invite shows the same generic CTA (before signing).
    const signedOut = await fetch(`${app.baseUrl}/split-sheet/sign/${sheetId}/${signerToken}`);
    const signedOutHtml = await signedOut.text();
    assert.match(signedOutHtml, /Use my passport/i);
    assert.doesNotMatch(signedOutHtml, /No passport yet|Share selected details for this session/);

    const resume = await form(`/split-sheet/sign/${sheetId}/${signerToken}/passport-resume`, {
      intent: 'share',
      auth: 'login'
    });
    assert.equal(resume.status, 302);
    const resumeLocation = resume.headers.get('location') || '';
    assert.match(resumeLocation, /\/login\?next=/);
    assert.match(resumeLocation, /passport-resume/);
    assert.doesNotMatch(resumeLocation, new RegExp(signerToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    // Uncheck management contact and re-apply — previously shared value should clear.
    const reShareBody = new URLSearchParams();
    for (const field of shareFields.filter((key) => key !== 'managementContact')) reShareBody.append('shareField', field);
    const reShare = await fetch(`${app.baseUrl}/split-sheet/sign/${sheetId}/${signerToken}/passport-share`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: app.baseUrl,
        cookie: artist.cookie
      },
      body: reShareBody
    });
    assert.equal(reShare.status, 302);
    const cleared = await fetch(
      (reShare.headers.get('location') || '').startsWith('http')
        ? reShare.headers.get('location')
        : `${app.baseUrl}${reShare.headers.get('location')}`,
      { headers: { cookie: artist.cookie } }
    );
    const clearedHtml = await cleared.text();
    // Passport preview may still list the value; the sheet extras must not keep it after uncheck.
    assert.doesNotMatch(clearedHtml, /Management contact:<\/b>\s*team@kai\.example/);
    assert.match(clearedHtml, /value="managementContact">/);
    assert.doesNotMatch(clearedHtml, /value="managementContact" checked/);

    const checksumMatch = clearedHtml.match(/name=["']agreementTermsChecksum["'][^>]*value=["']([^"']+)/)
      || clearedHtml.match(/value=["']([^"']+)["'][^>]*name=["']agreementTermsChecksum["']/);
    assert.ok(checksumMatch);

    const signed = await form(`/split-sheet/sign/${sheetId}/${signerToken}`, {
      legalName: 'Kai Rivers',
      stageName: 'KAI',
      role: 'Artist',
      proMode: 'BMI',
      pro: 'BMI',
      ipiMode: 'Entered',
      ipi: '123456789',
      publisherMode: 'Named',
      publisherName: 'Rivers Publishing',
      publisherIpi: '987654321',
      typedSignatureName: 'Kai Rivers',
      signatureData: signature,
      agreeToSplits: 'yes',
      agreementTermsChecksum: checksumMatch[1]
    }, artist.cookie);
    const successHtml = await signed.text();
    assert.ok([200, 302].includes(signed.status), successHtml.slice(0, 500));
    assert.match(successHtml, /Save these details to your passport|Signature Submitted/);
    assert.match(successHtml, /Preferred credits/);

    // Let fire-and-forget mail / collaborator notify settle before suite teardown closes SMTP.
    await new Promise((resolve) => setTimeout(resolve, 200));
  });

  await suite.test('save-from-signature merges, archived shares fail, and save resume keeps context', async () => {
    const phoneSave = await form('/account/passport', {
      legalName: 'Kai Rivers',
      stageName: 'KAI',
      role: 'Artist',
      phone: '555-0142',
      proMode: 'BMI',
      ipiMode: 'Entered',
      ipi: '123456789',
      publisherMode: 'Named',
      publisherName: 'Rivers Publishing',
      publisherIpi: '987654321',
      managementContact: 'team@kai.example',
      preferredCredits: 'Kai Rivers'
    }, artist.cookie);
    assert.equal(phoneSave.status, 302, await phoneSave.text());

    const created = await json('/api/split-sheets', {
      method: 'POST',
      token: studio.accessToken,
      status: 201,
      body: {
        songTitle: 'Passport Merge Archive',
        date: '2026-03-30',
        allPartiesAgree: true,
        collectSignaturesByInvite: true,
        contributors: [
          {
            legalName: 'Kai Rivers',
            role: 'Artist',
            email: artistEmail,
            writerShare: 50,
            publisherShare: 50
          },
          {
            legalName: 'Studio Host',
            role: 'Producer',
            email: studioEmail,
            writerShare: 50,
            publisherShare: 50
          }
        ]
      }
    });
    const sheetId = created.result.splitSheet.id;
    await new Promise((resolve) => setTimeout(resolve, 250));
    const inviteMail = [...mail.messages].reverse().find((message) => {
      const recipients = (message.recipients || []).map((email) => String(email || '').toLowerCase());
      return recipients.includes(artistEmail) && String(message.raw || '').includes(`/split-sheet/sign/${sheetId}/`);
    });
    assert.ok(inviteMail, 'artist invite email should be captured');
    const decodedInvite = String(inviteMail.raw || '').replace(/=\r\n/g, '').replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    const tokenMatch = decodedInvite.match(new RegExp(`/split-sheet/sign/${sheetId}/([^"'\\s<>]+)`));
    assert.ok(tokenMatch, 'invite token should be emailed');
    const signerToken = tokenMatch[1];

    const shareOnOpen = await fetch(`${app.baseUrl}/split-sheet/sign/${sheetId}/${signerToken}/passport-share`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: app.baseUrl,
        cookie: artist.cookie
      },
      body: new URLSearchParams({ shareField: 'legalName' })
    });
    assert.equal(shareOnOpen.status, 302);
    const sharesAfterOpen = await (await fetch(`${app.baseUrl}/account/passport`, { headers: { cookie: artist.cookie } })).text();
    const grantMentions = (html) => (html.match(new RegExp(sheetId, 'g')) || []).length;
    assert.ok(grantMentions(sharesAfterOpen) >= 1, 'successful share should appear in the owner share history');

    const archive = await form(`/account/split-sheets/${sheetId}/archive`, {}, studio.cookie);
    assert.equal(archive.status, 302);
    const blockedShare = await fetch(`${app.baseUrl}/split-sheet/sign/${sheetId}/${signerToken}/passport-share`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: app.baseUrl,
        cookie: artist.cookie
      },
      body: new URLSearchParams({ shareField: 'stageName' })
    });
    assert.equal(blockedShare.status, 409);
    const sharesAfterBlocked = await (await fetch(`${app.baseUrl}/account/passport`, { headers: { cookie: artist.cookie } })).text();
    assert.equal(grantMentions(sharesAfterBlocked), grantMentions(sharesAfterOpen), 'failed share must not record another grant');

    const createdOpen = await json('/api/split-sheets', {
      method: 'POST',
      token: studio.accessToken,
      status: 201,
      body: {
        songTitle: 'Passport Merge Save',
        date: '2026-03-30',
        allPartiesAgree: true,
        collectSignaturesByInvite: true,
        contributors: [
          {
            legalName: 'Kai Rivers',
            role: 'Artist',
            email: artistEmail,
            writerShare: 50,
            publisherShare: 50
          },
          {
            legalName: 'Studio Host',
            role: 'Producer',
            email: studioEmail,
            writerShare: 50,
            publisherShare: 50
          }
        ]
      }
    });
    const openSheetId = createdOpen.result.splitSheet.id;
    await new Promise((resolve) => setTimeout(resolve, 250));
    const openMail = [...mail.messages].reverse().find((message) => {
      const recipients = (message.recipients || []).map((email) => String(email || '').toLowerCase());
      return recipients.includes(artistEmail) && String(message.raw || '').includes(`/split-sheet/sign/${openSheetId}/`);
    });
    const openDecoded = String(openMail.raw || '').replace(/=\r\n/g, '').replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    const openToken = openDecoded.match(new RegExp(`/split-sheet/sign/${openSheetId}/([^"'\\s<>]+)`))[1];
    const openPage = await fetch(`${app.baseUrl}/split-sheet/sign/${openSheetId}/${openToken}`);
    const openHtml = await openPage.text();
    const checksumMatch = openHtml.match(/name=["']agreementTermsChecksum["'][^>]*value=["']([^"']+)/)
      || openHtml.match(/value=["']([^"']+)["'][^>]*name=["']agreementTermsChecksum["']/);
    assert.ok(checksumMatch);

    const signed = await form(`/split-sheet/sign/${openSheetId}/${openToken}`, {
      legalName: 'Kai Rivers',
      stageName: 'KAI',
      role: 'Artist',
      proMode: 'BMI',
      pro: 'BMI',
      ipiMode: 'Entered',
      ipi: '123456789',
      publisherMode: 'Named',
      publisherName: 'Rivers Publishing',
      publisherIpi: '987654321',
      typedSignatureName: 'Kai Rivers',
      signatureData: signature,
      agreeToSplits: 'yes',
      agreementTermsChecksum: checksumMatch[1]
    });
    assert.ok([200, 302].includes(signed.status), await signed.text());

    const mergeSave = await form('/account/passport/save-from-signature', {
      submissionId: openSheetId,
      signerToken: openToken
    }, artist.cookie);
    assert.equal(mergeSave.status, 302);
    const owned = await json('/api/passport', { token: artist.accessToken });
    assert.equal(owned.result.passport.phone, '555-0142', 'merge keeps passport fields the sign form left blank');
    assert.equal(owned.result.passport.managementContact, 'team@kai.example');

    const saveResume = await form(`/split-sheet/sign/${openSheetId}/${openToken}/passport-resume`, {
      intent: 'save',
      auth: 'login'
    });
    assert.equal(saveResume.status, 302);
    const saveResumeLocation = saveResume.headers.get('location') || '';
    assert.match(saveResumeLocation, /\/login\?next=/);
    assert.match(saveResumeLocation, /passport-resume/);
    assert.doesNotMatch(saveResumeLocation, new RegExp(openToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    const resumeCookie = cookieFrom(saveResume);
    const login = await form('/login', {
      email: artistEmail,
      password,
      next: '/account/passport-resume'
    }, resumeCookie);
    assert.equal(login.status, 302);
    assert.match(login.headers.get('location') || '', /passport-resume/);
    const resumed = await fetch(`${app.baseUrl}/account/passport-resume`, {
      redirect: 'manual',
      headers: { cookie: cookieFrom(login) || resumeCookie }
    });
    assert.equal(resumed.status, 302);
    assert.match(resumed.headers.get('location') || '', /saved_from_signature/);

    await new Promise((resolve) => setTimeout(resolve, 200));
  });
});
