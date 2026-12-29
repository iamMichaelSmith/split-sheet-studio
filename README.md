# Split Sheet Studio

**Capture music ownership splits, collect signatures, and deliver a signed PDF — from the browser or inside a Windows DAW.**

Live product: [splitsheetstudio.com](https://splitsheetstudio.com) · Hosted app: [app.splitsheetstudio.com](https://app.splitsheetstudio.com)

## The problem

Sessions often end with a verbal ownership deal and no durable record. That breaks downstream work for artists, producers, writers, engineers, managers, publishers, and sync teams.

Split Sheet Studio turns end-of-session rights capture into a structured workflow: validate shares, collect signatures in the room or by secure email link, then generate and email one final PDF.

## Key features

- Composition, master, or combined rights with 100% share validation
- In-session signatures or invite-based remote signing
- Final PDF generation, S3-backed storage, and SES delivery
- Immutable completed records with a requester-only revision flow
- Plan-aware accounts (Free / Creator / Studio) with Stripe checkout hooks
- Windows VST3 + standalone client against the same hosted API
- Admin review for signer status, reminders, revisions, and delivery

## Tech stack

| Layer | Choices |
| --- | --- |
| App | Node.js, Express, EJS, PDFKit, Nodemailer |
| Data | SQLite (local/tests), PostgreSQL (hosted), Redis sessions |
| Cloud | ECS Fargate, ALB, RDS, ElastiCache, S3, SES, Secrets Manager, CloudWatch |
| Native | JUCE Windows VST3 + standalone |
| Automation | n8n onboarding journeys against app APIs |

## Architecture

```mermaid
flowchart LR
    A[Marketing Site<br/>splitsheetstudio.com] --> B[Hosted App<br/>app.splitsheetstudio.com]
    C[Windows Standalone] --> B
    D[Windows VST3] --> B
    E[Remote Signer Links] --> B

    B --> F[Express / Node.js]
    F --> G[Auth]
    F --> H[Split Validation]
    F --> I[Submission Lifecycle]
    F --> J[Billing Hooks]
    F --> K[Contacts / Consent]

    I --> L[(PostgreSQL / SQLite)]
    I --> M[PDF Generation]
    M --> N[(S3 Artifacts)]
    I --> O[SES Email]
```

## Screenshots

### Website

<p>
  <img src="docs/images/website-home-live.png" alt="Split Sheet Studio website" width="1200">
</p>

### Pricing

<p>
  <img src="docs/images/website-pricing-live.png" alt="Split Sheet Studio pricing" width="1200">
</p>

### Plugin login

<p>
  <img src="docs/images/plugin-login.png" alt="Plugin login" width="1100">
</p>

### Plugin song details

<p>
  <img src="docs/images/plugin-song-speakeasy-crop.png" alt="Plugin song details" width="1100">
</p>

### Plugin contributors

<p>
  <img src="docs/images/plugin-contributors-denim-crop.png" alt="Plugin contributors" width="1100">
</p>

### Plugin review and send

<p>
  <img src="docs/images/plugin-review-bronze-crop.png" alt="Plugin review and send" width="1100">
</p>

## Results

Public product surfaces are live:

- Marketing site: `https://splitsheetstudio.com`
- Hosted app: `https://app.splitsheetstudio.com`
- Staging: `https://staging.splitsheetstudio.com`

Shipped capabilities include invite-based signing, final PDF + email delivery, revision links, Windows beta installer with hosted update metadata, and production hardening (PostgreSQL TLS, Redis sessions, S3 artifacts, CSP/HSTS, CloudWatch alarms).

Stripe live credentials, Google/Apple OAuth credentials, and broader DAW compatibility testing remain operator-configured release work — not inventing metrics here.

## Quick start

```bash
git clone https://github.com/iamMichaelSmith/studio-split-sign.git
cd studio-split-sign
cp .env.example .env
npm install
npm run dev
```

Open `http://localhost:5050`.

Set email-related env vars before sending mail. Documented studio defaults: `FROM_EMAIL=no-reply@splitsheetstudio.com`, and `REPLY_TO_EMAIL` / `NOTIFY_EMAIL` / `SUPPORT_EMAIL` = `contact@blakmarigold.com`.

## Usage

1. Register or log in on the hosted app (or through the Windows plugin).
2. Create a split sheet with song metadata, rights scope, contributors, and share percentages.
3. Capture signatures in-session or send secure invite links.
4. After the last required signature, the server generates the PDF, stores it, and emails recipients.
5. Use the requester revision link to start a new version without overwriting the prior signed record.

Admin review lives under `/admin` (credentials from env). Plugin update metadata is served from `/api/plugin/update`.

## Tests

Tests use temporary databases and isolated env — not your `.env` or real customer accounts.

```bash
npm test
```

PostgreSQL suite (requires local Postgres tools):

```bash
npm run test:postgres
```

`npm test` covers auth, signing security, launch regressions, email journeys, analytics, SEO, workflow upgrades, and the end-to-end smoke suite.

## What I built / learned

- Productized a real music-industry workflow end to end: web UI, API, PDF/email delivery, and a JUCE Windows client on one backend contract.
- Operated a public AWS stack (ECS, RDS, Redis, S3, SES) with fail-closed production config, readiness checks, and alarm wiring.
- Separated transactional vs marketing consent for contacts, then connected n8n onboarding journeys without exporting signing secrets to the automation host.
- Kept local-first SQLite for fast tests while running PostgreSQL in production, including an isolated Postgres test runner.

## Documentation

- [`docs/architecture.md`](./docs/architecture.md)
- [`docs/deployment.md`](./docs/deployment.md)
- [`docs/security.md`](./docs/security.md)
- [`docs/ops.md`](./docs/ops.md)
- [`docs/email-automation.md`](./docs/email-automation.md)
- [`docs/public-launch.md`](./docs/public-launch.md)
- [`deploy/aws/README.md`](./deploy/aws/README.md)
- [`deploy/proxmox/README.md`](./deploy/proxmox/README.md)

## License

MIT — see [`LICENSE`](./LICENSE).
