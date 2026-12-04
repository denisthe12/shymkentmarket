# VPS-sync Шымкента, этап 2 — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Образ sync (парсеры + `pnpm sync` + Go `ingest`/`prune`), compose и runbook для **ручного** запуска регулярного обновления цен на VPS в контуре Шымкента, проверенные на одноразовой БД.

**Architecture:** Двухстадийный образ из корня репозитория: Go-стадия собирает `ingest` и `prune`, рантайм Node 24 запускает `pipeline/scripts/daily-sync.sh`. Скрипт получает необязательные `INGEST_BIN`/`PRUNE_BIN` вместо `go run` (поведение по умолчанию не меняется). Compose-проект `shymkent-sync` подключается к внешней сети `shymkent-production`. Запуск разовый (`docker compose run --rm`), без расписания и без перезапуска.

**Tech Stack:** bash, Docker/Compose, Node 24 + pnpm 10.32.1 (lockfile), Go 1.27.4, `node --test`, PostgreSQL 17.

**Spec:** `docs/superpowers/specs/2026-12-03-vps-database-design.md` (раздел «Этап 2. Образ sync и первая публикация»).

## Решения, меняющие текст спеки (утверждены Owner 2026-12-04)

- Первая публикация уже сделана вручную разработчиком (4 сети, 1 снимок), поэтому этап 2 = образ + ручной запуск + проверка, без «первой публикации».
- Расписание не входит (этап 3).
- `ingest -apply` в production падает без `REVALIDATE_FRONTEND_URL`/`REVALIDATE_HMAC_SECRET` (а не пропускает шаг, как предполагала спека). Выбрано явное отключение: `REVALIDATE_DISABLED=1` (правка `backend-go/cmd/ingest`, зона Backend 1: пути и причина переданы Owner для согласования с разработчиком).
- Playwright-браузеры в образ **не** ставятся (нужны только ручному входу Arbuz `arbuz-manual.ts`); ручная загрузка Arbuz остаётся отдельной задачей. Публикация `ARBUZ` возможна только на готовом `arbuz.json` через `SYNC_STORES=...,ARBUZ`.

## Global Constraints

- Сеть Compose: внешняя `shymkent-production` (принадлежит DB-проекту `shymkent-db`); проект sync называется `shymkent-sync`; DB-проект и его контейнер не затрагиваются.
- Образ: непривилегированный пользователь `10002:10002`, `read_only: true`, `tmpfs: /tmp`, `cap_drop: [ALL]`, `no-new-privileges`; лимиты `mem_limit: 1g`, `cpus: "1.0"`; **нет `ports`, нет `restart`**.
- Без `GEMINI_API_KEY*` и любых секретов в образе и в репозитории; env-файл `0600` вне репозитория (`/etc/shymkent/sync/sync.env`), в репозитории только `sync.env.example` с пустыми значениями.
- Env продакшена: `APP_ENV=production`, `INGEST_PRODUCTION_APPLY_CONFIRM=1`, `INGEST_MAX_STORE_DROP_PERCENT=10`, `SYNC_STORES=MAGNUM,GRAMAD,FMART`, `RETENTION_PRODUCTION_APPLY_CONFIRM=1`; `INGEST_DATABASE_URL` — логин `shymkent_ingest`, `RETENTION_DATABASE_URL` — `shymkent_retention`.
- Данные запуска только в одном томе `/data` (`SOURCES_DIR=/data/sources`, `SYNC_OUT_DIR=/data/sync`, `RUN_STATUS_DIR=/data/runs`); словарь `data/mapping` запекается в образ.
- Тесты — только синтетические фикстуры и одноразовые контейнеры; живой скрап, запись в боевую БД и любые действия на VPS — только по отдельному «да» Owner на каждый запуск.
- Репозиторий публичный: ни адресов, ни имён хостов и чужих проектов, ни реальных путей сервера, кроме общих примеров (`/var/lib/shymkent`, `/etc/shymkent`).
- Коммит и push — только после явного «да» Owner. `scripts/ci/run-checks.mjs` и workflows не менять.

