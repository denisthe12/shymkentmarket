# Ручной запуск приложения Shymkent Market

Для отдельного одобренного запуска используйте `compose.yml` с двумя образами, собранными из чистого Git SHA с успешным CI и OCI revision. API собирается из `backend-go/`, фронтенд из `frontend/`. Передайте при сборке фронтенда только публичный HTTPS origin для `NEXT_PUBLIC_API_BASE_URL` и `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_API_MODE=http`, пустые GA/Метрику и внутренний адрес `API_BASE_URL=http://shymkent-api:8080`. Авторизация текущего запуска и точный origin задаются отдельно.

Runtime env приложения подготавливается на целевом сервере с правами 0600. API использует `APP_ENV=production`, `PRODUCTION_DB_PROFILE=shymkent`, `VOICE_ENABLED=false`, разрешённый HTTPS origin и DSN с ограниченным логином Шымкента. Next использует внутренний API origin и собственный HMAC. Чтобы ограничить heap фронтенда, укажите `NODE_OPTIONS=--max-old-space-size=512`.

Проверьте, что loopback-порты свободны, `shymkent-production` принадлежит DB-проекту и версия схемы совместима. Проверьте `docker compose config --quiet`, запустите только API, дождитесь live/ready и затем запустите frontend. Для тестового HTTPS-vhost проксируйте `/api/` в API без переписывания пути, остальные страницы в frontend, возвращайте 404 для `/internal/` и добавляйте noindex только в этот vhost. Проверьте синтаксис nginx перед graceful reload. До появления снимка Dashboard объясняет, что цены не опубликованы. Его API сохраняет предусмотренный v1 error envelope, поскольку успешный ответ потребовал бы дату снимка.

При откате используйте только свой vhost, release refs и два сервиса проекта `shymkent-app`. При первой установке снимите собственный vhost и остановите эти сервисы. Внешняя DB-сеть и PostgreSQL находятся вне переключения приложения.

## Доверенный вход Go API для Cloudflare

Базовый compose сохраняет TCP для SSR и healthchecks. Дополнение
`compose.edge.yml` включает отдельный Unix listener для публичного Nginx.
Списки лимитов публичных и TCP-клиентов разделены, на каждом слушателе
действуют 20 запросов/с и burst 40. Go отклоняет запуск, если Unix listener
включён одновременно с доверенными TCP proxy CIDR.

### Подготовка и переключение

Выполняйте только после одобрения релиза и успешной локальной проверки
`bash ops/shymkent-app/test-edge.sh`. На VPS получите deploy lock
`/var/lib/shymkent-app/deploy/lock`. Сохраните предыдущие root-private копии
compose, release refs, API env и собственного vhost. Зафиксируйте старый
immutable API image и исходные identity Frontend, БД и соседних сервисов.

1. Сверьте Nginx worker UID/GID командой `ps -C nginx -o uid,gid,args`. На
   проверенном VPS worker работает с UID/GID `33:33`, API-образ — с
   `10001:10001`. Убедитесь, что группа Nginx не выдана посторонним процессам
   и что ничей другой контейнер не монтирует каталог сокета. Создайте новый
   два каталога:
   `install -d -o root -g 33 -m 0710 /var/lib/shymkent-proxy` и
   `install -d -o 10001 -g 33 -m 2750 /var/lib/shymkent-proxy/api`.
   Сверьте каждый компонент пути через `namei -l`, проверьте GID 33 у
   Nginx и отсутствие этой основной или supplementary группы у хостового
   UID 10001 и посторонних процессов. Обычный клиент с UID 10001 должен
   получить EACCES уже на родительском каталоге. Если это не так, остановите
   переключение, сохранив прежние настройки. Проверьте
   `stat -c '%u:%g %a' /var/lib/shymkent-proxy /var/lib/shymkent-proxy/api`
   (ожидаются `0:33 710` и `10001:33 2750`).
   Если каталог уже существует, отдельно подтвердите владельца, права,
   отсутствие symlink и чужих файлов. Go создаёт `api.sock` с режимом 0660,
   GID наследуется от каталога. В API монтируется только дочерний каталог. Nginx использует полный путь через родительский каталог. Убедитесь, что только канонический vhost использует Unix upstream и активного vhost временного домена нет.
2. Подготовьте новый immutable API image из одобренного SHA. Сохраните
   Frontend ref и DSN. Проверьте Compose с двумя файлами и существующим
   env-файлом релиза через `config --quiet`. Пересоздайте только API:

   ```bash
   docker compose -p shymkent-app -f compose.yml -f compose.edge.yml \
     --env-file release.env up -d --no-deps --no-build --pull never --force-recreate api
   ```

   Проверьте прежние TCP live/ready, внутренний SSR и владельца/режим сокета.
   До переключения Nginx проверьте запрос через Unix socket от UID/GID
   worker с единственным корректным XFF и отказ для непривилегированного UID.
   Не расширяйте права при отказе.
