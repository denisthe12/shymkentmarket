# SHYMKENT_ANALYTICS_FIX_02

**GA4_PRIVACY_BLOCKED / METRIKA_PRIVACY_BLOCKED.** Материалы готовы к
независимому review. Аналитика в production остаётся выключенной.
Проверка выполнена после подтверждения Owner об отключении History API
pageviews и Site search в веб-потоке.

## База и область изменений

Worktree /home/denis/tmp/shymkent-legacy-cleanup-and-analytics,
ветка ops/shymkent-legacy-cleanup-and-analytics, HEAD и origin/main
a81b7e9363fe2c79f0d60bb9f94d73d8e7fc0069.
[CI базы 47407231601](https://github.com/denisthe12/shymkentmarket/actions/runs/47407231601)
прошёл 9/9. Hosted CI нового локального diff — NOT_RUN. Принятые отчёты,
canonical rollback и тесты FIX_01 сохранены. FIX_02 добавляет сетевой
opt-in тест, загрузчик официальных скриптов, тест декодирования
privacy probes и GA-only процедуру. Runtime Frontend, CSP и правила
навигации сохранены. Commit, push, PR, merge, SSH-запись и deploy — NOT_RUN.

## Google Analytics

В свежем JS после подтверждения Owner исчез шаблон Site Search.
В перехвате нет view_search_results. При этом по-прежнему зафиксировано
**шесть pageview на пять ручных команд**. Лишнее событие относится к
смене языка и содержит в dl синтетический query, а в dr синтетический
внешний referrer. Ручные события использовали очищенные URL и явный
destination. Зафиксированы одна инициализация и один loader.
Private hash в этих исходящих полях не зафиксирован.

Свежий контейнер всё ещё содержит vtp_enableHistoryEvents:true.
Повторный HTTPS GET с Cache-Control: no-cache вернул тот же SHA256 и
флаг. Это подтверждает состояние обслуживаемого скрипта. Настройки
кабинета не читались. Owner может проверить назначенный веб-потоку
**Google tag → Manage automatic event detection → Page views on browser
history change** и публикацию изменения для того же тега. Образ GA-only
собран с пустым ID Метрики, но его тоже блокирует лишний сетевой pageview.
[Настройки Google tag](https://support.google.com/tagmanager/answer/12131703)

## Яндекс Метрика

Запрос /watch/[counter] инициирует официальный /metrika/tag.js при
инициализации. Ветка defer:true присваивает запросу nohit=1. Две
связанные проверки показали, что vendor берёт location.href и
document.referrer, а параметры page-url и page-ref содержали
синтетические query и referrer. Это служебный запрос, отдельный от пяти
ручных просмотров. У первого ручного хита URL был очищен, но vendor
подставил исходный referrer. Базовые хиты и цели перехвачены при текущей
CSP. Дополнительных разрешений для изображений или фреймов не добавляли.

В официальном списке параметров init не найдено гарантированного
способа исключить исходные page-url и page-ref служебного запроса.
Документированный referer относится к hit. До подтверждённого решения
Метрику исключает пустой NEXT_PUBLIC_YANDEX_METRIKA_ID при сборке и в
runtime. Недокументированные параметры, Webvisor, clickmap и рекламные
функции не включались.
[Инициализация Метрики](https://yandex.ru/support/metrica/ru/code/counter-initialize)
[Ручные хиты SPA](https://yandex.ru/support/metrica/ru/code/counter-spa-setup)

## Воспроизводимость и проверки

Загрузчик frontend/scripts/prepare-analytics-vendor-check.py делает
отдельные GET только официальных HTTPS URL, запрещает redirects и
сохраняет байты в приватной папке вне Git. Браузер получал этот контент
из локальных файлов. Синтетическая PostgreSQL 17, Go API, Nginx и
standalone Next.js изолированы в Docker. Node обращался к стенду через
loopback TLS. В Chromium внешний DNS отключён, установлен недоступный
loopback-прокси, service workers запрещены. Browser routing включён до
навигации. Все запросы доставки получили локальные синтетические ответы
или блокировались.

Сканер проверяет URL, заголовки, batch и вложенные поля с percent-,
JSON Unicode- и Base64-кодированием. Evidence сохраняет факт и место
совпадения с синтетической пробой. Загруженных JS, ID счётчиков,
исходных payload, cookies и .env в архиве нет.

- PASS — Node 24, lint с существующими предупреждениями, typecheck,
  375 unit и отдельный unit декодирования privacy probes.
- PASS — Playwright 14/14 на desktop/iPhone, включая аналитику,
  SPA, Back/Forward, очищенные URL и запрет внешнего CSP iframe.
- PASS — Security и Ops 227/227.
- Первые сборки отдельных режимов выявили EACCES на public/blog.
  Причина — извлечение Git context под umask без сохранения исходных
  режимов. Повтор использовал git archive и tar --same-permissions.
  Изолированный стенд дожидается готовности Next до запуска Nginx.
- Принятые штатный и аварийный canonical rollback и исходные FAIL
  предыдущего этапа сохранены. Повторный production rollback — NOT_RUN.

Процедура GA-only и отката Frontend находится в ops/shymkent-app/README.md.
До любого релиза нужно повторить изолированный privacy gate. Пустой
ID Метрики во время production-сборки и в runtime исключит её участие,
но сам по себе не устранит лишние события GA4.

| Режим | GA4 pageview | Метрика hit | Privacy gate |
|---|---:|---:|---|
| GA-only | 6 вместо 5 | 0 | FAIL, автоматическое событие с query/referrer |
| Metrika-only | 0 | 5 | FAIL, init nohit и referrer первого hit |
| Оба | 6 вместо 5 | 5 | FAIL, обе причины воспроизведены |
| Выключены | 0 | 0 | PASS, провайдерские loader/collector отсутствуют |

Локальный GA-only кандидат shymkent-analytics-fix02:ga-v2 имеет OCI revision
a81b7e9363fe2c79f0d60bb9f94d73d8e7fc0069, config digest
sha256:12d39bb334661f7300501e283aaeed85ebb68b41990f910c1c93efad0d181aa3
и BUILD_ID vTrMAlFpccBYYxculgw-R. Образ сохранён только для review
и следующей изолированной проверки.
