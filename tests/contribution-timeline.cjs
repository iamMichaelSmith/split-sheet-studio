const assert = require('node:assert/strict');
const test = require('node:test');
const {
  attachContributionTimeline,
  contributionTimelineDisclaimer,
  contributionTimelineEnabled,
  contributionTimelineReviewLocals,
  normalizeContributionTimeline,
  parseContributionTimelineFromFlatFields
} = require('../services/contribution-timeline');
const { startApp } = require('./helpers/isolated-app.cjs');
const { startSmtpSink, emailToken } = require('./helpers/smtp-sink.cjs');

const password = 'Timeline-feature-password-123';

const demoTimeline = [
  { sessionTime: '00:00', contributor: 'Producer', description: 'Original instrumental' },
  { sessionTime: '00:18', contributor: 'Artist', description: 'First verse' },
  { sessionTime: '00:45', contributor: 'Songwriter', description: 'Chorus melody' }
];

function cookieHeader(response) {
  const raw = response.headers.getSetCookie?.() || [];
  if (raw.length) return raw.map((value) => value.split(';')[0]).join('; ');
  const single = response.headers.get('set-cookie');
  return single ? single.split(';')[0] : '';
}

test('contribution timeline helpers keep ownership out of scope', () => {
  assert.equal(contributionTimelineEnabled({ CONTRIBUTION_TIMELINE_ENABLED: 'true' }), true);
  assert.equal(contributionTimelineEnabled({ CONTRIBUTION_TIMELINE_ENABLED: 'false' }), false);
  assert.match(contributionTimelineDisclaimer(), /do not set ownership/i);

  const normalized = normalizeContributionTimeline([
    { time: '01:12', name: 'Co-producer', note: 'Bass arrangement' },
    { sessionTime: '', contributor: '', description: '' },
    { sessionTime: '01:38', contributor: 'Featured artist', description: 'Second verse' }
  ]);
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].sessionTime, '01:12');
  assert.equal(normalized[0].contributor, 'Co-producer');

  const fromFlat = parseContributionTimelineFromFlatFields({
    contributionSessionTime: ['00:00', '00:45'],
    contributionContributor: ['Producer', 'Songwriter'],
    contributionDescription: ['Original instrumental', 'Chorus melody']
  });
  assert.equal(fromFlat.length, 2);

  const stripped = attachContributionTimeline({ songTitle: 'Night Drive', contributionTimeline: demoTimeline }, {
    contributionTimeline: demoTimeline
  }, { enabled: false });
  assert.equal(stripped.contributionTimeline, undefined);

  const payload = attachContributionTimeline({ songTitle: 'Night Drive' }, {
    contributionTimeline: demoTimeline
  }, { enabled: true });
  assert.equal(payload.contributionTimeline.length, 3);
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'writerShare'), false);

  const review = contributionTimelineReviewLocals({
    contributionTimeline: demoTimeline
  });
  assert.equal(review.contributionTimeline.length, 3);
  assert.equal(review.hasContributionTimeline, true);
  assert.match(review.contributionTimelineDisclaimer, /do not set ownership/i);
});

