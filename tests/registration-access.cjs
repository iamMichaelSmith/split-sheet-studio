const assert = require("node:assert/strict");
const { describe, test } = require("node:test");
const { startApp } = require("./helpers/isolated-app.cjs");
const { startSmtpSink } = require("./helpers/smtp-sink.cjs");

const password = "Isolated-release-password-123";
const signature = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAI0lEQVR42mMQERH5f2KLxn9yaQZKNINohlEXjLpg1AWDxAUAAHPvELQ+St8AAAAASUVORK5CYII=";

async function json(baseUrl, pathName, { method = "GET", token, body, status = 200 } = {}) {
  const response = await fetch(`${baseUrl}${pathName}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await response.json();
  assert.equal(response.status, status, `${method} ${pathName}: ${JSON.stringify(data)}`);
  return data;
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

describe("registration access and check-in security", () => {
  test("registration summary/csv IDOR and MLC plan gate", async () => {
    const mail = await startSmtpSink();
    const app = await startApp({
      ...mail.environment,
      REQUIRE_EMAIL_VERIFICATION: "false",
      OWNER_EMAIL: "reg-owner@example.test",
      OWNER_PASSWORD: password,
      OWNER_PLAN_KEY: "creator"
    });
    try {
      const ownerLogin = await json(app.baseUrl, "/api/auth/login", {
        method: "POST",
        body: { email: "reg-owner@example.test", password }
      });
      const created = await json(app.baseUrl, "/api/split-sheets", {
        method: "POST",
        token: ownerLogin.accessToken,
        status: 201,
        body: {
          songTitle: "Register Me",
          date: "2026-12-30",
          rightsScope: "composition",
          iswc: "T-123.456.789-0",
          allPartiesAgree: true,
          contributors: [
            {
              legalName: "Owner Writer",
              email: "reg-owner@example.test",
              role: "songwriter",
              pro: "ASCAP",
              ipi: "111111111",
              publisherName: "Owner Pub",
              publisherIpi: "222222222",
              writerShare: 50,
              publisherShare: 50,
              masterShare: 0,
              signatureMode: "in_studio",
              typedSignatureName: "Owner Writer",
              signatureData: signature
            },
            {
              legalName: "Friend Writer",
              email: "friend-reg@example.test",
              role: "producer",
              pro: "BMI",
              ipi: "333333333",
              publisherName: "Friend Pub",
              publisherIpi: "444444444",
              writerShare: 50,
              publisherShare: 50,
              masterShare: 0,
              signatureMode: "in_studio",
              typedSignatureName: "Friend Writer",
              signatureData: signature
            }
          ]
        }
      });
      const id = created.splitSheet.id;
      const cookie = await formLogin(app.baseUrl, "reg-owner@example.test", password);
      const summary = await fetch(`${app.baseUrl}/account/split-sheets/${id}/registration`, { headers: { cookie } });
      assert.equal(summary.status, 200);
      const html = await summary.text();
      assert.match(html, /Registration summary/);
      assert.match(html, /ASCAP/);
      assert.match(html, /Not legal advice/i);

      const csv = await fetch(`${app.baseUrl}/account/split-sheets/${id}/registration.csv`, { headers: { cookie } });
      assert.equal(csv.status, 200);
      assert.match(await csv.text(), /Owner Writer/);

      await json(app.baseUrl, "/api/auth/register", {
        method: "POST",
        status: 201,
        body: { email: "reg-outsider@example.test", password, displayName: "Outsider" }
      });
      const outsiderCookie = await formLogin(app.baseUrl, "reg-outsider@example.test", password);
      const denied = await fetch(`${app.baseUrl}/account/split-sheets/${id}/registration`, { headers: { cookie: outsiderCookie } });
      assert.equal(denied.status, 403);
      const deniedCsv = await fetch(`${app.baseUrl}/account/split-sheets/${id}/registration.csv`, { headers: { cookie: outsiderCookie } });
      assert.equal(deniedCsv.status, 403);

      const mlc = await fetch(`${app.baseUrl}/account/exports/mlc-ready.csv`, { headers: { cookie } });
      assert.equal(mlc.status, 200);
      assert.match(await mlc.text(), /Work Title/);
    } finally {
      await app.stop();
      await mail.stop();
    }
  });

  test("free plan is redirected away from MLC bulk export", async () => {
    const mail = await startSmtpSink();
    const app = await startApp({
      ...mail.environment,
      REQUIRE_EMAIL_VERIFICATION: "false",
      OWNER_EMAIL: "free-reg@example.test",
      OWNER_PASSWORD: password,
      OWNER_PLAN_KEY: "free"
    });
    try {
      const cookie = await formLogin(app.baseUrl, "free-reg@example.test", password);
      const response = await fetch(`${app.baseUrl}/account/exports/mlc-ready.csv`, {
        headers: { cookie },
        redirect: "manual"
      });
      assert.equal(response.status, 302);
      assert.match(response.headers.get("location") || "", /tab=plans/);
    } finally {
      await app.stop();
      await mail.stop();
    }
  });

  test("check-in flow rejects bad tokens and supports owner lock", async () => {
    const mail = await startSmtpSink();
    const app = await startApp({
      ...mail.environment,
      REQUIRE_EMAIL_VERIFICATION: "false",
      OWNER_EMAIL: "checkin-owner@example.test",
      OWNER_PASSWORD: password,
      OWNER_PLAN_KEY: "studio_pro"
    });
    try {
      const cookie = await formLogin(app.baseUrl, "checkin-owner@example.test", password);
      const start = await fetch(`${app.baseUrl}/split-sheet/check-in`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: app.baseUrl,
          cookie
        },
        body: new URLSearchParams({
          songTitle: "Booth Check-In",
          date: "2026-12-30",
          rightsScope: "composition",
          notes: "Room B"
        }).toString(),
        redirect: "manual"
      });
      assert.equal(start.status, 302);
      const boardPath = start.headers.get("location");
      assert.match(boardPath, /\/split-sheet\/check-in\//);
      const id = boardPath.split("/").pop();

      const board = await fetch(`${app.baseUrl}${boardPath}`, { headers: { cookie } });
      assert.equal(board.status, 200);
      const boardHtml = await board.text();
      assert.match(boardHtml, /Booth Check-In/);
      const tokenMatch = boardHtml.match(/id="checkinShortLink"[^>]*value="[^"]+\/split-sheet\/check-in\/[^/"]+\/([A-Za-z0-9_-]+)"/)
        || boardHtml.match(/value="[^"]+\/split-sheet\/check-in\/[^/"]+\/([A-Za-z0-9_-]+)"/);
      assert.ok(tokenMatch, "check-in token should appear on owner board");
      const token = tokenMatch[1];
      assert.notEqual(token, "lock");
      assert.notEqual(token, "status");
      assert.notEqual(token, "close");

      const bad = await fetch(`${app.baseUrl}/split-sheet/check-in/${id}/not-the-real-token-value-xxxxxx`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: app.baseUrl
        },
        body: new URLSearchParams({
          legalName: "Bad",
          email: "bad@example.test",
          role: "writer"
        }).toString()
      });
      assert.ok([403, 410].includes(bad.status));

      for (const person of [
        ["Ada One", "ada@example.test"],
        ["Bea Two", "bea@example.test"],
        ["Cy Three", "cy@example.test"]
      ]) {
        const join = await fetch(`${app.baseUrl}/split-sheet/check-in/${id}/${token}`, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            origin: app.baseUrl
          },
          body: new URLSearchParams({
            legalName: person[0],
            email: person[1],
            role: "songwriter",
            pro: "ASCAP",
            ipi: "123"
          }).toString()
        });
        const joinHtml = await join.text();
        assert.equal(join.status, 200, joinHtml);
        assert.match(joinHtml, /checked in/i);
      }

      const status = await fetch(`${app.baseUrl}/split-sheet/check-in/${id}/status`, { headers: { cookie } });
      assert.equal(status.status, 200);
      const roster = await status.json();
      assert.equal(roster.roster.length, 3);

      const shares = new URLSearchParams({ rightsScope: "composition" });
      const ids = roster.roster.map((p) => p.id);
      shares.set(`writerShare_${ids[0]}`, "34");
      shares.set(`publisherShare_${ids[0]}`, "34");
      shares.set(`masterShare_${ids[0]}`, "0");
      shares.set(`writerShare_${ids[1]}`, "33");
      shares.set(`publisherShare_${ids[1]}`, "33");
      shares.set(`masterShare_${ids[1]}`, "0");
      shares.set(`writerShare_${ids[2]}`, "33");
      shares.set(`publisherShare_${ids[2]}`, "33");
      shares.set(`masterShare_${ids[2]}`, "0");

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
      const lockedBoard = await fetch(`${app.baseUrl}/split-sheet/check-in/${id}`, { headers: { cookie } });
      const lockedHtml = await lockedBoard.text();
      assert.match(lockedHtml, /Locked|Signing|signing/i);
    } finally {
      await app.stop();
      await mail.stop();
    }
  });
});
