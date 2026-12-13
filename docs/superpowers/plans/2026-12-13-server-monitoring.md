# Мониторинг сервера Шымкента — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Перевести унаследованный монитор API, ежедневный отчёт и команду статуса Актау на Шымкент и упаковать монитор/отчёт в Docker-образ с systemd-таймерами.

**Architecture:** Модули `scripts/ops/*.mjs` правятся на месте (адреса, слоты, часовой пояс, тексты, строка Arbuz). Новый образ `ops/monitor/shymkent/Dockerfile` (Node 24) запускается двумя юнитами через `docker compose run` по образцу `ops/sync/shymkent/`. `ops/status/shymkent_status.py` заменяет `adilbaga_status.py`. На сервере ничего не делается: выкат — отдельные команды Owner после merge.

**Tech Stack:** Node 24 (`node:test`), Python 3 stdlib (`unittest`), Docker Compose, systemd.

**Spec:** `docs/superpowers/specs/2026-12-13-server-monitoring-design.md`

## Global Constraints

- Часовой пояс отчёта и статуса: Шымкент, UTC+5 (смещение 5 ч, без перехода на летнее время).
- Слоты sync: 04:00 и 10:00 UTC, окно 1 ч; еженедельного прогона нет. Отчёт: `OnCalendar=*-*-* 10:30:00 UTC`, `Persistent=true`.
- Монитор: `OnBootSec=5min`, `OnUnitInactiveSec=5min`, `Persistent=false`; Node-флаг `--network-family-autoselection-attempt-timeout=2000`; `SuccessExitStatus=1`; `TimeoutStartSec=90s` (монитор), `150s` (отчёт).
- Тексты Telegram: `ALERT — Shymkent Market API` / `RECOVERED — Shymkent Market API`; заголовок отчёта `Отчёт Shymkent Market · <d> <месяц>`.
- Переменные окружения `AKTAU_MONITOR_*` → `SHYMKENT_MONITOR_*` (те же суффиксы: `DELIVERY`, `STATE_DIR`, `RECEIVER_URL`, `RECEIVER_TOKEN`). HTTPS-доставка остаётся (решение исполнителя из спецификации: удаление дало бы правку многих тестов очереди без пользы).
- Пути на сервере: релиз `/var/lib/shymkent/release/monitor`, `/etc/shymkent/monitor/image.env` (`MONITOR_IMAGE=…`), `/etc/shymkent/monitor/telegram.env` (root 0600), состояние `/var/lib/shymkent/monitor/state` (0700), данные sync `/var/lib/shymkent/sync` (только чтение).
- **UID контейнеров 10002** (тот же, что у sync) — уточнение спецификации: отчёту нужно читать и состояние монитора (0600), и каталоги sync/Arbuz, права которых рассчитаны на 10002; другой UID потребовал бы менять права данных sync. Контейнер монитора данные sync не монтирует, отчёт монтирует их `ro`. Записать это в спецификацию (Task 6).
- Тесты не ходят в сеть: только заглушки `get`/`send`/`request`, как сейчас.
- В репозитории (публичном) нет адреса сервера, ssh-алиаса, имени соседнего сервиса, токенов.
- Образы и `node:24-bookworm-slim` — тот же закреплённый digest, что в `ops/sync/shymkent/Dockerfile`.

## Review Focus

1. **Публичная `/ru` отвечает редиректом (308).** Проверка `site` должна считать 2xx и 3xx успехом и не ходить по редиректу; иначе монитор будет в инциденте с первой минуты. → тест в Task 1.
2. **Здоровье по `http://`.** `127.0.0.1:18080` — без TLS; запрос по `http:` не должен падать как `transport`. → тест в Task 1.
3. **Отчёт видит неизвестные ключи.** Файл прогона Шымкента содержит `skippedUnmapped`; `parseRunFile` не должен его отбрасывать, а строка должна дописать «без карточки: ARBUZ 61». → тест в Task 2.
4. **Нет `arbuz.json` или нет каталога `arbuz/`** (чтение `stat` бросает ENOENT) — строка ❌, а не падение отчёта. → тест в Task 2.
5. **Монитор не должен молчать при `BLOCKED`.** Exit 2 (нет токена, плохой каталог состояния) обязан делать юнит `failed` (не входит в `SuccessExitStatus`). → тест в Task 4.

