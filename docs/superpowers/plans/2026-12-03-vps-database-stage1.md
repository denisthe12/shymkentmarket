# VPS-база Шымкента, этап 1 — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Скрипты, compose и runbook, по которым Owner поднимает на VPS контейнер PostgreSQL 17 со схемой Шымкента, четырьмя сетями, ролями, проверкой и зашифрованным бэкапом с пробой восстановления.

**Architecture:** Все файлы в `ops/postgres/vps/`. Скрипты работают на хосте и ходят в контейнер только через `docker exec` (порт БД не публикуется). Миграции применяются тем же способом, что в CI (`scripts/ci/postgres.mjs`, `scripts/ci/run-db-integration.mjs`), но без Node/Prisma на сервере: свой небольшой раннер ведёт запись в `_prisma_migrations` в формате Prisma. Все тесты идут на одноразовом контейнере `postgres:17-alpine`.

**Tech Stack:** bash, Docker Compose, PostgreSQL 17, GnuPG, `node --test` (Node 24).

**Spec:** `docs/superpowers/specs/2026-12-03-vps-database-design.md` (раздел «Этап 1»).

## Global Constraints

- Образ `postgres:17`, тег и digest фиксируются; драйвер логов с ротацией (`max-size`, `max-file`); `restart: unless-stopped`; healthcheck `pg_isready`; лимит памяти порядка 1 GiB, `shared_buffers` порядка 256 MiB, малое `max_connections`.
- Порты БД **не публикуются вообще**; сеть Compose с префиксом `shymkent-`; данные — bind mount в отдельном каталоге.
- Секреты — файлы `0600` вне репозитория; в репозитории, логах, argv и выводе паролей и строк подключения нет. Пароли логинов: только `[A-Za-z0-9_-]{24,}`.
- Роли и порядок SQL — из CI-цепочки; имена `aktau_*` не переименовываются. Логины: `shymkent_api` (член `aktau_api_reader`), `shymkent_ingest` (член `aktau_ingest_writer`), `shymkent_retention` (член `aktau_retention_writer`); у всех `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`, членство `ADMIN FALSE, INHERIT TRUE, SET FALSE`.
- Миграции применяются от суперпользователя контейнера по локальному сокету (как CI и `local-ingest-db.sh`); отдельного логина-владельца нет (отклонение от текста дизайн-дока, зафиксировать в отчёте).
- Ровно четыре кода в `stores`: `MAGNUM`, `GRAMAD`, `FMART`, `ARBUZ`. `store_locations` пуста.
- Репозиторий публичный: ни адресов, ни имён хостов и чужих проектов, ни реальных путей сервера, кроме общих примеров (`/var/lib/shymkent`, `/etc/shymkent`, `/var/backups/shymkent`).
- Бэкап: GPG публичным ключом на VPS, приватный ключ только у Owner; plaintext на диск не пишется; каталог бэкапа абсолютный, `0700`, вне репозитория.
- Только одноразовые БД в тестах; на VPS — только команды Owner по runbook.
- Коммит и push — только после явного «да» Owner.

## Review Focus

1. Повторный `bootstrap.sh` на уже созданной БД должен отказать, а не применить заново (тест в Task 2).
2. Миграция, чья контрольная сумма изменилась после применения, должна остановить раннер с кодом 2 (Task 2).
3. Файл пароля с правами шире `0600` или с недопустимыми символами — отказ до любого SQL (Task 2).
4. `verify.sh` обязан падать при лишней строке в `stores` и при логине с правом SET (Task 3).
5. Бэкап с отсутствующим ключом, каталогом внутри репозитория или падением gpg не оставляет файлов; `restore-drill.sh` не трогает контейнеры, созданные не им (Task 4).

---

### Task 1: Compose-контур и конфигурация

**Files:**
- Create: `ops/postgres/vps/compose.yml`, `ops/postgres/vps/postgres.conf`, `ops/postgres/vps/compose.test.mjs`

**Interfaces:**
- Produces: обязательные переменные compose `PG_IMAGE`, `PGDATA_HOST_DIR` (абсолютный путь), `SECRETS_DIR` (абсолютный путь); сервис `postgres`, контейнер `shymkent-postgres`, сеть `shymkent-production`, БД `shymkent` (`POSTGRES_DB`); пароль суперпользователя читается из `${SECRETS_DIR}/pg_superuser` через `POSTGRES_PASSWORD_FILE`.

