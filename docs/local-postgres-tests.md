# PostgreSQL revision and signing tests (local)

Production uses PostgreSQL 16. CI runs the same suite with an isolated temporary cluster.

## One command on Debian/Ubuntu without Postgres already installed

```bash
sudo apt-get update && sudo apt-get install -y postgresql-16 \
  && RELEASE_TEST_PG_BIN=/usr/lib/postgresql/16/bin npm run test:postgres
```

That installs server tools only for the test process, starts a throwaway cluster on a free port (no systemd service, no touch of any existing database), runs revision / signing / concurrent / rollback / interruption cases against real PostgreSQL, then stops the cluster.

## Docker alternative when apt `postgresql-16` is unavailable

The test runner needs the PostgreSQL 16 binaries, not a running database. Copy them out of the official image:

```bash
docker pull postgres:16
cid="$(docker create postgres:16)"
mkdir -p /tmp/sss-pg16-bin
docker cp "$cid":/usr/lib/postgresql/16/bin/. /tmp/sss-pg16-bin/
docker rm "$cid"
RELEASE_TEST_PG_BIN=/tmp/sss-pg16-bin npm run test:postgres
```

`scripts/run-postgres-tests.sh` wraps the same flow and prints these instructions if the tools are missing.

## If PostgreSQL 16 is already installed

```bash
RELEASE_TEST_PG_BIN=/usr/lib/postgresql/16/bin npm run test:postgres
```

On Windows, point `RELEASE_TEST_PG_BIN` at your PostgreSQL `bin` directory (for example `C:\Program Files\PostgreSQL\16\bin`).

## What the suite covers

`npm run test:postgres` sets `RELEASE_TEST_POSTGRES=1` and runs:

- `tests/release-security.cjs`
- `tests/email-journeys.cjs`
- `tests/revision-pdf-integrity.cjs` (revision atomicity, concurrent signing, rollback, legacy PDF grace, interruption/convergence)

These are the same assertions as the SQLite path, against a real Postgres 16 engine.
