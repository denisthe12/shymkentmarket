#!/usr/bin/env bash
# Серверный запуск скрапа Arbuz (контейнер shymkent-arbuz, раз в сутки). Живой запуск и расписание — только по решению Owner.
# Без аргументов. Окружение:
#   ARBUZ_RUN_HEAD — 40 hex, коммит, из которого собран образ (обязательно);
#   ARBUZ_DATA_DIR — абсолютный путь тома данных (по умолчанию /data); в нём уже есть sources/ (общий с sync).
# Раскладка: $ARBUZ_DATA_DIR/arbuz/baselines и arbuz/runs/arbuz-szpt-run-<UTC>-XXXXXXXX (0700),
#   результат $ARBUZ_DATA_DIR/sources/arbuz.json (0640), ставится атомарно только после удачного прогона.
# Бюджеты фиксированы: 150 запросов, 30 страниц на категорию, 13 минут (меньше потолка юнита в 15). Параметров нет намеренно.
# Коды выхода: 0 успех; 1 сбой, который имеет смысл повторить; 2 конфигурация; 3 отказ источника
#   (challenge, 401/403/429, активный Retry-After): повтор запрещён, нужен человек.
# При любом ненулевом коде sources/arbuz.json остаётся прежним. Каталог неудачного прогона сохраняется для --resume.
set -uo pipefail
umask 077

# 13 минут (а не 20 ручного режима): бюджет скрапера обязан закончиться раньше TimeoutStartSec=15min юнита,
# иначе медленный прогон убьёт systemd без корректного закрытия Chromium
readonly REQUESTS=150 PAGES=30 MINUTES=13 KEEP_RUNS=7

fail_config() { echo "Arbuz: $1" >&2; exit 2; }