- [ ] **Step 1: Write the failing test** `compose.test.mjs`: `docker compose -f compose.yml config --format json` с фиктивными переменными; утверждения: у сервиса нет ключа `ports`; `mem_limit` задан и ≤ 1.5 GiB; `restart === 'unless-stopped'`; `logging.options` содержит `max-size` и `max-file`; есть `healthcheck`; имя сети начинается с `shymkent-`; без `PG_IMAGE` команда завершается ошибкой. Тест пропускается (`skip`), если `docker` не установлен.
- [ ] **Step 2: Run** `node --test ops/postgres/vps/compose.test.mjs` — ожидаем FAIL (файла нет).
- [ ] **Step 3: Implement** `compose.yml` и `postgres.conf` (подключается через `command: ["postgres","-c","config_file=/etc/postgresql/postgres.conf"]`; `shared_buffers=256MB`, `max_connections=30`, `listen_addresses='*'` внутри сети контейнера, `log_min_duration_statement` умеренный). Значения могут быть уточнены исполнителем в этих пределах.
- [ ] **Step 4: Run** тот же тест — ожидаем PASS.
- [ ] **Step 5: Commit** `feat(ops): Shymkent VPS PostgreSQL compose` (после разрешения Owner).

### Task 2: Раннер миграций и `bootstrap.sh`

**Files:**
- Create: `ops/postgres/vps/apply-migrations.sh`, `ops/postgres/vps/bootstrap.sh`, `ops/postgres/vps/testlib.mjs`, `ops/postgres/vps/bootstrap.test.mjs`

**Interfaces:**
- Consumes: `compose.yml` из Task 1 (только имена БД и контейнера).
- Produces (общий контракт скриптов): переменные `PG_CONTAINER` (имя контейнера, обязательно), `PG_DB` (по умолчанию `shymkent`), `REPO_ROOT` (по умолчанию корень репозитория). `testlib.mjs` экспортирует `withDisposablePg(fn)` — запускает `postgres:17-alpine` с `POSTGRES_DB=shymkent` без публикации порта, вызывает `fn({ name, psql(sql) })`, удаляет контейнер строго по своему имени.
- `apply-migrations.sh`: применяет каталоги `backend/prisma/migrations/*/migration.sql` по возрастанию имени; создаёт `_prisma_migrations` с DDL Prisma (колонки `id varchar(36) pk, checksum varchar(64), finished_at timestamptz, migration_name varchar(255), logs text, rolled_back_at timestamptz, started_at timestamptz default now(), applied_steps_count int default 0`), пишет строку с sha256 файла после успешного применения; уже применённые с тем же checksum пропускает; с другим checksum — выход `2` до применения чего-либо.
- `bootstrap.sh` читает `SECRETS_DIR` (файлы `api_password`, `ingest_password`, `retention_password`). Порядок: проверка файлов секретов → проверка, что БД пуста (иначе выход `3`) → `backend/prisma/security/aktau_api_reader_role.sql` → `apply-migrations.sh` → `aktau_ingest_writer_role.sql` → `ops/postgres/security/aktau_ingest_product_identities_access.sql` → `aktau_retention_writer_role.sql` → `aktau_retention_price_history_access.sql` → три логина → `ANALYZE`. Каждый файл подаётся через `docker exec -i … psql -v ON_ERROR_STOP=1 -X -q`; SQL с паролем собирается встроенным `printf` и подаётся через stdin.

- [ ] **Step 1: Write the failing tests** `bootstrap.test.mjs` (на `withDisposablePg`, секреты во временном каталоге `0700`/файлы `0600`): (a) после `bootstrap.sh` `SELECT code FROM stores ORDER BY code` равен `ARBUZ,FMART,GRAMAD,MAGNUM`; три логина существуют и не имеют `rolsuper`/`rolbypassrls`; `SELECT count(*) FROM store_locations` = 0; число строк в `_prisma_migrations` равно числу каталогов миграций; (b) второй `bootstrap.sh` завершается кодом `3` и не меняет число строк в `_prisma_migrations`; (c) `apply-migrations.sh` повторно: код `0`, без изменений; (d) после правки checksum одной записи через `psql` — код `2`; (e) файл пароля с правами `0644`, с пробелом и короче 24 символов — каждый даёт ненулевой код до первого SQL (БД остаётся пустой).
- [ ] **Step 2: Run** `node --test ops/postgres/vps/bootstrap.test.mjs` — FAIL.
- [ ] **Step 3: Implement** оба скрипта по контракту выше; проверка прав секретов через `stat -c %a`; проверка пустой БД через `to_regclass('public.stores') IS NULL`.
- [ ] **Step 4: Run** тест — PASS. Дополнительно вручную (однократно): `prisma migrate status` из `backend/` против этой же одноразовой БД должен сообщить, что схема актуальна (проверка совместимости записей `_prisma_migrations`); результат — в отчёт.
- [ ] **Step 5: Commit** `feat(ops): VPS bootstrap and migration runner`.

