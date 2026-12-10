# Автоматический серверный скрап Arbuz — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Сервер раз в сутки сам собирает `sources/arbuz.json`, а sync пропускает (и считает) товары Arbuz без утверждённой карточки вместо падения.

**Architecture:** Отдельный образ и compose-проект с Chromium (`shymkent-arbuz`), запускаемый своим systemd-таймером в 02:00 UTC; результат атомарно ложится в общий том `sources/`. Образ sync остаётся без браузера. В `buildSyncBundle` Arbuz-товар без approved-карточки пропускается, а доля пропущенных ограничена 20%.

**Tech Stack:** TypeScript (vitest, tsx), bash, Node 24 `node:test`, Docker/compose, systemd, Playwright Chromium (уже в `pipeline`).

**Spec:** `docs/superpowers/specs/2026-12-10-arbuz-server-automation-design.md`

## Global Constraints

- Репозиторий публичный: ни адресов, ни имён хостов, ни секретов, ни путей рабочей станции Owner. У скрапа Arbuz нет `env_file`.
- Скрап: потолок 150 запросов / 30 страниц на категорию / 20 минут, один запуск в сутки, одна попытка плюс не более двух повторов.
- Остановка на challenge и на 401/403/429 без обходов; повтор при таком отказе запрещён (код выхода 3).
- Падение числа товаров более чем на 10% к принятой базе отклоняет файл (уже реализовано в `baseline.ts`, не ослаблять).
- Порог пропуска в sync: более 20% товаров файла Arbuz без approved-карточки → ошибка, публикации нет.
- Образ скрапа и compose: UID `10002:10002`, `read_only`, `cap_drop: ALL`, `no-new-privileges`, `mem_limit` 1536m, `cpus` 1.0, `pids_limit` 256, `shm_size` 512m, tmpfs `/tmp` 256m.
- Таймер `OnCalendar=*-*-* 02:00:00 UTC`, `Persistent=false`; `TimeoutStartSec=15min`; `RestartSec=20min`; худший случай (три попытки) заканчивается раньше 04:00 UTC (старт sync).
- Образы собираются на рабочей станции, на VPS не собираются. Живой скрап, SSH, установка юнитов, включение таймера, push и PR выполняются только по отдельному «да» Owner; ассистент их не делает.
- Тесты не обращаются к `arbuz.kz` и не запускают живой скрап.
- Тесты `ops/sync/shymkent/*.test.mjs` и shell-скрипты Linux-only: запускать в Linux/WSL (`skip` вне Linux там, где нужен `stat -c`/`flock`).

## Review Focus

1. Файл Arbuz, где все товары без карточки (словарь не от той сети): sync падает, пустой Arbuz не публикуется (Task 1).
2. Пустой `products` у Arbuz: деление на ноль не должно давать `NaN` и ложного падения (Task 1).
3. Карточка в статусе pending (уверенность 0,80–0,94) приравнена к отсутствию утверждённой и пропускается, а не публикуется как pending (Task 1).
4. Любой сбой скрапа оставляет прежний `sources/arbuz.json` байт-в-байт, без остатков `.tmp` рядом (Task 4).
5. Два одновременных запуска скрапа или запуск при работающем sync не должны идти параллельно (Task 4 flock, Task 7 проверка контейнера).

---

### Task 1: Пропуск Arbuz-товаров без карточки в sync

**Files:**
- Modify: `pipeline/src/sync/sync.ts:24-55`
- Modify: `pipeline/src/cli/sync.ts`
- Test: `pipeline/test/sync.test.ts` (заменить тест «ARBUZ … no approved dictionary mapping» на строках около 96–100)

**Interfaces:**
- Produces: `export const ARBUZ_SKIP_LIMIT = 0.2`; `buildSyncBundle(...)` возвращает `{ bundle, unmapped, skippedUnmapped }`, где `skippedUnmapped: Partial<Record<StoreCode, number>>` (только `ARBUZ` в этом задании). Файл `$SYNC_OUT_DIR/skipped-unmapped.json` — `{"ARBUZ": <число>}` (всегда пишется, `{"ARBUZ":0}` при нуле). Task 2 читает этот файл.

