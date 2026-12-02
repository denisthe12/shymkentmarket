# ARBUZ_PART_03_FIX_01 — гостевой bootstrap и HTTP 302

## Результат

Исправлена обработка наблюдавшегося перенаправления публичного скрипта. Единственный повторный smoke получил HTTP 200 JSON для обеих страниц Алматы без адреса и аккаунта. В этом повторном прогоне сервер не вернул 302. Разрешённый переход отдельно покрыт офлайн-тестом на фактически наблюдавшихся путях.

Работа выполнена в `/home/denis/tmp/arbuz-source-integration`, ветка `feat/arbuz-source-integration`, существующий Draft PR №14. Проверенный HEAD до FIX — `17bbb145347c741cfdfde4590ce6394582e9858d`. Fresh fetch подтвердил базу `main` `65a49a9d619bbfbb49128959831f0657f41f560a`. Отчёты предыдущих этапов сохранены. [Draft PR №14](https://github.com/denisthe12/shymkentmarket/pull/14)

## Причина HTTP 302

| Поле | Наблюдение |
| --- | --- |
| Тип ресурса | `script` |
| Метод | `GET` |
| Путь | `/cdn-cgi/challenge-platform/scripts/jsd/main.js` |
| Статус | HTTP 302 |
| Очищенный Location | `https://arbuz.kz/cdn-cgi/challenge-platform/h/b/scripts/jsd/ea9f21c91213/main.js` |

Диагностический прогон сохранил только тип, метод, очищенные пути и статус. Фиксация Location в таблице отражает подтверждённый HTTPS origin и path. Query, fragment, userinfo, заголовки и cookies отсутствуют в evidence. Bootstrap сделал 14 запросов, завершился за 3197 мс, каталог не вызывался, контекст закрыт. Exit 1 по прежней политике отказа при любом 3xx.

Штатная витрина подключает JavaScript Detections как ресурс HTML. Обычная навигация загружает версионированный скрипт при редиректе. Предыдущий провайдер вручную обрывал эту загрузку, хотя 302 в диагностике вёл на публичный JS того же сайта. Cloudflare описывает JavaScript Detections, которые запускаются при обычной загрузке HTML, отдельно от Interstitial Challenge Pages. В диагностике отсутствовали признаки перехода на авторизацию или активную страницу проверки доступа. [Cloudflare — How Challenges work](https://developers.cloudflare.com/cloudflare-challenges/concepts/how-challenges-work/) · [Витрина Алматы](https://arbuz.kz/ru/almaty/catalog/cat/19986-moloko_slivki#/)

## Изменения

- `pipeline/src/scrape/stores/arbuz/guest.ts` разрешает один ручной переход только для `GET` с типом `script`, с наблюдавшегося JSD entrypoint на версионированный публичный JSD path того же HTTPS origin. Бюджет bootstrap — 36 сетевых запросов с учётом перехода. Каждый запрос выполняется с `maxRedirects: 0` и `maxRetries: 0`. Проверяются циклы, origin, userinfo, query, fragment, конечный путь и число переходов. Авторизация, неизвестный маршрут, чужой origin, challenge и HTTP 401/403/429 останавливают bootstrap. Каждый полученный response освобождается. Контекст закрывается при остановке. [Playwright Route API](https://playwright.dev/docs/api/class-route)
- `pipeline/test/arbuz-guest.test.ts` проверяет подтверждённый переход, отказ на неизвестном/auth/challenge/cross-origin пути и query, цикл, второй hop, общий бюджет и очистку ресурсов.
- `pipeline/src/cli/arbuz-smoke.ts` сверяет в памяти выборку текущих и старых цен и базу измерения в исходном JSON и выходных товарах. В summary видны только количество совпадений и агрегаты.

## Проверочный smoke

Оба прогона выполнены вручную из `/tmp/arbuz-part03-fix01.NknVqL` через `node …/pipeline/node_modules/tsx/dist/cli.mjs …/pipeline/src/cli/arbuz-smoke.ts --live`. Диагностика завершилась на bootstrap. После исправления выполнен ровно один проверочный прогон. Каждый прогон использовал отдельный временный контекст, concurrency 1, RPS 0,45, retries 0 и бюджет максимум два запроса каталога. Адрес, зона доставки, аккаунт, корзина и заказ не использовались.

| Поле | Страница 1 | Страница 2 |
| --- | ---: | ---: |
| HTTP JSON | 200 | 200 |
| Category ID | 19986 | 19986 |
| `page.current` | 1 | 2 |
| `page.count` | 251 | 251 |
| `page.last` | 7 | 7 |
| `page.next` | 2 | 3 |
| Строк / доступных | 40 / 40 | 40 / 40 |

**Smoke PASS, exit 0.** Bootstrap — 12 запросов за 3120 мс. Между двумя API-запросами 2221 мс. Все 80 ID уникальны. В 8 выборочных товарах совпали цена, допустимая старая цена и база измерения с исходными полями API. Отдельная сверка с UI на этом прогоне — NOT_RUN. Подтверждена витрина `Almaty`, контекст закрыт. Каталог и сырые HTTP-ответы не сохранялись. Терминальный sentinel и полный ассортимент по-прежнему относятся к PART_04.

## Проверки и точка остановки

| Проверка | Результат |
| --- | --- |
| Диагностический smoke до исправления | FAIL — exit 1, HTTP 302 на публичном JSD |
| Офлайн `rtk pnpm test test/arbuz-guest.test.ts test/arbuz-module.test.ts test/arbuz-parse.test.ts test/arbuz-transport.test.ts` | PASS — 164 теста |
| `rtk pnpm test` | PASS — 705 тестов в 47 файлах |
| `rtk proxy pnpm typecheck` | PASS — `tsc --noEmit`, незатреканного JS нет |
| `rtk proxy node scripts/ci/run-checks.mjs pipeline` | PASS — frozen install, тесты и typecheck |
| Security с `CI_BASE_SHA=65a49a9d619bbfbb49128959831f0657f41f560a`, статические verifiers release guard, staged и committed diff | PASS — scope и неизменность release workflow подтверждены |
| Привилегированный локальный fixture VPS status helper | SKIP — требуемое одноразовое root-окружение отсутствует |
| Проверочный live smoke после исправления | PASS — exit 0, два HTTP 200 JSON |
| Полный сбор, DB/ingest, production, merge и PART_04 | NOT_RUN |

Отдельное exact-HEAD evidence содержит результаты GitHub CI, дерево и scope. Draft PR остаётся для независимого review.
