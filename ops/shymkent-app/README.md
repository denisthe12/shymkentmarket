# Ручной запуск приложения Shymkent Market

Для отдельного одобренного запуска используйте `compose.yml` с двумя образами, собранными из чистого Git SHA с успешным CI и OCI revision. API собирается из `backend-go/`, фронтенд из `frontend/`. Передайте при сборке фронтенда только публичный HTTPS origin для `NEXT_PUBLIC_API_BASE_URL` и `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_API_MODE=http`, пустые GA/Метрику и внутренний адрес `API_BASE_URL=http://shymkent-api:8080`. Авторизация текущего запуска и точный origin задаются отдельно.

Runtime env приложения подготавливается на целевом сервере с правами 0600. API использует `APP_ENV=production`, `PRODUCTION_DB_PROFILE=shymkent`, `VOICE_ENABLED=false`, разрешённый HTTPS origin и DSN с ограниченным логином Шымкента. Next использует внутренний API origin и собственный HMAC. Чтобы ограничить heap фронтенда, укажите `NODE_OPTIONS=--max-old-space-size=512`.

Проверьте, что loopback-порты свободны, `shymkent-production` принадлежит DB-проекту и версия схемы совместима. Проверьте `docker compose config --quiet`, запустите только API, дождитесь live/ready и затем запустите frontend. Для тестового HTTPS-vhost проксируйте `/api/` в API без переписывания пути, остальные страницы в frontend, возвращайте 404 для `/internal/` и добавляйте noindex только в этот vhost. Проверьте синтаксис nginx перед graceful reload. До появления снимка Dashboard объясняет, что цены не опубликованы. Его API сохраняет предусмотренный v1 error envelope, поскольку успешный ответ потребовал бы дату снимка.

При откате используйте только свой vhost, release refs и два сервиса проекта `shymkent-app`. При первой установке снимите собственный vhost и остановите эти сервисы. Внешняя DB-сеть и PostgreSQL находятся вне переключения приложения.
