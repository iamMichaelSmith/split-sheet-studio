# AWS cost changes (manual)

This repo supports serving plugin installers from S3 via short-lived presigned URLs. Cloud Agents cannot change live AWS resources. Mike (or whoever deploys) should apply the steps below after merging and redeploying the app image.

## 1. Redis sessions (required in production)

Production runtime validation requires `SESSION_STORE=redis` and `REDIS_URL`, matching the live Proxmox/Compose deployment. Do not remove ElastiCache (or the Compose Redis service) while that validation remains in force.

### Local development
- `SESSION_STORE=memory` remains fine for local non-production runs.
- Shared Redis remains the production session store.

## 2. Move installer downloads fully onto S3 (app only redirects)

The app already entitlement-checks `/downloads/plugin/latest` (and Mac). After this change it **presigns** an S3 GET and redirects instead of streaming the installer through Fargate.

### Bucket / objects
1. Upload installers to the downloads prefix on the existing artifacts bucket (or a dedicated downloads bucket), e.g.:
   - `downloads/SplitSheetStudio-Setup-<version>.exe`
   - `downloads/SplitSheetStudio-<version>-macOS.pkg` (when Mac ships)
2. Keep the bucket **private**. Do not make the installer objects world-readable.
3. Grant the ECS task role `s3:GetObject` on that prefix (already required if PDFs share the bucket).

### Env vars
Set on the task definition / secrets as needed:

| Variable | Purpose |
| --- | --- |
| `PLUGIN_DOWNLOAD_BUCKET` | Bucket with the Windows installer (defaults to `S3_BUCKET`) |
| `PLUGIN_DOWNLOAD_KEY` | Object key for the Windows installer |
| `PLUGIN_DOWNLOAD_URL` | Optional permanent/CloudFront URL override (skips presign) |
| `PLUGIN_DOWNLOAD_PRESIGN_SECONDS` | Presign TTL (default `300`) |
| `MAC_PLUGIN_DOWNLOAD_*` | Same pattern for macOS when enabled |

Remove any local `PLUGIN_DOWNLOAD_PATH` mounting on the container once S3 is the source of truth.

### Optional CloudFront
1. Create a CloudFront distribution with an S3 origin (OAC/OAI) for the downloads prefix, or a signed-URL capable behavior.
2. Set `PLUGIN_DOWNLOAD_URL` to the CloudFront URL if you want CDN caching of public/paid delivery outside presign, **or** keep app-issued S3 presigned URLs (simplest; no CloudFront required).
3. Expected savings vs app streaming: lower Fargate CPU/network egress during downloads; CloudFront can further cut S3 egress for repeat downloads. For current traffic this is usually a few dollars a month unless installers are large and frequently fetched.

## 3. Deploy order
1. Build the image with `GIT_COMMIT=$(git rev-parse HEAD)` so `/health` reports the baked commit.
2. Merge/redeploy with Redis sessions and presigned download support.
3. Confirm `/health` returns the expected `commit` / `release` values (not a stale `APP_RELEASE_ID` alone).
4. Confirm plugin download for a paid test account redirects to S3 or CloudFront and still enforces entitlement.

## 4. What not to change yet
- RDS Postgres stays required.
- Redis sessions stay required in production.
- SES stays required for verification and signing mail.
- Do not open the installer bucket publicly.
