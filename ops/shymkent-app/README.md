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
   GID наследуется от каталога. В API монтируется только дочерний каталог. Nginx использует полный путь через родительский каталог. Проверьте оба vhost: legacy upstream остаётся на TCP и не получает real-IP include или Unix upstream.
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
4. При отказе восстановите старый vhost и reload, пока TCP ещё доступен.
   Затем восстановите прежний API ref и env, выполните Compose с одним
   исходным файлом и пересоздайте только `api` с указанными выше флагами.
   Сверьте прежние TCP live/ready, Frontend, PostgreSQL и публичные ответы.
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

### Вывод прежнего vhost при переключении на Unix listener

По согласованию с Backend 2 прежний `adalbaspana.aktau.market` выведен из
публичной эксплуатации. Для будущего одобренного cutover включите отключение
его vhost в ту же операцию под deploy lock.

1. Проверьте, что `/etc/nginx/sites-enabled/shymkent-app` — symlink на
   `/etc/nginx/sites-available/shymkent-app` и в этом файле обслуживается только
   прежний домен. Скопируйте symlink с сохранением его типа и сам файл vhost в
   root-private каталог отката, вместе с конфигурацией основного домена.
2. После готовности нового API и сокета установите конфигурацию основного
   домена. Снимите только symlink `sites-enabled/shymkent-app`. Сохраните
   исходный файл в `sites-available`. Выполните `nginx -t` и только затем
   `systemctl reload nginx`. Проверьте HTTPS основного домена через Cloudflare
   и напрямую с SNI, редирект WWW, Go API, RU/KK и HTTP-01 обоих текущих имён.
3. При сбое восстановите предыдущий основной vhost и точный symlink из
   резервной копии. Повторите `nginx -t`, graceful reload и проверки HTTPS/API.
   При необходимости примените описанный выше откат API. Учитывайте, что
   восстановление vhost само по себе не возвращает публичный DNS старого имени.
4. Удаление старой lineage выполняется отдельно после приёмки релиза и
   явного разрешения Owner. Непосредственно перед удалением выполните
   `certbot certificates` и проверьте SAN точной lineage. Проверьте ссылки
   на её `live/` и `archive/` в активном `nginx -T`, прочих потребителях
   TLS и renewal hooks. Проверьте архивные шаблоны и убедитесь, что rollback
   больше не зависит от этого сертификата. Если осталась любая зависимость,
   отложите удаление. При отсутствии зависимостей используйте
   `certbot delete --cert-name adalbaspana.aktau.market`, затем проверьте
   список остальных сертификатов, `nginx -t` и HTTPS основного домена.