---

### Task 1: Проверки монитора для Шымкента

**Files:**
- Modify: `scripts/ops/verify-go-production.mjs`, `scripts/ops/monitor-go-production.mjs`, `scripts/ops/telegram-notifier.mjs`
- Test: `scripts/ops/verify-go-production.test.mjs`, `scripts/ops/monitor-go-production.test.mjs`, `scripts/ops/monitor-lifecycle.test.mjs`, `scripts/ops/telegram-notifier.test.mjs`, `scripts/ops/telegram-lifecycle.test.mjs`

**Interfaces:**
- Produces: `targets` — 6 записей `[endpoint, url, cap]` с полными URL:
  `live http://127.0.0.1:18080/health/live 65536`, `ready http://127.0.0.1:18080/health/ready 65536`,
  `categories https://shymkent.market/api/categories 1048576`, `products https://shymkent.market/api/products?limit=1 1048576`,
  `dashboard https://shymkent.market/api/dashboard 1048576`, `site https://shymkent.market/ru 65536`.
- Produces: `ENDPOINTS = ['live','ready','categories','products','dashboard','site']` в `monitor-go-production.mjs`; `healthy(v)` требует `requests === 6`, 6 записей, все `PASS`/`valid`; `statusClass` — `2xx` для всех, кроме `site` (`2xx` или `3xx`).
- Produces: `main` читает `SHYMKENT_MONITOR_DELIVERY`, `SHYMKENT_MONITOR_STATE_DIR`, `SHYMKENT_MONITOR_RECEIVER_URL`, `SHYMKENT_MONITOR_RECEIVER_TOKEN`.
- User-Agent: `ShymkentMarket-Operator-Verifier/1.0`.

- [ ] **Step 1: Обновить тесты.** В `verify-go-production.test.mjs`: `bodies` получает 6-й ответ для `site` `{ status: 308, type: '', text: '' }`; ожидаемые URL — список из Interfaces; новые тесты:
  - `site accepts 3xx without following it`: ответ `site` `{status:308}` → `outcome 'PASS'`, запись `site` `{statusClass:'3xx', schemaClass:'valid', outcome:'PASS'}`; ответ `{status:200, type:'text/html'}` → тоже PASS;
  - `site 5xx fails`: `{status:502}` → `outcome !== 'PASS'`, `reason 'http_status'`;
  - `health uses plain http`: перехват `http.get` (не `https.get`) для `http://127.0.0.1:18080/health/live`, заголовки `{ Accept:'application/json', 'User-Agent':'ShymkentMarket-Operator-Verifier/1.0' }`.
  В `monitor-*.test.mjs`, `telegram-*.test.mjs`: `AKTAU_MONITOR_` → `SHYMKENT_MONITOR_`, origin `https://api.aktau.market` → проверка списка URL из Interfaces, «полный» ответ верификатора — 6 записей (`site` со `statusClass:'3xx'`), тексты `Aktau Market Go API` → `Shymkent Market API`; новый тест `five passing records are not healthy` (старый 5-записный PASS → `DEGRADED`). Префиксы `mkdtemp` `aktau-` → `shymkent-`. Тесты рендера юнитов Актау пока не трогать (удаляются в Task 4).