## Review Focus

1. `ingest -apply` в production без revalidation-конфига по-прежнему падает; с `REVALIDATE_DISABLED=1` проходит; `REVALIDATE_DISABLED=true`/`0`/пусто не отключают; dry-run (без `-apply`) от флага не зависит (Task 2).
2. `daily-sync.sh` без `INGEST_BIN`/`PRUNE_BIN` выполняет ровно прежние `go run` (существующий тест остаётся зелёным); с `INGEST_BIN` не требует каталога `backend-go` (Task 1).
3. В образе нет `.env`, ключей, `.git`, тестовых дампов (`.dockerignore` + проверка содержимого) и нет браузеров Playwright (Task 3).
4. Контейнер не может писать вне `/data` и `/tmp` (read-only корень) и запускается не от root (Task 3, Task 5).
5. Падение drop-guard (товаров стало меньше порога) не публикует снимок и возвращает ненулевой код; это проверяется на одноразовой БД (Task 5).

---

### Task 1: `INGEST_BIN` / `PRUNE_BIN` в `daily-sync.sh`

**Files:**
- Modify: `pipeline/scripts/daily-sync.sh`
- Modify: `scripts/ops/daily-sync.test.mjs`

**Interfaces:**
- Produces: необязательные env `INGEST_BIN`, `PRUNE_BIN` (абсолютные пути к исполняемым файлам). Если заданы, `ingest -bundle … [-apply]` и `prune -keep N -apply` вызываются этими бинарниками с теми же аргументами; `cd backend-go` и `export GOTOOLCHAIN=local` нужны только ветке `go run`. Остальное поведение (коды выхода 0/1/3/4, файлы прогонов) не меняется.

- [ ] **Step 1: Write the failing tests** в `daily-sync.test.mjs`: новый `test('INGEST_BIN and PRUNE_BIN replace go run with identical arguments and exit semantics')`. Подмены `pnpm` как в существующем тесте; `INGEST_BIN`/`PRUNE_BIN` — скрипты, пишущие свой `$*` в лог; `go` в PATH заменён скриптом, который падает при вызове. Проверки: `ingest -bundle <bundle>` и `ingest -bundle <bundle> -apply` вызваны в этом порядке, `prune -keep 14 -apply` при заданном `RETENTION_DATABASE_URL`, `go` не вызывался, код 0; `INGEST_BIN` с кодом 17 на `-apply` даёт код 1; работает при отсутствии каталога `backend-go` (скрипт копируется во временное дерево `pipeline/scripts/` без `backend-go`).
- [ ] **Step 2: Run** `node --test scripts/ops/daily-sync.test.mjs` — ожидаем FAIL нового теста, старый PASS.
- [ ] **Step 3: Implement** в `daily-sync.sh`: заменить прямые вызовы на массивы `ingest_cmd`/`prune_cmd` (по умолчанию `(go run ./cmd/ingest)` и `(go run ./cmd/prune)`; при `INGEST_BIN`/`PRUNE_BIN` — `("$INGEST_BIN")`/`("$PRUNE_BIN")`); `cd "$REPO_ROOT/backend-go"` и `GOTOOLCHAIN` только если используется хотя бы один `go run`. Обновить комментарий в шапке (две новые переменные).
- [ ] **Step 4: Run** `node --test scripts/ops/daily-sync.test.mjs` и `pnpm --dir pipeline test -- daily-sync-stores` — ожидаем PASS (старые проверки неизменны).
- [ ] **Step 5: Commit** `feat(sync): optional INGEST_BIN/PRUNE_BIN in daily-sync` (после разрешения Owner).

### Task 2: `REVALIDATE_DISABLED=1` в `cmd/ingest` (зона Backend 1)

**Files:**
- Modify: `backend-go/cmd/ingest/main.go:56-64`
- Test: `backend-go/cmd/ingest/main_test.go`

