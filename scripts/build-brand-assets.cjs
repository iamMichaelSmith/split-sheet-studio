// Generate every Split Sheet Studio logo, icon and social image from brand/source.
// Usage: npm run brand:build   (requires `sharp`, e.g. `npm install --no-save sharp`)
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');

const root = path.resolve(__dirname, '..');
const sourceDir = path.join(root, 'brand/source');
const SOURCE = path.join(sourceDir, 'avatar-c-pen-nib-waveform.png');
const out = (file) => path.join(root, file);

const INK = '#171311'; // --bm-ink
const GOLD = '#f8d76f'; // --bm-marigold
const GOLD_DEEP = '#c78a33'; // --bm-marigold-deep
const SOURCE_BG = [16, 11, 7];

// Geometry of the 1080x1080 source artwork.
const AXIS_X = 543;
const MARK = { top: 146, bottom: 870, halfWidth: 404 };
const MARK_CY = (MARK.top + MARK.bottom) / 2;

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const smooth = (a, b, v) => {
  const t = clamp01((v - a) / (b - a));
  return t * t * (3 - 2 * t);
};

function write(file, data) {
  fs.mkdirSync(path.dirname(out(file)), { recursive: true });
  fs.writeFileSync(out(file), data);
  console.log(`wrote ${file}`);
}
const png = (input, opts) => sharp(input, opts).png({ compressionLevel: 9 }).toBuffer();

// Separate the gold artwork from the near-black background.
// Solid gold becomes opaque; the surrounding glow becomes low-alpha gold.
async function extractMark() {
  const { data, info } = await sharp(SOURCE).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const red = new Float32Array(width * height);
  for (let i = 0; i < red.length; i++) red[i] = data[i * 3];

  // Local foreground brightness (5x5 max filter), so antialiased edges get the right coverage.
  const maxFilter = (src, step, limit) => {
    const dst = new Float32Array(src.length);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x, pos = step === 1 ? x : y;
        let m = 0;
        for (let k = Math.max(-2, -pos); k <= Math.min(2, limit - 1 - pos); k++) m = Math.max(m, src[i + k * step]);
        dst[i] = m;
      }
    }
    return dst;
  };
  const localMax = maxFilter(maxFilter(red, 1, width), width, height);

  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const r = data[i * 3], g = data[i * 3 + 1], b = data[i * 3 + 2];
      // The glow is strongest where the nib meets the waveform.
      const flare = Math.exp(-(((x - AXIS_X) / 90) ** 2 + ((y - 765) / 70) ** 2));
      const floor = 62 + 78 * flare;
      const ceil = Math.max(floor + 40, Math.min(localMax[i], 200));
      const solid = smooth(floor, ceil, r);

      const glow = clamp01((r - 24) / 260) * 0.55;
      const alpha = solid + glow * (1 - solid);
      if (alpha < 0.01) continue;

      // Un-premultiply edge pixels so no dark fringe remains.
      const lift = solid > 0.05 ? Math.min(2.2, Math.max(1, localMax[i] / Math.max(r, 1))) : 1;
      const w = solid / alpha;
      const mix = (c, glowC) => Math.round(Math.min(255, c * lift) * w + glowC * (1 - w));
      rgba[i * 4] = mix(r, 230);
      rgba[i * 4 + 1] = mix(g, 160);
      rgba[i * 4 + 2] = mix(b, 60);
      rgba[i * 4 + 3] = Math.round(alpha * 255);
    }
  }
  return png(rgba, { raw: { width, height, channels: 4 } });
}

// Square crop of a 1080px canvas, centred on the nib axis.
async function square(canvas, side, size, background) {
  const pad = 400;
  const padded = await sharp(canvas)
    .extend({ top: pad, bottom: pad, left: pad, right: pad, background })
    .png().toBuffer();
  return sharp(padded)
    .extract({ left: Math.round(AXIS_X - side / 2) + pad, top: Math.round(MARK_CY - side / 2) + pad, width: side, height: side })
    .resize(size, size, { kernel: 'lanczos3' })
    .png({ compressionLevel: 9 }).toBuffer();
}

const CLEAR = { r: 0, g: 0, b: 0, alpha: 0 };
const BG = { r: SOURCE_BG[0], g: SOURCE_BG[1], b: SOURCE_BG[2], alpha: 1 };
// Side lengths: TIGHT fills a square; ROUND keeps the waveform ends inside a circle.
const TIGHT = 860;
const ROOMY = 1000;
const ROUND = 1060;

