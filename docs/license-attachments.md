# Beat license and producer agreement attachments

Optional feature for recording an existing beat license or producer agreement alongside a split sheet.

## Enable

```bash
LICENSE_ATTACHMENTS_ENABLED=true
```

Optional storage prefix when `PDF_STORAGE=s3`:

```bash
LICENSE_ATTACHMENTS_PREFIX=license-attachments
```

Files follow the same private storage mode as final PDFs (`PDF_STORAGE=local|s3`). Local files live under `DATA_DIR/license-attachments/`. S3 objects are private and only served through authorized app routes.

## What it stores

- Document type: beat license or producer agreement
- Exclusive / nonexclusive
- Producer credit
- Producer fee
- Master participation %
- Publishing allocation %
- Sample restrictions
- License expiration
- Usage restrictions
- Original license file (PDF, PNG, or JPG · max 5MB)

## Behavior

- Owner manages attachments at `/split-sheet/:id/license`
- Vault and success pages link into that screen when the feature is on
- Sign / QR review pages show recorded terms and advisory conflict flags
- Conflict flags never change ownership percentages and never block signing without an explanation
- After the first signature (or once the sheet is completed/archived), terms and the file hash are frozen — replacements return `409` with a clear message instead of a silent swap
- Download requires owner, claimed participant, admin, or a valid signer/session capability token

## Schema

Additive table `sheet_license_attachments` is created automatically for SQLite and Postgres on first use (`CREATE TABLE IF NOT EXISTS`). No separate migration runner is required.

## API

When enabled:

- `GET /api/split-sheets/:id/license`
- `PUT /api/split-sheets/:id/license` (owner only; accepts the same fields as the web form, including optional `dataUrl` + `filename`)

The Windows plugin create payload is unchanged.

## Tests

```bash
LICENSE_ATTACHMENTS_ENABLED=true npm test
# or the focused suites:
node --test tests/license-attachments.cjs
node --test tests/license-attachments-browser.cjs
```
