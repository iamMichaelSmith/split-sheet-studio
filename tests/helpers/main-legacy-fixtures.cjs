const { spawn, execSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { availablePort, testEnvironment } = require("./isolated-app.cjs");

const REPO_ROOT = path.resolve(__dirname, "../..");
const SIGNATURE_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAI0lEQVR42mMQERH5f2KLxn9yaQZKNINohlEXjLpg1AWDxAUAAHPvELQ+St8AAAAASUVORK5CYII=";

function resolveMainRef() {
  for (const ref of ["main", "origin/main"]) {
    try {
      execSync(`git rev-parse --verify ${ref}`, { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] });
      return ref;
    } catch {}
  }
  execSync("git fetch --no-tags --depth=1 origin main", { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] });
  return "FETCH_HEAD";
}

function extractMainTree() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sss-main-src-"));
  const ref = resolveMainRef();
  execSync(`git archive ${ref} | tar -x -C "${directory}"`, {
    cwd: REPO_ROOT,
    stdio: ["ignore", "pipe", "pipe"]
  });
  return directory;
}

async function startMainApp(overrides = {}) {
  const sourceDir = extractMainTree();
  const port = await availablePort();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sss-main-data-"));
  const baseUrl = `http://127.0.0.1:${port}`;
  const environment = testEnvironment({
    PORT: String(port),
    PUBLIC_BASE_URL: baseUrl,
    DATA_DIR: directory,
    DB_PATH: path.join(directory, "app.db"),
    NODE_PATH: path.join(REPO_ROOT, "node_modules"),
    REQUIRE_EMAIL_VERIFICATION: "false",
    CSRF_PROTECTION_ENABLED: "true",
    ...overrides
  });
  const child = spawn(process.execPath, [path.join(sourceDir, "server.js")], {
    cwd: sourceDir,
    env: environment,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  child.stdout.on("error", () => {});
  child.stderr.on("error", () => {});
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`main app exited: ${output}`);
    try {
      const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1000) });
      await response.arrayBuffer().catch(() => {});
      if (response.ok) {
        return {
          baseUrl,
          directory,
          sourceDir,
          environment,
          async stop() {
            if (child.exitCode === null) {
              child.kill();
              await new Promise((resolve) => child.once("exit", resolve));
            }
            child.stdout?.destroy();
            child.stderr?.destroy();
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        };
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill();
  throw new Error(`main app did not start: ${output}`);
}

async function login(baseUrl, email, password) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password })
  });
  const body = await response.json();
  if (response.status !== 200) throw new Error(`main login failed: ${JSON.stringify(body)}`);
  return body.accessToken;
}

async function createSheet(baseUrl, token, body) {
  const response = await fetch(`${baseUrl}/api/split-sheets`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body)
  });
  const text = await response.text();
  if (response.status !== 201) throw new Error(`main create failed ${response.status}: ${text.slice(0, 400)}`);
  return JSON.parse(text).splitSheet;
}

async function webLoginCookie(baseUrl, email, password) {
  const webLogin = await fetch(`${baseUrl}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: baseUrl },
    body: new URLSearchParams({ email, password, next: "/account" }).toString()
  });
  await webLogin.arrayBuffer();
  return (webLogin.headers.getSetCookie?.() || [])
    .map((row) => row.split(";")[0])
    .join("; ")
    || String(webLogin.headers.get("set-cookie") || "").split(",").map((part) => part.split(";")[0].trim()).filter(Boolean).join("; ");
}

async function signInviteMain(baseUrl, sheet, email, legalName, mailMessages, cookie = "") {
  let token = sheet.payload.contributors.find((row) => row.email === email)?.signerToken || null;
  if (!token) {
    for (const message of mailMessages || []) {
      const decoded = String(message.raw || "").replace(/=\r\n/g, "").replace(/=([\dA-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      const match = decoded.match(new RegExp(`/split-sheet/sign/${sheet.id}/([^"'\\s<>]+)`));
      if (match && decoded.toLowerCase().includes(email.toLowerCase())) {
        token = decodeURIComponent(match[1]);
        break;
      }
    }
  }
  if (!token) throw new Error(`main invite token missing for ${email}`);
  const page = await fetch(`${baseUrl}/split-sheet/sign/${sheet.id}/${token}`, {
    headers: cookie ? { cookie } : {}
  });
  const html = await page.text();
  const csrf = html.match(/name=["']_csrf["'][^>]*value=["']([^"']+)/)?.[1]
    || html.match(/value=["']([^"']+)["'][^>]*name=["']_csrf["']/)?.[1]
    || "";
  const submit = await fetch(`${baseUrl}/split-sheet/sign/${sheet.id}/${token}`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: baseUrl,
      ...(cookie ? { cookie } : {})
    },
    body: new URLSearchParams({
      legalName,
      role: sheet.payload.contributors.find((row) => row.email === email)?.role || "Writer",
      email,
      address: "1 Test Street",
      phone: "555-0100",
      pro: "None",
      ipi: "Pending",
      publisherName: "Self-published",
      publisherIpi: "Pending",
      agreeToSplits: "yes",
      typedSignatureName: legalName,
      signatureData: SIGNATURE_PNG,
      ...(csrf ? { _csrf: csrf } : {})
    }).toString()
  });
  const text = await submit.text();
  if (submit.status !== 200) throw new Error(`main sign failed ${submit.status}: ${text.slice(0, 300)}`);
  if (!/Submitted|signature is saved|completed|already submitted/i.test(text)) {
    throw new Error(`main sign did not confirm: ${text.slice(0, 400)}`);
  }
}

module.exports = {
  SIGNATURE_PNG,
  startMainApp,
  login,
  webLoginCookie,
  createSheet,
  signInviteMain
};