- [ ] **Step 1: Написать падающие тесты** в `pipeline/test/sync.test.ts` (использовать существующие фикстуры `a`, `meta`, `dict`, `day0`, как в соседних ARBUZ-тестах):
  - `skips ARBUZ products without an approved card and counts them`: файл ARBUZ из 10 товаров, у 1 нет карточки → `bundle.rawProducts` содержит только 9 id, `skippedUnmapped.ARBUZ === 1`, этот товар есть в `unmapped` с `storeCode: 'ARBUZ'`, функция не бросает.
  - `treats a pending card as unmapped for ARBUZ`: товар с карточкой `review: 'pending'` → пропущен, посчитан, в бандл не попал.
  - `fails when more than 20% of ARBUZ products are skipped`: 10 товаров, 3 без карточки → `toThrow(/ARBUZ.*3 of 10.*20%/)`; при 2 без карточки (ровно 20%) не бросает.
  - `does not divide by zero for an empty ARBUZ file`: `products: []` → не бросает, `skippedUnmapped.ARBUZ === 0`.
  - `other stores keep their previous behavior`: существующие тесты на `unmapped` для MAGNUM/GRAMAD/FMART проходят без правок.
  - Заменить старый тест `.toThrow(/ARBUZ.*no approved dictionary mapping/)`: один товар из одного без карточки теперь превышает порог, ожидаемое сообщение `/ARBUZ.*1 of 1.*20%/`.

- [ ] **Step 2: Запустить и убедиться, что падают**

Run: `cd pipeline && pnpm exec vitest run test/sync.test.ts`
Expected: новые тесты FAIL (нет `skippedUnmapped`, старое поведение — `throw`).

- [ ] **Step 3: Реализовать в `sync.ts`.** Вместо `throw` в ветке `file.storeCode === 'ARBUZ' && (!key || !card || card.review !== 'approved')`: добавить товар в `unmapped` (с `guessedCategory: resolved`, без учёта `scope`), увеличить счётчик, `continue` (кластер не создавать). После обхода файла ARBUZ: если `products.length > 0` и `skipped / products.length > ARBUZ_SKIP_LIMIT`, бросить `Error(\`ARBUZ: skipped ${n} of ${m} products without approved dictionary mapping (limit 20%)\`)`.

- [ ] **Step 4: В `cli/sync.ts`** записать `skipped-unmapped.json` в `syncOutDir()` и вывести строку `[sync] arbuz skipped unmapped: N` (всегда, и при 0, только если в `required` есть `ARBUZ`).

- [ ] **Step 5: Запустить тесты и typecheck**

Run: `cd pipeline && pnpm exec vitest run test/sync.test.ts test/daily-sync-stores.test.ts && pnpm typecheck`
Expected: PASS.

- [ ] **Step 6: Commit** (`git add pipeline/src/sync pipeline/src/cli/sync.ts pipeline/test/sync.test.ts`; сообщение `feat(sync): skip and count Arbuz products without approved card`).

### Task 2: Счётчик пропусков в файле прогона

**Files:**
- Modify: `pipeline/scripts/daily-sync.sh` (функция `run_status_write`, шаг после `pnpm sync`)
- Test: `scripts/ops/daily-sync.test.mjs`

**Interfaces:**
- Consumes: `$SYNC_OUT_DIR/skipped-unmapped.json` из Task 1 (может отсутствовать).
- Produces: в `daily-<UTC>.json` новый необязательный ключ `"skippedUnmapped":{...}` (объект из файла или `{}`); `version` остаётся 1, `scripts/ops/sync-report.mjs` ключ игнорирует.

- [ ] **Step 1: Тест.** В `scripts/ops/daily-sync.test.mjs` добавить кейс: фальшивый `pnpm` для шага `sync` создаёт `$SYNC_OUT_DIR/skipped-unmapped.json` с `{"ARBUZ":4}`; после успешного прогона файл прогона содержит `skippedUnmapped.ARBUZ === 4`. Второй кейс: файла нет → `skippedUnmapped` равен `{}` и прежние кейсы проходят без изменений.