- [ ] **Step 2: Запустить, убедиться в падении.** `node --test scripts/ops/verify-go-production.test.mjs scripts/ops/monitor-go-production.test.mjs scripts/ops/telegram-notifier.test.mjs` → FAIL (старый origin/тексты).
- [ ] **Step 3: Реализовать.** `request()` выбирает `http.get`/`https.get` по `new URL(url).protocol` (иные протоколы → `Stop('transport')`). В цикле верификатора для `site`: успех при `status` 200–399 без чтения тела и без проверки content-type (`schemaClass:'valid'`); для остальных — прежние правила. `targets` хранит полный URL, `origin` удалить. `healthy()` и `ENDPOINTS` — по Interfaces. Тексты в `formatEventText`. Офлайн-`usage`: `'--live performs at most six fixed sequential GETs'`. Комментарии «five» → «six».
- [ ] **Step 4: Прогнать.** `node --test scripts/ops/verify-go-production.test.mjs scripts/ops/monitor-go-production.test.mjs scripts/ops/monitor-lifecycle.test.mjs scripts/ops/telegram-notifier.test.mjs scripts/ops/telegram-lifecycle.test.mjs` (на Linux/Docker: часть тестов требует `openssl` и POSIX-прав) → PASS.
- [ ] **Step 5: Commit** `feat(monitor): Shymkent probes (local health, public API, site) and texts`.

### Task 2: Ежедневный отчёт для Шымкента

**Files:**
- Modify: `scripts/ops/sync-report.mjs`
- Test: `scripts/ops/sync-report.test.mjs`

**Interfaces:**
- Produces (константы): `RUNS_DIR='/data/runs'`, `STATE_PATH='/state/state.json'`, `ARBUZ_FILE='/data/sources/arbuz.json'`, `ARBUZ_STOP='/data/arbuz/access-stop'`, `LOCAL=5*HOUR`, `ARBUZ_FRESH=26*HOUR`, `FILE_NAME=/^daily-\d{8}T\d{6}Z\.json$/`.
- Produces: `expectedSlots(now)` → слоты `daily` в 04:00 и 10:00 UTC внутри `(now−24ч, now]`.
- Produces: `arbuzLine(now, { mtimeMs: number|null, stopped: boolean }) -> string`.
- Produces: `buildReport({ now, runs, monitorState, arbuz })`; порядок строк: заголовок, строки sync, строка Arbuz, строка монитора.
- `main(args, env, deps)` получает `deps.stat(path) -> Promise<{mtimeMs}>` (по умолчанию `fs.stat`); ENOENT/любая ошибка → «нет».

- [ ] **Step 1: Переписать тесты.** Пример дня (now = 13 дек 2026 10:30 UTC, прогоны 04:00:03 и 10:00:09, Arbuz файл 8 ч назад, монитор OK в 10:27 UTC):
  ```
  Отчёт Shymkent Market · 13 декабря
  ✅ 09:00 — опубликовано, 3/3 сети · без карточки: ARBUZ 61
  ✅ 15:00 — опубликовано, 3/3 сети · без карточки: ARBUZ 61
  ✅ Arbuz: файл обновлён в 07:00
  ✅ Монитор API: OK, проверка в 15:27
  ```
  Тесты: `skippedUnmapped` пуст или все нули → без хвоста; `skippedUnmapped` у кода 1 → без хвоста; несколько сетей → `ARBUZ 61, MAGNUM 2` в порядке ключей файла; Arbuz старше 26 ч → `⚠️ Arbuz: файл старше суток, обновлён 11 декабря в 07:00`; метка `access-stop` → `❌ Arbuz: скрап остановлен (access-stop), нужен Owner` (даже при свежем файле); нет файла → `❌ Arbuz: arbuz.json не найден`; `stat` бросает для обоих путей → отчёт строится, строка ❌; файл `weekly-*.json` игнорируется; слоты: `expectedSlots(Date.UTC(2026,11,13,10,30))` → `[04:00 13 дек, 10:00 13 дек]`, `expectedSlots(Date.UTC(2026,11,13,3,0))` → `[04:00 12 дек, 10:00 12 дек]`. Существующие тесты на коды 1/3/4, «не завершился», монитор — оставить, сменив часы и заголовок. Время месяца в «старше суток» — по Шымкенту.
- [ ] **Step 2: Запустить.** `node --test scripts/ops/sync-report.test.mjs` → FAIL.
- [ ] **Step 3: Реализовать** по Interfaces; `weekly` убрать из `parseRunFile`/`FILE_NAME`/`expectedSlots`; хвост `· без карточки: …` только у кодов 0/3/4 и только для значений > 0.
- [ ] **Step 4: Прогнать** `node --test scripts/ops/sync-report.test.mjs` → PASS.
- [ ] **Step 5: Commit** `feat(monitor): Shymkent daily report with Arbuz line and unmapped counts`.