### Task 3: `verify.sh`

**Files:**
- Create: `ops/postgres/vps/verify.sh`, `ops/postgres/vps/verify.test.mjs`

**Interfaces:**
- Consumes: `testlib.mjs`, `bootstrap.sh` (Task 2).
- Produces: `verify.sh` печатает по строке `PASS <имя>` или `FAIL <имя>`, завершается `1` при любом `FAIL`; работает в read-only транзакции (`PGOPTIONS=-c default_transaction_read_only=on`). Проверки: набор кодов в `stores` ровно из четырёх; атрибуты трёх логинов и трёх групп без привилегий; `relrowsecurity` на таблицах приложения; читатель (`SET ROLE` через суперпользователя в транзакции с откатом) читает `stores` и получает отказ на `INSERT`; у логинов нет права SET; `store_locations` пуста; в конце печатает размер БД и свободное место каталога данных (информационно, без PASS/FAIL).

- [ ] **Step 1: Write the failing tests** `verify.test.mjs`: на свежем bootstrap — выход `0`, все строки `PASS`; после `INSERT INTO stores` пятой сети — выход `1` и строка `FAIL stores-codes`; после `GRANT aktau_ingest_writer TO shymkent_ingest WITH SET TRUE` — `FAIL ingest-login-no-set`; `verify.sh` не оставляет изменений (счётчик `pg_stat_database.xact_commit` не обязателен; достаточно, что запись в таблицу из `verify.sh` невозможна — тест пытается запустить его с подменённой командой записи и ожидает отказ read-only).
- [ ] **Step 2: Run** `node --test ops/postgres/vps/verify.test.mjs` — FAIL.
- [ ] **Step 3: Implement** `verify.sh` с функцией `check <имя> <SQL, возвращающий t/f>`.
- [ ] **Step 4: Run** тест — PASS.
- [ ] **Step 5: Commit** `feat(ops): VPS read-only verification`.

### Task 4: Бэкап и проба восстановления

**Files:**
- Create: `ops/postgres/vps/backup.sh`, `ops/postgres/vps/restore-drill.sh`, `ops/postgres/vps/backup.test.mjs`

**Interfaces:**
- Consumes: контракт `PG_CONTAINER`/`PG_DB` из Task 2.
- Produces: `backup.sh` (на VPS) читает `BACKUP_OUTPUT_DIR`, `BACKUP_GPG_HOME`, `BACKUP_GPG_RECIPIENT` (40–64 hex); пишет `shymkent-<UTC>.dump.gpg` и `.dump.gpg.json` (`created_at`, `plaintext_sha256`, `encrypted_bytes`, `pg_version`, `row_counts` по таблицам приложения из одной `REPEATABLE READ` read-only транзакции сразу после дампа). Поток `docker exec pg_dump -Fc | tee >(sha256sum) | gpg --encrypt`; plaintext на диск не попадает. `restore-drill.sh` (на рабочей станции) читает `BACKUP_FILE`, `GPG_HOME`; создаёт свой контейнер `shymkent-drill-<hex>` и только его удаляет; создаёт `aktau_api_reader`, `aktau_ingest_writer`, `aktau_retention_writer` как `NOLOGIN`, восстанавливает `pg_restore --no-owner --no-acl --exit-on-error`, сверяет `row_counts` с манифестом и набор кодов `stores`; код `0` только при полном совпадении.

- [ ] **Step 1: Write the failing tests** `backup.test.mjs` по образцу `ops/postgres/backup.test.mjs` (подмены `docker`, `gpg`, `sha256sum` в каталоге `bin`): отказ при пустых переменных, относительном пути, пути внутри репозитория (включая symlink), ключе короче 40 hex, каталоге с правами шире `0700`; при падении подменного `gpg` каталог вывода пуст; при успехе два файла, `plaintext_sha256` совпадает с хэшем синтетического дампа, манифест содержит `row_counts`; `restore-drill.sh` отказывает, если `BACKUP_FILE` не существует или рядом нет манифеста.
- [ ] **Step 2: Run** `node --test ops/postgres/vps/backup.test.mjs` — FAIL.
- [ ] **Step 3: Implement** оба скрипта; `umask 077`; trap EXIT удаляет неполные выходные файлы.
- [ ] **Step 4: Run** тест — PASS.
- [ ] **Step 5: Commit** `feat(ops): VPS encrypted backup and restore drill`.