// Simplified small-size mark: bolder nib, thicker stem, fewer and heavier bars.
function simpleMarkSvg({ plate = 'none', tiny = false, scale = 1 } = {}) {
  // The tiny layout sits on a 4-unit grid: 4 units per pixel at 16px.
  const c = 32;
  const slit = tiny ? 0 : 1.7;
  const hole = tiny ? 3 : 3.4;
  const holeY = tiny ? 22 : 22.5;
  const shoulder = tiny ? 14 : 13;
  const stem = tiny ? 4 : 4.6;
  const base = tiny ? 60 : 58;
  const half = (s) => {
    const X = (d) => (c + s * d).toFixed(2);
    return `M${X(slit)} 4 C${X(slit + 2.2)} 11 ${X(shoulder - 5)} 17.5 ${X(shoulder)} 22.5 ` +
      `C${X(shoulder - 4.5)} 27 ${X(stem + 0.6)} 31.5 ${X(stem)} 39 L${X(stem)} ${base} L${X(slit)} ${base} Z`;
  };
  const mid = tiny ? 50 : 49;
  const bars = tiny
    ? [[10, 4, 20], [18, 4, 12]]
    : [[10.6, 4.4, 19], [18.2, 4.4, 12.5], [25.8, 4.4, 6.5]];
  const barSvg = bars.flatMap(([d, w, h]) => [-1, 1].map((s) =>
    `<rect x="${(c + s * d - w / 2).toFixed(2)}" y="${(mid - h / 2).toFixed(2)}" width="${w}" height="${h}" rx="${tiny ? 0.5 : (w / 2).toFixed(2)}"/>`)).join('\n      ');

  const plates = {
    none: '',
    rounded: `<rect width="64" height="64" rx="${tiny ? 8 : 12}" fill="${INK}"/>`
  };
  const t = tiny ? '' : `translate(32 32) scale(${scale}) translate(-32 -31)`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 64 64">
  <defs>
    <linearGradient id="gold" gradientUnits="userSpaceOnUse" x1="0" y1="4" x2="0" y2="60">
      <stop offset="0" stop-color="#fbe08a"/><stop offset="0.55" stop-color="#f2c45c"/><stop offset="1" stop-color="#dc9f3c"/>
    </linearGradient>
    <mask id="cut" maskUnits="userSpaceOnUse" x="0" y="0" width="64" height="64">
      <rect width="64" height="64" fill="#fff"/><circle cx="${c}" cy="${holeY}" r="${hole}" fill="#000"/>
    </mask>
  </defs>
  ${plates[plate]}
  <g transform="${t}" fill="url(#gold)">
    <g mask="url(#cut)"><path d="${half(-1)}"/><path d="${half(1)}"/></g>
    <g>
      ${barSvg}
    </g>
  </g>
</svg>
`;
}

const renderSvg = (svg, size) => sharp(Buffer.from(svg), { density: 144 })
  .resize(size, size, { kernel: 'lanczos3' }).png({ compressionLevel: 9 }).toBuffer();

const simpleIcon = (size, plate = 'rounded') =>
  renderSvg(simpleMarkSvg({ plate, tiny: size === 16, scale: 0.96 }), size);

async function roundCorners(buf, size) {
  const mask = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><rect width="${size}" height="${size}" rx="${size * 0.1875}"/></svg>`);
  return sharp(buf).ensureAlpha().composite([{ input: mask, blend: 'dest-in' }]).png({ compressionLevel: 9 }).toBuffer();
}

// ICO container: 32-bit BMP frames below 256px, PNG at 256px, for broad Windows compatibility.
async function ico(frames) {
  const entries = [];
  for (const { size, buf } of frames) {
    let data = buf;
    if (size < 256) {
      const raw = await sharp(buf).ensureAlpha().raw().toBuffer();
      const maskRow = Math.ceil(size / 32) * 4;
      data = Buffer.alloc(40 + size * size * 4 + maskRow * size);
      data.writeUInt32LE(40, 0);
      data.writeInt32LE(size, 4);
      data.writeInt32LE(size * 2, 8);
      data.writeUInt16LE(1, 12);
      data.writeUInt16LE(32, 14);
      data.writeUInt32LE(size * size * 4 + maskRow * size, 20);
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const s = (y * size + x) * 4;
          const row = size - 1 - y;
          const d = 40 + (row * size + x) * 4;
          data[d] = raw[s + 2]; data[d + 1] = raw[s + 1]; data[d + 2] = raw[s]; data[d + 3] = raw[s + 3];
          if (raw[s + 3] === 0) data[40 + size * size * 4 + row * maskRow + (x >> 3)] |= 0x80 >> (x & 7);
        }
      }
    }
    entries.push({ size, data });
  }
  const header = Buffer.alloc(6 + 16 * entries.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  let offset = header.length;
  entries.forEach(({ size, data }, i) => {
    const o = 6 + i * 16;
    header[o] = header[o + 1] = size >= 256 ? 0 : size;
    header.writeUInt16LE(1, o + 4);
    header.writeUInt16LE(32, o + 6);
    header.writeUInt32LE(data.length, o + 8);
    header.writeUInt32LE(offset, o + 12);
    offset += data.length;
  });
  return Buffer.concat([header, ...entries.map((e) => e.data)]);
}

