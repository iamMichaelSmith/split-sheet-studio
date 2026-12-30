#!/usr/bin/env bash
# Run the isolated PostgreSQL 16 suite used by `npm run test:postgres`.
# The Node helper starts a throwaway cluster; it needs PostgreSQL 16 tools
# (initdb, pg_ctl, pg_dump, pg_restore), not a long-running server.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [[ -z "${RELEASE_TEST_PG_BIN:-}" ]]; then
  if [[ -x /usr/lib/postgresql/16/bin/initdb ]]; then
    export RELEASE_TEST_PG_BIN=/usr/lib/postgresql/16/bin
  fi
fi

if [[ -z "${RELEASE_TEST_PG_BIN:-}" || ! -x "${RELEASE_TEST_PG_BIN}/initdb" ]]; then
  cat <<'EOF'
PostgreSQL 16 tools were not found.

Debian/Ubuntu without PostgreSQL already installed:
  sudo apt-get update && sudo apt-get install -y postgresql-16
  RELEASE_TEST_PG_BIN=/usr/lib/postgresql/16/bin npm run test:postgres

Docker alternative when apt postgresql-16 is unavailable:
  docker pull postgres:16
  cid="$(docker create postgres:16)"
  mkdir -p /tmp/sss-pg16-bin
  docker cp "$cid":/usr/lib/postgresql/16/bin/. /tmp/sss-pg16-bin/
  docker rm "$cid"
  RELEASE_TEST_PG_BIN=/tmp/sss-pg16-bin npm run test:postgres

Windows:
  set RELEASE_TEST_PG_BIN=C:\Program Files\PostgreSQL\16\bin
  npm run test:postgres
EOF
  exit 1
fi

exec npm run test:postgres
