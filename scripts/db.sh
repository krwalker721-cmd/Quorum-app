#!/usr/bin/env bash
# Database test harness. Production is never a target: there is no command
# here that reads production credentials except to refuse them.
#
#   scripts/db.sh local            Fresh local Postgres 16 database: the Supabase
#                                  shim, schema.sql, every migration in order,
#                                  then the tests. Needs `brew install postgresql@16`.
#   scripts/db.sh staging:target   Print which Supabase project staging points at.
#   scripts/db.sh staging:migrate FILE...
#                                  Apply SQL files to STAGING, in the order given.
#   scripts/db.sh staging:test     Run the tests against STAGING (they roll back).
#   scripts/db.sh local:races      Room race tests (038) on the local database, after `local`.
#   scripts/db.sh staging:races    The same race tests against STAGING. Fixtures commit,
#                                  then are removed; other open rooms are locked meanwhile.
#   scripts/db.sh staging:seed-admin
#                                  Create a STAGING-only test admin (account + admin
#                                  code) for checking the admin console locally. The
#                                  credentials go to .env.staging-admin.local
#                                  (gitignored), never to the terminal.
#   scripts/db.sh staging:seed-spectator
#                                  Create a STAGING-only ordinary member who isn't in
#                                  any Sprint (not an admin), for checking what
#                                  spectators can see. Credentials are appended to
#                                  .env.staging-admin.local, never to the terminal.
#
# Staging credentials live in .env.staging.local (gitignored), never .env.local:
#   NEXT_PUBLIC_SUPABASE_URL=https://<staging-ref>.supabase.co
#   STAGING_DB_URL=postgresql://postgres.<staging-ref>:<password>@<host>:5432/postgres

set -euo pipefail
export LC_ALL="${LC_ALL:-en_US.UTF-8}"  # the Homebrew postmaster refuses to start without it

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PG_BIN="${PG_BIN:-/opt/homebrew/opt/postgresql@16/bin}"
PSQL="$PG_BIN/psql"
TESTS=("$ROOT/supabase/tests/hackathons_test.sql" "$ROOT/supabase/tests/cohorts_test.sql")
PASS_PATTERN='ALL [0-9]+ TESTS PASSED'

# Every migration, in numeric order.
migrations() { ls "$ROOT"/supabase/migrations/[0-9][0-9][0-9]_*.sql | sort; }

# The test file ends by raising an exception on purpose, so that everything it
# did rolls back even in the Supabase SQL editor. Success is that exception
# saying every test passed.
# Each file runs on its own; all of them must pass.
run_tests() {
  local out f status=0
  for f in "${TESTS[@]}"; do
    echo "  ${f#$ROOT/}"
    out="$("$PSQL" "$@" -X -q -v ON_ERROR_STOP=1 -f "$f" 2>&1 || true)"
    # The whole message: a failure lists every failing test on its own line.
    echo "$out" | sed -n '/ERROR:/,/^CONTEXT:/p' | grep -v '^CONTEXT:' | sed 's/^.*ERROR:  //'
    echo "$out" | grep -qE "$PASS_PATTERN" || status=1
  done
  return $status
}

# Two sessions at once, each holding its transaction open for a moment after
# it acts, so the second has to wait for the first. Fixtures commit and are
# removed again by cleanup.sql, even if a race fails.
run_races() {
  local dir="$ROOT/supabase/tests/cohort_races" a b
  "$PSQL" "$@" -X -q -v ON_ERROR_STOP=1 -f "$dir/cleanup.sql" >/dev/null 2>&1 || true
  trap '"$PSQL" "$@" -X -q -f "$dir/cleanup.sql" >/dev/null 2>&1' RETURN
  "$PSQL" "$@" -X -q -At -v ON_ERROR_STOP=1 -f "$dir/setup.sql" | tail -1

  echo "Race 1: two approvals for the last seat, at the same moment"
  for i in 12 13; do
    "$PSQL" "$@" -X -q -At -c "begin; select public.assign_user_to_cohort(race_test.u($i))->>'cohort_id'; select pg_sleep(1.5); commit;" >/dev/null &
  done
  wait
  "$PSQL" "$@" -X -q -At -f "$dir/check.sql"

  echo "Race 2: approving the same pending member twice at once"
  a="$(mktemp)"; b="$(mktemp)"
  for f in "$a" "$b"; do
    "$PSQL" "$@" -X -q -At -c "begin; update public.profiles set status = 'approved' where id = race_test.u(14) and status = 'pending' returning 'flipped'; select pg_sleep(1.5); commit;" > "$f" &
  done
  wait
  local flips; flips="$(cat "$a" "$b" | grep -c flipped || true)"
  rm -f "$a" "$b"
  if [ "$flips" = "1" ]; then echo "PASS double approval: the conditional update changed the row once"; else echo "FAIL double approval: changed $flips times"; fi
}