async function ogImage(mark) {
  const font = 'Arial, Helvetica, Liberation Sans, sans-serif';
  const markPng = await square(mark, TIGHT, 440, CLEAR);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1b110c"/><stop offset="0.5" stop-color="#130c09"/><stop offset="1" stop-color="#1f130c"/></linearGradient>
    <radialGradient id="glow" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="${GOLD}" stop-opacity="0.12"/><stop offset="1" stop-color="${GOLD}" stop-opacity="0"/></radialGradient>
    <linearGradient id="gold" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fbe08a"/><stop offset="0.6" stop-color="${GOLD}"/><stop offset="1" stop-color="#e2ac48"/></linearGradient>
  </defs>
  <rect width="1200" height="630" fill="url(#bg)"/>
  <circle cx="290" cy="315" r="330" fill="url(#glow)"/>
  <rect x="28" y="28" width="1144" height="574" rx="18" fill="none" stroke="${GOLD}" stroke-opacity="0.28" stroke-width="1.5"/>
  <image x="70" y="95" width="440" height="440" xlink:href="data:image/png;base64,${markPng.toString('base64')}"/>
  <g font-family="${font}" font-weight="700" fill="url(#gold)">
    <text x="556" y="268" font-size="84" letter-spacing="-2">Split Sheet</text>
    <text x="556" y="356" font-size="84" letter-spacing="-2">Studio</text>
  </g>
  <rect x="560" y="392" width="84" height="4" rx="2" fill="${GOLD_DEEP}"/>
  <text x="560" y="450" font-family="${font}" font-size="30" font-weight="700" fill="#e9b955">Lock the split. Keep the momentum.</text>
</svg>`;
  return sharp(Buffer.from(svg)).flatten({ background: INK }).png({ compressionLevel: 9 }).toBuffer();
}

(async () => {
  const source = await sharp(SOURCE).ensureAlpha().png().toBuffer();
  const mark = await extractMark();
  write('brand/source/logo-mark-simple.svg', simpleMarkSvg());

  // Canonical opaque logo for structured data and email.
  write('public/split-sheet-studio-logo.png', await sharp(await square(source, ROOMY, 512, BG)).removeAlpha().png({ compressionLevel: 9 }).toBuffer());

  // Transparent marks for the circular badges on the site.
  const badge = await square(mark, ROUND, 512, CLEAR);
  const smallBadge = await renderSvg(simpleMarkSvg({ scale: 0.84 }), 512);
  for (const [name, buf] of [['split-sheet-studio-logo', badge], ['split-sheet-studio-logo-small', smallBadge]]) {
    for (const [suffix, size] of [['', 96], ['@2x', 192]]) {
      const resized = await sharp(buf).resize(size, size).png().toBuffer();
      write(`public/${name}${suffix}.webp`, await sharp(resized).webp({ quality: 90, alphaQuality: 100 }).toBuffer());
      write(`public/${name}${suffix}.avif`, await sharp(resized).avif({ quality: 70 }).toBuffer());
    }
    write(`public/${name}-transparent.png`, await sharp(buf).resize(256, 256).png({ compressionLevel: 9 }).toBuffer());
  }

  // PDF headers sit on #111111.
  write('public/pdf-logo-mark.png', await square(mark, TIGHT, 384, CLEAR));

  // Favicons: simplified mark at small sizes, full mark at large sizes.
  const small = [];
  for (const size of [16, 32, 48]) small.push({ size, buf: await simpleIcon(size) });
  write('public/favicon-16x16.png', small[0].buf);
  write('public/favicon-32x32.png', small[1].buf);
  write('public/favicon.ico', await ico(small));
  write('public/apple-touch-icon.png', await sharp(await square(source, ROOMY, 180, BG)).removeAlpha().png({ compressionLevel: 9 }).toBuffer());
  write('public/og-image.png', await ogImage(mark));

  // Plugin UI marks (transparent, drawn inside a circular badge).
  write('vst/assets/splitsheet-logo.png', await sharp(badge).resize(256, 256).png({ compressionLevel: 9 }).toBuffer());
  write('vst/assets/splitsheet-logo-small.png', await sharp(smallBadge).resize(128, 128).png({ compressionLevel: 9 }).toBuffer());

  // JUCE picks ICON_SMALL for every size it can cover (16/32/48) and ICON_BIG above that.
  const bigIcon = await roundCorners(await square(source, 940, 512, BG), 512);
  write('vst/assets/splitsheet-icon-big.png', bigIcon);
  write('vst/assets/splitsheet-icon-small.png', await simpleIcon(48));

  const installer = [{ size: 24, buf: await simpleIcon(24) }, ...small].sort((a, b) => a.size - b.size);
  for (const size of [64, 128, 256]) installer.push({ size, buf: await roundCorners(await square(source, 940, size, BG), size) });
  write('vst/installer/splitsheet-setup.ico', await ico(installer));
})().catch((error) => { console.error(error); process.exitCode = 1; });
