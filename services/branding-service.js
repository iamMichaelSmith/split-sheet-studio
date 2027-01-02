const fs = require("fs");
const path = require("path");

const ALLOWED_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/svg+xml"
]);

const EXT_BY_MIME = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/svg+xml": ".svg"
};

const MAX_LOGO_BYTES = 512 * 1024;
const BANNED_SVG_TAGS = [
  "script",
  "foreignObject",
  "animate",
  "animateTransform",
  "animateMotion",
  "set",
  "use",
  "iframe",
  "object",
  "embed",
  "link",
  "meta",
  "base"
];

function detectMimeFromBuffer(buffer) {
  if (!buffer || buffer.length < 4) return "";
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return "image/png";
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  const head = buffer.slice(0, Math.min(256, buffer.length)).toString("utf8").trim().toLowerCase();
  if (head.startsWith("<?xml") || head.startsWith("<svg")) return "image/svg+xml";
  return "";
}

function sanitizeSvg(content) {
  let svg = String(content || "");
  for (const tag of BANNED_SVG_TAGS) {
    const openClose = new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}\\s*>`, "gi");
    const selfClosing = new RegExp(`<${tag}\\b[^>]*\\/?>`, "gi");
    svg = svg.replace(openClose, "").replace(selfClosing, "");
  }
  // Strip quoted and unquoted event-handler attributes.
  svg = svg.replace(/\s+on[a-zA-Z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/g, "");
  // Strip javascript: and data: URIs from common URL-bearing attributes.
  svg = svg.replace(/\s(?:href|xlink:href|src|action)\s*=\s*(["'])\s*(?:javascript|data)\s*:[^"']*\1/gi, "");
  svg = svg.replace(/\s(?:href|xlink:href|src|action)\s*=\s*(?:javascript|data)\s*:[^\s>]+/gi, "");
  svg = svg.replace(/url\(\s*(['"]?)\s*(?:javascript|data)\s*:/gi, "url($1");
  return svg;
}

function createBrandingService({ dataDir, authService }) {
  const brandingDir = path.join(dataDir, "branding");
  fs.mkdirSync(brandingDir, { recursive: true });

  function logoPathFor(userId, extension) {
    return path.join(brandingDir, `${userId}${extension}`);
  }

  async function getLogoMeta(user) {
    if (!user?.studioLogoPath) return null;
    const absolute = path.isAbsolute(user.studioLogoPath)
      ? user.studioLogoPath
      : path.join(dataDir, user.studioLogoPath);
    if (!fs.existsSync(absolute)) return null;
    return {
      path: absolute,
      relativePath: path.relative(dataDir, absolute).replace(/\\/g, "/"),
      mimeType: user.studioLogoMime || "",
      updatedAt: user.studioLogoUpdatedAt || null
    };
  }

  async function saveStudioLogo(user, { buffer, mimeType, originalName = "" }) {
    if (!user?.id) throw new Error("User required");
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      const error = new Error("Logo file is required.");
      error.statusCode = 400;
      throw error;
    }
    if (buffer.length > MAX_LOGO_BYTES) {
      const error = new Error("Logo must be 512KB or smaller.");
      error.statusCode = 400;
      throw error;
    }

    const detected = detectMimeFromBuffer(buffer);
    if (!detected) {
      const error = new Error("Logo file type could not be verified from its contents.");
      error.statusCode = 400;
      throw error;
    }
    const normalizedMime = detected === "image/jpg" ? "image/jpeg" : detected;
    if (!ALLOWED_MIME.has(normalizedMime)) {
      const error = new Error("Logo must be a PNG, JPG, or SVG file.");
      error.statusCode = 400;
      throw error;
    }
    void mimeType;

    let payload = buffer;
    if (normalizedMime === "image/svg+xml") {
      payload = Buffer.from(sanitizeSvg(buffer.toString("utf8")), "utf8");
    }

    const extension = EXT_BY_MIME[normalizedMime] || path.extname(String(originalName || "")).toLowerCase() || ".png";
    const relativePath = path.join("branding", `${user.id}${extension}`).replace(/\\/g, "/");
    const absolute = path.join(dataDir, relativePath);

    // Remove previous logo variants for this user.
    for (const ext of [".png", ".jpg", ".jpeg", ".svg"]) {
      const prior = logoPathFor(user.id, ext);
      if (prior !== absolute && fs.existsSync(prior)) {
        try { fs.unlinkSync(prior); } catch {}
      }
    }

    fs.writeFileSync(absolute, payload);
    const updated = await authService.updateStudioLogo(user.id, {
      studioLogoPath: relativePath,
      studioLogoMime: normalizedMime,
      studioLogoUpdatedAt: new Date().toISOString()
    });
    return updated;
  }

  async function clearStudioLogo(user) {
    if (!user?.id) return null;
    for (const ext of [".png", ".jpg", ".jpeg", ".svg"]) {
      const prior = logoPathFor(user.id, ext);
      if (fs.existsSync(prior)) {
        try { fs.unlinkSync(prior); } catch {}
      }
    }
    return authService.updateStudioLogo(user.id, {
      studioLogoPath: null,
      studioLogoMime: null,
      studioLogoUpdatedAt: null
    });
  }

  return {
    MAX_LOGO_BYTES,
    ALLOWED_MIME,
    getLogoMeta,
    saveStudioLogo,
    clearStudioLogo,
    detectMimeFromBuffer,
    sanitizeSvg
  };
}

module.exports = {
  createBrandingService,
  detectMimeFromBuffer,
  sanitizeSvg,
  MAX_LOGO_BYTES,
  ALLOWED_MIME
};