- [ ] **Step 2: Запустить, убедиться что новый кейс падает**

Run: `node --test scripts/ops/daily-sync.test.mjs`
Expected: новый кейс FAIL.

- [ ] **Step 3: Реализовать.** В `run_status_write` читать `$SYNC_OUT/skipped-unmapped.json`; вставлять содержимое только если оно соответствует `^\{("[A-Z_]+":[0-9]+(,"[A-Z_]+":[0-9]+)*)?\}$` после удаления пробелов, иначе `{}` (содержимое попадает в JSON без экранирования, поэтому проверка обязательна). Ключ добавляется в `printf` строки JSON.

- [ ] **Step 4: Запустить** `node --test scripts/ops/daily-sync.test.mjs scripts/ops/sync-report.test.mjs` — Expected: PASS.

- [ ] **Step 5: Commit** (`feat(sync): record skipped unmapped counts in the run file`).

### Task 3: Код выхода 3 для отказа источника

**Files:**
- Modify: `pipeline/src/scrape/stores/arbuz/manual.ts` (новый экспорт), `pipeline/src/cli/arbuz-manual.ts`
- Test: `pipeline/test/arbuz-module.test.ts` (или новый `pipeline/test/arbuz-exit-code.test.ts`)

**Interfaces:**
- Produces: `export function arbuzManualExitCode(error: unknown): 1 | 3` в `manual.ts`. Возвращает 3 для `isArbuzAccessFailure(error)` и для ошибок «checkpoint has an unresolved source access refusal» и «source Retry-After is still active»; иначе 1. `arbuz-manual.ts` выставляет `process.exitCode = arbuzManualExitCode(failure)` вместо константы 1 в ветке сбоя сбора; код 2 для ошибок конфигурации не меняется.

- [ ] **Step 1: Тесты.** `arbuzManualExitCode(new ArbuzAccessError('challenge'))`, `('authorization', 403)`, `('rate-limit', 429)` → 3; `new Error('Arbuz: checkpoint has an unresolved source access refusal; resume stopped before network')` → 3; `new Error('Arbuz: source Retry-After is still active')` → 3; `new Error('Arbuz transport failed')`, `new Error('Arbuz: wall time exhausted')` → 1.

- [ ] **Step 2: Запустить**: `cd pipeline && pnpm exec vitest run test/arbuz-exit-code.test.ts` — Expected: FAIL (функции нет).

- [ ] **Step 3: Реализовать** функцию и подключить в CLI.

- [ ] **Step 4: Запустить** `pnpm exec vitest run test/arbuz-module.test.ts test/arbuz-exit-code.test.ts test/arbuz-guest.test.ts test/arbuz-transport.test.ts && pnpm typecheck` — Expected: PASS.

- [ ] **Step 5: Commit** (`feat(arbuz): exit code 3 for source access refusals`).

### Task 4: Серверный запуск скрапа

**Files:**
- Create: `pipeline/scripts/arbuz-server-run.sh`
- Test: `ops/sync/shymkent/arbuz-run.test.mjs`

**Interfaces:**
- Consumes: код выхода 3 из Task 3 (передавать наружу без изменений).
- Produces: скрипт без аргументов, окружение: `ARBUZ_DATA_DIR` (по умолчанию `/data`), `ARBUZ_RUN_HEAD` (40 hex, обязательно). Раскладка: `$ARBUZ_DATA_DIR/arbuz/baselines` и `$ARBUZ_DATA_DIR/arbuz/runs/arbuz-szpt-run-<UTC>-XXXXXXXX` (оба `0700`), результат `$ARBUZ_DATA_DIR/sources/arbuz.json` (`0640`). Коды: 0 успех, 1 повторяемый сбой, 2 конфигурация, 3 отказ источника.

