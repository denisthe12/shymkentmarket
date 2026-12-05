# SHYMKENT_ANALYTICS_FIX_01

**BLOCKED_ANALYTICS_PRIVACY.** Локальный пакет готов к
независимому review. Браузер с реальным скриптом Google воспроизвёл
автоматический pageview и передачу тестовой поисковой строки. Требуется
коррекция настроек веб-потока. Метрика требует отдельной сверки запроса
с исходным URL. Перед релизом нужен повтор сетевой проверки обоих счётчиков.

## База и область изменений

Worktree `/home/denis/tmp/shymkent-legacy-cleanup-and-analytics`, ветка
`ops/shymkent-legacy-cleanup-and-analytics`. Fast-forward с
`d95509cbc544ecd875f1bd3bac1b2f66cc839ff5` на проверенный main
`a81b7e9363fe2c79f0d60bb9f94d73d8e7fc0069`. Изменения соседней задачи
сохранены. Frontend tree `e8f1c5484c72c3125e40fe5e2b1e707ad5bc0d51`.
[CI базы 47407231601](https://github.com/denisthe12/shymkentmarket/actions/runs/47407231601)
— 9/9. Отчёт и три файла предыдущего этапа сохранены в накопительном пакете.
Серверные настройки и production не менялись. HEAD не содержит нового
коммита. CI нового локального diff — NOT_RUN.

Изменены тесты `frontend/src/components/analytics/Analytics.test.tsx` и
`frontend/e2e/analytics.spec.ts`, инструкции
`ops/shymkent-app/README.md` и тест
`ops/shymkent-app/test-canonical-rollback.mjs`. Runtime аналитики, CSP и
настройки приватности приложения сохранены. Отчёт предыдущего этапа не менялся.

## Google Analytics 4

Прошлый production trace давал четыре успешных ответа GA4 при трёх
ожидаемых посещениях. Поля payload, инициатор и состояние History API в
том логе отсутствуют. По одним HTTP статусам точная атрибуция лишнего
запроса из того прогона невозможна.

В локальном стенде применён ранее собранный standalone с неизменным
runtime, канонический HTTPS origin, Nginx, Go и disposable PG17.
Настоящие JS получены двумя отдельными HTTPS GET с официальных origin
без cookies и redirect. Браузер получил точные байты скриптов через
Playwright fulfill. Для него задан нерабочий loopback proxy и отключено
разрешение внешних имён. Перехват всех запросов включён до загрузки
документа, service workers выключены. Первый origin обслуживается Node
через loopback TLS, коллекторы получают локально сформированный ответ,
всё прочее блокируется. Коллекторы и любые дополнительные HTTP
запросы браузера наружу не отправлялись.
Проверялись отдельные записи в теле события, destination, pathname,
query/hash, marker и History API. Vendor JS и ID исключены из архивов.

| Переход | Ручной `page_view` | Фактические `page_view` в перехвате |
|---|---:|---|
| RU каталог | 1 | 1 с очищенным URL |
| Смена на KK каталог | 1 | 2, включая автоматический с тестовым query |
| Карточка KK | 1 | 1 с очищенным URL |
| Back в KK каталог | 1 | 1 с очищенным URL |
| Forward на карточку | 1 | 1 с очищенным URL |
| Только query/hash | 0 | 0 дополнительных в этом прогоне |

Коллектор получил 6 pageview при 5 ручных командах. Vendor может
отправить события пакетно позже соответствующего перехода. Таблица
сопоставляет события по payload и pathname, а не по моменту HTTP ответа.
Отдельное автоматическое `view_search_results` содержало тестовую строку
в поле `search_term`. Все пять ручных просмотров имели правильный
destination и очищенные URL. В том же документе зарегистрированы один
`gtag('config', …, {send_page_view:false})`, один Google loader и один
loader Метрики. Лишнего вызова приложения или повторной инициализации
в этом trace нет. В проекте используется один начальный вызов Analytics
на layout, ручные события взаимодействия не создают `page_view`.

Поведение воспроизведённого автоматического события соответствует
Enhanced Measurement. Google прямо указывает, что события History API
могут отправляться при `send_page_view:false`. Поскольку конфигурация
кабинета не читалась, атрибуция конкретного события старого production
прогона остаётся гипотезой. [Документация Google](https://developers.google.com/analytics/devguides/collection/ga4/views)

До релиза Owner должен проверить **Admin → Data streams → веб-поток →
Enhanced Measurement**. В **Page views → Show advanced settings**
отключить **Page changes based on browser history events**, а также
отключить **Site search** в этом же веб-потоке. Повторить перехват с
актуальной копией скрипта и подтвердить один просмотр на посещение,
отсутствие автоматического `view_search_results` и произвольных
query/hash/referrer в сетевых событиях. После независимого APPROVED
проверить подтверждённые события в DebugView/Realtime ограниченной
реальной сессией. Настройки кабинета агентом не менялись.

## Яндекс Метрика и CSP

В прошлом production trace были блокировки `img-src https://yandex.ru`
и `frame-src https://mc.yandex.ru`, но были доставлены базовые хиты.
Точный путь запросов и их redirect chain тогда не сохранились.

В текущем реальном vendor JS обнаружены дополнительные механизмы
синхронизации cookie и невидимый фрейм `/metrika/zzlc.html` с ответом
через `postMessage`. Image-маршрут `/an/mapuid/googledctssp/`
используется в существующей CSP-регрессии как пример сопоставления
идентификаторов. Стандартные запросы базовых хитов инициировались
`/metrika/tag.js` к `/watch/[counter]` и его варианту `/1`. Отдельно
наблюдался `/metrika/advert.gif`. Ни один базовый hit не требовал
разрешения запрещённых origins при изолированном повторе. Точный путь
прошлых блокировок по одним origins восстановить нельзя. Разрешения
`img-src https://yandex.ru`, внешнего `frame-src`, `blob:` и wildcard
не добавлены. Принудительная проверка двух необязательных маршрутов
на фактической политике подтверждает блокировку каждого запроса.
Входящие фреймы по-прежнему запрещены. Политика проверена при
отсутствующих, невалидных, одиночных и обоих ID. Webvisor, clickmap,
trackLinks, trackHash, e-commerce и рекламная персонализация остаются
выключенными. Помимо пяти ручных хитов перехват
зафиксировал ещё один запрос к `/watch/[counter]` с исходным `page-url`,
включавшим тестовый query после языкового перехода. Ручные хиты содержали
очищенные URL. Назначение дополнительного запроса (инициализация,
служебный запрос или зарегистрированный просмотр) не подтверждено.
Это отдельная privacy-блокировка, даже если запрос не засчитывается как
просмотр. `defer:true` уже задан в приложении. Для повторного релиза
нужна изолированная проверка поддержки настроек Метрики или отдельная
одобренная корректировка способа инициализации, исключающая передачу
произвольного query; расширение CSP этот дефект не устраняет.

Документация Метрики указывает отдельные расширения CSP
для Webvisor и карт, которых в этой интеграции нет.
[Документация Яндекс Метрики](https://yandex.com/support/metrica/ru/code/install-counter-csp)

Отдельная блокировка Cloudflare Insights воспроизводилась после прежнего
rollback. Она относится к конфигурации за границей текущего задания.

## Проверки и откат

- PASS — Node 24.10.0, frozen pnpm install, lint с исходными предупреждениями,
  typecheck, 375/375 unit.
- PASS — production build для Playwright, 93 E2E PASS / 3 SKIP, включая
  8/8 analytics на desktop/iPhone. Ручной SPA trace проверяет языковой
  переход, карточку, Back/Forward, изменение query/hash, reload,
  destination, privacy и блокировку сторонних скриптов.
- PASS — CI-equivalent Security и Ops (227/227).
- PASS — disposable Docker canonical rollback. Проверен штатный цикл
  Unix → TCP → Unix и сценарий отказа текущего API. После остановки
  текущего API зафиксирован 502, затем восстановлен предыдущий API
  и переключён валидный canonical-only TCP vhost. TLS, HTTP/WWW
  path/query, ACME, SSR RU/KK, API и закрытые health/internal endpoints
  прошли. Identity Frontend сохранён. TCP fallback временно использует
  общий bucket 20 RPS / burst 40.
- PASS — `git diff --check`; hosted CI локального diff, запись по SSH,
  новый production deploy, DebugView и кабинет Метрики — NOT_RUN.

TCP fixture SHA256
`bb02f8b9e0b4c1da347cc386c5f4ae106379d1cbf8d07140a43774e689c13b76`.
Cloudflare include fixture SHA256
`30813b1446caa961a8097bc5ae62d3f4fcb88992fb5f5c8866be1d731e7be220`.
Оба конфига без ключей приложены к evidence.
Для повтора выполните из корня worktree
`rtk proxy node ops/shymkent-app/test-canonical-rollback.mjs <canonical-tcp.conf> <cloudflare-realip.conf>`.

Будущий frontend-only релиз и откат описаны в `ops/shymkent-app/README.md`.
Используются immutable image, два Compose-файла, `--no-deps`,
deploy flock и проверенный lock публикации. Legacy TLS и vhost
в процедуре не восстанавливаются.

Повторный изолированный прогон с реальными скриптами подтвердил
пять очищенных ручных хитов Метрики и три перехваченных запроса целей.
Дополнительный запрос Метрики с query учтён отдельно.
Проверены 24/24 сценария RU/KK desktop/mobile с заблокированными
трекерами, sitemap разобран XML-парсером (96 URL, 8 URL карточек),
canonical/hreflang и noindex сохранены. Сохранены исходные FAIL
дополнительных проверок стенда и их PASS после исправления
ожидания перехода и выбора непустой группы СЗПТ из fixture API.