test('API export and CSRF-protected web create keep timeline as review-only notes', async (suite) => {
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

  async function json(route, { method = 'GET', body, token, status = 200 } = {}) {
    const response = await fetch(app.baseUrl + route, {
      method,
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {})
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const result = await response.json();
    assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(result)}`);
    return result;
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

  async function form(route, body, cookie, origin = app.baseUrl) {
    return fetch(app.baseUrl + route, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin,
        ...(cookie ? { cookie } : {})
      },
      body: encodeForm(body)
    });
  }

  const email = `timeline-owner-${Date.now()}@example.test`;
  const registered = await json('/api/auth/register', {
    method: 'POST',
    status: 201,
    body: { email, password, displayName: 'Timeline Owner' }
  });
  const verifyToken = emailToken(mail.messages.at(-1), 'verify-email');
  assert.ok(verifyToken, 'verification email token');
  await json('/api/auth/verify-email', { method: 'POST', body: { token: verifyToken } });

  const adminLogin = await form('/admin/login', {
    username: app.environment.ADMIN_USER,
    password: app.environment.ADMIN_PASS
  });
  assert.equal(adminLogin.status, 302);
  const adminCookie = cookieHeader(adminLogin);
  assert.ok(adminCookie, 'admin session cookie');
  const planResponse = await form(`/admin/users/${registered.user.id}/plan`, {
    planKey: 'creator'
  }, adminCookie);
  assert.equal(planResponse.status, 302);

  const login = await json('/api/auth/login', { method: 'POST', body: { email, password } });
  assert.ok(login.accessToken);

  const me = await json('/api/me', { token: login.accessToken });
  assert.equal(me.features.contributionTimeline, true);

  const created = await json('/api/split-sheets', {
    method: 'POST',
    status: 201,
    token: login.accessToken,
    body: {
      songTitle: 'Midnight Rights Session',
      date: '2026-08-24',
      sessionLocation: 'Blak Marigold Studio',
      allPartiesAgree: true,
      collectSignaturesByInvite: true,
      contributionTimeline: demoTimeline,
      contributors: [
        {
          legalName: 'Avery Stone',
          role: 'Writer',
          email: 'avery-timeline@example.test',
          writerShare: 50,
          publisherShare: 50
        },
        {
          legalName: 'Jordan Reed',
          role: 'Producer',
          email: 'jordan-timeline@example.test',
          writerShare: 50,
          publisherShare: 50
        }
      ]
    }
  });
  const sheetId = created.splitSheet.id;
  assert.ok(sheetId);

  const detail = await json(`/api/split-sheets/${sheetId}`, { token: login.accessToken });
  const timeline = detail.splitSheet?.payload?.contributionTimeline;
  assert.ok(Array.isArray(timeline) && timeline.length === 3, 'timeline persisted on payload');
  assert.equal(timeline[1].contributor, 'Artist');

  const inviteTokens = [];
  const invitePattern = new RegExp(`/split-sheet/sign/${sheetId}/([^"'\\s<>]+)`, 'g');
  for (const message of mail.messages) {
    const raw = String(message.raw || '').replace(/=\r\n/g, '').replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    let match;
    while ((match = invitePattern.exec(raw))) {
      if (!inviteTokens.includes(match[1])) inviteTokens.push(match[1]);
    }
  }
  assert.ok(inviteTokens.length >= 1, 'invite link present');

  const signPage = await fetch(`${app.baseUrl}/split-sheet/sign/${sheetId}/${inviteTokens[0]}`);
  const signHtml = await signPage.text();
  assert.match(signHtml, /Contribution timeline/i);
  assert.match(signHtml, /Original instrumental/);
  assert.match(signHtml, /do not set ownership percentages/i);

  const webLogin = await form('/login', { email, password, next: '/split-sheet' });
  assert.equal(webLogin.status, 302);
  const webCookie = cookieHeader(webLogin);

  const blocked = await form('/split-sheet', {
    songTitle: 'Blocked Timeline',
    date: '2026-08-24',
    allPartiesAgree: 'yes',
    collectSignaturesByInvite: 'yes',
    contributionSessionTime: '00:00',
    contributionContributor: 'Producer',
    contributionDescription: 'Original instrumental',
    legalName: ['Avery Stone', 'Jordan Reed'],
    role: ['Writer', 'Producer'],
    email: ['avery-form@example.test', 'jordan-form@example.test'],
    writerShare: ['50', '50'],
    publisherShare: ['50', '50']
  }, webCookie, 'https://attacker.example');
  assert.equal(blocked.status, 403);

  const accepted = await form('/split-sheet', {
    songTitle: 'Form Timeline Session',
    date: '2026-08-24',
    allPartiesAgree: 'yes',
    collectSignaturesByInvite: 'yes',
    contributionSessionTime: ['00:00', '00:45'],
    contributionContributor: ['Producer', 'Songwriter'],
    contributionDescription: ['Original instrumental', 'Chorus melody'],
    legalName: ['Avery Stone', 'Jordan Reed'],
    role: ['Writer', 'Producer'],
    email: ['avery-form2@example.test', 'jordan-form2@example.test'],
    writerShare: ['50', '50'],
    publisherShare: ['50', '50'],
    recipientEmails: ['avery-form2@example.test']
  }, webCookie, app.baseUrl);
  assert.ok([200, 302, 303].includes(accepted.status), `expected create success, got ${accepted.status}`);
  if (accepted.status === 200) {
    const acceptedHtml = await accepted.text();
    assert.match(acceptedHtml, /Form Timeline Session|Signature invites sent|Split Sheet/i);
  }
});

test('API create does not persist timeline when feature flag is off', async (suite) => {
  const mail = await startSmtpSink();
  const app = await startApp({
    ...mail.environment,
    CONTRIBUTION_TIMELINE_ENABLED: 'false'
  });
  suite.after(async () => {
    await app.stop();
    await mail.stop();
  });

  async function form(route, body, cookie, origin = app.baseUrl) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(body || {})) {
      if (Array.isArray(value)) {
        for (const item of value) params.append(key, String(item));
      } else if (value !== undefined && value !== null) {
        params.append(key, String(value));
      }
    }
    return fetch(app.baseUrl + route, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin,
        ...(cookie ? { cookie } : {})
      },
      body: params
    });
  }

  async function json(route, { method = 'GET', body, token, status = 200 } = {}) {
    const response = await fetch(app.baseUrl + route, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {})
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const result = await response.json();
    assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(result)}`);
    return result;
  }

  const email = `timeline-off-${Date.now()}@example.test`;
  const registered = await json('/api/auth/register', {
    method: 'POST',
    status: 201,
    body: { email, password, displayName: 'Timeline Off' }
  });
  const verifyToken = emailToken(mail.messages.at(-1), 'verify-email');
  assert.ok(verifyToken);
  await json('/api/auth/verify-email', { method: 'POST', body: { token: verifyToken } });

  const adminLogin = await form('/admin/login', {
    username: app.environment.ADMIN_USER,
    password: app.environment.ADMIN_PASS
  });
  assert.equal(adminLogin.status, 302);
  const adminCookie = cookieHeader(adminLogin);
  const planResponse = await form(`/admin/users/${registered.user.id}/plan`, { planKey: 'creator' }, adminCookie);
  assert.equal(planResponse.status, 302);

  const login = await json('/api/auth/login', { method: 'POST', body: { email, password } });
  const me = await json('/api/me', { token: login.accessToken });
  assert.equal(me.features.contributionTimeline, false);

  const created = await json('/api/split-sheets', {
    method: 'POST',
    status: 201,
    token: login.accessToken,
    body: {
      songTitle: 'Flag Off Session',
      date: '2026-08-24',
      allPartiesAgree: true,
      collectSignaturesByInvite: true,
      contributionTimeline: demoTimeline,
      contributors: [
        {
          legalName: 'Avery Stone',
          role: 'Writer',
          email: 'avery-off@example.test',
          writerShare: 50,
          publisherShare: 50
        },
        {
          legalName: 'Jordan Reed',
          role: 'Producer',
          email: 'jordan-off@example.test',
          writerShare: 50,
          publisherShare: 50
        }
      ]
    }
  });

  const detail = await json(`/api/split-sheets/${created.splitSheet.id}`, { token: login.accessToken });
  assert.equal(detail.splitSheet?.payload?.contributionTimeline, undefined);
});
