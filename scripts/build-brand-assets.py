#!/usr/bin/env python3
"""Generate Split Sheet Studio brand assets from committed sources.

Sources:
  brand/source/avatar-c-pen-nib-waveform.png  — full mark (gold nib + waveform)
  brand/source/logo-mark-simple.svg           — thickened small-size variant

Outputs (committed after running this script):
  public/split-sheet-studio-logo{,@2x}.{png,webp,avif}
  public/split-sheet-studio-logo-transparent.png
  public/pdf-logo-mark.png
  public/og-image.png
  public/favicon.ico
  public/favicon-16x16.png
  public/favicon-32x32.png
  public/apple-touch-icon.png
  public/icons/icon-{192,512}.png
  public/site.webmanifest
  vst/assets/splitsheet-logo.png
  vst/assets/splitsheet-app.ico
  vst/installer/splitsheet-setup.ico

Requires: Pillow, ImageMagick (`convert`), `cwebp`. Optional: `avifenc`.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parents[1]
SOURCE_DIR = ROOT / "brand" / "source"
SOURCE_FULL = SOURCE_DIR / "avatar-c-pen-nib-waveform.png"
SOURCE_SIMPLE = SOURCE_DIR / "logo-mark-simple.svg"
PUBLIC = ROOT / "public"
ICONS = PUBLIC / "icons"
VST_ASSETS = ROOT / "vst" / "assets"
VST_INSTALLER = ROOT / "vst" / "installer"

NEAR_BLACK = (23, 19, 17, 255)
GOLD = (248, 215, 111, 255)
GOLD_DEEP = (199, 138, 51, 255)
INK = (23, 19, 17)


def run(cmd: list[str]) -> None:
    print("+", " ".join(cmd))
    subprocess.run(cmd, check=True)


def ensure_tools() -> None:
    for tool in ("convert", "cwebp"):
        if shutil.which(tool) is None:
            raise SystemExit(f"Missing required tool: {tool}")


def load_full_source() -> Image.Image:
    if not SOURCE_FULL.exists():
        raise SystemExit(f"Missing source: {SOURCE_FULL}")
    return Image.open(SOURCE_FULL).convert("RGBA")


def chroma_key_near_black(im: Image.Image, soft: float = 38.0, hard: float = 22.0) -> Image.Image:
    """Make near-black background transparent while keeping the gold mark and glow."""
    bg = (15, 10, 6)
    px = im.load()
    w, h = im.size
    out = Image.new("RGBA", (w, h))
    out_px = out.load()
    for y in range(h):
        for x in range(w):
            r, g, b, a = px[x, y]
            dist = ((r - bg[0]) ** 2 + (g - bg[1]) ** 2 + (b - bg[2]) ** 2) ** 0.5
            lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
            # Keep bright gold regardless of distance noise; fade darkest bg.
            if lum < hard and dist < soft:
                alpha = 0
            elif lum < soft and dist < soft * 1.6:
                # Soft edge around glow
                t = (lum - hard) / max(1.0, soft - hard)
                alpha = int(max(0, min(255, a * t)))
            else:
                alpha = a
            out_px[x, y] = (r, g, b, alpha)
    return out


def crop_to_content(im: Image.Image, pad: float = 0.06) -> Image.Image:
    alpha = im.split()[3]
    bbox = alpha.getbbox()
    if not bbox:
        return im
    left, top, right, bottom = bbox
    w = right - left
    h = bottom - top
    pad_x = int(w * pad)
    pad_y = int(h * pad)
    left = max(0, left - pad_x)
    top = max(0, top - pad_y)
    right = min(im.width, right + pad_x)
    bottom = min(im.height, bottom + pad_y)
    # Square crop centered on content
    side = max(right - left, bottom - top)
    cx = (left + right) // 2
    cy = (top + bottom) // 2
    left = max(0, cx - side // 2)
    top = max(0, cy - side // 2)
    right = min(im.width, left + side)
    bottom = min(im.height, top + side)
    left = max(0, right - side)
    top = max(0, bottom - side)
    return im.crop((left, top, right, bottom))


def place_on_plate(im: Image.Image, size: int, plate: tuple[int, int, int, int] = NEAR_BLACK) -> Image.Image:
    canvas = Image.new("RGBA", (size, size), plate)
    fitted = im.copy()
    fitted.thumbnail((int(size * 0.92), int(size * 0.92)), Image.Resampling.LANCZOS)
    x = (size - fitted.width) // 2
    y = (size - fitted.height) // 2
    canvas.alpha_composite(fitted, (x, y))
    return canvas


def render_simple_svg(size: int, transparent: bool = False) -> Image.Image:
    if not SOURCE_SIMPLE.exists():
        raise SystemExit(f"Missing source: {SOURCE_SIMPLE}")
    # Rasterize via ImageMagick for reproducible SVG → PNG
    tmp = SOURCE_DIR / f".tmp-simple-{size}.png"
    density = max(144, size)
    run([
        "convert",
        "-background", "none",
        "-density", str(density),
        str(SOURCE_SIMPLE),
        "-resize", f"{size}x{size}",
        str(tmp),
    ])
    im = Image.open(tmp).convert("RGBA")
    tmp.unlink(missing_ok=True)
    if transparent:
        # Drop the dark plate circle for true transparent small marks
        px = im.load()
        for y in range(im.height):
            for x in range(im.width):
                r, g, b, a = px[x, y]
                if a == 0:
                    continue
                # Near-black plate → transparent
                if r < 40 and g < 35 and b < 30 and (0.2126 * r + 0.7152 * g + 0.0722 * b) < 28:
                    px[x, y] = (r, g, b, 0)
        return im
    return im


def save_png(im: Image.Image, path: Path, optimize: bool = True) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    im.save(path, format="PNG", optimize=optimize)
    print(f"wrote {path.relative_to(ROOT)} ({path.stat().st_size} bytes)")


def save_webp(png_path: Path, webp_path: Path, quality: int = 90) -> None:
    run(["cwebp", "-q", str(quality), "-quiet", str(png_path), "-o", str(webp_path)])
    print(f"wrote {webp_path.relative_to(ROOT)}")


def save_avif(png_path: Path, avif_path: Path) -> None:
    """Encode AVIF via sharp (Node) when available; otherwise skip with a warning."""
    sharp_script = f"""