### Task 3: Образ и compose монитора

**Files:**
- Create: `ops/monitor/shymkent/Dockerfile`, `ops/monitor/shymkent/compose.monitor.yml` (контекст сборки — корень, `COPY` только явных файлов)
- Test: `ops/monitor/shymkent/image.test.mjs`, `ops/monitor/shymkent/compose.test.mjs`

**Interfaces:**
- Образ: `node:24-bookworm-slim@<digest из sync>`, `WORKDIR /app`, копирует только `scripts/ops/{verify-go-production,monitor-go-production,monitor-state,telegram-notifier,sync-report}.mjs` в `/app/scripts/ops/`; пользователь 10002 создаётся как в sync; `USER 10002:10002`; `ENTRYPOINT ["node","--network-family-autoselection-attempt-timeout=2000"]`; без `CMD`.
- Compose `name: shymkent-monitor`, сервисы:
  - `monitor`: `image: ${MONITOR_IMAGE:?…}`, `command: ["scripts/ops/monitor-go-production.mjs","--run"]`, `network_mode: host`, `env_file: /etc/shymkent/monitor/telegram.env`, `environment: SHYMKENT_MONITOR_DELIVERY=telegram, SHYMKENT_MONITOR_STATE_DIR=/state`, том `${MONITOR_STATE_DIR:?}` → `/state` (rw).
  - `report`: тот же образ, `command: ["scripts/ops/sync-report.mjs","--run"]`, `network_mode: host`, тот же `env_file`, тома `${MONITOR_STATE_DIR}` → `/state:ro`, `${SYNC_DATA_DIR:?}` → `/data:ro`.
  - Оба: `user: "10002:10002"`, `read_only: true`, `init: true`, `tmpfs /tmp:size=16m`, `cap_drop: [ALL]`, `no-new-privileges:true`, `mem_limit: 128m`, `cpus: "0.5"`, `pids_limit: 64`, без `ports`/`restart`, логи json-file `10m`×3.

- [ ] **Step 1: Тесты** по образцу `ops/sync/shymkent/{image,compose}.test.mjs` (`skip` без Docker). `compose.test.mjs` через `docker compose config --no-env-resolution --format json`: всё из Interfaces; `monitor` не монтирует `/data`; у `report` оба тома `read_only`; без `MONITOR_IMAGE`/`MONITOR_STATE_DIR`/`SYNC_DATA_DIR` config падает. `image.test.mjs`: `id -u` = `10002`, `node -v` начинается с `v24.`, в `/app/scripts/ops` ровно 5 файлов из Interfaces, `docker run … --offline` для монитора печатает `"outcome":"OFFLINE"` и для отчёта `{"outcome":"OFFLINE"}` (сеть контейнера `none`).
- [ ] **Step 2: Запустить** `node --test ops/monitor/shymkent/compose.test.mjs ops/monitor/shymkent/image.test.mjs` → FAIL (файлов нет).
- [ ] **Step 3: Создать Dockerfile и compose** по Interfaces (шапка-комментарий как у `compose.arbuz.yml`: как запускать, что обязано быть задано, что секреты только в `env_file`).
- [ ] **Step 4: Прогнать** → PASS (на машине с Docker).
- [ ] **Step 5: Commit** `feat(monitor): Node 24 monitor image and compose project`.

### Task 4: Юниты systemd, удаление хостовой установки Актау, README