**Interfaces:**
- Produces: при `-apply` и `os.Getenv("REVALIDATE_DISABLED") == "1"` уведомление фронта не создаётся (`notifier == nil`), `FRONTEND_REVALIDATE_URL`/`REVALIDATE_HMAC_SECRET` не проверяются; любое другое значение флага (включая `true`, `0`, пусто) поведения не меняет. В журнал пишется одна строка `revalidation disabled by REVALIDATE_DISABLED=1`. Остальная логика без изменений.

- [ ] **Step 1: Write the failing tests** (по образцу существующих в `main_test.go`, выбрать тот же способ вызова `run`): (a) production + `-apply` + нет URL/секрета → ошибка `revalidation configuration invalid` (поведение сохраняется); (b) то же с `REVALIDATE_DISABLED=1` → не падает на revalidation (доходит до проверки БД); (c) `REVALIDATE_DISABLED=true`, `0` → ошибка как в (a); (d) без `-apply` флаг не влияет и не пишет строку в журнал.
- [ ] **Step 2: Run** `go test ./cmd/ingest/ -run Revalidat -count=1` из `backend-go/` — ожидаем FAIL (b).
- [ ] **Step 3: Implement** одну условную ветку вокруг `revalidation.New(...)`; уведомитель на пути публикации обработать как nil (проверить, что `Notify` вызывается только при `notifier != nil`).
- [ ] **Step 4: Run** `go test ./cmd/ingest/... ./internal/revalidation/... -count=1` и `node scripts/ci/run-checks.mjs go` через Docker/Linux — ожидаем PASS.
- [ ] **Step 5: Commit** `feat(ingest): explicit REVALIDATE_DISABLED opt-out` (после разрешения Owner и согласования зоны Backend 1).

### Task 3: Образ sync

**Files:**
- Create: `ops/sync/shymkent/Dockerfile`, `.dockerignore` (в корне контекста сборки; или `ops/sync/shymkent/Dockerfile.dockerignore`), `ops/sync/shymkent/image.test.mjs`

**Interfaces:**
- Consumes: Task 1 (`INGEST_BIN`/`PRUNE_BIN`).
- Produces: сборка `docker build -f ops/sync/shymkent/Dockerfile -t <tag> .` из корня репозитория. Образ: Go-стадия `golang:1.27.4-alpine` собирает `/out/ingest`, `/out/prune` (`CGO_ENABLED=0`, `-trimpath -ldflags="-s -w"`); рантайм `node:24-bookworm-slim` (тег и digest фиксирует исполнитель) с `pnpm@10.32.1` по `packageManager`, `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`, `pnpm install --frozen-lockfile` в `pipeline/`, копии `pipeline/`, `data/mapping/`, `/usr/local/bin/ingest`, `/usr/local/bin/prune`; `USER 10002:10002`; `ENV INGEST_BIN=/usr/local/bin/ingest PRUNE_BIN=/usr/local/bin/prune SOURCES_DIR=/data/sources SYNC_OUT_DIR=/data/sync RUN_STATUS_DIR=/data/runs`; `ENTRYPOINT ["bash","/app/pipeline/scripts/daily-sync.sh"]`; пустые `/data` и `/tmp` с нужными правами.

- [ ] **Step 1: Write the failing test** `image.test.mjs` (skip без docker; сборка один раз на файл, тег `shymkent-sync-test-<hex>`, удаление образа по точному тегу в `after`): `docker run --rm --entrypoint sh <tag> -c '…'` проверяет `id -u` = 10002, `node -v` начинается с `v24.`, `pnpm -v` = `10.32.1`, `ingest`/`prune` исполняемы, `/app/data/mapping/dictionary.json` существует, нет `.env*`, `.git`, `*.dump*`, нет каталога браузеров Playwright; запуск с `--read-only --tmpfs /tmp --user 10002:10002 -v <tmpvol>:/data` пишет в `/data` и `/tmp`, а запись в `/app` и `/usr/local/bin` отклоняется.
- [ ] **Step 2: Run** `node --test ops/sync/shymkent/image.test.mjs` — ожидаем FAIL (нет Dockerfile).
- [ ] **Step 3: Implement** Dockerfile и `.dockerignore` по Interfaces (исключить `.git`, `**/node_modules`, `**/.env*`, `data/sources`, `data/sync`, `**/*.dump*`, `docs`, `frontend`, `.superpowers`).
- [ ] **Step 4: Run** тот же тест — ожидаем PASS.
- [ ] **Step 5: Commit** `feat(ops): Shymkent sync image`.

