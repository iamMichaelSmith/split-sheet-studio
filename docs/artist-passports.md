# Artist / Producer Passports

Reusable private profiles for artists, producers, and writers who return to the same studios week after week.

## Feature flag

Set:

```bash
PASSPORTS_ENABLED=true
```

When unset or `false`, passport routes return 404 and signing pages omit passport UI. Additive tables are still created safely on boot for both SQLite and PostgreSQL; leaving the flag off keeps the feature dark.

## Product boundaries

| Concept | Owner | Purpose |
|---|---|---|
| Artist / Producer Passport | The contributor (verified account) | Private reusable publishing details |
| Approved collaborator roster | The sheet creator / studio | Contacts saved after invite/sign |
| Remote invite signature | Capability token + consent | Agreement-specific signature |

Passports do **not** replace signatures or ownership agreement. Each sheet still collects review, typed name, drawn signature, and consent.

## Verified identity

A passport is bound to the contributor’s account email.

- When `REQUIRE_EMAIL_VERIFICATION=true`, the account must have `emailVerifiedAt` (or an OAuth provider).
- When email verification is off for the deployment, a signed-in account is already trusted for product surfaces and can own a passport.

Passwordless invite signing still works without an account: possession of the invite token proves identity for that one sheet. It does **not** unlock passport read/write. After signing, the success page offers saving details into a passport once the contributor signs in with the matching account email.

## Privacy guarantees

- Only the passport owner can read their passport (`GET /account/passport`, `GET /api/passport`).
- There is no studio-facing email search that reveals whether a passport exists.
- `GET /api/passport/lookup?email=…` always returns **404** with `{ available: false, reason: "passport_lookup_not_permitted" }` whether or not a passport exists.
- Per session, the owner chooses which fields to share via `POST /split-sheet/sign/:id/:token/passport-share`. Only selected fields are copied into the unsigned contributor slot. A share grant is recorded for audit.

## Routes

Web (flag on):

- `GET /account/passport` — manage passport
- `POST /account/passport` — create/update
- `POST /account/passport/delete` — delete
- `POST /account/passport/save-from-signature` — copy signed invite details into passport
- `POST /split-sheet/sign/:id/:token/passport-share` — approve share into unsigned invite

API:

- `GET /api/passport` — owner-only JSON
- `GET /api/passport/lookup` — enumeration sink (always 404)

## Schema (additive)

Tables created with `CREATE TABLE IF NOT EXISTS` on both SQLite and PostgreSQL:

- `artist_passports` — one row per verified user
- `passport_share_grants` — per-session field approvals

No destructive migrations. Compatible with the released Windows client (new endpoints are additive; existing collaborator API unchanged).

## Files

- `services/passport-service.js` — persistence + privacy helpers
- `services/passport-http.js` — routes and signer offer helpers
- `views/passport/manage.ejs`
- `views/partials/passport-share-offer.ejs`
- `views/partials/passport-save-cta.ejs`
- `tests/passports.cjs`
