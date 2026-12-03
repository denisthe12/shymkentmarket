#!/usr/bin/env bash
# Restore drill, run on the OWNER'S WORKSTATION (the private key never goes to the VPS).
# Decrypts a backup, verifies the plaintext hash from the manifest, restores into a throwaway
# container created here (and removed here, by exact name), and compares row counts and store codes.
# Required: BACKUP_FILE (the .dump.gpg; its .json manifest must sit next to it), GPG_HOME.
# Also required: DRILL_PG_IMAGE (the pinned production image, so the drill proves restore on it). Exit 0 only on a full match; 64 usage.
set -euo pipefail
set +x
umask 077
die() { printf '%s\n' "$2" >&2; exit "$1"; }
backup_file="${BACKUP_FILE:-}"; gpg_home="${GPG_HOME:-}"
[[ -n "$backup_file" && -f "$backup_file" ]] || die 64 'usage_error:BACKUP_FILE does not exist'
[[ -f "$backup_file.json" ]] || die 64 'usage_error:manifest (BACKUP_FILE.json) is missing'
[[ -n "$gpg_home" && -d "$gpg_home" ]] || die 64 'usage_error:GPG_HOME is not a directory'
image="${DRILL_PG_IMAGE:-}"
[[ -n "$image" ]] || die 64 'usage_error:DRILL_PG_IMAGE is required (use the same pinned image as production)'
name="shymkent-drill-$(head -c 6 /dev/urandom | od -An -tx1 | tr -d ' \n')"
work="$(mktemp -d)"
created=false
cleanup() {
  local code=$?
  rm -rf -- "$work"
  # Exact name created by this run only.
  if [[ "$created" == true ]]; then docker rm -f -v "$name" > /dev/null 2>&1 || true; fi
  (( code == 0 )) || printf 'restore_drill:FAIL\n' >&2
  exit "$code"
}
trap cleanup EXIT

psql_in() { docker exec -i "$name" psql -X -U postgres -d shymkent -v ON_ERROR_STOP=1 -qAt "$@"; }
docker run -d --name "$name" --label shymkent.drill=1 -e POSTGRES_PASSWORD=drill-only-not-a-secret -e POSTGRES_DB=shymkent "$image" > /dev/null
created=true
for _ in $(seq 60); do
  [[ "$(docker exec "$name" psql -X -h 127.0.0.1 -U postgres -d shymkent -qAt -c 'SELECT 1' 2>/dev/null || true)" == 1 ]] && break
  sleep 1
done
psql_in -c 'SELECT 1' > /dev/null
# Policies reference these groups; they must exist before the restore.
psql_in -c 'CREATE ROLE aktau_api_reader NOLOGIN; CREATE ROLE aktau_ingest_writer NOLOGIN; CREATE ROLE aktau_retention_writer NOLOGIN'

mkfifo "$work/hash.fifo"
sha256sum < "$work/hash.fifo" > "$work/hash.txt" &
hasher=$!
gpg --homedir "$gpg_home" --batch --quiet --decrypt "$backup_file" \
  | tee "$work/hash.fifo" \
  | docker exec -i "$name" pg_restore -U postgres -d shymkent --no-owner --no-acl --exit-on-error
wait "$hasher"
sum="$(<"$work/hash.txt")"; sum="${sum%% *}"
manifest="$(<"$backup_file.json")"
expected_sum="$(psql_in -v "m=$manifest" <<< "SELECT (:'m'::json)->>'plaintext_sha256'")"
[[ "$sum" == "$expected_sum" ]] || die 1 'restore_drill:plaintext hash does not match the manifest'

verdict="$(psql_in -v "m=$manifest" <<'SQL'
SELECT ((:'m'::jsonb)->'row_counts') = (
         SELECT jsonb_object_agg(c.relname, (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM public.%I', c.relname), false, true, '')))[1]::text::bigint)
         FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r')
   AND (SELECT string_agg(code, ',' ORDER BY code) FROM stores) = 'ARBUZ,FMART,GRAMAD,MAGNUM';
SQL
)"
[[ "$verdict" == t ]] || die 1 'restore_drill:row counts or store codes differ from the manifest'
printf 'restore_drill:PASS\n'