### Task 4: Compose и пример окружения

**Files:**
- Create: `ops/sync/shymkent/compose.sync.yml`, `ops/sync/shymkent/sync.env.example`, `ops/sync/shymkent/compose.test.mjs`

**Interfaces:**
- Consumes: образ Task 3 (имя из `${SYNC_IMAGE}`).
- Produces: обязательные переменные compose `SYNC_IMAGE`, `SYNC_DATA_DIR` (абсолютный путь на хосте, монтируется в `/data`); сервис `sync`, проект `name: shymkent-sync`, `env_file: /etc/shymkent/sync/sync.env`, сеть `shymkent-production` как `external: true`; требования Global Constraints (user, read_only, tmpfs, cap_drop, лимиты). `sync.env.example` содержит все переменные из Global Constraints с пустыми секретами и комментарием «copy to /etc/shymkent/sync/sync.env, chmod 600».

- [ ] **Step 1: Write the failing test** `compose.test.mjs` по образцу `ops/postgres/vps/compose.test.mjs`: `docker compose config --format json` с фиктивными переменными; нет `ports`, нет `restart`, `user === '10002:10002'`, `read_only === true`, `cap_drop` содержит `ALL`, `mem_limit` задан и ≤ 1.5 GiB, сеть `production` внешняя с именем `shymkent-production`, `env_file` указывает на `/etc/shymkent/sync/sync.env`, без `SYNC_IMAGE`/`SYNC_DATA_DIR` команда падает; в `sync.env.example` нет значений секретов и нет `GEMINI`.
- [ ] **Step 2: Run** `node --test ops/sync/shymkent/compose.test.mjs` — FAIL.
- [ ] **Step 3: Implement** compose и example.
- [ ] **Step 4: Run** тест — PASS.
- [ ] **Step 5: Commit** `feat(ops): Shymkent sync compose profile`.

### Task 5: Сквозная проверка на одноразовой БД

**Files:**
- Create: `ops/sync/shymkent/e2e.test.mjs`
- Reuse: `ops/postgres/vps/testlib.mjs` (`withDisposablePg`, `makeSecrets`, `runScript`)

**Interfaces:**
- Consumes: образ Task 3, `bootstrap.sh` (stage 1), Task 1–2.
- Produces: тест, который (skip без docker и без поддержки chmod) поднимает одноразовую БД, выполняет `bootstrap.sh`, создаёт docker-сеть с тем же контейнером, готовит синтетические `*.json` источников для MAGNUM/GRAMAD/FMART (формат `pipeline/src/source-file.ts`; позиции берутся из `data/mapping/dictionary.json`, чтобы они сопоставлялись) и запускает образ шагами `pnpm sync` + `ingest` dry-run + `ingest -apply` (скраперы не запускаются: без сети). Env: `APP_ENV=production`, `REVALIDATE_DISABLED=1`, логин `shymkent_ingest` из секретов.

- [ ] **Step 1: Write the failing test**: (a) полный прогон → код 0, ровно один `published` снимок, `source_runs` = 3, `offers` > 0, `store_locations` = 0; (b) второй запуск с урезанными файлами (товаров меньше порога `INGEST_MAX_STORE_DROP_PERCENT=10`) → ненулевой код, новых опубликованных снимков нет; (c) без `REVALIDATE_DISABLED=1` → код 1 и снимка нет.
- [ ] **Step 2: Run** `node --test ops/sync/shymkent/e2e.test.mjs` в Linux-контейнере — FAIL.
- [ ] **Step 3: Implement** генерацию фикстур и обвязку теста (контейнер образа подключается к сети одноразовой БД; образ удаляется по точному тегу, сеть — по точному имени).
- [ ] **Step 4: Run** тест — PASS; затем `node --test ops/sync/shymkent/*.test.mjs ops/postgres/vps/*.test.mjs scripts/ops/daily-sync.test.mjs` — PASS без регрессий.
- [ ] **Step 5: Commit** `test(ops): disposable end-to-end for the Shymkent sync image`.