**Files:**
- Create: `ops/monitor/shymkent/shymkent-monitor.service`, `shymkent-monitor.timer`, `shymkent-report.service`, `shymkent-report.timer`, `ops/monitor/shymkent/units.test.mjs`
- Delete: `ops/monitor/systemd/` (4 юнита Актау), `scripts/ops/render-monitor-units.mjs`
- Modify: `scripts/ops/monitor-lifecycle.test.mjs`, `scripts/ops/telegram-lifecycle.test.mjs` (убрать тесты `renderUnits`/`systemd-analyze` юнитов Актау), `ops/monitor/README.md` (переписать под Шымкент), `scripts/ci/run-checks.mjs` (группа `ops`: добавить `ops/monitor/shymkent/units.test.mjs`, `compose.test.mjs`, `image.test.mjs`)

**Interfaces:**
- `shymkent-monitor.service`: `Type=oneshot`, `WorkingDirectory=/var/lib/shymkent/release/monitor`, `EnvironmentFile=/etc/shymkent/monitor/image.env`, `Environment=MONITOR_STATE_DIR=/var/lib/shymkent/monitor/state`, `Environment=SYNC_DATA_DIR=/var/lib/shymkent/sync`, `Requires=docker.service`, `After=network-online.target docker.service`, `ExecStartPre=-/usr/bin/docker rm -f shymkent-monitor-run`, `ExecStart=/usr/bin/docker compose -f compose.monitor.yml run --rm --name shymkent-monitor-run monitor`, `ExecStopPost=-/usr/bin/docker rm -f shymkent-monitor-run`, `TimeoutStartSec=90s`, `SuccessExitStatus=1`, без `[Install]`.
- `shymkent-report.service`: то же с `shymkent-report-run`, сервис `report`, `TimeoutStartSec=150s`, без `SuccessExitStatus`.
- Таймеры — по Global Constraints, `WantedBy=timers.target`.

- [ ] **Step 1: Тест `units.test.mjs`** с парсером из `ops/sync/shymkent/schedule.test.mjs`: все ключи из Interfaces ровно один раз; `SuccessExitStatus` монитора равен `1` (не содержит `2`); у отчёта его нет; ни один файл не содержит `EnvironmentFile=` с `telegram.env` (секреты читает только compose); таймеры: монитор `OnUnitInactiveSec=5min`, `Persistent=false`, без `OnCalendar`; отчёт `OnCalendar=*-*-* 10:30:00 UTC`, `Persistent=true`; на Linux с `systemd-analyze` — `verify` всех четырёх (как в `schedule.test.mjs`), иначе skip.
- [ ] **Step 2: Запустить** → FAIL.
- [ ] **Step 3: Создать юниты, удалить файлы Актау и их тесты, обновить `run-checks.mjs`.** `ops/monitor/README.md`: статус «не установлен до выката Owner», что проверяет монитор (таблица из спецификации), политика очереди (сократить текст Актау, убрав HTTPS-приёмник и Part21/22 историю, ссылкой на историю Git), отчёт, файлы на сервере, порядок выката (спецификация, раздел «Порядок выката», с командами: синтетический ALERT через `docker compose run --rm --entrypoint node monitor --input-type=module -e …` по образцу Part22, ручной запуск, `enable --now`), откат. Исключение про общего бота — одной строкой со ссылкой на спецификацию.
- [ ] **Step 4: Прогнать** `node scripts/ci/run-checks.mjs ops` (Node 24, Linux или контейнер) → PASS.
- [ ] **Step 5: Commit** `feat(monitor): systemd units for the Shymkent monitor and report`.

### Task 5: `shymkent-status`

**Files:**
- Create: `ops/status/shymkent_status.py`, `ops/status/shymkent_status_test.py`
- Delete: `ops/status/adilbaga_status.py`, `ops/status/adilbaga_status_test.py`
- Modify: `ops/status/README.md`