### Task 5: Runbook, отчёт и локальные проверки

**Files:**
- Create: `ops/postgres/vps/README.md`, `docs/production/reports/SHYMKENT_VPS_DB_STAGE1_REPORT.md`
- Modify: `docs/README.md` (ссылка на runbook), `ops/postgres/README.md` (одна строка-указатель: для Шымкента см. `vps/README.md`)

**Interfaces:**
- Consumes: все скрипты Tasks 1–4.
- Produces: runbook, по которому Owner выполняет Task 6; отчёт с таблицей `PASS/FAIL/SKIP/NOT_RUN`.

- [ ] **Step 1: Write** `README.md`: предпроверки сервера (только чтение), создание каталогов и секретов (`/var/lib/shymkent/pgdata` с владельцем UID 999, `/etc/shymkent/secrets` `0700`, `/var/backups/shymkent` `0700`; пароли — только вручную Owner), доставка файлов (`git archive` с allowlist `backend/prisma/migrations backend/prisma/security ops/postgres/security ops/postgres/vps` → SHA-256 → `scp`), `docker compose up -d`, `bootstrap.sh`, `verify.sh`, первый бэкап, копия на рабочую станцию (pull), проба восстановления, откат (`docker compose down` без удаления данных; удаление каталога данных — только отдельным «да»), список запретов из дизайн-дока.
- [ ] **Step 2: Run** `node scripts/ci/run-checks.mjs security` и `node scripts/ci/run-checks.mjs ops` из корня репозитория — ожидаем PASS (ни одна проверка исходников не должна найти секреты, адреса, чужие имена). При падении — исправить файлы, не проверки.
- [ ] **Step 3: Run** `git diff --check` и `node --test ops/postgres/vps/` — PASS.
- [ ] **Step 4: Write** отчёт: база, изменённые файлы, решения (включая отклонение про владельца схемы), результаты проверок с `PASS/FAIL/SKIP/NOT_RUN`, риски, остановка. Раздел «Выполнение на VPS» заполняется в Task 6.
- [ ] **Step 5: Commit** `docs(ops): VPS database runbook and stage report`. Подключение новых тестов к `scripts/ci/run-checks.mjs` не делается без отдельного согласования Owner (зона Backend 1).

### Task 6: Выполнение на VPS (по шагам Owner)

**Files:**
- Modify: `docs/production/reports/SHYMKENT_VPS_DB_STAGE1_REPORT.md` (раздел «Выполнение на VPS»)

**Interfaces:**
- Consumes: runbook Task 5. Команды вводит Owner; ассистент разбирает вывод без паролей и ключей.

- [ ] **Step 1: Предпроверка (чтение)**: порты 5432 не заняты на хосте; имена `shymkent-postgres`, `shymkent-production` свободны; `df` свободно ≥ 5 GB; `gpg --version` есть на VPS, иначе остановиться и согласовать установку пакета.
- [ ] **Step 2:** Owner создаёт каталоги и секреты, импортирует на VPS **только публичный** GPG-ключ; приватный остаётся у Owner.
- [ ] **Step 3:** доставка файлов и сверка SHA-256; `docker compose up -d`; `docker ps` показывает `healthy`; соседний сервис по-прежнему `active`, порты и конфиги nginx/ufw не менялись.
- [ ] **Step 4:** `bootstrap.sh`, затем `verify.sh`: все строки `PASS`.
- [ ] **Step 5:** `backup.sh`; Owner забирает пару файлов на рабочую станцию (`scp`); на рабочей станции `restore-drill.sh` завершается `0`.
- [ ] **Step 6:** занести команды (без секретов) и результаты в отчёт; остановка этапа: этап 2 не начинать без «да» Owner.

---

## Self-review

- Покрытие дизайн-дока (этап 1): контейнер и конфигурация — Task 1; роли, порядок SQL, идемпотентность, миграции — Task 2; проверка — Task 3; бэкап и проба — Task 4; runbook, отчёт, запреты и откат — Task 5; выполнение, внешняя копия на станции Owner и защита соседа — Task 6. Домен, Arbuz-загрузка, sync и расписание относятся к этапам 2–3 и сюда не входят.
- Отклонение от дизайн-дока: миграции от суперпользователя контейнера вместо отдельного логина-владельца (проще, совпадает с CI); отмечено в Global Constraints и отчёте.
- Согласованность имён: `PG_CONTAINER`, `PG_DB`, `REPO_ROOT`, `SECRETS_DIR`, `BACKUP_*` одинаковы в Tasks 2–5.
