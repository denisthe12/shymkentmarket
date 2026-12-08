#!/usr/bin/env bash
# Read-only verification of the Shymkent database. Prints `PASS <name>` / `FAIL <name>` per
# check (and `INFO ...` lines without a verdict); exits 1 if any check failed.
# Every statement runs in a session with default_transaction_read_only=on.
# Required: PG_CONTAINER. Optional: PG_DB, REPO_ROOT.
set -uo pipefail
set +x
. "$(dirname -- "${BASH_SOURCE[0]}")/lib.sh"

# SQL travels through stdin; the read-only option is set for the session, not per statement.
vq() { docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=30000' \
  "$PG_CONTAINER" psql -X -U postgres -d "$PG_DB" -v ON_ERROR_STOP=1 -qAt; }

failed=0
check() { # name, SQL whose last output line is t or f
  local out
  if out="$(printf '%s\n' "$2" | vq 2>/dev/null)" && [[ "${out##*$'\n'}" == t ]]; then
    printf 'PASS %s\n' "$1"
  else
    printf 'FAIL %s\n' "$1"; failed=1
  fi
}

check stores-codes "SELECT coalesce((SELECT string_agg(code, ',' ORDER BY code) FROM stores), '') = 'ARBUZ,FMART,GRAMAD,MAGNUM'"
check store-locations-count "SELECT (SELECT count(*) FROM store_locations) = 47"

migration_dirs="$(find "$REPO_ROOT/backend/prisma/migrations" -mindepth 2 -maxdepth 2 -name migration.sql | wc -l | tr -d ' ')"
check migrations-applied "SELECT count(*) = $migration_dirs AND bool_and(finished_at IS NOT NULL AND rolled_back_at IS NULL) FROM _prisma_migrations"

check rls-enabled "SELECT count(*) > 0 AND bool_and(relrowsecurity) FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relname <> '_prisma_migrations'"

for pair in "api:aktau_api_reader" "ingest:aktau_ingest_writer" "retention:aktau_retention_writer"; do
  short="${pair%%:*}"; group="${pair##*:}"; login="shymkent_$short"
  check "$short-login-attrs" "SELECT count(*) = 1 FROM pg_roles WHERE rolname = '$login' AND rolcanlogin AND rolinherit AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls"
  check "$short-group-attrs" "SELECT count(*) = 1 FROM pg_roles WHERE rolname = '$group' AND NOT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls"
  check "$short-login-no-set" "SELECT count(*) = 1 AND bool_and(roleid = '$group'::regrole AND inherit_option AND NOT set_option AND NOT admin_option) FROM pg_auth_members WHERE member = '$login'::regrole"
done

check reader-reads-stores "BEGIN; SET LOCAL ROLE aktau_api_reader; SELECT count(*) = 4 FROM stores; ROLLBACK;"
check reader-cannot-write "SELECT count(*) > 0 AND NOT bool_or(has_table_privilege('aktau_api_reader', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE')) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'"
check retention-deletes-not-inserts "SELECT has_table_privilege('aktau_retention_writer', 'offers', 'DELETE') AND NOT has_table_privilege('aktau_retention_writer', 'offers', 'INSERT')"

printf 'INFO db-size %s\n' "$(printf '%s\n' "SELECT pg_size_pretty(pg_database_size(current_database()))" | vq 2>/dev/null || echo unknown)"
free="$(docker exec "$PG_CONTAINER" df -Pk /var/lib/postgresql/data 2>/dev/null | awk 'NR==2 {printf "%.1f GiB free (%s used)", $4/1048576, $5}')"
printf 'INFO data-dir-free %s\n' "${free:-unknown}"

if (( failed )); then printf 'verify:FAIL\n'; exit 1; fi
printf 'verify:PASS\n'