**Interfaces:**
- Константы: `API='http://127.0.0.1:18080'`, контейнеры `('shymkent-app-api-1','shymkent-app-frontend-1','shymkent-postgres')`, `IMAGE_ENVS={'sync':'/etc/shymkent/sync/image.env','arbuz':'/etc/shymkent/sync/arbuz-image.env','monitor':'/etc/shymkent/monitor/image.env'}`, `TIMERS=('shymkent-sync','shymkent-arbuz','shymkent-monitor','shymkent-report')`, `RUNS_DIR='/var/lib/shymkent/sync/runs'`, `ARBUZ_FILE='/var/lib/shymkent/sync/sources/arbuz.json'`, `ARBUZ_STOP='/var/lib/shymkent/sync/arbuz/access-stop'`, `MONITOR_STATE='/var/lib/shymkent/monitor/state/state.json'`, `SNAPSHOT_MAX_AGE=19*3600` и `DAILY_MAX_AGE=19*3600` (самый длинный промежуток 10:00 → 04:00 — 18 ч), `ARBUZ_MAX_AGE=26*3600`, `MONITOR_MAX_AGE=15*60`, `DISK_WARN_PCT=85`.
- Секции: API (контейнеры running/healthy, рестарты, `/health/live`, `/health/ready`, `snapshotAt`), Images (тег из каждого `image.env` есть в `docker images`), Timers (4 таймера), Sync (4 последних прогона, правила кодов 0/1/3/4, «завис» > 25 мин), Arbuz (возраст файла, метка), Monitor (фаза, очередь, свежесть), Host (как у Актау). Ничего Git/Go/cloudflared/`release.env` из версии Актау.
- Выход: строки `! …` — предупреждения, последняя `RESULT=OK` (exit 0) или `RESULT=WARN n=<count>` (exit 1), exit 2 — использование. Не читает `telegram.env`, `sync.env`, `/etc/shymkent/secrets`.

- [ ] **Step 1: Тесты** по образцу `adilbaga_status_test.py` (`FakeHost` — здоровый сервер, каждый тест ломает одно): здоровый → `RESULT=OK`; по одному предупреждению на: контейнер unhealthy, `/health/ready` 503, snapshot старше 19 ч, тег из `image.env` не загружен, таймер не active, последний прогон код 3, нет прогона 19 ч, `access-stop` есть, `arbuz.json` старше 26 ч, монитор не запускался 15 мин, очередь монитора не пуста, диск 90 %; секция, бросившая исключение, даёт предупреждение, остальные выполняются; тест, что код никогда не открывает пути с `telegram.env`/`sync.env`/`secrets` (перехват `read`).
- [ ] **Step 2: Запустить** `python3 -B -m unittest discover -s ops/status -p '*_test.py'` → FAIL.
- [ ] **Step 3: Реализовать**, переиспользуя каркас `adilbaga_status.py` (Host/Report/секции), затем удалить файлы Актау. README: назначение, секции, установка (`scp`, проверка sha256, `install -o root -g root -m 0755 … /usr/local/sbin/shymkent-status`), запуск `sudo python3 -I -B /usr/local/sbin/shymkent-status`; без ssh-алиаса.
- [ ] **Step 4: Прогнать** ту же команду → PASS; `node scripts/ci/run-checks.mjs security` → PASS (группа уже вызывает `discover -s ops/status`).
- [ ] **Step 5: Commit** `feat(ops): shymkent-status read-only server check`.

### Task 6: Отчёт задачи, уточнение спецификации, локальный CI

**Files:**
- Create: `docs/production/reports/SHYMKENT_SERVER_MONITORING_REPORT.md`
- Modify: `docs/superpowers/specs/2026-12-13-server-monitoring-design.md` (UID 10002 и причина), `ops/sync/shymkent/README.md` (раздел 8: строка «уведомлений нет» → ссылка на `ops/monitor/README.md`)

- [ ] **Step 1:** Отчёт: базовый SHA, изменённые/удалённые файлы, решения (UID 10002, HTTPS-доставка оставлена, удалены юниты/рендерер/статус Актау), исключение Owner про общего бота (дата 2026-12-13, последствия), проверки с командами и PASS/FAIL/SKIP/NOT_RUN, что не делалось на сервере, порядок выката.
- [ ] **Step 2:** `node C:/Development/AdilBaga-local-ci/run-local.mjs` (в фоне, группы `ops,security,contracts`) → все PASS; Linux-тесты (`systemd-analyze`, права) — в контейнере, как для PR #36.
- [ ] **Step 3: Commit** `docs: report on Shymkent server monitoring`.