### Task 6: Runbook и отчёт

**Files:**
- Create: `ops/sync/shymkent/README.md`, `docs/production/reports/SHYMKENT_VPS_SYNC_STAGE2_REPORT.md`
- Modify: `docs/README.md` (ссылка), `ops/sync/README.md` (одна строка-указатель: для Шымкента см. `shymkent/README.md`)

- [ ] **Step 1: Write** `README.md`: сборка на рабочей станции (`docker build`), `docker save | gzip` → SHA-256 → `scp` → `docker load` (образы на VPS не собираются), каталоги и `sync.env` (`0600`, root), подготовка `SYNC_DATA_DIR` с владельцем `10002`, ручной запуск `docker compose -f compose.sync.yml run --rm sync`, значения кодов выхода (0/1/3/4), как посмотреть `RUN_STATUS_DIR`, бэкап до и после запуска (`backup.sh`), публикация с `ARBUZ` (только готовый `arbuz.json` и `SYNC_STORES=MAGNUM,GRAMAD,FMART,ARBUZ`), откат (остановка/удаление контейнера и образа sync, БД не затрагивается), запреты (расписание, правки nginx, живой запуск без «да» Owner).
- [ ] **Step 2: Run** `node scripts/ci/check-source.mjs` и `git diff --check` — PASS.
- [ ] **Step 3: Write** отчёт: база (SHA), изменённые файлы, решения (включая 4 пункта «Решения, меняющие текст спеки»), результаты `PASS/FAIL/SKIP/NOT_RUN`, риски. Раздел «Выполнение на VPS» заполняется в Task 7.
- [ ] **Step 4: Commit** `docs(ops): sync stage 2 runbook and report`.

### Task 7: Выполнение на VPS (по шагам Owner)

**Files:**
- Modify: `docs/production/reports/SHYMKENT_VPS_SYNC_STAGE2_REPORT.md` (раздел «Выполнение на VPS»)

- [ ] **Step 1: Предпроверка (чтение)**: память и место, имя образа/проекта свободно, соседний сервис и приложение `active`.
- [ ] **Step 2:** Owner доставляет образ (SHA-256 совпал), создаёт `/etc/shymkent/sync/sync.env` (`0600`; пароли только из файлов секретов, без вывода) и каталог данных; делает бэкап `backup.sh` до запуска.
- [ ] **Step 3:** **dry-run без записи** (отдельный флаг запуска, без `-apply`) на готовых файлах источников; результат разбирает ассистент.
- [ ] **Step 4:** живой запуск (скрап + публикация) — **только по отдельному «да» Owner** на этот запуск; затем `verify.sh`, бэкап и проверка работы сайта.
- [ ] **Step 5:** внести команды (без секретов) и результаты в отчёт; остановка: расписание (этап 3) не включать без «да».

---

## Self-review

- Покрытие спеки (этап 2): образ — Task 3; `INGEST_BIN`/`PRUNE_BIN` без изменения умолчаний — Task 1; конфигурация и env — Task 4; запуск на рабочей станции против одноразовой БД — Task 5; перенос образа, SHA-256, живой запуск — Tasks 6–7; `REVALIDATE_*` — Task 2 (отклонение от текста спеки зафиксировано). Ручной вход Arbuz и расписание вынесены (см. «Решения»).
- Согласованность имён: `INGEST_BIN`, `PRUNE_BIN`, `SYNC_IMAGE`, `SYNC_DATA_DIR`, `REVALIDATE_DISABLED`, пользователь `10002:10002`, сеть `shymkent-production`, проект `shymkent-sync` одинаковы во всех задачах.
- Риск Task 5: синтетические фикстуры должны сопоставляться по словарю; если формат источника окажется строже, исполнитель фиксирует это в ledger и уменьшает охват до обязательных сценариев (a)–(c).
