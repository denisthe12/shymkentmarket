#!/usr/bin/env bash
# Applies backend/prisma/migrations/*/migration.sql in name order and records each in
# _prisma_migrations in Prisma's own format, so `prisma migrate status` accepts the result.
# Exit: 0 ok / nothing to do, 2 recorded checksum differs or a migration is unfinished
# (nothing is applied in that case), 64 usage.
set -euo pipefail
set +x
export LC_ALL=C
. "$(dirname -- "${BASH_SOURCE[0]}")/lib.sh"

migrations_dir="$REPO_ROOT/backend/prisma/migrations"
[[ -d "$migrations_dir" ]] || die 64 'usage_error:migrations directory not found'

pg -c 'CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
  "id" VARCHAR(36) NOT NULL,
  "checksum" VARCHAR(64) NOT NULL,
  "finished_at" TIMESTAMPTZ,
  "migration_name" VARCHAR(255) NOT NULL,
  "logs" TEXT,
  "rolled_back_at" TIMESTAMPTZ,
  "started_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "applied_steps_count" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("id"))'

declare -A recorded
while IFS='|' read -r name sum finished; do
  [[ -z "$name" ]] || recorded["$name"]="$sum|$finished"
done < <(pg -At -c "SELECT migration_name, checksum, (finished_at IS NOT NULL)::text FROM _prisma_migrations WHERE rolled_back_at IS NULL")

declare -a pending=() pending_sums=()
declare -A on_disk
for dir in "$migrations_dir"/*/; do
  name="$(basename -- "$dir")"
  file="$dir/migration.sql"
  [[ -f "$file" ]] || continue
  on_disk["$name"]=1
  [[ "$name" =~ ^[0-9]{14}_[a-z0-9_]+$ ]] || die 2 "migration_refused:unexpected directory name $name"
  sum="$(sha256sum -- "$file")"; sum="${sum%% *}"
  if [[ -n "${recorded[$name]:-}" ]]; then
    [[ "${recorded[$name]%%|*}" == "$sum" ]] || die 2 "migration_refused:checksum changed after apply: $name"
    [[ "${recorded[$name]##*|}" == true ]] || die 2 "migration_refused:unfinished migration needs manual review: $name"
  else
    pending+=("$name"); pending_sums+=("$sum")
  fi
done

for name in "${!recorded[@]}"; do
  [[ -n "${on_disk[$name]:-}" ]] || die 2 "migration_refused:recorded migration missing on disk (incomplete release?): $name"
done

for i in "${!pending[@]}"; do
  name="${pending[$i]}"; sum="${pending_sums[$i]}"
  pg -c "INSERT INTO _prisma_migrations (id, checksum, migration_name, started_at, applied_steps_count) VALUES (gen_random_uuid()::text, '$sum', '$name', now(), 0)"
  pg_file "$migrations_dir/$name/migration.sql"
  pg -c "UPDATE _prisma_migrations SET finished_at = now(), applied_steps_count = 1 WHERE migration_name = '$name' AND finished_at IS NULL"
  printf 'migration_applied:%s\n' "$name"
done
printf 'apply_migrations:PASS applied=%s\n' "${#pending[@]}"