[[ $# -eq 0 ]] || fail_config "this runner takes no arguments"
[[ -z ${CI:-} ]] || fail_config "refusing to run in CI"
head_sha=${ARBUZ_RUN_HEAD:-}
[[ $head_sha =~ ^[0-9a-f]{40}$ ]] || fail_config "ARBUZ_RUN_HEAD must be 40 lowercase hex characters"
data=${ARBUZ_DATA_DIR:-/data}
[[ $data == /* ]] || fail_config "ARBUZ_DATA_DIR must be an absolute path"
sources="$data/sources"
[[ -d $sources && ! -L $sources ]] || fail_config "$sources must be an existing directory"

pipeline=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P) || exit 2
cd -- "$pipeline" || exit 2

# Офлайн-проверка конфигурации скрапера до любых блокировок и сети
node --import tsx src/cli/arbuz-manual.ts --check-szpt || exit $?

# private_dir <путь>: создать каталог 0700 (если нет) и убедиться, что он настоящий, свой и приватный
private_dir() {
  mkdir -m 700 -- "$1" 2>/dev/null || [[ -d $1 ]] || fail_config "cannot create $1"
  if [[ -L $1 || $(stat -c '%a:%u' -- "$1") != "700:$(id -u)" ]]; then
    fail_config "$1 must be a private directory owned by the current user"
  fi
}
state="$data/arbuz"
baseline_dir="$state/baselines"
runs="$state/runs"
private_dir "$state"
private_dir "$baseline_dir"
private_dir "$runs"

# Отказ источника (код 3) оставляет метку: следующий запуск (таймер на следующие сутки) не обращается к источнику,
# пока Owner не удалит файл. Повтор после отказа запрещён, нужен человек.
stop_marker="$state/access-stop"
if [[ -e $stop_marker ]]; then
  echo "Arbuz: a previous run was refused by the source ($stop_marker exists); the Owner must review and remove it" >&2
  exit 3
fi
# Без принятой базы защита «падение более чем на 10%» молчит: первый серверный запуск требует базу с рабочей станции
# (accepted-*.json в baselines) или явного однократного ARBUZ_ALLOW_NO_BASELINE=1 (только для ручного первого запуска).
if ! compgen -G "$baseline_dir/accepted-*.json" >/dev/null && [[ ${ARBUZ_ALLOW_NO_BASELINE:-} != 1 ]]; then
  fail_config "no accepted baseline in $baseline_dir; deliver the accepted baseline file or set ARBUZ_ALLOW_NO_BASELINE=1 for the first manual run"
fi

# Один скрап за раз: блокировка общего каталога baseline, затем каталога прогона
exec {baseline_fd}<"$baseline_dir" || exit 2
flock -n "$baseline_fd" || { echo "Arbuz: another SZPT run holds the baseline lock" >&2; exit 2; }
run_dir=$(mktemp -d -- "$runs/arbuz-szpt-run-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXXXX") || exit 2
exec {lock_fd}<"$run_dir" || exit 2
flock -n "$lock_fd" || { echo "Arbuz: run directory is already locked" >&2; exit 2; }
# Блокировка взята: остатки прерванной установки (SIGKILL между mktemp и mv) больше никому не нужны
find "$sources" -maxdepth 1 -type f -name '.arbuz-install.*' -delete 2>/dev/null || true
candidate="$run_dir/arbuz.szpt.candidate.json"
log="$run_dir/run.log"
printf 'head=%s\nstart_utc=%s\nrequests=%s\npages_per_category=%s\nwall_minutes=%s\n' \
  "$head_sha" "$(date -u +%FT%TZ)" "$REQUESTS" "$PAGES" "$MINUTES" >"$run_dir/run-metadata.txt" || exit 2
echo "Run directory $run_dir"

# Node сам обрабатывает сигналы и закрывает Chromium; оболочка живёт, чтобы записать итог
trap ':' INT TERM
env -i HOME="${HOME:-/tmp}" PATH="$PATH" LANG=C.UTF-8 ${PLAYWRIGHT_BROWSERS_PATH:+PLAYWRIGHT_BROWSERS_PATH="$PLAYWRIGHT_BROWSERS_PATH"} \
  SOURCES_DIR="$run_dir" ARBUZ_RUN_HEAD="$head_sha" \
  ARBUZ_SZPT_BASELINE_DIR="$baseline_dir" ARBUZ_SZPT_BASELINE_FD="$baseline_fd" \
  node --import tsx src/cli/arbuz-manual.ts --manual-szpt "$REQUESTS" "$PAGES" "$MINUTES" 2>&1 | tee -i -- "$log"
statuses=("${PIPESTATUS[@]}")
trap - INT TERM
scraper_status=${statuses[0]}
if (( scraper_status != 0 )); then
  if (( scraper_status == 3 )); then : >"$stop_marker" || true; fi
  printf 'FAIL exit=%s %s\n' "$scraper_status" "$run_dir" >&2
  exit "$scraper_status"
fi
if [[ ! -f $candidate || -L $candidate ]]; then
  echo "Arbuz: scraper exited 0 but left no candidate" >&2
  exit 1
fi

# Атомарная установка: временный файл в том же каталоге, затем rename. Сбой не трогает прежний arbuz.json
tmp=$(mktemp -- "$sources/.arbuz-install.XXXXXXXX") || exit 1
if ! cp -- "$candidate" "$tmp" || ! chmod 0640 -- "$tmp" || ! mv -fT -- "$tmp" "$sources/arbuz.json"; then
  rm -f -- "$tmp"
  echo "Arbuz: cannot install the candidate" >&2
  exit 1
fi

# Хранить 7 новых прогонов (имена содержат UTC-время); чужие каталоги не трогаем
while IFS= read -r old; do
  rm -rf -- "${runs:?}/$old"
done < <(find "$runs" -mindepth 1 -maxdepth 1 -type d -name 'arbuz-szpt-run-*' -printf '%f\n' | sort | head -n "-$KEEP_RUNS")
printf 'PASS %s\n' "$run_dir"
exit 0
