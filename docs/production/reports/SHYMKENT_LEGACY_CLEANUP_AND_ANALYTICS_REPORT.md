# SHYMKENT_LEGACY_CLEANUP_AND_ANALYTICS

**A — CANONICAL_ROLLBACK_TESTED / LEGACY_DOMAIN_RETIRED.**
**B — FRONTEND_ROLLBACK_PASS / FIX_REQUIRED.**
Локальные материалы готовы к независимому review.

## Версии и scope

Ветка `ops/shymkent-legacy-cleanup-and-analytics` в
`/home/denis/tmp/shymkent-legacy-cleanup-and-analytics` создана от
`d95509cbc544ecd875f1bd3bac1b2f66cc839ff5`.
Hosted CI [47397117670](https://github.com/denisthe12/shymkentmarket/actions/runs/47397117670) прошёл 9/9, включая CI Gate.
Повторная проверка обнаружила актуальный main
`5580ad3b61f85d7c66829e2565d4ca60a4a227eb` с CI
[47401085302](https://github.com/denisthe12/shymkentmarket/actions/runs/47401085302), 9/9 SUCCESS.
В main добавились изменения таксономии и CI-тестов без изменений
Frontend, Go API или app ops. Новых сборок из main и коммитов в этой задаче не было.

Действующий API `d15f5823b6685db73cd0c78ff491d293e601b86e`,
image ID `sha256:d82e3444a2af0ac441e5fb0b8f6b2ae3c64e5b52203db2cb61e41003bb41ea17`.
TCP fallback `86dcdb216f1dd6b81a1a52b39fd920629ce989fb`,
image ID `sha256:633deca837c228ffa3d1cd8f54e2577ddf9067d7e729a00724189b996b292751`.
Развёрнутый Frontend `756ab8aa3b8cf460d2ac7f54c16c64a734b4f656-domain-v1`,
исходный BUILD_ID `e9KBVAL1vbTxZa4DKjSCj`. Контейнеры и refs остались прежними.

## A. Rollback и TLS

Тест `ops/shymkent-app/test-canonical-rollback.mjs` воспроизводит
Unix → TCP → Unix на обоих release API images, том же standalone
Frontend image, Nginx и одноразовой PostgreSQL 17. Используются синтетические
данные, отдельная сеть, loopback порты и локальный тестовый TLS для двух
канонических имён. Проверены nginx -t, readiness Go, API с корректным JSON,
RU/KK SSR, перенаправления с path/query, HTTP-01, закрытые публичные
health/internal endpoints и сохранение identity Frontend во всех фазах.
На VPS проверен отдельный `nginx -t -c` для TCP-кандидата с действующей
lineage `shymkent.market`. Рабочий сайт через TCP fallback не переключали.
Во время аварийного TCP fallback вернётся общий bucket 20 RPS / burst 40.

На VPS под deploy flock и проверенным advisory lock публикации:
- Создан root-private рабочий пакет `/var/lib/shymkent-app/deploy/canonical-only-d15f5823b668`. Оба vhost используют только `shymkent.market`. Инструкция сохраняет текущий Frontend ref и env при rollback API.
- Отключённый vhost, неактивный шаблон и три прежних пакета перемещены в `/var/lib/shymkent-app/historical-legacy-retired`. Их конфигурации выведены из рабочих путей восстановления.
- Проверены отсутствие активных ссылок на старый сертификат и единственный SAN. Удалена только lineage `adalbaspana.aktau.market` через `certbot delete --cert-name`. На месте сертификаты `shymkent.market` (два SAN) и `solarch-api.duckdns.org`. Их отпечатки совпали до и после операции.
- После удаления прошли `nginx -t`, проверки edge/origin HTTPS с SNI, WWW, API, RU/KK, закрытых endpoints, соседнего HTTPS и scoped `certbot renew --cert-name shymkent.market --dry-run --no-directory-hooks`. Canonical vhost и Nginx master не менялись, certbot.timer активен.
- Snapshot `1e2206df-d296-40c2-b906-0b01bd9fefae`, 5 753 предложения и 4 720 карточек. Сверены индикаторы цен, UUID, маппингов, source runs, миграций и postmaster. До и после идентичный SHA256 состояния `068a8d8710ec482672cfeaee41666ce4980b4a533981f2e2a0269b426db02fc6`. Публикация, sync и изменения расписания не выполнялись.

## B0. Первоначальная проверка идентификаторов

Владелец предоставил файл вне Git с двумя ожидаемыми ключами. Проверка
формата обнаружила GTM container ID в `NEXT_PUBLIC_GA_ID`. Действующий
`frontend/src/lib/analytics.ts` принимает идентификатор веб-потока GA4
формата `G-…`. Формат идентификатора Яндекс Метрики прошёл. Значения не
переносились в сборку, на VPS, в Git или архивы.

На первом проходе требовалось заменить значение `NEXT_PUBLIC_GA_ID` в
`/home/denis/tmp/.env` на Measurement ID веб-потока в GA4. Путь в кабинете
Google Analytics — Администратор → Потоки данных → веб-поток → Идентификатор
показателя. [Документация Google](https://support.google.com/analytics/answer/9539598)

На первом проходе build, deployment, CSP analytics smoke, browser pageview/hit и SPA analytics были NOT_RUN. Владелец затем предоставил Measurement ID веб-потока GA4. Результаты повторного прохода приведены ниже.

## Проверки и артефакты

- PASS — `rtk git diff --check`, `rtk proxy node --check ops/shymkent-app/test-canonical-rollback.mjs`.
- PASS — `rtk proxy node ops/shymkent-app/test-canonical-rollback.mjs <canonical-tcp.conf> <cloudflare-realip.conf>`. Конфиги и финальный вывод входят в приватный evidence.
- PASS — `rtk proxy node scripts/ci/run-checks.mjs ops` под Node 24.10.0, 227/227. Первый запуск на Node 20 остановился на проверке версии. Первый прогон под Node 24 выявил единичный сбой Telegram lifecycle, повтор 227/227 без изменения тестов.
- PASS — `rtk proxy node scripts/ci/run-checks.mjs security` под Node 24.10.0.
- PASS — действующий main 9/9. Hosted CI на незакоммиченных локальных изменениях — NOT_RUN.
- Изменены только `ops/shymkent-app/README.md`, `ops/shymkent-app/test-canonical-rollback.mjs` и этот отчёт. Commit, push и merge — NOT_RUN.
- Clean archive и приватный evidence поставляются отдельно в `/home/denis/tmp/`. Оба проверены по положительному списку путей, размерам, режимам и фактическим байтам. Секреты, приватные ключи и исходная выгрузка данных исключены.


## B1. Проверка Frontend с действующими идентификаторами 5 декабря 2026

Оба идентификатора прошли проверку формата. Из чистого дерева Frontend
`a81b7e9363fe2c79f0d60bb9f94d73d8e7fc0069` собран кандидат
`shymkent-market-frontend:a81b7e9363fe2c79f0d60bb9f94d73d8e7fc0069-analytics-v1`.
[CI точного main 47407231601](https://github.com/denisthe12/shymkentmarket/actions/runs/47407231601)
— 9/9. Дерево Frontend совпало с ранее утверждённым
`e8f1c5484c72c3125e40fe5e2b1e707ad5bc0d51`. Отличия main относятся к
таксономии, документации и CI-тестам.

- PASS — build и non-root smoke. BUILD_ID кандидата `Lk9kKgtUjHI-vNr9_8gBM`,
  config digest `sha256:8334e7dcaa68b0ae20d6e0b5d6231d41cd29ccb200a292457796d963468ec908`,
  manifest `sha256:fd8ddea47953c028407d6dedde91c33ab2c2d43ee04abaa0b67ede6a8a8bc7f8`.
  Docker WSL выводит config ID, Docker на VPS выводит manifest ID. Повторная
  проверка сопоставила оба с manifest и config из переданного архива и
  сверила все 10 diff IDs. Первый несовпавший прямой `cmp` остановился
  до изменения приложения.
- PASS — lint с исходными предупреждениями, typecheck после указания
  явного локального API mode и unit tests 374/374.
- PASS — Chromium на disposable PG17, Go API, Nginx и production-сборке.
  Перехвачены по одному loader и по три события каждого провайдера на
  первом просмотре, смене языка и переходе на карточку. Реальным счётчикам
  синтетические события не отправлялись. Первый запуск стенда исправлен
  в тестовом ожидании URL при сохранении query на переключении языка.
- PASS — cutover только Frontend под deploy flock и проверенным advisory
  lock публикации. Перед первым переключением выявлен устаревший sitemap
  прежнего Frontend (9 440 product URLs при 9 414 ожидаемых). При
  повторном preflight кэш естественно обновился. Кандидат прошёл проверку
  38 контрольных ответов API и точное сравнение всех 9 414 product URLs
  и 8 690 декодированных image links с опубликованным каталогом PostgreSQL.
  Полный XML содержал 9 580 URL. RU/KK, SEO и закрытые internal/health
  endpoints прошли HTTP smoke.
- FAIL — production browser. Оба loader вернули HTTP 200. Получены
  ответы GA4 HTTP 204 и Метрики HTTP 200 для всех трёх проверенных
  переходов. Chromium зарегистрировал CSP-блокировки вспомогательных
  запросов Метрики к `yandex.ru` (`img-src`) и
  `mc.yandex.ru` (`frame-src`). Также зафиксировано четыре ответа GA4
  `page_view` на три управляемых перехода. Источник дополнительного
  события отдельно не установлен. CSP Cloudflare Insights воспроизведена
  на возвращённой версии, где счётчики приложения выключены.
- PASS — автоматический откат только Frontend на
  `756ab8aa3b8cf460d2ac7f54c16c64a734b4f656-domain-v1`, BUILD_ID
  `e9KBVAL1vbTxZa4DKjSCj`. Восстановлены точные байты env и release refs.
  Сверены 38 ответов API, HTTPS/SSR, Go, Unix-сокет, Nginx, PostgreSQL
  и соседние сервисы. Snapshot `b2b101cc-b086-4c17-bed8-8c99aa98ed70`,
  5 751 предложение и 4 707 карточек. SHA256 полной сверки DB до и после
  `60fdae30d6508bd7419a2def7f1d6bf2a4be4cb9093aa538fe96b83656a2dff7`.
  Пакет отката Frontend сохранён на VPS в
  `/var/lib/shymkent-app/deploy/analytics-a81b7e9363fe`.

Изменение CSP или способа аналитической интеграции требует отдельного
review. Для следующего релиза нужно выяснить источник дополнительного
GA4 pageview и отдельно определить необходимость двух заблокированных
типов запросов Метрики. Зачисление тестовых событий в кабинетах не
проверялось. Изменений настроек Cloudflare, DNS, таймеров, Go API,
PostgreSQL или опубликованных данных не было. Старый домен остался
выведенным из эксплуатации.

После отката дополнительно прошли 32 из 32 браузерных сценариев desktop
и mobile на RU/KK. Проверены каталог, поиск, аналитическая страница,
коллекция, СЗПТ и три карточки. Первый запуск проверял canonical на
noindex-странице поиска. Ожидание исправлено в тесте, исходный код сайта
не менялся. Временная передача и промежуточные env на VPS очищены. Обе
immutable версии образа и root-private резервные копии сохранены.