3. Сверьте диапазоны с [официальным списком Cloudflare](https://www.cloudflare.com/ips/).
   Установите два файла include из `nginx/` в отдельный каталог
   `/etc/nginx/shymkent/` и сравните шаблон `nginx/shymkent-tls-acme.conf`
   с текущим собственным vhost. Атомарно установите подготовленный vhost,
   выполните `nginx -t` и graceful reload. Старый публичный DNS и vhost других
   доменов находятся вне этой операции. Проверьте edge и прямой origin с SNI,
   данные, SSR, публичный ACME и адресное пробное продление с выключенными
   directory hooks. Production smoke должен оставаться ограниченным.
4. При отказе используйте канонический откат API ниже. После отката
   проверьте TCP live/ready, Frontend, PostgreSQL и публичные ответы.
   Каталог сокета может остаться на диске; новый процесс извлекает stale
   socket только под эксклюзивным lock и после отказа соединения.

### Локальная проверка перед review

После установки закреплённых Node, pnpm, Go и браузерных зависимостей
выполните `bash ops/shymkent-app/test-edge.sh` и
`node ops/shymkent-app/test-edge-stack.mjs` на локальном Docker daemon.
Второй сценарий использует локальный предыдущий API image из релиза
`86dcdb216f1dd6b81a1a52b39fd920629ce989fb` как TCP baseline, собирает
кандидата и standalone Next.js, создаёт одноразовый PG17 и слушает
`127.0.0.1:19173`. Порт должен быть свободен. Стенд записывает HTTP-статусы
и время запросов, разбирает весь XML sitemap и сверяет 9 402 URL карточек.
Production DSN и снимки цен для стенда не используются.

### Откат API на основном домене

Используйте рабочий пакет VPS
`/var/lib/shymkent-app/deploy/canonical-only-d15f5823b668`.
Процедуры восстановления старого vhost и его TLS из исторических пакетов
выведены из эксплуатации. Канонический vhost использует только lineage
`shymkent.market` для основного имени и WWW.

1. Получите deploy flock и подтвердите отсутствие параллельной публикации
   через действующий PostgreSQL advisory lock. Зафиксируйте snapshot и
   идентификаторы сервисов. Сверьте манифест пакета, оба image refs и
   действующие Compose-файлы. Сохраните текущие конфиги и refs.
2. Проверьте TCP readiness на loopback 18080. Если TCP готов, установите
   канонический TCP vhost из пакета, выполните `nginx -t` и graceful reload
   перед заменой API. Если TCP уже недоступен, сначала подготовьте и отдельно
   проверьте TCP vhost, затем сразу восстановите прежний API. Как только
   старый API ответит на TCP readiness, установите TCP vhost, выполните
   `nginx -t` и graceful reload. В этом аварийном сценарии Nginx может
   возвращать 502 до переключения.
   Для восстановления измените только `SHYMKENT_API_IMAGE` в действующем
   `release.env`. Запустите прежний API через базовый Compose без edge
   override, явно указав `api` с `--no-deps --no-build --pull never`.
   Сохраните текущий Frontend ref и env. В TCP-режиме действует общий
   лимит 20 RPS с burst 40.
3. Для возврата на edge восстановите edge API ref и пересоздайте только
   `api` с `compose.yml` и `compose.edge.yml`. Дождитесь readiness и
   проверьте сокет. Восстановите канонический edge vhost из пакета,
   выполните `nginx -t` и graceful reload.
4. После каждого переключения проверьте HTTPS, WWW и HTTP редиректы,
   HTTP-01, API, RU/KK SSR, закрытые публичные health/internal endpoints и
   исходный snapshot.
5. Для отдельного отката Frontend восстановите только его ref и
   `frontend.env`, затем пересоздайте только `frontend` с обоими
   Compose-файлами. Проверьте BUILD_ID, health, SSR и исходные API/DB identities.


### Повторный релиз Frontend с аналитикой

Перед одобренным релизом Owner сверяет в веб-потоке GA4 настройку
**Enhanced Measurement → Page views → Show advanced settings → Page changes
based on browser history events**. Для ручных pageviews её нужно отключить.
В том же потоке отключите **Site search** в Enhanced Measurement.
Ручная аналитика поиска уже отправляет согласованные события без поисковой
строки. До релиза проверьте, что оставшиеся автоматические функции потока
не отправляют произвольные query/hash или referrer. Для Метрики сохраняются отключённые
Webvisor, clickmap, trackLinks, trackHash и рекламные функции. До включения
проверьте, что запросы Метрики к `/watch` не передают исходный query при
инициализации: диагностический прогон наблюдал такой дополнительный
запрос. Базовые хиты не требуют нового разрешения для Yandex iframe или
`img-src yandex.ru`.

1. Из точного clean main с успешным Hosted CI соберите отдельный immutable
   образ с OCI revision. Из приватного файла прочитайте только
   `NEXT_PUBLIC_GA_ID` и `NEXT_PUBLIC_YANDEX_METRIKA_ID`. Проверьте их формат,
   не исполняйте файл как shell. Соберите с `NEXT_PUBLIC_API_MODE=http`,
   обоими публичными origin `https://shymkent.market` и внутренним
   `API_BASE_URL=http://shymkent-api:8080`. Сверьте manifest, config digest,
   все diff IDs, BUILD_ID и доступ к static/public от non-root.
2. Получите deploy flock и проверьте фактическое владение тем же advisory
   lock, который использует публикация. Снимите актуальный snapshot,
   fingerprints и identities. Сохраните текущий образ и точные байты
   `release.env` и `frontend.env` в root-private бэкапе. В runtime env
   замените только два идентификатора, в release env только ref Frontend.
   Проверьте Compose через `config --quiet`, затем выполните из
   `/opt/shymkent-market/app`:

   ```bash
   docker compose -p shymkent-app -f compose.yml -f compose.edge.yml \
     --env-file release.env up -d --no-deps --no-build --pull never frontend
   ```

3. Сверьте health, BUILD_ID, HTTPS, RU/KK, SSR, API, весь sitemap по XML
   и каталог PostgreSQL. В чистом браузере подтвердите доставку событий
   обоих провайдеров и по одному pageview на каждый согласованный переход.
   Сверяйте данные события и его destination, включая batching и повторы.
   Зафиксируйте дополнительные CSP-блокировки с их назначением. Отдельно
   проверяйте зачисление тестовой сессии в кабинетах.
4. При повторных просмотрах, утечке приватных параметров, недоступности
   необходимых collectors или регрессии сайта восстановите точные
   `frontend.env` и Frontend ref. Повторите ту же команду для прежнего
   образа. Проверьте прежний BUILD_ID, health, HTTPS и API/DB parity.
   Go API, Unix listener, оба Compose-файла и TLS сохраняются.

#### Независимый вариант GA-only

Для варианта GA-only задайте валидный `NEXT_PUBLIC_GA_ID` и пустой
`NEXT_PUBLIC_YANDEX_METRIKA_ID` при сборке и в runtime env. Пустое значение
отключает очередь, загрузчик и CSP origins Метрики. На новом образе
обязательно повторите изолированную сетевую проверку GA4, включая
автоматические события. Если веб-поток уже обновлён, а лишние просмотры
сохраняются, проверьте назначенный ему Google tag в **Manage automatic
event detection → Page views on browser history change**. Убедитесь, что
изменение опубликовано для того же веб-потока и доступно в свежем скрипте.
Наличие готового образа GA-only не разрешает релиз при проваленной
проверке. Полный вариант с Метрикой требует отдельного подтверждения того,
что её служебный запрос при инициализации обходится без исходных query
и referrer.

Для сетевого прогона подготовьте закрытый каталог вне Git и передайте
режим `ga`, `ym`, `both` или `off`:

```bash
rtk proxy python3 frontend/scripts/prepare-analytics-vendor-check.py "$PRIVATE_DIR" ga
rtk proxy node frontend/scripts/test-analytics-vendors.mjs "$LOCAL_TLS_PORT" "$PRIVATE_DIR" ga
```

Команда браузерного теста принимает только TLS-порт на loopback. Запустите
совпадающую по режиму standalone сборку на синтетическом стенде перед
её вызовом. Страницы имеют origin `https://shymkent.market` внутри Chromium,
но Node получает приложение только через заданный loopback endpoint.
Chromium запускается с неработающим прокси и заблокированным внешним DNS.
Провайдерские скрипты загружаются отдельно по точным официальным HTTPS URL
и подаются из приватных файлов. Все браузерные запросы перехватываются
до навигации, аналитические события получают синтетические ответы.
При отрицательном результате тест завершится с ошибкой. Для диагностики
`--diagnostic` оставляет результат FAIL в структурированном выводе.
В пакет для review включайте хеши скриптов и очищенный вывод, без
загруженных скриптов и файла с идентификаторами.

### Индексация основного домена

При штатном откате Go API используйте канонический vhost с текущей
политикой индексации. Перед применением исторических TCP/Unix шаблонов
проверьте, что они не возвращают временную глобальную директиву
X-Robots-Tag: noindex, nofollow. Индивидуальные ограничения поиска и других
исключённых страниц задаёт Frontend. Откат отдельного SEO-релиза может
вернуть глобальное ограничение через его собственную резервную копию.
