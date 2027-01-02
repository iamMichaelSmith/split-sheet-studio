const zlib = require("node:zlib");

function decodePdfHex(hex) {
  let decoded = "";
  const clean = String(hex || "").replace(/\s+/g, "");
  for (let i = 0; i + 1 < clean.length; i += 2) {
    decoded += String.fromCharCode(parseInt(clean.slice(i, i + 2), 16));
  }
  return decoded;
}

function decodePdfLiteral(source) {
  return String(source || "").replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_, token) => {
    if (token === "n") return "\n";
    if (token === "r") return "\r";
    if (token === "t") return "\t";
    if (token === "b") return "\b";
    if (token === "f") return "\f";
    if (/^[0-7]+$/.test(token)) return String.fromCharCode(parseInt(token, 8));
    return token;
  });
}

function streamDictionary(ascii, streamIdx) {
  const dictEnd = ascii.lastIndexOf(">>", streamIdx);
  const dictStart = dictEnd >= 0 ? ascii.lastIndexOf("<<", dictEnd) : -1;
  if (dictStart < 0 || dictEnd < dictStart) return "";
  return ascii.slice(dictStart, dictEnd + 2);
}

/**
 * Walk real PDF stream objects (`>> stream`) and honor /Length so compressed
 * bytes that happen to contain "endstream" cannot hide later pages.
 */
function inflatePdfStreams(buffer) {
  const raw = Buffer.from(buffer);
  const ascii = raw.toString("latin1");
  const bodies = [];
  const re = />>\s*stream\r?\n/g;
  let match;
  while ((match = re.exec(ascii))) {
    const streamIdx = match.index + match[0].lastIndexOf("stream");
    const dict = streamDictionary(ascii, streamIdx);
    if (/\/Subtype\s*\/Image/.test(dict)) continue;
    let dataStart = streamIdx + 6;
    if (ascii[dataStart] === "\r") dataStart += 1;
    if (ascii[dataStart] === "\n") dataStart += 1;
    const lengthMatch = dict.match(/\/Length\s+(\d+)(?!\s+\d+\s+R)/);
    let data;
    if (lengthMatch) {
      const length = Number(lengthMatch[1]);
      data = raw.subarray(dataStart, dataStart + length);
      re.lastIndex = Math.max(re.lastIndex, dataStart + length);
    } else {
      const end = ascii.indexOf("endstream", dataStart);
      if (end < 0) break;
      data = raw.subarray(dataStart, end);
    }
    try {
      bodies.push(zlib.inflateSync(data).toString("latin1"));
    } catch {
      bodies.push(Buffer.from(data).toString("latin1"));
    }
  }
  if (!bodies.length) bodies.push(raw.toString("latin1"));
  return bodies;
}

function extractPdfPlainText(buffer) {
  const pieces = [];
  for (const body of inflatePdfStreams(buffer)) {
    for (const hex of body.matchAll(/<([0-9A-Fa-f\s]+)>/g)) {
      pieces.push(decodePdfHex(hex[1]));
    }
    for (const literal of body.matchAll(/\((?:\\.|[^\\)])*\)/g)) {
      pieces.push(decodePdfLiteral(literal[0].slice(1, -1)));
    }
  }
  return pieces.join("");
}

module.exports = { extractPdfPlainText, inflatePdfStreams };
