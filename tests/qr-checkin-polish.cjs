const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { describe, test } = require("node:test");
const { startApp } = require("./helpers/isolated-app.cjs");
const { startSmtpSink } = require("./helpers/smtp-sink.cjs");
const {
  splitSheetSongLabel,
  splitSheetVersionSuffix
} = require("../services/split-sheet-version");

const password = "Qr-Polish-Password-123!";
const signature = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAI0lEQVR42mMQERH5f2KLxn9yaQZKNINohlEXjLpg1AWDxAUAAHPvELQ+St8AAAAASUVORK5CYII=";

function decodeMail(raw) {
  return String(raw || "").replace(/=\r\n/g, "").replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function completionMails(messages, sheetId) {
  return messages.filter((row) => {
    const decoded = decodeMail(row.raw);
    return decoded.includes(sheetId) && /Completed Split Sheet|Split Sheet Complete/i.test(decoded);
  });
}

async function formLogin(baseUrl, email, pass) {
  const response = await fetch(`${baseUrl}/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: baseUrl },
    body: new URLSearchParams({ email, password: pass }).toString(),
    redirect: "manual"
  });
  assert.equal(response.status, 302, "login should redirect");
  return response.headers.get("set-cookie").split(";")[0];
}

async function waitFor(predicate, { timeoutMs = 20000, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function startLockedCheckIn(app, cookie, { songTitle, people }) {
  const start = await fetch(`${app.baseUrl}/split-sheet/check-in`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: app.baseUrl,
      cookie
    },
    body: new URLSearchParams({
      songTitle,
      date: "2026-12-30",
      rightsScope: "composition",
      notes: "Polish"
    }).toString(),
    redirect: "manual"
  });
  assert.equal(start.status, 302);
  const id = start.headers.get("location").split("/").pop();
  const board = await fetch(`${app.baseUrl}/split-sheet/check-in/${id}`, { headers: { cookie } });
  const boardHtml = await board.text();
  const tokenMatch = boardHtml.match(/\/split-sheet\/check-in\/[^/"]+\/([A-Za-z0-9_-]+)/);
  assert.ok(tokenMatch, "check-in token");
  const token = tokenMatch[1];
  for (const person of people) {
    const join = await fetch(`${app.baseUrl}/split-sheet/check-in/${id}/${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: app.baseUrl },
      body: new URLSearchParams({
        legalName: person.legalName,
        email: person.email,
        role: person.role,
        pro: "ASCAP",
        ipi: "123",
        publisherName: "Self-published",
        publisherIpi: "N/A"
      }).toString()
    });
    assert.equal(join.status, 200, await join.text());
  }
  const status = await (await fetch(`${app.baseUrl}/split-sheet/check-in/${id}/status`, { headers: { cookie } })).json();
  const shares = new URLSearchParams({ rightsScope: "composition" });
  const share = Math.floor(100 / status.roster.length);
  let assigned = 0;
  status.roster.forEach((person, index) => {
    const value = index === status.roster.length - 1 ? 100 - assigned : share;
    assigned += value;
    shares.set(`writerShare_${person.id}`, String(value));
    shares.set(`publisherShare_${person.id}`, String(value));
    shares.set(`masterShare_${person.id}`, "0");
  });
  const lock = await fetch(`${app.baseUrl}/split-sheet/check-in/${id}/lock`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: app.baseUrl,
      cookie
    },
    body: shares.toString(),
    redirect: "manual"
  });
  assert.equal(lock.status, 302, await lock.text());
  const lockedHtml = await (await fetch(`${app.baseUrl}/split-sheet/check-in/${id}`, { headers: { cookie } })).text();
  const signMatch = lockedHtml.match(/https?:\/\/[^"'<\s]+\/split-sheet\/qr\/[^"'<\s]+/);
  assert.ok(signMatch, "signing QR link");
  return { id, signUrl: signMatch[0].replace(app.baseUrl, "") };
}

async function qrChecksum(baseUrl, signUrl, slot) {
  const page = await fetch(`${baseUrl}${signUrl}?slot=${slot}`);
  const html = await page.text();
  const match = html.match(/name=["']agreementTermsChecksum["'][^>]*value=["']([^"']+)/)
    || html.match(/value=["']([^"']+)["'][^>]*name=["']agreementTermsChecksum["']/);
  assert.ok(match, `QR slot ${slot} checksum`);
  return match[1];
}

async function signQrSlot(baseUrl, signUrl, slot, person) {
  const started = Date.now();
  const response = await fetch(`${baseUrl}${signUrl}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: baseUrl,
      referer: `${baseUrl}${signUrl}`
    },
    body: new URLSearchParams({
      slotIndex: String(slot),
      legalName: person.legalName,
      role: person.role,
      email: person.email,
      pro: "ASCAP",
      ipi: "123",
      publisherName: "Self-published",
      publisherIpi: "N/A",
      agreeToSplits: "yes",
      typedSignatureName: person.legalName,
      signatureData: signature,
      agreementTermsChecksum: await qrChecksum(baseUrl, signUrl, slot)
    }).toString()
  });
  const html = await response.text();
  return { status: response.status, html, elapsedMs: Date.now() - started };
}

describe("QR check-in polish", () => {
  test("missing version is omitted from completion labels", () => {
    assert.equal(splitSheetVersionSuffix({}), "");
    assert.equal(splitSheetVersionSuffix({ version: undefined }), "");
    assert.equal(splitSheetSongLabel("Booth Song", {}), "Song: Booth Song");
    assert.equal(splitSheetVersionSuffix({ version: 1 }), " (v1)");
  });

  test("check-in completion email subject includes (v1)", async () => {
    const mail = await startSmtpSink();
    const app = await startApp({
      ...mail.environment,
      REQUIRE_EMAIL_VERIFICATION: "false",
      OWNER_EMAIL: "checkin-v1@example.test",
      OWNER_PASSWORD: password,
      OWNER_PLAN_KEY: "studio_pro"
    });
    try {
      const cookie = await formLogin(app.baseUrl, "checkin-v1@example.test", password);
      const people = [
        { legalName: "Ada One", email: "ada-v1@example.test", role: "Producer" },
        { legalName: "Bea Two", email: "bea-v1@example.test", role: "Writer" }
      ];
      const sheet = await startLockedCheckIn(app, cookie, { songTitle: "Versioned Booth", people });
      const first = await signQrSlot(app.baseUrl, sheet.signUrl, 0, people[0]);
      assert.equal(first.status, 200, first.html.slice(0, 300));
      const last = await signQrSlot(app.baseUrl, sheet.signUrl, 1, people[1]);
      assert.equal(last.status, 200, last.html.slice(0, 300));
      assert.doesNotMatch(last.html, /vundefined/);

      const login = await fetch(`${app.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "checkin-v1@example.test", password })
      });
      const token = (await login.json()).accessToken;
      const detail = await waitFor(async () => {
        const body = await (await fetch(`${app.baseUrl}/api/split-sheets/${sheet.id}`, {
          headers: { authorization: `Bearer ${token}` }
        })).json();
        return body.splitSheet?.status === "completed" && body.splitSheet?.payload?.auditChecksum ? body.splitSheet : null;
      }, { label: "completed check-in sheet" });
      assert.equal(detail.payload.version, 1);

      const mailRow = await waitFor(() => completionMails(mail.messages, sheet.id)[0], { label: "completion email" });
      const decoded = decodeMail(mailRow.raw);
      assert.match(decoded, /Subject:.*Completed Split Sheet - Versioned Booth \(v1\)/);
      assert.doesNotMatch(decoded, /vundefined/);
      assert.match(decoded, /Song: Versioned Booth \(v1\)/);

      const verify = await fetch(`${app.baseUrl}/verify/split-sheet/${sheet.id}`);
      assert.equal(verify.status, 200);
      assert.match(await verify.text(), /Versioned Booth \(v1\)/);

      const vault = await fetch(`${app.baseUrl}/account?tab=vault`, { headers: { cookie } });
      assert.equal(vault.status, 200);
      assert.match(await vault.text(), /Versioned Booth \(v1\)/);
    } finally {
      await app.stop();
      await mail.stop();
    }
  });

  test("final QR signature returns before delayed completion email and delivers once", async () => {
    const mail = await startSmtpSink({
      delayMs: 7000,
      delayMatch: /Completed Split Sheet|Split Sheet Complete/i
    });
    const app = await startApp({
      ...mail.environment,
      REQUIRE_EMAIL_VERIFICATION: "false",
      OWNER_EMAIL: "checkin-slow@example.test",
      OWNER_PASSWORD: password,
      OWNER_PLAN_KEY: "studio_pro"
    });
    try {
      const cookie = await formLogin(app.baseUrl, "checkin-slow@example.test", password);
      const people = [
        { legalName: "Ada Slow", email: "ada-slow@example.test", role: "Producer" },
        { legalName: "Bea Slow", email: "bea-slow@example.test", role: "Writer" }
      ];
      const sheet = await startLockedCheckIn(app, cookie, { songTitle: "Slow Packet Booth", people });
      const first = await signQrSlot(app.baseUrl, sheet.signUrl, 0, people[0]);
      assert.equal(first.status, 200, first.html.slice(0, 300));

      const last = await signQrSlot(app.baseUrl, sheet.signUrl, 1, people[1]);
      assert.equal(last.status, 200, last.html.slice(0, 400));
      assert.ok(last.elapsedMs < 5000, `final signature response took ${last.elapsedMs}ms`);
      assert.match(last.html, /Finalizing your PDF/);
      assert.equal(completionMails(mail.messages, sheet.id).length, 0, "completion email must not block the signer response");

      const pdfPath = path.join(app.directory, "pdfs", `split-sheet-${sheet.id}-final.pdf`);
      const loginEarly = await fetch(`${app.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "checkin-slow@example.test", password })
      });
      const earlyToken = (await loginEarly.json()).accessToken;
      await waitFor(async () => {
        const body = await (await fetch(`${app.baseUrl}/api/split-sheets/${sheet.id}`, {
          headers: { authorization: `Bearer ${earlyToken}` }
        })).json();
        return fs.existsSync(pdfPath) && body.splitSheet?.payload?.auditChecksum;
      }, { label: "final PDF and checksum" });
      const pdfBytes = fs.readFileSync(pdfPath);
      assert.equal(pdfBytes.subarray(0, 4).toString("utf8"), "%PDF");

      await waitFor(() => completionMails(mail.messages, sheet.id).length >= 1, { timeoutMs: 20000, label: "delayed completion email" });
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(completionMails(mail.messages, sheet.id).length, 1, "completion email must be sent once");
      assert.equal(fs.existsSync(pdfPath), true);
      const again = fs.readFileSync(pdfPath);
      assert.equal(again.equals(pdfBytes), true, "final PDF bytes stay identical");

      const login = await fetch(`${app.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "checkin-slow@example.test", password })
      });
      const token = (await login.json()).accessToken;
      const detail = await (await fetch(`${app.baseUrl}/api/split-sheets/${sheet.id}`, {
        headers: { authorization: `Bearer ${token}` }
      })).json();
      assert.equal(detail.splitSheet.payload.version, 1);
      assert.match(String(detail.splitSheet.payload.auditChecksum || ""), /^[a-f0-9]{64}$/i);
      const auditTypes = (detail.splitSheet.payload.auditTrail || detail.splitSheet.auditTrail || []).map((event) => event.type);
      assert.ok(auditTypes.includes("split-sheet-finalized") || auditTypes.includes("completion-email-sent"));
    } finally {
      await app.stop();
      await mail.stop();
    }
  });
});
