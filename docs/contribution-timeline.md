# Contribution Timeline

Session contribution notes for the DAW plugin and agreement review.

## What it does
Engineers and producers can mark contributions while recording:

| Session time | Contributor | Contribution |
|---|---|---|
| 00:00 | Producer | Original instrumental |
| 00:18 | Artist | First verse |

Notes export into `POST /api/split-sheets` / the web create form (when the feature flag is on), persist on the split-sheet payload, and appear on every review surface—invite, QR, admin, post-sign success, create success, and the final PDF—so parties always see the same packet before signing.

**Record only.** The timeline never computes or sets ownership percentages. Shares stay subject to agreement between the parties.

## Feature flag
Set in the app environment:

```bash
CONTRIBUTION_TIMELINE_ENABLED=true
```

When enabled:
- the web create form shows the contribution timeline editor
- the DAW plugin panel can record and submit timeline notes
- new API/web creates store `payload.contributionTimeline`
- `/api/me` reports `features.contributionTimeline: true`

When disabled:
- the create/editor UI and plugin recording UI stay hidden
- incoming timeline fields on create/update are stripped (notes are not stored on new packets)
- **stored notes on an existing document still render** on sign/QR/admin/success review pages and in PDF output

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
- UI lives on its own **Timeline** step (after Contributors) so the list has full height at default and compact editor sizes
- **Mark now** captures the host playhead via lock-free atomics in `processBlock` (no allocations); falls back to elapsed session time when the host has no position; time remains manually editable
- Contributor combo is filled from names already entered on the Contributors step; existing notes can be edited
- Panel is hidden when `/api/me` reports `features.contributionTimeline: false`
- Notes are saved in host state under `ContributionTimeline` with thread-safe get/setStateInformation; an open editor refreshes after restore
- Submissions include `contributionTimeline` in the JSON body only when the feature flag is on
- Compatible with older Windows clients: unknown payload fields are ignored by older hosts, and missing timeline state loads as empty

## Schema / migration
Additive only. No DDL migration is required because notes live in `payload_json`. Postgres and SQLite submission tables already accept the nested field.

## Tests
- `tests/contribution-timeline.cjs` — unit + CSRF form / API coverage (flag on and off)
- `tests/contribution-timeline-browser.cjs` — real Chromium native form submit with CSRF enabled
- `vst/tests/ContributionTimelineStoreTest.cpp` — ValueTree persistence + JSON export round-trip (`ContributionTimelineStoreTest` CMake target)