- [ ] **Step 1: Тесты** (`node:test`, Linux; вместо `node` подставляется заглушка в `PATH`, как в `scripts/ops/daily-sync.test.mjs`; временный `ARBUZ_DATA_DIR` создаётся `mkdtemp`, `sources/` с прежним `arbuz.json` заранее):
  - `success installs the candidate atomically`: заглушка пишет кандидат в `$SOURCES_DIR/arbuz.szpt.candidate.json` и выходит 0 → `sources/arbuz.json` равен кандидату, права `0640`, рядом нет `*.tmp`.
  - `failure keeps the previous file byte for byte`: заглушка выходит 1, 2 и 3 → код скрипта совпадает (1, 2, 3), `sources/arbuz.json` не изменился, `.tmp` нет.
  - `refuses a second concurrent run`: пока удерживается `flock` на каталоге baseline (отдельный процесс), запуск выходит с 2 и не вызывает заглушку.
  - `rejects bad config`: нет `ARBUZ_RUN_HEAD` или он не 40 hex, `CI` задан, `ARBUZ_DATA_DIR` не абсолютный → код 2, `node` не вызывался.
  - `keeps only the 7 newest run directories`: 9 заранее созданных каталогов → после успешного запуска их 7 включая новый.
  - `a failed run keeps its directory`: после кода 1 каталог прогона остаётся (для `--resume`).

- [ ] **Step 2: Запустить**: `node --test ops/sync/shymkent/arbuz-run.test.mjs` — Expected: FAIL (скрипта нет).

- [ ] **Step 3: Реализовать скрипт** по образцу `pipeline/scripts/arbuz-manual-run.sh`: те же проверки бюджетов (150/30/20 фиксированы константами), `umask 077`, `flock` на baseline-каталоге и каталоге прогона, `env -i` с `SOURCES_DIR`, `ARBUZ_RUN_HEAD`, `ARBUZ_SZPT_BASELINE_DIR`, `ARBUZ_SZPT_BASELINE_FD`, вызов `node --import tsx src/cli/arbuz-manual.ts --manual-szpt 150 30 20`. Отличия: нет проверки `git`; при коде 0 кандидат копируется во временный файл в `$ARBUZ_DATA_DIR/sources/` и `mv -T` на `arbuz.json` (права `0640`), после чего прореживаются каталоги прогонов; при любом ненулевом коде выход тем же кодом без правок `sources/`.

- [ ] **Step 4: Запустить** тот же тест — Expected: PASS.

- [ ] **Step 5: Commit** (`feat(ops): server-side Arbuz scrape runner`).

### Task 5: Образ скрапа

**Files:**
- Create: `ops/sync/shymkent/Dockerfile.arbuz`
- Test: `ops/sync/shymkent/image-arbuz.test.mjs` (по образцу `image.test.mjs`: одноразовый тег со случайным именем, `skip`, если нет Docker)

**Interfaces:**
- Produces: образ, `ENTRYPOINT ["bash", "/app/pipeline/scripts/arbuz-server-run.sh"]`, build-arg `ARBUZ_RUN_HEAD` (40 hex, обязателен) → `ENV ARBUZ_RUN_HEAD`; `ENV ARBUZ_DATA_DIR=/data PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers`; `USER 10002:10002`; `VOLUME ["/data"]`.

- [ ] **Step 1: Тест образа:** `id -u` = 10002; `node -v` начинается с `v24.`; `pnpm -v` = `10.32.1`; Chromium запускается от 10002 (`node -e` с `chromium.launch()` и закрытием, без сети); нет `/usr/local/bin/ingest`, нет `/app/data/mapping`, нет `/etc/shymkent`; `Config.Env` содержит `ARBUZ_DATA_DIR=/data` и `PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers`, `Config.User` = `10002:10002`; сборка без build-arg завершается ошибкой.

- [ ] **Step 2: Запустить**: `node --test ops/sync/shymkent/image-arbuz.test.mjs` — Expected: FAIL (Dockerfile нет).

- [ ] **Step 3: Реализовать Dockerfile** на том же пинованном `node:24-bookworm-slim` (digest как в `Dockerfile`), pnpm 10.32.1, `pnpm install --frozen-lockfile` по lockfile, `playwright install --with-deps chromium` от root в `PLAYWRIGHT_BROWSERS_PATH`, затем `USER 10002:10002`. Копируются только `pipeline/` (без `data/mapping` и без Go-стадии). Проверить, что корневой `.dockerignore` не исключает нужное.

