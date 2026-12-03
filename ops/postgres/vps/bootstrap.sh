#!/usr/bin/env bash
# One-time creation of the Shymkent schema, roles and logins in an EMPTY database.
# Required: PG_CONTAINER, SECRETS_DIR (absolute; files api_password, ingest_password,
# retention_password, each 0600). Optional: PG_DB (default shymkent), REPO_ROOT.
# Exit: 0 ok, 3 database not empty, 4 unsafe/missing secrets, 64 usage. Prints no secrets.
set -euo pipefail
set +x
umask 077
. "$(dirname -- "${BASH_SOURCE[0]}")/lib.sh"

secrets_dir="${SECRETS_DIR:-}"
refuse_secrets() { die 4 "bootstrap_refused:secrets: $1"; }
[[ "$secrets_dir" == /* ]] || refuse_secrets 'SECRETS_DIR must be an absolute path'
[[ -d "$secrets_dir" && ! -L "$secrets_dir" ]] || refuse_secrets 'SECRETS_DIR is not a directory'
[[ "$(stat -c %a -- "$secrets_dir")" == 700 ]] || refuse_secrets 'SECRETS_DIR must have mode 0700'
declare -A passwords
for name in api_password ingest_password retention_password; do
  file="$secrets_dir/$name"
  [[ -f "$file" && ! -L "$file" ]] || refuse_secrets "$name is missing or not a regular file"
  [[ "$(stat -c %a -- "$file")" == 600 ]] || refuse_secrets "$name must have mode 0600"
  [[ "$(stat -c %u -- "$file")" == "$(id -u)" ]] || refuse_secrets "$name must be owned by the invoking user"
  value="$(<"$file")"
  [[ "$value" =~ ^[A-Za-z0-9_-]{24,128}$ ]] || refuse_secrets "$name must be one line of 24-128 characters from [A-Za-z0-9_-]"
  passwords[$name]="$value"
done
[[ "${passwords[api_password]}" != "${passwords[ingest_password]}" && "${passwords[api_password]}" != "${passwords[retention_password]}" && "${passwords[ingest_password]}" != "${passwords[retention_password]}" ]] \
  || refuse_secrets 'the three passwords must differ'

empty="$(pg -At -c "SELECT (to_regclass('public.stores') IS NULL AND to_regclass('public._prisma_migrations') IS NULL AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname LIKE 'shymkent\_%'))::text")"
[[ "$empty" == true ]] || die 3 'bootstrap_refused:database-not-empty (schema or logins already exist); this script never re-applies'

pg_file "$REPO_ROOT/backend/prisma/security/aktau_api_reader_role.sql"
"$vps_dir/apply-migrations.sh"
pg_file "$REPO_ROOT/backend/prisma/security/aktau_ingest_writer_role.sql"
pg_file "$REPO_ROOT/ops/postgres/security/aktau_ingest_product_identities_access.sql"
pg_file "$REPO_ROOT/ops/postgres/security/aktau_retention_writer_role.sql"
pg_file "$REPO_ROOT/ops/postgres/security/aktau_retention_price_history_access.sql"

# printf is a builtin: passwords reach psql through stdin only, never argv.
login_sql() {
  printf "CREATE ROLE %s LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '%s';\n" "$1" "$3"
  printf 'GRANT %s TO %s WITH ADMIN FALSE, INHERIT TRUE, SET FALSE;\n' "$2" "$1"
}
{
  printf 'SET log_min_error_statement = panic;\nBEGIN;\n'
  login_sql shymkent_api aktau_api_reader "${passwords[api_password]}"
  login_sql shymkent_ingest aktau_ingest_writer "${passwords[ingest_password]}"
  login_sql shymkent_retention aktau_retention_writer "${passwords[retention_password]}"
  printf 'COMMIT;\n'
} | pg > /dev/null
pg -c 'ANALYZE'
printf 'bootstrap:PASS\n'
