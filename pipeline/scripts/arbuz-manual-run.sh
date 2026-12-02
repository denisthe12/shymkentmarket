#!/usr/bin/env bash
# Run in a normal WSL terminal. The caller supplies the exact reviewed commit.
set -uo pipefail
umask 077

expected=${1:-}
shift || exit 2
if [[ ! $expected =~ ^[0-9a-f]{40}$ || $# -gt 3 || -n ${CI:-} ]]; then
  echo "Usage outside CI: bash scripts/arbuz-manual-run.sh <HEAD> [requests [pages/category [minutes]]]" >&2
  exit 2
fi
requests=${1:-1000}
pages=${2:-100}
minutes=${3:-90}
for budget in "$requests" "$pages" "$minutes"; do
  if [[ ! $budget =~ ^[1-9][0-9]{0,3}$ ]]; then
    echo "Arbuz: budgets must be positive integers" >&2
    exit 2
  fi
done
pipeline=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P) || exit 2
cd -- "$pipeline" || exit 2
head_sha=$(git rev-parse HEAD) || exit 2
tracked=$(git status --porcelain --untracked-files=no) || exit 2
if [[ $head_sha != "$expected" || -n $tracked ]]; then
  echo "Arbuz: checkout must be clean at $expected (actual $head_sha)" >&2
  exit 2
fi
if [[ ! -r node_modules/tsx/dist/loader.mjs ]]; then
  echo "Arbuz: install pipeline dependencies with pnpm install --frozen-lockfile" >&2
  exit 2
fi
run_parent=$(realpath -- "$HOME/tmp") || exit 2
run_dir=$(mktemp -d -- "$run_parent/arbuz-full-run-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXXXX") || exit 2
log="$run_dir/run.log"
out="$run_dir/arbuz.json"
meta="$run_dir/run-metadata.txt"
start=$(date -u +%FT%TZ) || exit 2
printf 'Run directory %s\n' "$run_dir"
printf 'head=%s\nstart_utc=%s\nrequests=%s\npages_per_category=%s\nwall_minutes=%s\nconcurrency=1\nrps=0.45\nretries=0\noutput=%s\nlog=%s\n' \
  "$head_sha" "$start" "$requests" "$pages" "$minutes" "$out" "$log" >"$meta" || exit 2
# Node handles terminal signals and closes its own Chromium context.
# Keep the log consumer and this shell alive to record the scraper exit.
trap ':' INT TERM
env -i HOME="$HOME" PATH="$PATH" LANG=C.UTF-8 SOURCES_DIR="$run_dir" \
  node --import tsx src/cli/arbuz-manual.ts --manual-full "$requests" "$pages" "$minutes" 2>&1 | tee -i -- "$log"
statuses=("${PIPESTATUS[@]}")
trap - INT TERM
scraper_status=${statuses[0]}
run_status=$scraper_status
if (( run_status == 0 )); then
  if (( statuses[1] != 0 )) || [[ ! -f $out ]] ||
     ! (cd -- "$run_dir" && sha256sum -- arbuz.json >arbuz.json.sha256); then
    run_status=1
  fi
fi
printf 'end_utc=%s\nscraper_exit=%s\nlog_exit=%s\nrun_exit=%s\n' \
  "$(date -u +%FT%TZ)" "$scraper_status" "${statuses[1]}" "$run_status" >>"$meta" || exit 1
if (( run_status == 0 )); then
  printf 'PASS %s\n' "$run_dir"
else
  printf 'FAIL exit=%s %s\n' "$run_status" "$run_dir" >&2
fi
exit "$run_status"
