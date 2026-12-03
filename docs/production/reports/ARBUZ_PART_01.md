# ARBUZ_PART_01 — офлайн-парсер каталога

## Цель и baseline

Преобразовать JSON каталога Arbuz.kz в существующий `SourceProduct`. Зафиксированное происхождение витрины — Алматы, ID `21`. Этап ограничен чтением JSON и преобразованием. Город, доставка, адрес, сессия и аккаунт не входят во входные данные парсера.

Проверенный baseline — `65a49a9d619bbfbb49128959831f0657f41f560a`. После fresh fetch этот SHA совпал с `origin/main`. Merge PR №4 (`3ccb0d55e24a1e8494896a5b856f700e2d6ce23a`) является его предком. Push-main CI прошёл 9/9, включая CI Gate. Реализация использует действующий `SourceProductSchema`. URL Draft PR, точный HEAD и его Hosted CI фиксируются во внешнем evidence. [Baseline CI](https://github.com/denisthe12/shymkentmarket/actions/runs/45183995468) · [PR №4](https://github.com/denisthe12/shymkentmarket/pull/4)

Материалы разведки прочитаны из `docs/data/ARBUZ_SOURCE_INTEGRATION.md` корневого checkout, поскольку файла с этим именем в `TODO/` не оказалось. Для реализации использован worktree `/home/denis/tmp/arbuz-source-integration`, ветка `feat/arbuz-source-integration`.

## Контракт

- `parseArbuzProduct(input: unknown, categoryPath: readonly string[])` возвращает `{ kind: 'product', product }` после проверки общей схемой либо `{ kind: 'unavailable', sourceProductId }` для `isAvailable === false`. ID обязателен в обоих случаях. Положительные безопасные целые ID приводятся к строке. Строковые ID обрезаются по краям и сохраняют ведущие нули и точность. Название и бренд обрезаются по краям, пустой бренд становится `null`.
- `parseArbuzCatalogPage(input: unknown, categoryPath: readonly string[])` разбирает `data.products.data`, сохраняет порядок и недоступные строки. Корректный пустой массив возвращается как `rows: []`. При наличии проверяются `data.id` и четыре поля `data.products.page`: `current`, `last`, `limit`, `count`. Обход страниц, трактовка `next` на последней странице и сверка итогов относятся к следующей интеграции.
- Ошибки контракта представлены `ArbuzParseError`. Диагностика показывает название поля и, для ошибки строки каталога, её порядковый номер с единицы. Данные строки и произвольные внешние значения в сообщение не попадают.
- Цена берётся из `priceActual`. Требуется положительное целое до `2147483647`, округления нет. Невалидная или не более высокая `pricePrevious` превращается в `null` без отдельного логирования. Валидная `priceSpecial` хранится только как вспомогательное поле.
- Основное фото выбирается первым, далее берётся первый допустимый `images[].url`. Требуется абсолютный HTTPS URL без userinfo. При отсутствии подходящего кандидата возвращается `null`. `sourceUrl` остаётся `null`, переданный путь категории копируется в результат.
- Принимаются пары `true/кг` и `false/шт`. Для цены за кг результат содержит `priceUnit: 'kg'`, а `weightMin` не участвует в пересчёте. Остальные пары отклоняются для доступных товаров. Downstream-поддержка базы цены относится к PART_05.
- `rawPayload` содержит только `isAvailable`, `isWeighted`, `measure`, `priceUnit` и допустимые `weightMin`, `barcode`, `catalogId`, `parentCatalogId`, `priceSpecial`. Штрихкод сохраняется строкой цифр с ведущими нулями. Неподходящие необязательные диагностические поля опускаются.

## Изменённые пути

- `pipeline/src/scrape/stores/arbuz/parse.ts` — парсер товара и оболочки каталога.
- `pipeline/test/arbuz-parse.test.ts` — синтетические fixtures в тестах по принятой структуре pipeline.
- `docs/production/reports/ARBUZ_PART_01.md` — отчёт.

## Матрица офлайн-приёмки

| № | Проверка | Результат |
| --- | --- | --- |
| 1 | Штучный товар, стабильный ID при смене цены, trim имени и бренда | PASS |
| 2 | Акция 969/1139, независимость от `priceSpecial`, отсутствующая и невалидная старая цена | PASS |
| 3 | Нулевые, отрицательные, дробные, строковые, отсутствующие и вышедшие за предел цены, NaN/Infinity, допустимый максимум | PASS |
| 4 | Невалидный и небезопасный ID, обязательное имя, отсутствующий, пустой и нестроковый бренд | PASS |
| 5 | Недоступная строка без цены, обязательный ID и строгий boolean наличия | PASS |
| 6 | Основное фото, fallback, отсутствие фото, HTTP, относительные URL, userinfo, `sourceUrl=null` | PASS |
| 7 | 859 ₸/кг при `weightMin=1.3`, штучный товар, конфликт или неизвестная база цены | PASS |
| 8 | Ведущие нули штрихкода, невалидные поля, allowlist payload и сообщения без внешних данных | PASS |
| 9 | Путь категории, форма оболочки, пустой массив, проверка ID и подтверждённых полей страницы | PASS |
| 10 | Повторяемость, неизменность входа, общая схема результата и отсутствие вызовов `fetch` | PASS |

## Проверки

Node `24.10.0`, pnpm `10.32.1`, Vitest `4.1.12`. Команды pipeline выполнены из `pipeline/`, CI-скрипты из корня worktree.

| Команда / проверка | Статус | Результат |
| --- | --- | --- |
| `rtk pnpm install --frozen-lockfile` | PASS | exit 0, lockfile без изменений |
| `rtk pnpm test test/arbuz-parse.test.ts` | PASS | exit 0, 97 тестов |
| `rtk pnpm test` | PASS | exit 0, 638 тестов в 44 файлах |
| `rtk proxy pnpm typecheck` | PASS | exit 0, выполнен `tsc --noEmit` |
| `rtk proxy node scripts/ci/run-checks.mjs pipeline` | PASS | exit 0, 638 тестов и typecheck на чистых исходниках |
| `CI_BASE_SHA=65a49a9d619bbfbb49128959831f0657f41f560a rtk proxy node scripts/ci/run-checks.mjs security` | PASS | exit 0, включая проверку структуры файлов, credential patterns и неизменность миграций |
| `rtk proxy node scripts/deploy/verify-auto-deploy.mjs` и `rtk proxy node scripts/deploy/verify-part15.mjs` | PASS | exit 0, статические проверки release guard |
| `rtk git diff --cached --check` и committed diff от baseline | PASS | exit 0, проверен allowlist путей |
| Первый `rtk pnpm typecheck` | FAIL | Код возврата 0, но wrapper сгенерировал 101 незатреканный JS-файл рядом с TS. Удалены только сгенерированные файлы в task worktree. Повтор через `rtk proxy` сохранил `--noEmit`, чистый CI pipeline повторно прошёл. |
| Привилегированный тест VPS status helper | SKIP | Встроенный fixture gate требует одноразового root-окружения. Остальная проверка security прошла. |
| Live-запросы Arbuz, гостевая сессия, обход дерева и страниц, выгрузка полного каталога, локальный DB/staging, ingest и production | NOT_RUN | За пределами PART_01 |

Release gate требует репозиторий `kiratonine/AdilBaga`. `build_only` и `rollout` зависят от этого gate и ручного dispatch. `plan_only` имеет отдельное ограничение на тот же репозиторий. На baseline завершились только офлайн-проверки, остальные release jobs пропущены. [Baseline release workflow](https://github.com/denisthe12/shymkentmarket/actions/runs/45184897499)

## Передача на review

Остановиться на Draft PR. PART_02 выполняется по отдельному заданию после независимого review в том же worktree, ветке и PR. Для последующих этапов открыты вопросы поддерживаемого гостевого транспорта, поведения пагинации на полном каталоге и возможных дополнительных единиц цены.
