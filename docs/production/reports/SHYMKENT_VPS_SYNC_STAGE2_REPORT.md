# Sync Шымкента на VPS, этап 2: образ, compose и ручной запуск

Базовый коммит: `756ab8a` (`main` после PR #22). План: `docs/superpowers/plans/2026-12-04-vps-sync-stage2.md`,
спека: `docs/superpowers/specs/2026-12-03-vps-database-design.md`. Зона Backend 2; Task 2 затрагивает зону Backend 1
(`backend-go/cmd/ingest`), правка согласована Owner.

## Изменённые файлы

| Путь | Что |
| --- | --- |
| `pipeline/scripts/daily-sync.sh`, `scripts/ops/daily-sync.test.mjs` | Необязательные `INGEST_BIN`/`PRUNE_BIN` вместо `go run`; умолчания и коды выхода не изменены. |
| `backend-go/cmd/ingest/main.go`, `main_test.go` | Явное отключение уведомления фронтенда: `REVALIDATE_DISABLED=1` (только значение `1`). |
| `ops/sync/shymkent/Dockerfile`, `.dockerignore` (корень) | Образ sync. |
| `ops/sync/shymkent/compose.sync.yml`, `sync.env.example` | Compose-профиль и образец окружения. |
| `ops/sync/shymkent/{image,compose,e2e}.test.mjs` | Тесты образа, compose и сквозной проверки на одноразовой БД. |
| `ops/sync/shymkent/README.md`, `ops/sync/README.md`, `docs/README.md` | Runbook и указатели. |

## Решения

Решения, меняющие текст спеки (утверждены Owner 2026-12-04):

1. Первая публикация уже сделана разработчиком (4 сети, 1 снимок): этап 2 = образ + ручной запуск + проверка.
2. Расписание не входит (этап 3).
3. `ingest -apply` в production без `REVALIDATE_*` падает; выбрано явное `REVALIDATE_DISABLED=1`.
4. Браузеры Playwright в образ не ставятся; ручная загрузка Arbuz остаётся отдельной задачей.

Решения исполнителя (rulings):

- Имя переменной в коде `FRONTEND_REVALIDATE_URL`, а не `REVALIDATE_FRONTEND_URL`, как в тексте плана; берётся имя из кода.
- **`SYNC_STORES` включает `ARBUZ`.** `ingest` требует прогон источника для каждой зарегистрированной сети (`checkStores`:
  `ingestion stores mismatch`), а БД регистрирует четыре сети. Бандл из трёх сетей не публикуется (тест `e2e`, сценарий d).
  Поэтому в `sync.env.example` и e2e четыре сети, `source_runs = 4`, а не 3, как в плане. `daily-sync.sh` скрапит три сети,
  следовательно свежий `sources/arbuz.json` (не старше 36 ч) должен лежать в каталоге данных. **Это меняет формулировку плана
  «ARBUZ — по желанию» и требует решения Owner** (см. риски).
- Сценарий «падение drop-guard» срабатывает уже на dry-run (`ingest` без `-apply`, фаза validation), до публикации; тест проверяет
  ненулевой код, журнал `ingestion_validation_failed`, неизменные число снимков и офферов.
- Корневой `.dockerignore` вместо `Dockerfile.dockerignore`: сборщик без buildx не читает отдельный файл; единственный сборщик с корневым контекстом — этот образ. После ревью это **позитивный список** (`*` и явные `!`-исключения), а не денилист: игнорируемые git локальные файлы (HAR, трассы, логи) не могут попасть в образ; тест проверяет точный состав `/app/pipeline` и `/app/data/mapping`.
- После ревью в `sync.env.example` и runbook добавлены `GRAMAD_REQUEST_HEADERS` и `FMART_REQUEST_HEADERS` (скраперы этих сетей не стартуют без них; значения приватные, вносятся вручную). В runbook добавлены: доставка `compose.sync.yml` и образца окружения отдельным архивом (репозитория на сервере нет), запуск шагов 3–6 из root-оболочки, сборка только с чистого дерева.
- `.dockerignore` исключает и `.env.example`; пользователь образа назван `shymsync` (имя `sync` занято системным пользователем).
- Базовые образы закреплены по digest (`node:24-bookworm-slim`, `golang:1.27.4-alpine`).
- В `ingest` при отключении публикация вызывается напрямую (исход `disabled`); `internal/revalidation` не менялся.
- Коммиты сделаны только после разрешения Owner; тесты, зависящие от chmod/docker, запускались в Linux-контейнере (`node:24-bookworm` + docker CLI + compose), так как на Windows/NTFS они не работают.

## Результаты

| Проверка | Итог |
| --- | --- |
| `node --test scripts/ops/daily-sync.test.mjs` (8 тестов) | PASS (Linux-контейнер) |
| `pnpm --dir pipeline test` (47 файлов, 782 теста) | PASS (Linux-контейнер) |
| `go vet ./...`, `go test ./... -count=1` в `backend-go` (`golang:1.27.4-alpine`) | PASS |
| `node --test ops/sync/shymkent/*.test.mjs ops/postgres/vps/*.test.mjs scripts/ops/daily-sync.test.mjs` (27 тестов) | PASS (Linux-контейнер, docker хоста) |
| `node scripts/ci/check-source.mjs`, `git diff --check` | PASS |
| `node scripts/ci/run-checks.mjs <go\|ops\|security>` целиком | NOT_RUN (на этой машине упираются в окружение: python3 — заглушка Store; Go-набор прогнан напрямую) |
| GitHub CI для итогового HEAD | NOT_RUN (появится после push, фиксируется в отдельном evidence) |
| Живой скрап, запись в боевую БД, VPS | NOT_RUN (Task 7, только по «да» Owner) |

Сквозной тест на одноразовой БД (`postgres:17-alpine`, `bootstrap.sh`, синтетические источники из словаря) подтверждает:
отказ production `-apply` без `REVALIDATE_DISABLED=1` и отсутствие снимка; полный прогон — 1 опубликованный снимок,
4 `source_runs`, `offers > 0`, `store_locations = 0`; отказ при падении числа товаров; отказ бандла без зарегистрированной сети.
Запуск идёт в форме production: корень read-only, `cap_drop: ALL`, `no-new-privileges`, пользователь `10002`, только сеть БД.
Скраперы в тесте не запускаются (сети нет), поэтому точка входа `daily-sync.sh` целиком проверена только на подменах (`daily-sync.test.mjs`).

## Отложенные замечания ревью (Minor)

- Реальная точка входа образа (`daily-sync.sh` с `timeout`, `sed`, `mktemp`) не запускается ни одним тестом; проверить прогоном с `--network none` (ожидается код 1 и файл прогона).
- e2e (b) и (d) проверяют отказ по журналу dry-run и ненулевому коду; контрольный прогон с малым падением (меньше порога) не добавлен.
- e2e запускает контейнер без `--init`, `mem_limit`, `cpus` и лимита tmpfs, как в compose.
- При заданном только одном из `INGEST_BIN`/`PRUNE_BIN` скрипт переходит в `backend-go`; смешанный режим не тестируется, абсолютность путей не проверяется.
- `pnpm` ставится по версии без хеша целостности; в образе остаются devDependencies.
- Go-тест читает stderr через pipe без параллельного читателя; существующий тест preflight не сбрасывает `REVALIDATE_DISABLED`.

## Риски

- Публикация возможна только при свежем `arbuz.json`. Пока ручная загрузка Arbuz не налажена и публикация `ARBUZ` не подтверждена Owner,
  регулярный запуск будет падать с кодом 1 до публикации (старые цены остаются). Нужно решение Owner: четыре сети в `SYNC_STORES`
  при ручной загрузке Arbuz, либо отдельная задача на изменение требования «все зарегистрированные сети» (зона Backend 1).
- Источники могут вести себя иначе с IP дата-центра; обходы в репозиторий не добавляются.
- Контейнер запускает `pnpm` под UID 10002 при read-only корне (`HOME=/tmp`); проверено командой `pnpm sync` в e2e, но не полным `daily-sync.sh` с живыми скраперами.
- Образ несёт словарь на момент сборки; обновление словаря требует новой сборки и переноса.

## Выполнение на VPS

Дата: 2026-12-04. Все команды выполнял Owner; ассистент к серверу не подключался и значений секретов не видел. Адреса,
имена хостов и значения в отчёт не вносятся.

| Шаг | Результат |
| --- | --- |
| Предпроверка (root-оболочка) | PASS: `shymkent-postgres` и два контейнера приложения healthy, сеть `shymkent-production` есть, проекты `shymkent-db` и `shymkent-app` не пересекаются с `shymkent-sync`, свободно 25 ГБ, доступно около 2,6 ГБ памяти, соседний сервис `active`. Без root Docker недоступен (ожидаемо). |
| Образ | Собран с чистого `main` (`5c0e382`): `shymkent-sync:20261204-5c0e3822f053`. SHA-256 архивов: образ `6b00baf4a06594210d8fb138c35c0470db68008ef488b66de4cc42794654c677`, compose и пример окружения `953f2c760cab67ae3c976ba0b7495af44fcdb5d1c747e70bf99c1b4ac1243d26`. Хеши на сервере совпали, образ загружен. |
| `sync.env` | `0600`, владелец root; пароли подставлены из файлов секретов без вывода. Заголовки Gramad и F-Mart доставлены файлом по `scp` (вставка в терминал обрезала значение до 78 из 147 символов); проверены длины 147 и 21 и разбор JSON внутри контейнера (5 и 1 заголовок). |
| Бэкап до запуска | PASS, `shymkent-20261204T143940Z-2998689e.dump.gpg`: snapshots 1, offers 5744, canonical 4701, source_runs 4, price_history 0, store_locations 0. |
| Источники | `arbuz.json` (SHA-256 `330ab26f…68ad`, ARBUZ, 2874 товара, capturedAt 2026-12-03 08:24 UTC) получен от разработчика и до доставки проверен по схеме источника, словарю (0 без карточки, 0 неутверждённых) и дубликатам. Прежние файлы трёх сетей от 2026-12-02 использованы только для dry-run. |
| Dry-run (`ingest` без `-apply`, `SYNC_MAX_SOURCE_AGE_HOURS=720` только для этого запуска) | PASS: raw 5744, canonical 4701, reused 4701, new 0, unmapped 0, `applied:false`; результат совпал с первой публикацией. |
| Живой запуск (по отдельному «да» Owner) | **exit 0**, 100 с. Скрап с адреса дата-центра без блокировок и ошибок: MAGNUM 1391, GRAMAD 588, FMART 1919 (15–93 с). Опубликовано: raw 5753, canonical 4720 (reused 4658, new 62), matched 833, покрытие картинками 92 %; `unmapped` 35 (новые товары без карточки словаря, опубликованы с предполагаемой категорией). `REVALIDATE_DISABLED=1`: уведомление фронтенда не отправлялось. Очистка: kept 2, deleted 0. Файл прогона: finished, exitCode 0, published, stale [], retention ok. |
| `verify.sh` | `verify:PASS` по всем проверкам; БД 39 МБ. |
| Счётчики после | snapshots 2, published 2, source_runs 8, offers 11497, raw_products 11497, canonical 4763, price_history 5744, store_locations 0. |
| Бэкап после | PASS, `shymkent-20261204T145445Z-046bf41b.dump.gpg`: те же счётчики (offers 11497, snapshots 2, product_identities 5823). |

Не проверено в этом отчёте: работа сайта и `/api/szpt` после публикации (проверяет разработчик), актуальность кэша
фронтенда (`REVALIDATE_DISABLED=1`), поведение при падении скрапера на сервере, запуск по расписанию.

Открытые вопросы для Owner: разбор 35 товаров без соответствия в словаре (`unmapped.json` в каталоге данных); источник
свежего `arbuz.json` для следующих запусков (файл годен 36 часов, сбор ручной); требование `ingest` «все зарегистрированные
сети». Расписание (этап 3) не включено и не включается без «да» Owner.
