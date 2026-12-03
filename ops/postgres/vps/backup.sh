#!/usr/bin/env bash
# Encrypted logical backup of the Shymkent database, run ON THE VPS.
# The dump streams from `docker exec pg_dump` straight into GPG (public key only); no plaintext
# is written to disk. Output: shymkent-<UTC>-<8 hex>.dump.gpg and its .json (manifest).
# Required: PG_CONTAINER, BACKUP_OUTPUT_DIR (absolute, 0700, outside the repository),
#           BACKUP_GPG_HOME (absolute, 0700, holds the PUBLIC key), BACKUP_GPG_RECIPIENT (40-64 hex).
# Optional: PG_DB, REPO_ROOT. Exit: 0 ok, 64 unsafe configuration, other = failed (nothing kept).
set -euo pipefail
set +x
umask 077
. "$(dirname -- "${BASH_SOURCE[0]}")/lib.sh"

physical() { (cd -- "$1" 2>/dev/null && pwd -P); }
repo_physical="$(physical "$REPO_ROOT")" || die 64 'usage_error:REPO_ROOT is not a directory'
safe_dir() { # variable name -> validated physical path on stdout
  local name="$1" value="${!1:-}" resolved
  [[ "$value" == /* ]] || die 64 "usage_error:$name must be an absolute path"
  [[ -d "$value" ]] || die 64 "usage_error:$name is not a directory"
  resolved="$(physical "$value")"
  case "$resolved/" in "$repo_physical"/*) die 64 "usage_error:$name must be outside the repository";; esac
  [[ "$(stat -c %a -- "$resolved")" == 700 ]] || die 64 "usage_error:$name must have mode 0700"
  printf '%s' "$resolved"
}
out_dir="$(safe_dir BACKUP_OUTPUT_DIR)"
gpg_home="$(safe_dir BACKUP_GPG_HOME)"
recipient="${BACKUP_GPG_RECIPIENT:-}"
[[ "$recipient" =~ ^[0-9A-Fa-f]{40,64}$ ]] || die 64 'usage_error:BACKUP_GPG_RECIPIENT must be a 40-64 hex key fingerprint'
gpg --homedir "$gpg_home" --batch --list-keys "$recipient" > /dev/null 2>&1 || die 64 'usage_error:recipient key is not in BACKUP_GPG_HOME'

stamp="$(date -u +%Y%m%dT%H%M%SZ)-$(head -c 4 /dev/urandom | od -An -tx1 | tr -d ' \n')"
final="$out_dir/shymkent-$stamp.dump.gpg"
[[ ! -e "$final" && ! -e "$final.json" ]] || die 64 'usage_error:output file already exists'
work="$(mktemp -d "$out_dir/.work.XXXXXXXX")"
complete=false
cleanup() {
  local code=$?
  # Only paths created by this invocation are removed; existing backups are never touched.
  rm -rf -- "$work"
  if [[ "$complete" != true ]]; then
    rm -f -- "$final" "$final.json"
    printf 'backup_failed\n' >&2
    (( code != 0 )) || code=1
  fi
  exit "$code"
}
trap cleanup EXIT

# pg_dump -> tee (hash of the plaintext) -> gpg. The fifo and hash file hold no dump content.
mkfifo "$work/hash.fifo"
sha256sum < "$work/hash.fifo" > "$work/hash.txt" &
hasher=$!
docker exec "$PG_CONTAINER" pg_dump -U postgres -d "$PG_DB" --format=custom --no-owner --no-acl \
  | tee "$work/hash.fifo" \
  | gpg --homedir "$gpg_home" --batch --yes --trust-model always --recipient "$recipient" --output "$work/dump.gpg" --encrypt
wait "$hasher"
[[ -s "$work/dump.gpg" ]] || exit 1
sum="$(<"$work/hash.txt")"; sum="${sum%% *}"
[[ "$sum" =~ ^[0-9a-f]{64}$ ]] || exit 1
bytes="$(stat -c %s -- "$work/dump.gpg")"

# Counts come from one REPEATABLE READ read-only snapshot taken right after the dump.
facts="$(printf '%s\n' "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT json_build_object('pg_version', current_setting('server_version'),
  'row_counts', (SELECT json_object_agg(c.relname, (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM public.%I', c.relname), false, true, '')))[1]::text::bigint ORDER BY c.relname)
                 FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'));
COMMIT;" | pg -At | tr -d '\n')"
[[ "$facts" =~ ^\{.*\}$ ]] || exit 1
printf '{"file":"%s","created_at":"%s","plaintext_sha256":"%s","encrypted_bytes":%s,%s\n' \
  "shymkent-$stamp.dump.gpg" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$sum" "$bytes" "${facts#\{}" > "$work/manifest.json"

mv -- "$work/dump.gpg" "$final"
mv -- "$work/manifest.json" "$final.json"
complete=true
printf 'backup:PASS %s\n' "$(basename -- "$final")"
