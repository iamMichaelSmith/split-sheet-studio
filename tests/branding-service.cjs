const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  createBrandingService,
  detectMimeFromBuffer,
  sanitizeSvg
} = require("../services/branding-service");

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

test("detectMimeFromBuffer recognizes PNG JPEG and SVG magic", () => {
  assert.equal(detectMimeFromBuffer(PNG), "image/png");
  assert.equal(detectMimeFromBuffer(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(detectMimeFromBuffer(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>', "utf8")), "image/svg+xml");
  assert.equal(detectMimeFromBuffer(Buffer.from("not-an-image")), "");
});

test("sanitizeSvg strips script handlers and dangerous URIs", () => {
  const dirty = `
<svg xmlns="http://www.w3.org/2000/svg" onclick="alert(1)" onload='evil()'>
  <script>alert(1)</script>
  <foreignObject><div>x</div></foreignObject>
  <use href="javascript:alert(1)"></use>
  <set attributeName="x" to="1"/>
  <animate attributeName="x" from="0" to="1"/>
  <a href="javascript:alert(1)">link</a>
  <image href="data:text/html;base64,YQ=="/>
  <rect width="10" height="10" fill="url(javascript:alert(1))" onmouseover=alert(2) />
</svg>`;
  const clean = sanitizeSvg(dirty);
  assert.doesNotMatch(clean, /<script/i);
  assert.doesNotMatch(clean, /foreignObject/i);
  assert.doesNotMatch(clean, /<use/i);
  assert.doesNotMatch(clean, /<set/i);
  assert.doesNotMatch(clean, /<animate/i);
  assert.doesNotMatch(clean, /\son[a-z]+=/i);
  assert.doesNotMatch(clean, /javascript:/i);
  assert.doesNotMatch(clean, /data:/i);
  assert.match(clean, /<rect/i);
});

test("saveStudioLogo rejects unverified magic bytes instead of trusting client mime", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sss-branding-"));
  const authService = {
    async updateStudioLogo() {
      throw new Error("should not persist invalid logo");
    }
  };
  const branding = createBrandingService({ dataDir, authService });
  await assert.rejects(
    () => branding.saveStudioLogo(
      { id: "user-1" },
      { buffer: Buffer.from("GIF89a-fake"), mimeType: "image/png", originalName: "logo.png" }
    ),
    (error) => error.statusCode === 400 && /could not be verified/i.test(error.message)
  );
});

test("saveStudioLogo accepts PNG and sanitized SVG", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sss-branding-ok-"));
  const saved = [];
  const authService = {
    async updateStudioLogo(id, payload) {
      saved.push({ id, ...payload });
      return { id, ...payload };
    }
  };
  const branding = createBrandingService({ dataDir, authService });
  await branding.saveStudioLogo(
    { id: "user-png" },
    { buffer: PNG, mimeType: "image/gif", originalName: "logo.gif" }
  );
  assert.equal(saved.at(-1).studioLogoMime, "image/png");

  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" onclick="alert(1)"><script>x</script><rect width="1" height="1"/></svg>',
    "utf8"
  );
  await branding.saveStudioLogo(
    { id: "user-svg" },
    { buffer: svg, mimeType: "image/svg+xml", originalName: "logo.svg" }
  );
  assert.equal(saved.at(-1).studioLogoMime, "image/svg+xml");
  const stored = fs.readFileSync(path.join(dataDir, saved.at(-1).studioLogoPath), "utf8");
  assert.doesNotMatch(stored, /<script/i);
  assert.doesNotMatch(stored, /onclick/i);
  assert.match(stored, /<rect/i);
});
