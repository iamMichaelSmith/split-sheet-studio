# Contribution Timeline

Session contribution notes for the DAW plugin and agreement review.

## What it does
Engineers and producers can mark contributions while recording:

| Session time | Contributor | Contribution |
|---|---|---|
| 00:00 | Producer | Original instrumental |
| 00:18 | Artist | First verse |

Notes persist with the plugin project state, export into `POST /api/split-sheets` / the web create form, and appear on invite and QR review pages so every party can see them before signing.

**Record only.** The timeline never computes or sets ownership percentages. Shares stay subject to agreement between the parties.

## Feature flag
Set in the app environment:

```bash
CONTRIBUTION_TIMELINE_ENABLED=true
```

When enabled:
- the web create form shows the contribution timeline editor
- invite / QR / admin review pages render exported notes
- `/api/me` reports `features.contributionTimeline: true`

When disabled:
- review UI for the feature stays hidden
- the plugin and API may still store `payload.contributionTimeline` (additive JSON; no ownership effect)

Default is `false` so the feature can ship independently of launch-readiness work.

## Data shape
Stored inside the existing submission `payload_json` (no new SQLite/Postgres columns required):

```json
{
  "contributionTimeline": [
    {
      "sessionTime": "00:45",
      "contributor": "Songwriter",
      "description": "Chorus melody"
    }
  ]
}
```

Web create forms also accept flat native fields:

- `contributionSessionTime`
- `contributionContributor`
- `contributionDescription`

## Plugin notes
- UI lives on the Song step of the VST / standalone client
- Notes are saved in host state under `ContributionTimeline` (message-thread only; audio thread unchanged)
- Submissions include `contributionTimeline` in the JSON body
- Compatible with older Windows clients: unknown payload fields are ignored by older hosts, and missing timeline state loads as empty

## Schema / migration
Additive only. No DDL migration is required because notes live in `payload_json`. Postgres and SQLite submission tables already accept the nested field.

## Tests
- `tests/contribution-timeline.cjs` — unit + CSRF form / API coverage
- `tests/contribution-timeline-browser.cjs` — real Chromium native form submit with CSRF enabled
