# PostgreSQL revision and signing tests (local)

Production uses PostgreSQL. CI runs the same suite with an isolated temporary cluster on PostgreSQL 16.

## One command on Debian/Ubuntu without Postgres already installed

Debian 13 ships `postgresql-17`. The older `postgresql-16` package is not available from the default Debian 13 apt archive.

```bash
sudo apt-get update && sudo apt-get install -y postgresql-17
npm run test:postgres
```

That installs server tools only for the test process, starts a throwaway cluster on a free port (no systemd service, no touch of any existing database), runs revision / signing / concurrent / rollback / interruption cases against real PostgreSQL, then stops the cluster.

## PostgreSQL 16

PostgreSQL 16 remains a supported test engine and is what GitHub Actions installs (`postgresql-16` on Ubuntu 24.04).

On Ubuntu, or on Debian after enabling the PGDG apt repository:

```bash
sudo apt-get update && sudo apt-get install -y postgresql-16
RELEASE_TEST_PG_BIN=/usr/lib/postgresql/16/bin npm run test:postgres
```

## Detect an already installed server

If `RELEASE_TEST_PG_BIN` is unset, `tests/helpers/temporary-postgres.cjs` and `scripts/run-postgres-tests.sh` look under `/usr/lib/postgresql/*/bin` and use the newest directory that contains `initdb`.

```bash
npm run test:postgres
```

On Windows, point `RELEASE_TEST_PG_BIN` at your PostgreSQL `bin` directory (for example `C:\Program Files\PostgreSQL\16\bin`).

## Docker alternative when apt packages are unavailable

The test runner needs PostgreSQL binaries, not a running database. Copy them out of an official image:

```bash
docker pull postgres:16
cid="$(docker create postgres:16)"
mkdir -p /tmp/sss-pg16-bin
docker cp "$cid":/usr/lib/postgresql/16/bin/. /tmp/sss-pg16-bin/
docker rm "$cid"
RELEASE_TEST_PG_BIN=/tmp/sss-pg16-bin npm run test:postgres
```

`scripts/run-postgres-tests.sh` wraps the same flow and prints these instructions if the tools are missing.

## What was run

- GitHub Actions: PostgreSQL 16 tools at `/usr/lib/postgresql/16/bin`
- This branch's local Debian/Ubuntu checkouts: PostgreSQL 16 when that package is installed
- Debian 13 with `postgresql-17` can run the same suite by setting `RELEASE_TEST_PG_BIN=/usr/lib/postgresql/17/bin`. This branch's automated runs used PostgreSQL 16.

## What the suite covers

`npm run test:postgres` sets `RELEASE_TEST_POSTGRES=1` and runs:

- `tests/release-security.cjs`
- `tests/email-journeys.cjs`
- `tests/revision-pdf-integrity.cjs` (revision atomicity, concurrent signing, rollback, legacy PDF grace, interruption/convergence)

These are the same assertions as the SQLite path, against a real Postgres engine.