const sharp = require('sharp');
sharp('{png_path.as_posix()}')
  .avif({{ quality: 55, effort: 6 }})
  .toFile('{avif_path.as_posix()}')
  .then(() => console.log('ok'))
  .catch((err) => {{ console.error(err); process.exit(1); }});
"""
    node_paths = [
        "/tmp/sharp-tool/node_modules",
        str(ROOT / "node_modules"),
    ]
    env = {**os.environ, "NODE_PATH": ":".join(node_paths)}
    try:
        subprocess.run(
            ["node", "-e", sharp_script],
            check=True,
            env=env,
        )
        print(f"wrote {avif_path.relative_to(ROOT)}")
    except (subprocess.CalledProcessError, FileNotFoundError) as exc:
        print(f"warn: could not write {avif_path.name} ({exc})", file=sys.stderr)


def write_ico(images: list[Image.Image], path: Path) -> None:
    """Write a multi-size ICO via ImageMagick for reliable Windows icons."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_dir = path.parent / ".ico-tmp"
    if tmp_dir.exists():
        shutil.rmtree(tmp_dir)
    tmp_dir.mkdir(exist_ok=True)
    pngs = []
    for im in images:
        framed = im.convert("RGBA")
        p = tmp_dir / f"{framed.width}.png"
        framed.save(p)
        pngs.append(str(p))
    run(["convert", *pngs, str(path)])
    shutil.rmtree(tmp_dir)
    print(f"wrote {path.relative_to(ROOT)}")


