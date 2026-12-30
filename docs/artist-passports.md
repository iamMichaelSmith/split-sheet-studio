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
| Artist / Producer Passport | The contributor (signed-in account) | Private reusable publishing details |
| Approved collaborator roster | The sheet creator / studio | Contacts saved after invite/sign |
| Remote invite signature | Secure invite link + consent | Signature for that one sheet |

Passports do **not** replace signatures or ownership agreement. Each sheet still collects review, typed name, drawn signature, and consent.

## Who can use a passport

A passport is tied to the email on your account.

- When email confirmation is required for the site, confirm your email (or sign in with Google) before saving a passport.
- When confirmation is not required, any signed-in account can own a passport.

You can still sign an invite without an account. That invite only covers that one sheet. It does not open your passport. After you sign, you can save those details to a passport once you sign in with the same email.

## Privacy guarantees

- Only you can open your passport (`GET /account/passport`, `GET /api/passport`).
- Studios cannot search by email to see whether someone has a passport.
- `GET /api/passport/lookup?email=…` always returns **404** with the same body whether a passport exists or not.
- On each session you choose which details to share. Only those details are copied into that sheet. A share grant is recorded after a successful update.
- Signed-out invite pages show a generic “Use my passport” sign-in. Login redirects go through `/account/passport-resume` so the invite token never appears in login URLs or analytics.

## Routes

Web (flag on):

- `GET /account/passport` — manage passport
- `POST /account/passport` — create/update
- `POST /account/passport/delete` — delete
- `POST /account/passport/save-from-signature` — merge signed details into passport
- `GET /account/passport-resume` — opaque return after login/signup
- `POST /split-sheet/sign/:id/:token/passport-share` — share into an invite
- `POST /split-sheet/sign/:id/:token/passport-resume` — stash invite context, then login/signup
- `POST /split-sheet/qr/:id/:token/passport-share` — share into a QR slot
- `POST /split-sheet/qr/:id/:token/passport-resume` — stash QR context, then login/signup

API:

- `GET /api/passport` — owner-only JSON
- `GET /api/passport/lookup` — always 404 (same response either way)

## Schema (additive)

Tables created with `CREATE TABLE IF NOT EXISTS` on both SQLite and PostgreSQL:

- `artist_passports` — one row per user
- `passport_share_grants` — per-session field approvals

No destructive migrations. Compatible with the released Windows client (new endpoints are additive; existing collaborator API unchanged).

## Files

- `services/passport-service.js` — persistence + privacy helpers
- `services/passport-http.js` — routes and signer offer helpers
- `views/passport/manage.ejs`
- `views/partials/passport-share-offer.ejs`
- `views/partials/passport-save-cta.ejs`
- `views/partials/passport-shared-extras.ejs`
- `tests/passports.cjs`
- `tests/browser-passports.cjs`