- [ ] **Step 4: Запустить** тест — Expected: PASS; записать размер образа в отчёт (Task 8).

- [ ] **Step 5: Commit** (`feat(ops): Arbuz scraper image`).

### Task 6: Compose-проект скрапа

**Files:**
- Create: `ops/sync/shymkent/compose.arbuz.yml`
- Test: `ops/sync/shymkent/compose-arbuz.test.mjs` (по образцу `compose.test.mjs`, `--no-env-resolution`, skip без Docker)

**Interfaces:**
- Produces: проект `shymkent-arbuz`, сервис `arbuz`; обязательные переменные `ARBUZ_IMAGE`, `SYNC_DATA_DIR` (тот же каталог данных, что у sync, монтируется в `/data`).

- [ ] **Step 1: Тест рендера:** имя проекта; `user` `10002:10002`; `read_only`; `cap_drop` `['ALL']`; `no-new-privileges:true`; `mem_limit` 1536 МиБ; `cpus` 1; `pids_limit` 256; `shm_size` 512 МиБ; tmpfs `/tmp` 256 МБ; единственный том — данные в `/data`; нет `env_file`; нет `ports`; нет `restart`; сети `production` нет (только сеть по умолчанию); без `ARBUZ_IMAGE` или `SYNC_DATA_DIR` рендер падает.

- [ ] **Step 2: Запустить** `node --test ops/sync/shymkent/compose-arbuz.test.mjs` — Expected: FAIL.

- [ ] **Step 3: Реализовать** `compose.arbuz.yml` с ротацией логов как в `compose.sync.yml`.

- [ ] **Step 4: Запустить** тест — Expected: PASS.

- [ ] **Step 5: Commit** (`feat(ops): compose project for the Arbuz scraper`).

### Task 7: Юниты systemd

**Files:**
- Create: `ops/sync/shymkent/shymkent-arbuz.service`, `ops/sync/shymkent/shymkent-arbuz.timer`
- Test: `ops/sync/shymkent/schedule-arbuz.test.mjs` (парсер юнитов скопировать из `schedule.test.mjs`, не вводить общий модуль)

**Interfaces:**
- Consumes: compose из Task 6 (`docker compose -f compose.arbuz.yml run --rm --name shymkent-arbuz-run arbuz`), образ в `/etc/shymkent/sync/arbuz-image.env` как `ARBUZ_IMAGE=...`.

- [ ] **Step 1: Тест:** сервис `Type=oneshot`; `WorkingDirectory=/var/lib/shymkent/release/sync`; `EnvironmentFile=/etc/shymkent/sync/arbuz-image.env`; `Environment=SYNC_DATA_DIR=/var/lib/shymkent/sync`; `ExecStart` с фиксированным именем `shymkent-arbuz-run`; `ExecStartPre` с `-docker rm -f shymkent-arbuz-run` и отдельная проверка, что контейнер `shymkent-sync-run` не запущен (проверка без `-` в начале: её отказ останавливает юнит); `TimeoutStartSec=15min`; `Restart=on-failure`, `RestartSec=20min`, `RestartPreventExitStatus=3`, `StartLimitBurst=3` при `StartLimitIntervalSec` не меньше 3 ч; нет `SuccessExitStatus`; нет `Install`; `Requires=docker.service`. Таймер: единственный `OnCalendar=*-*-* 02:00:00 UTC`, `Persistent=false`, `Unit=shymkent-arbuz.service`. Арифметика: `02:00 + 3×15min + 2×20min` строго раньше `04:00` (посчитать в тесте из значений юнита, не константой).

- [ ] **Step 2: Запустить** `node --test ops/sync/shymkent/schedule-arbuz.test.mjs` — Expected: FAIL.

- [ ] **Step 3: Реализовать юниты.** Если `systemd-analyze` есть, тест дополнительно вызывает `systemd-analyze verify` (по образцу `schedule.test.mjs`, иначе skip).

- [ ] **Step 4: Запустить** тест — Expected: PASS.

- [ ] **Step 5: Commit** (`feat(ops): systemd units for the Arbuz scrape`).

