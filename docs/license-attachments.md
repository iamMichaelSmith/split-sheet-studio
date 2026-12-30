# Beat license and producer agreement attachments

Optional feature for recording an existing beat license and/or producer agreement alongside a split sheet.

## Enable

```bash
LICENSE_ATTACHMENTS_ENABLED=true
```

Optional storage prefix when `PDF_STORAGE=s3`:

```bash
LICENSE_ATTACHMENTS_PREFIX=license-attachments
```

When the feature is enabled, Express body limits rise from `10mb` to `16mb` so a 5MB original file can ride through the create form as a base64 data URL with room for song fields and in-studio signatures.

Files follow the same private storage mode as final PDFs (`PDF_STORAGE=local|s3`). Local files live under `DATA_DIR/license-attachments/`. S3 objects are private and only served through authorized app routes.

## What it stores

A sheet may hold **one beat license and one producer agreement** (`UNIQUE(submission_id, document_type)`).

Each attachment records:

- Document type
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

- Create/revise form (step 3) can attach license docs and show live advisory conflict flags **before anyone signs**
- Owner can also manage attachments later at `/split-sheet/:id/license` until the first signature
- Sign / QR review pages show recorded terms, advisory flags, and authorized download
- Sign POST binds `licensePacketChecksum` to the packet the signer opened; stale submissions are rejected with `409`
- License saves use optimistic concurrency (`updateSubmissionWithRetry`) so an attachment audit write cannot overwrite a concurrent signature
- After the first signature (or completion/archive), terms and file hashes freeze — replacements return `409` with a clear message
- Revisions copy attachments onto the new sheet (new storage keys, unlocked) so owners can edit them there
- Download requires owner, claimed participant, admin, or a **per-contributor** `signerToken`
- Shared studio QR `sessionSignToken` cannot download private license files or producer-fee documents

## Schema

Additive table `sheet_license_attachments` is created automatically for SQLite and Postgres on first use. Startup also migrates the earlier single-attachment unique key (`submission_id`) to `UNIQUE(submission_id, document_type)`.

## S3 permissions

License objects use the same bucket and ECS task role as final PDFs. Existing bootstrap IAM already grants:

- `s3:ListBucket` on the bucket
- `s3:GetObject` and `s3:PutObject` on `arn:aws:s3:::${Bucket}/*`

No additional IAM actions are required when `LICENSE_ATTACHMENTS_PREFIX` stays inside `S3_BUCKET`. Keep the bucket private (block public access, encryption, versioning) as documented in `docs/security.md`. Objects are never exposed via public URLs — only through authorized app download routes.

## API

When enabled:

- `GET /api/split-sheets/:id/license` → `{ licenses[], licensePacketChecksum, license }`
- `PUT /api/split-sheets/:id/license` (owner only; one document type per request, optional `dataUrl` + `filename`)

The Windows plugin create payload is unchanged. Extra license fields on web/API create bodies are optional.

## Tests

```bash
LICENSE_ATTACHMENTS_ENABLED=true npm test
# or:
npm run test:license
```
