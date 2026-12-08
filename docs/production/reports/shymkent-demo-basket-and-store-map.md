# Демо-корзина и магазины на карте — отчёт

Дата: 2026-12-08. Базовый коммит: `6202892` (`main` после PR #31). Код задачи: `6061c58`, `a5bc69f`, `2d09c2d`
(этот отчёт — следующий коммит). Спека: `docs/superpowers/specs/2026-12-08-demo-basket-and-store-map-design.md`,
план: `docs/superpowers/plans/2026-12-08-demo-basket-and-store-map.md`. На проде ничего не запускалось.

## Изменённые файлы

| Путь | Что |
| --- | --- |
| `backend-go/internal/postgres/dashboard.go` | Слоты 4–5: `basket-kefir` «Кефир 1 л» (`dairy`, `volumeMl` 1000, `^кефир([^а-яё]|$)`), `basket-butter` «Масло сливочное 180 г» (`dairy`, `weightGrams` 180, `^масло сливочное`). Форма ответа та же. |
| `backend-go/internal/postgres/dashboard_integration_test.go`, `backend-go/tests/integration/catalog_test.go`, `backend-go/tests/integration/category_visibility_parity_test.go` | Новые слаги и подписи; фикстура корзины: кефир 1 л и масло 180 г находятся, кефир 500 мл и спред — нет. Подтест MAGNUM ждёт 27 точек (2 фикстурные + 25 Magnum). |
| `backend-go/tests/integration/testdata/reference/TestHTTPParity.json`, `TestLocalCategoryVisibilityParity.json` | Только слаги/подписи слотов 4–5. |
| `docs/production/API_V1_CONTRACT.md` | Список слотов, пометка «slots 4–5 replaced 2026-12-08 for Shymkent». |
| `backend/prisma/migrations/20261208120000_shymkent_store_locations/migration.sql` | 47 точек: Magnum 25, F-Mart 4, Gramad 18. |
| `scripts/ci/postgres.mjs`, `scripts/deploy/auto-gate.test.mjs` | Новая миграция в ожидаемой цепочке и в списке миграций, которые auto-transport не пропускает. |
| `ops/postgres/vps/verify.sh`, `ops/postgres/vps/bootstrap.test.mjs`, `ops/sync/shymkent/e2e.test.mjs` | Проверка `store-locations-empty` (= 0) заменена на `store-locations-count` (= 47). |
| `frontend/src/i18n/ru.json` | `dashboard.mapHint`: «Магазины сетей в Шымкенте, цены которых мы сравниваем». KK не менялся. |

## Решения

- **Корзина.** Слоты 1–3 без изменений. Кефир и масло есть во всех 4 сетях (проверено по живому каталогу при дизайне).
  Шаблон кефира уже, чем в спеке (`^кефир`): после «кефир» не может идти буква, иначе самым дешёвым выбирался бы
  «Кефирный продукт/напиток» (находка финального ревью; фикстура `bk-kefirny` это проверяет).
- **Источники точек.** Magnum и F-Mart — списки магазинов на сайтах сетей с их координатами. Gramad — адреса с gramad.kz
  и, текстом, из 2ГИС; координаты © участники OpenStreetMap, ODbL: 9 через Nominatim с совпадением до здания, 9 поставлены
  вручную на карте OSM. Координат из Яндекса и 2ГИС нет. Arbuz — онлайн-доставка, точек нет.
- **Миграция.** Фиксированные UUID, `JOIN public.stores ON code` (нет сети — нет её точек), `ON CONFLICT (id) DO NOTHING`,
  `lock_timeout 5s`, `statement_timeout 30s`, guard: любая точка вне lat 42.25–42.48 / lon 69.45–69.75 отменяет миграцию.
- **Тексты.** `name` — подпись сети («Magnum - РЕМЗОНА», «F-Mart Аэровокзал», «GraMad №2», «Гипермаркет GraMad»; для двух
  точек только из 2ГИС — «GraMad, пр. Тауке хана», «GraMad, Тамерлановское шоссе»). `address` без «г. Шымкент», вида
  «ул. Акпан батыра, 111», уточнение места в скобках. №9 — «ул. Казиева, 98/3»; №7 — адрес сайта «мкр. Самал-3, уч. 781».

## Не вошли: 10 точек Gramad с примерными координатами

Координаты — центр улицы/квартала или соседний объект, не здание магазина. Добавить следующей миграцией после уточнения.

| Точка | Адрес | Почему примерно |
| --- | --- | --- |
| GraMad №10 | Кайтпас-2, мкр. Акжайык, 204/2 | Nominatim не нашёл, точка по кварталу |
| GraMad №14 | ж/м Кайнарбулак, уч. 124/2 | только центр жилмассива |
| GraMad №16 | кв-л 189, д. 32, н.п. 1 (ЖК ShymCity) | точка ТРЦ ShymCity в OSM, не магазин |
| GraMad №19 | мкр. Туран, 2204 (на сайте 2024) | номер дома расходится, точка по микрорайону |
| GraMad №21 | мкр. Туран, 4а | только микрорайон |
| GraMad №22 | ул. Ш. Уалиханова, 213/13 (12-й мкр) | дом не найден, точка по улице |
| GraMad №23 | мкр. Нуртас, ТД «Карима», ул. Кулагер, 4220/3 | ТД не найден, точка по микрорайону |
| GraMad (2ГИС) | ул. Турция, 32 | улица не найдена |
| GraMad (2ГИС) | ул. Сырым батыра, 1/122 | только улица |
| GraMad (2ГИС) | ул. Сырым батыра, 124/1 | только улица |

## Проверки

| Команда | Результат |
| --- | --- |
| `node scripts/ci/run-db-integration.mjs` (Windows, Go 1.27.4) до правки `dashboard.go` | FAIL, как ожидалось: `catalog_test.go:313` (порядок/подписи слотов), `:415` (кефир и масло не найдены) |
| то же после правки | PASS |
| `node scripts/ci/run-checks.mjs go` на Windows | FAIL до тестов: `cmd/api` не собирается на Windows (`syscall.Stat_t`/`Flock`, было и до задачи). Вместо него `go vet` + `go test` всех пакетов, кроме `cmd/api` — PASS; группа `go` целиком — в локальном CI ниже |
| `node --test ops/postgres/vps/*.test.mjs ops/sync/shymkent/*.test.mjs` в Linux-образе локального CI с docker хоста, до миграции | FAIL, как ожидалось: `verify` → `FAIL store-locations-count`, `e2e` → 0 ≠ 47 |
| то же с миграцией | PASS 21, SKIP 4 (compose-тесты: в образе нет плагина compose; задачей не затронуты) |
| `node scripts/ci/run-db-integration.mjs` с миграцией | PASS, в т.ч. подтест MAGNUM с 27 точками |
| Одноразовый PostgreSQL 17, все миграции по порядку | MAGNUM 25, GRAMAD 18, FMART 4; повторный прогон миграции — 47 строк; БД без строки FMART — 0 точек FMART; точек вне границ — 0; одинаковых координат — 0 |
| `MSYS_NO_PATHCONV=1 node C:/Development/AdilBaga-local-ci/run-local.mjs` (10 групп) | см. ниже |

Локальный CI на коде `2d09c2d` (с неотправленным черновиком этого отчёта), 256 с: PASS contracts 4s, go 54s, schema 4s,
pipeline 28s, frontend 72s, guard 1s, security 8s, ops 13s, postgres 29s, staging 43s. Staging включает voice/HTTP parity:
эталонные записи voice не менялись, 47 новых точек их не затронули. После исправления шаблона кефира (`ec50cd4`) локальный CI повторён: снова 10/10 PASS (250 с).
GitHub CI на финальном HEAD — после push (NOT_RUN).

## Выкатка (Owner, по runbook)

1. Миграция `20261208120000_shymkent_store_locations` на прод-БД по runbook (`ops/postgres/vps`). Точки видны в
   `/api/dashboard` сразу, перезапуск API не нужен.
2. После миграции `ops/postgres/vps/verify.sh` ждёт ровно 47 точек (`store-locations-count`); до миграции эта проверка будет FAIL.
3. Корзина меняется с новым образом Go API — отдельный релиз по runbook. Части независимы.
4. **Решение Owner до миграции: голос.** Пока `store_locations` пустая, голосовой ответ не называет ближайшую точку.
   После миграции он будет говорить «Ближайшая точка — <адрес>, примерно N метров», хотя цена Magnum/Gramad/F-Mart
   снята с одной точки (даркстор/Glovo/одна витрина), а расстояние не ограничено. Voice parity не изменилась: её
   фикстуры используют STORE_A/B, реальных точек она не видит. Код voice (зона Backend 1) в этой задаче не менялся.

## Для Frontend (отдельная задача)

- Arbuz без точек не попадает в список под картой (`groupByStore` строится из точек). Вариант: показывать сеть из корзины
  без точек со строкой «онлайн-доставка».
- Список под картой станет длинным (47 адресов) — решить, как его сворачивать.