### Task 8: Документация, отчёт и проверка

**Files:**
- Modify: `ops/sync/shymkent/README.md` (таблица «Состав», раздел «Важно: обязательны все четыре сети», раздел 5, раздел 8 «Условие каждого запуска», новый раздел установки скрапа, откат), `ops/sync/shymkent/sync.env.example` (комментарий про Arbuz)
- Create: `docs/production/reports/SHYMKENT_ARBUZ_SERVER_AUTOMATION_REPORT.md`

- [ ] **Step 1: README.** Описать: серверный скрап вместо ручного (ручной путь остаётся запасным), порядок установки (каталог `/var/lib/shymkent/sync/arbuz` владелец 10002, режим 700; файл `arbuz-image.env`; доставка образа скрапа и `compose.arbuz.yml`, юнитов в архиве ops), первый ручной запуск `systemctl start shymkent-arbuz.service` по «да» Owner, затем dry-run sync, затем `systemctl enable --now shymkent-arbuz.timer`, откат `disable --now`. Описать пропуск и порог 20%, коды 0/1/2/3, что код 3 требует человека. Убрать фразы «её порядок, учётные данные и параметры в репозиторий не вносятся» и «ассистент этот шаг не выполняет» там, где они теперь неверны, оставив: живой запуск делает только Owner.

- [ ] **Step 2: Прогнать проверки (всё, что есть)**

Run: `cd pipeline && pnpm exec vitest run && pnpm typecheck`; `node --test scripts/ops/daily-sync.test.mjs scripts/ops/sync-report.test.mjs`; `node --test ops/sync/shymkent/arbuz-run.test.mjs ops/sync/shymkent/compose-arbuz.test.mjs ops/sync/shymkent/schedule-arbuz.test.mjs ops/sync/shymkent/image-arbuz.test.mjs`; `node --test ops/sync/shymkent/schedule.test.mjs ops/sync/shymkent/compose.test.mjs` (прежние не сломаны); `node scripts/ci/run-checks.mjs pipeline` и `node scripts/ci/run-checks.mjs ops`.
Expected: PASS; в отчёте отдельно перечислить `PASS`/`FAIL`/`SKIP`/`NOT_RUN` (Docker-тесты без Docker = SKIP, не PASS).

- [ ] **Step 3: Подключить новые `node:test` файлы к CI**, если прежние `ops/sync/shymkent/*.test.mjs` там запускаются (`grep -rn "ops/sync/shymkent" scripts/ci .github/workflows`); если не запускаются нигде, отметить в отчёте и не расширять охват.

- [ ] **Step 4: Отчёт** по `AGENTS.md`: базовый и итоговый SHA, изменённые файлы, решения (в т.ч. время 02:00 вместо 03:00 из первой версии дизайна), результаты проверок, размер образа, риски (IP дата-центра, правило README/robots.txt), что **не** сделано: живой запуск, установка на сервере, включение таймера.

- [ ] **Step 5: Локальный CI** по памяти проекта (`AdilBaga-local-ci/run-local.mjs`, группы pipeline, ops, security, в фоне), результат в отчёт. Commit: `docs: report on Arbuz server automation`.

- [ ] **Step 6: Остановиться.** Push, PR, образы, SSH и раскатка — отдельные «да» Owner.

---

## Самопроверка плана

- Покрытие спеки: пропуск+порог (Task 1), отчёт (Task 1–2), коды выхода и запрет повтора (Task 3, 7), серверный запуск, атомарная установка, baseline, хранение 7 прогонов (Task 4), образ (Task 5), compose с лимитами (Task 6), таймер/повторы/проверка sync (Task 7), README и раскатка (Task 8). Живой скрап в тестах отсутствует.
- Имена согласованы: `skippedUnmapped`, `skipped-unmapped.json`, `arbuzManualExitCode`, `ARBUZ_DATA_DIR`, `ARBUZ_IMAGE`, `shymkent-arbuz-run`.
- Отклонение от спеки: время таймера 02:00 вместо 03:00 (исправлено в спеке), иначе повторы через час заходили бы на окно sync.
