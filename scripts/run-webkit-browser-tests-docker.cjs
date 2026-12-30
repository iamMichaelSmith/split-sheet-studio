#!/usr/bin/env node
/**
 * Run browser-signing tests inside the official Playwright image so WebKit
 * works on hosts (for example Debian 13) that lack matching system libraries.
 */
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const playwrightVersion = (() => {
  try {
    return require(path.join(root, "node_modules/playwright/package.json")).version;
  } catch {
    return "1.49.1";
  }
})();
const image = `mcr.microsoft.com/playwright:v${playwrightVersion}-jammy`;
const docker = spawnSync("docker", ["version"], { encoding: "utf8" });
if (docker.status !== 0) {
  console.error("Docker is required for npm run test:browser:webkit:docker");
  console.error(docker.stderr || docker.stdout || docker.error?.message);
  process.exit(1);
}

const inner = [
  "npm ci",
  "npx playwright install webkit",
  "npm run test:browser"
].join(" && ");

const args = [
  "run",
  "--rm",
  "-v",
  `${root}:/work`,
  "-w",
  "/work",
  image,
  "bash",
  "-lc",
  inner
];

console.log(`Using ${image}`);
const result = spawnSync("docker", args, { stdio: "inherit", cwd: root });
process.exit(result.status ?? 1);