env_value() { # file key
  [ -f "$1" ] || return 0
  { grep -E "^$2=" "$1" || true; } | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//'
}

ref_from_url() { # https://<ref>.supabase.co -> <ref>
  echo "$1" | sed -E 's#^https?://([a-z0-9]+)\.supabase\.co.*#\1#'
}

staging_url() {
  local file="$ROOT/.env.staging.local"
  local url staging_ref prod_ref
  url="$(env_value "$file" STAGING_DB_URL)"
  staging_ref="$(ref_from_url "$(env_value "$file" NEXT_PUBLIC_SUPABASE_URL)")"
  prod_ref="$(ref_from_url "$(env_value "$ROOT/.env.local" NEXT_PUBLIC_SUPABASE_URL)")"

  if [ -z "$url" ] || [ -z "$staging_ref" ]; then
    echo "Missing STAGING_DB_URL or NEXT_PUBLIC_SUPABASE_URL in .env.staging.local" >&2
    exit 1
  fi
  if [ -n "$prod_ref" ] && [[ "$url" == *"$prod_ref"* || "$staging_ref" == "$prod_ref" ]]; then
    echo "REFUSING: the staging settings point at the production project ($prod_ref)." >&2
    exit 1
  fi
  if [[ "$url" != *"$staging_ref"* ]]; then
    echo "REFUSING: STAGING_DB_URL is not for project $staging_ref (NEXT_PUBLIC_SUPABASE_URL)." >&2
    exit 1
  fi
  STAGING_REF="$staging_ref"
  STAGING_DB_URL="$url"
  STAGING_API_URL="https://$staging_ref.supabase.co"  # from the ref: immune to a trailing slash or path
}

# Whether a key is filled in, without printing it.
key_status() { # key
  if [ -n "$(env_value "$ROOT/.env.staging.local" "$1")" ]; then echo "set"; else echo "MISSING"; fi
}

