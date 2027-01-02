#!/usr/bin/env bash
# Run the isolated PostgreSQL suite used by `npm run test:postgres`.
# The Node helper starts a throwaway cluster; it needs PostgreSQL server tools
# (initdb, pg_ctl, pg_dump, pg_restore), not a long-running server.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

detect_pg_bin() {
  local newest=""
  local candidate
  for candidate in /usr/lib/postgresql/*/bin; do
    if [[ -x "${candidate}/initdb" ]]; then
      newest="$candidate"
    fi
  done
  if [[ -n "$newest" ]]; then
    # Glob order is lexical; pick the highest numeric version directory.
    local best=""
    local best_version=-1
    local version
    for candidate in /usr/lib/postgresql/*/bin; do
      [[ -x "${candidate}/initdb" ]] || continue
      version="$(basename "$(dirname "$candidate")")"
      if [[ "$version" =~ ^[0-9]+$ ]] && (( version > best_version )); then
        best_version="$version"
        best="$candidate"
      fi
    done
    printf '%s\n' "$best"
  fi
}

if [[ -z "${RELEASE_TEST_PG_BIN:-}" ]]; then
  detected="$(detect_pg_bin || true)"
  if [[ -n "${detected}" ]]; then
    export RELEASE_TEST_PG_BIN="$detected"
  fi
fi

if [[ -z "${RELEASE_TEST_PG_BIN:-}" || ! -x "${RELEASE_TEST_PG_BIN}/initdb" ]]; then
  cat <<'EOF'
PostgreSQL server tools were not found.

Debian 13 ships postgresql-17. On Debian/Ubuntu, install the packaged server tools:
  sudo apt-get update && sudo apt-get install -y postgresql-17
  npm run test:postgres

PostgreSQL 16 remains valid on Ubuntu, and on Debian 13 only after the PGDG
repository is enabled. The default Debian 13 archive does not contain postgresql-16:
  sudo apt-get update && sudo apt-get install -y postgresql-16
  RELEASE_TEST_PG_BIN=/usr/lib/postgresql/16/bin npm run test:postgres

The helper also detects any installed version under /usr/lib/postgresql/*/bin
(newest first) when RELEASE_TEST_PG_BIN is unset.

Docker alternative when apt packages are unavailable:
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

echo "Using PostgreSQL tools in ${RELEASE_TEST_PG_BIN}"
exec npm run test:postgres
