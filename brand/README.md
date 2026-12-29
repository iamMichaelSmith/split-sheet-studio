# Split Sheet Studio brand assets

Official mark: gold pen nib rising from a gold waveform on near-black.

## Sources

| File | Role |
| --- | --- |
| `source/avatar-c-pen-nib-waveform.png` | Full-resolution official mark (1080×1080) |
| `source/logo-mark-simple.svg` | Thickened small-size variant (favicons / app icons ≤64px) |
| `source/avatar-options-preview.png` | Design review sheet (option C selected) |

## Regenerate derived assets

```bash
npm run brand:build
# or: python3 scripts/build-brand-assets.py
```

Requires Pillow, ImageMagick (`convert`), and `cwebp`. AVIF encoding uses `sharp` when available (`NODE_PATH` may point at a local install).

Outputs land in `public/` (site logos, favicons, OG image, PDF mark) and `vst/assets/` + `vst/installer/` (plugin / Windows icons).

Do not change Blak Marigold studio branding here — that is a separate business from Split Sheet Studio.