case "${1:-}" in
  local)
    DATA="${TMPDIR:-/tmp}/quorum-pg16"
    PORT=54329
    if [ ! -d "$DATA" ]; then
      "$PG_BIN/initdb" -D "$DATA" -U postgres --auth=trust -E UTF8 >/dev/null
    fi
    if ! "$PG_BIN/pg_ctl" -D "$DATA" status >/dev/null 2>&1; then
      "$PG_BIN/pg_ctl" -D "$DATA" -o "-p $PORT -k $DATA" -l "$DATA/server.log" -w start >/dev/null
    fi
    CONN=(-h "$DATA" -p "$PORT" -U postgres)
    export PGOPTIONS="-c client_min_messages=warning"  # hide the migrations' "does not exist, skipping" notices
    "$PSQL" "${CONN[@]}" -X -q -d postgres -c "drop database if exists quorum_test" -c "create database quorum_test"
    echo "Fresh local database: quorum_test"
    for f in "$ROOT/supabase/tests/local/supabase_shim.sql" "$ROOT/supabase/schema.sql" $(migrations); do
      echo "  applying ${f#$ROOT/}"
      "$PSQL" "${CONN[@]}" -d quorum_test -X -q -v ON_ERROR_STOP=1 -f "$f" >/dev/null
    done
    echo "Running tests"
    run_tests "${CONN[@]}" -d quorum_test
    ;;
  staging:target)
    staging_url
    echo "Staging target: project $STAGING_REF"
    echo "  anon key: $(key_status NEXT_PUBLIC_SUPABASE_ANON_KEY) · service role key: $(key_status SUPABASE_SERVICE_ROLE_KEY)"
    ;;
  staging:seed-admin)
    staging_url
    OUT="$ROOT/.env.staging-admin.local"
    if [ -f "$OUT" ]; then
      echo "A staging test admin already exists (credentials in .env.staging-admin.local)."
      exit 0
    fi
    SERVICE="$(env_value "$ROOT/.env.staging.local" SUPABASE_SERVICE_ROLE_KEY)"
    [ -n "$SERVICE" ] || { echo "SUPABASE_SERVICE_ROLE_KEY is missing in .env.staging.local" >&2; exit 1; }
    EMAIL="admin-test@quorum.test"
    PASS="$(openssl rand -hex 16)"
    CODE="$(openssl rand -hex 12)"
    status=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$STAGING_API_URL/auth/v1/admin/users" \
      -H "apikey: $SERVICE" -H "Authorization: Bearer $SERVICE" -H "Content-Type: application/json" \
      -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\",\"email_confirm\":true,\"user_metadata\":{\"full_name\":\"Test Admin\"}}")
    [ "$status" = "200" ] || { echo "Creating the staging test account failed (HTTP $status)." >&2; exit 1; }
    "$PSQL" "$STAGING_DB_URL" -X -q -v ON_ERROR_STOP=1 \
      -c "update public.profiles set status = 'approved', is_admin = true, trial_ends_at = now() + interval '365 days' where email = '$EMAIL'" \
      -c "insert into public.platform_settings (key, value) values ('admin_code', '$CODE') on conflict (key) do update set value = excluded.value"
    umask 077
    printf '# STAGING-only test admin (project %s). Gitignored; never use in production.\nSTAGING_ADMIN_EMAIL=%s\nSTAGING_ADMIN_PASSWORD=%s\nSTAGING_ADMIN_CODE=%s\n' \
      "$STAGING_REF" "$EMAIL" "$PASS" "$CODE" > "$OUT"
    echo "Created a staging test admin ($EMAIL) on project $STAGING_REF; credentials are in .env.staging-admin.local."
    ;;
  staging:seed-spectator)
    staging_url
    OUT="$ROOT/.env.staging-admin.local"
    if [ -n "$(env_value "$OUT" STAGING_SPECTATOR_EMAIL)" ]; then
      echo "A staging spectator already exists (credentials in .env.staging-admin.local)."
      exit 0
    fi
    SERVICE="$(env_value "$ROOT/.env.staging.local" SUPABASE_SERVICE_ROLE_KEY)"
    [ -n "$SERVICE" ] || { echo "SUPABASE_SERVICE_ROLE_KEY is missing in .env.staging.local" >&2; exit 1; }
    EMAIL="spectator-test@quorum.test"
    PASS="$(openssl rand -hex 16)"
    status=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$STAGING_API_URL/auth/v1/admin/users" \
      -H "apikey: $SERVICE" -H "Authorization: Bearer $SERVICE" -H "Content-Type: application/json" \
      -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\",\"email_confirm\":true,\"user_metadata\":{\"full_name\":\"Spectator Test\"}}")
    [ "$status" = "200" ] || { echo "Creating the staging spectator account failed (HTTP $status)." >&2; exit 1; }
    "$PSQL" "$STAGING_DB_URL" -X -q -v ON_ERROR_STOP=1 \
      -c "update public.profiles set status = 'approved', is_admin = false, trial_ends_at = now() + interval '365 days' where email = '$EMAIL'"
    umask 077
    printf '# STAGING-only spectator (project %s): an ordinary member in no Sprint.\nSTAGING_SPECTATOR_EMAIL=%s\nSTAGING_SPECTATOR_PASSWORD=%s\n' \
      "$STAGING_REF" "$EMAIL" "$PASS" >> "$OUT"
    echo "Created a staging spectator ($EMAIL) on project $STAGING_REF; credentials are in .env.staging-admin.local."
    ;;
  staging:migrate)
    shift
    staging_url
    [ "$#" -gt 0 ] || { echo "Name the SQL files to apply." >&2; exit 1; }
    echo "Applying to STAGING project $STAGING_REF:"
    for f in "$@"; do
      echo "  $f"
      "$PSQL" "$STAGING_DB_URL" -X -q -v ON_ERROR_STOP=1 -1 -f "$f" >/dev/null
    done
    ;;
  local:races)
    DATA="${TMPDIR:-/tmp}/quorum-pg16"
    run_races -h "$DATA" -p 54329 -U postgres -d quorum_test
    ;;
  staging:races)
    staging_url
    echo "Race tests against STAGING project $STAGING_REF (fixtures are removed afterwards)"
    run_races "$STAGING_DB_URL"
    ;;
  staging:test)
    staging_url
    echo "Running tests against STAGING project $STAGING_REF"
    run_tests "$STAGING_DB_URL"
    ;;
  *)
    sed -n '2,21p' "$0"
    exit 1
    ;;
esac
