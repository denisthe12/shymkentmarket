# Sourced by the VPS operator scripts. Never prints secrets; all SQL goes through
# `docker exec` against the container named by PG_CONTAINER (the database port is not published).
vps_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
: "${REPO_ROOT:=$(cd -- "$vps_dir/../../.." && pwd)}"
: "${PG_DB:=shymkent}"

die() { printf '%s\n' "$2" >&2; exit "$1"; }

[[ "${PG_CONTAINER:-}" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$ ]] || die 64 'usage_error:PG_CONTAINER is required (container name)'
[[ "$PG_DB" =~ ^[a-z][a-z0-9_]{0,62}$ ]] || die 64 'usage_error:PG_DB is not a valid database name'
docker version > /dev/null 2>&1 || die 64 'usage_error:docker is not available (is it installed and the daemon running?)'
[[ "$(docker inspect -f '{{.State.Running}}' "$PG_CONTAINER" 2>/dev/null)" == true ]] || die 64 'usage_error:container is not running'

# psql inside the container as the container superuser over the local socket.
pg() { docker exec -i "$PG_CONTAINER" psql -X -U postgres -d "$PG_DB" -v ON_ERROR_STOP=1 -q "$@"; }
pg_file() { pg -f - < "$1" > /dev/null; }