def find_font(size: int, bold: bool = True) -> ImageFont.FreeTypeFont:
    candidates = [
        "/usr/share/fonts/truetype/macos/Inter-Bold.ttf" if bold else "/usr/share/fonts/truetype/macos/Inter-Regular.ttf",
        "/usr/share/fonts/truetype/macos/Inter-SemiBold.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ]
    for candidate in candidates:
        if Path(candidate).exists():
            return ImageFont.truetype(candidate, size=size)
    return ImageFont.load_default()


def build_og_image(full_mark: Image.Image) -> Image.Image:
    width, height = 1200, 630
    canvas = Image.new("RGB", (width, height), INK)
    draw = ImageDraw.Draw(canvas)

    # Subtle warm radial vignette
    overlay = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    od = ImageDraw.Draw(overlay)
    for i, alpha in enumerate((28, 18, 10, 4)):
        inset = 40 + i * 50
        od.ellipse(
            [width // 2 - 280 - inset, height // 2 - 40 - inset,
             width // 2 + 280 + inset, height // 2 + 200 + inset],
            fill=(248, 215, 111, alpha),
        )
    overlay = overlay.filter(ImageFilter.GaussianBlur(60))
    canvas = Image.alpha_composite(canvas.convert("RGBA"), overlay).convert("RGB")
    draw = ImageDraw.Draw(canvas)

    # Gold accent rule
    draw.rectangle([72, 56, 220, 62], fill=(248, 215, 111))

    mark = place_on_plate(full_mark, 420, (*INK, 255))
    mark_x = 72
    mark_y = (height - mark.height) // 2 + 10
    canvas.paste(mark, (mark_x, mark_y), mark)

    text_x = 520
    title_font = find_font(64, bold=True)
    tag_font = find_font(28, bold=False)
    brand_font = find_font(18, bold=True)

    draw.text((text_x, 170), "SPLIT SHEET STUDIO", font=brand_font, fill=(199, 138, 51))
    draw.text((text_x, 210), "Split Sheet Studio", font=title_font, fill=(248, 215, 111))

    tagline = "Lock the split. Keep the momentum."
    # Word-wrap tagline if needed
    draw.text((text_x, 300), tagline, font=tag_font, fill=(217, 203, 185))

    draw.rectangle([text_x, 360, text_x + 72, 364], fill=(248, 215, 111))
    draw.text((text_x, 390), "splitsheetstudio.com", font=find_font(20, bold=False), fill=(185, 165, 144))
    return canvas


def write_manifest() -> None:
    manifest = """{
  "name": "Split Sheet Studio",
  "short_name": "Split Sheet",
  "description": "Music split sheets for the web and Windows VST3 plugin.",
  "start_url": "/",
  "display": "standalone",
  "background_color": "#171311",
  "theme_color": "#171311",
  "icons": [
    {
      "src": "/icons/icon-192.png",
      "sizes": "192x192",
      "type": "image/png",
      "purpose": "any"
    },
    {
      "src": "/icons/icon-512.png",
      "sizes": "512x512",
      "type": "image/png",
      "purpose": "any"
    },
    {
      "src": "/icons/icon-192.png",
      "sizes": "192x192",
      "type": "image/png",
      "purpose": "maskable"
    },
    {
      "src": "/icons/icon-512.png",
      "sizes": "512x512",
      "type": "image/png",
      "purpose": "maskable"
    }
  ]
}
"""
    path = PUBLIC / "site.webmanifest"
    path.write_text(manifest, encoding="utf-8")
    print(f"wrote {path.relative_to(ROOT)}")


def main() -> None:
    ensure_tools()
    PUBLIC.mkdir(exist_ok=True)
    ICONS.mkdir(exist_ok=True)
    VST_ASSETS.mkdir(exist_ok=True)
    VST_INSTALLER.mkdir(exist_ok=True)

    full = load_full_source()
    transparent = chroma_key_near_black(full)
    transparent_cropped = crop_to_content(transparent, pad=0.08)

    # Full-mark plates for site / email / schema
    logo_256 = place_on_plate(transparent_cropped, 256)
    logo_512 = place_on_plate(transparent_cropped, 512)
    save_png(logo_256, PUBLIC / "split-sheet-studio-logo.png")
    save_png(logo_512, PUBLIC / "split-sheet-studio-logo@2x.png")
    save_png(transparent_cropped.resize((512, 512), Image.Resampling.LANCZOS), PUBLIC / "split-sheet-studio-logo-transparent.png")

    save_webp(PUBLIC / "split-sheet-studio-logo.png", PUBLIC / "split-sheet-studio-logo.webp", quality=92)
    save_webp(PUBLIC / "split-sheet-studio-logo@2x.png", PUBLIC / "split-sheet-studio-logo@2x.webp", quality=92)
    save_avif(PUBLIC / "split-sheet-studio-logo.png", PUBLIC / "split-sheet-studio-logo.avif")
    save_avif(PUBLIC / "split-sheet-studio-logo@2x.png", PUBLIC / "split-sheet-studio-logo@2x.avif")
    # @2x.png is only an intermediate for webp/avif generation (site serves png 1x + webp/avif 2x).
    (PUBLIC / "split-sheet-studio-logo@2x.png").unlink(missing_ok=True)

    # PDF mark — opaque near-black plate, high-res for crisp PDF embedding
    pdf_mark = place_on_plate(transparent_cropped, 1024)
    save_png(pdf_mark, PUBLIC / "pdf-logo-mark.png")

    # VST in-app logo (BinaryData) — keep large for high-DPI plugin UI
    vst_logo = place_on_plate(transparent_cropped, 2048)
    save_png(vst_logo, VST_ASSETS / "splitsheet-logo.png")

    # Small-size simplified variant
    simple_512 = render_simple_svg(512, transparent=False)
    simple_256 = simple_512.resize((256, 256), Image.Resampling.LANCZOS)
    simple_192 = simple_512.resize((192, 192), Image.Resampling.LANCZOS)
    simple_180 = simple_512.resize((180, 180), Image.Resampling.LANCZOS)
    simple_64 = render_simple_svg(64, transparent=False)
    simple_32 = render_simple_svg(32, transparent=False)
    simple_16 = render_simple_svg(16, transparent=False)

    save_png(simple_16, PUBLIC / "favicon-16x16.png")
    save_png(simple_32, PUBLIC / "favicon-32x32.png")
    save_png(simple_180, PUBLIC / "apple-touch-icon.png")
    save_png(simple_192, ICONS / "icon-192.png")
    save_png(simple_512, ICONS / "icon-512.png")

    write_ico([simple_16, simple_32, simple_64, simple_256], PUBLIC / "favicon.ico")
    write_ico([simple_16, simple_32, simple_64, simple_256], VST_ASSETS / "splitsheet-app.ico")
    write_ico([simple_16, simple_32, simple_64, simple_256], VST_INSTALLER / "splitsheet-setup.ico")

    og = build_og_image(transparent_cropped)
    save_png(og.convert("RGBA"), PUBLIC / "og-image.png", optimize=True)

    write_manifest()
    print("Brand assets generated.")


if __name__ == "__main__":
    main()
