#!/usr/bin/env bash
# Run in a normal WSL terminal. The caller supplies the exact reviewed commit.
set -uo pipefail
umask 077

expected=${1:-}
shift || exit 2
mode=--manual-szpt
resume_dir=
if [[ ${1:-} == --resume ]]; then
  resume_dir=${2:-}
  [[ -n $resume_dir ]] || exit 2
  shift 2
  mode=--szpt-resume
fi
if [[ ! $expected =~ ^[0-9a-f]{40}$ || $# -gt 3 || -n ${CI:-} ]]; then
  echo "Usage outside CI: bash scripts/arbuz-manual-run.sh <HEAD> [--resume /absolute/run-dir] [requests [pages/category [minutes]]]" >&2
  exit 2
fi
requests=${1:-150}
pages=${2:-30}
minutes=${3:-20}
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
node --import tsx src/cli/arbuz-manual.ts --check-szpt || exit $?
run_parent=$(realpath -- "$HOME/tmp") || exit 2
baseline_dir="$run_parent/arbuz-szpt-baselines"
if ! mkdir -m 700 -- "$baseline_dir" 2>/dev/null && [[ ! -d $baseline_dir ]]; then
  echo "Arbuz: cannot create shared SZPT baseline directory" >&2
  exit 2
fi
if [[ -L $baseline_dir || $(stat -c '%a:%u' -- "$baseline_dir") != "700:$(id -u)" ]]; then
  echo "Arbuz: shared SZPT baseline directory must be private" >&2
  exit 2
fi
exec {baseline_fd}<"$baseline_dir" || exit 2
flock -n "$baseline_fd" || { echo "Arbuz: another SZPT run holds the baseline lock" >&2; exit 2; }
if [[ $mode == --szpt-resume ]]; then
  run_dir=$(realpath -e -- "$resume_dir") || exit 2
  if [[ $run_dir != "$resume_dir" || ${run_dir%/*} != "$run_parent" ||
        ${run_dir##*/} != arbuz-szpt-run-* || ! -d "$run_dir" || -L "$run_dir/checkpoint" ||
        $(stat -c '%a:%u' -- "$run_dir") != "700:$(id -u)" ]]; then
    echo "Arbuz: resume requires a private absolute run directory in $run_parent" >&2
    exit 2
  fi
  if [[ ! -f "$run_dir/checkpoint/manifest.json" ]]; then
    echo "Arbuz: this run has no resumable checkpoint" >&2
    exit 2
  fi
else
  run_dir=$(mktemp -d -- "$run_parent/arbuz-szpt-run-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXXXX") || exit 2
fi
exec {lock_fd}<"$run_dir" || exit 2
flock -n "$lock_fd" || { echo "Arbuz: run directory is already locked" >&2; exit 2; }
out="$run_dir/arbuz.szpt.candidate.json"
if [[ $mode == --szpt-resume ]]; then
  meta=$(mktemp -- "$run_dir/resume-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXXXX.metadata.txt") || exit 2
  log="${meta%.metadata.txt}.log"
else
  meta="$run_dir/run-metadata.txt"
  log="$run_dir/run.log"
fi
start=$(date -u +%FT%TZ) || exit 2
printf 'Run directory %s\n' "$run_dir"
printf 'head=%s\nstart_utc=%s\nrequests=%s\npages_per_category=%s\nwall_minutes=%s\nconcurrency=1\nrps=0.45\ntransient_retry_delays_s=5,60\nsession_recovery_max=1\noutput=%s\nlog=%s\n' \
  "$head_sha" "$start" "$requests" "$pages" "$minutes" "$out" "$log" >"$meta" || exit 2
# Node handles terminal signals and closes its own Chromium context.
# Keep the log consumer and this shell alive to record the scraper exit.
trap ':' INT TERM
env -i HOME="$HOME" PATH="$PATH" LANG=C.UTF-8 SOURCES_DIR="$run_dir" ARBUZ_RUN_HEAD="$head_sha" \
  ARBUZ_SZPT_BASELINE_DIR="$baseline_dir" ARBUZ_SZPT_BASELINE_FD="$baseline_fd" \
  node --import tsx src/cli/arbuz-manual.ts "$mode" "$requests" "$pages" "$minutes" 2>&1 | tee -i -- "$log"
statuses=("${PIPESTATUS[@]}")
trap - INT TERM
scraper_status=${statuses[0]}
run_status=$scraper_status
if (( run_status == 0 )); then
  if (( statuses[1] != 0 )) || [[ ! -f $out ]] ||
     ! (cd -- "$run_dir" && sum=$(mktemp .arbuz-sha256.XXXXXXXX) && sha256sum -- arbuz.szpt.candidate.json >"$sum" && mv -fT -- "$sum" arbuz.szpt.candidate.json.sha256); then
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
