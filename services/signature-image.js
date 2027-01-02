/**
 * Strict signature image validation for invite, QR, and in-studio paths.
 * Accepts PNG or JPEG data URLs only; rejects blank/tiny payloads.
 */

const MAX_DECODED_BYTES = 400 * 1024;
const MIN_DECODED_BYTES = 32;

function parseDataUrl(signatureData) {
  const raw = String(signatureData || "").trim();
  const match = raw.match(/^data:(image\/(?:png|jpeg|jpg));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) return null;
  let mime = match[1].toLowerCase();
  if (mime === "image/jpg") mime = "image/jpeg";
  const base64 = match[2].replace(/\s+/g, "");
  let buffer;
  try {
    buffer = Buffer.from(base64, "base64");
  } catch {
    return null;
  }
  if (!buffer.length) return null;
  return { mime, buffer, dataUrl: `data:${mime};base64,${base64}` };
}

function looksLikePng(buffer) {
  return buffer.length >= 8
    && buffer[0] === 0x89
    && buffer[1] === 0x50
    && buffer[2] === 0x4e
    && buffer[3] === 0x47
    && buffer[4] === 0x0d
    && buffer[5] === 0x0a
    && buffer[6] === 0x1a
    && buffer[7] === 0x0a;
}

function looksLikeJpeg(buffer) {
  return buffer.length >= 3
    && buffer[0] === 0xff
    && buffer[1] === 0xd8
    && buffer[buffer.length - 2] === 0xff
    && buffer[buffer.length - 1] === 0xd9;
}

function pngDimensions(buffer) {
  // IHDR starts at byte 8: length(4) "IHDR"(4) width(4) height(4)
  if (buffer.length < 24) return null;
  if (buffer.toString("ascii", 12, 16) !== "IHDR") return null;
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20)
  };
}

function isLikelyBlankPng(buffer) {
  const size = pngDimensions(buffer);
  if (!size) return buffer.length < 80;
  // Reject 1x1 placeholder drawings while allowing small real signatures.
  return size.width <= 1 && size.height <= 1;
}

function validateSignatureImage(signatureData, { field = "signatureData" } = {}) {
  const parsed = parseDataUrl(signatureData);
  if (!parsed) {
    const error = new Error("Signature must be a PNG or JPEG drawing.");
    error.code = "SIGNATURE_INVALID";
    error.statusCode = 400;
    error.details = { field };
    throw error;
  }
  if (parsed.buffer.length < MIN_DECODED_BYTES || parsed.buffer.length > MAX_DECODED_BYTES) {
    const error = new Error("Signature image is empty or too large.");
    error.code = "SIGNATURE_SIZE";
    error.statusCode = 400;
    error.details = { field };
    throw error;
  }
  const png = looksLikePng(parsed.buffer);
  const jpeg = looksLikeJpeg(parsed.buffer);
  if (parsed.mime === "image/png" && !png) {
    const error = new Error("Signature PNG data is corrupted.");
    error.code = "SIGNATURE_CORRUPT";
    error.statusCode = 400;
    error.details = { field };
    throw error;
  }
  if (parsed.mime === "image/jpeg" && !jpeg) {
    const error = new Error("Signature JPEG data is corrupted.");
    error.code = "SIGNATURE_CORRUPT";
    error.statusCode = 400;
    error.details = { field };
    throw error;
  }
  if (!png && !jpeg) {
    const error = new Error("Signature must be a PNG or JPEG drawing.");
    error.code = "SIGNATURE_INVALID";
    error.statusCode = 400;
    error.details = { field };
    throw error;
  }
  if (png && isLikelyBlankPng(parsed.buffer)) {
    const error = new Error("Draw your signature before submitting.");
    error.code = "SIGNATURE_BLANK";
    error.statusCode = 400;
    error.details = { field };
    throw error;
  }
  return parsed.dataUrl;
}

module.exports = {
  MAX_DECODED_BYTES,
  validateSignatureImage
};
