# SHYMKENT_SEO_LAUNCH

**GLOBAL_NOINDEX_REMOVED / SEO_INDEXING_ENABLED / READY_FOR_REVIEW.**
Публичные страницы допускают индексацию. Фактическая индексация поисковиками не проверялась.

Baseline — a69e860cbdab0db8a3a41d6bd60ef23c7839abfb, CI 47502310594 (9/9).
Worktree — /home/denis/tmp/shymkent-seo-launch, ветка ops/shymkent-seo-launch.
Локальный diff сохранён для review, commit/push/PR/merge не выполнялись.

## Изменение и проверки

- Единственный источник общего X-Robots-Tag: noindex, nofollow — активный канонический Nginx vhost /etc/nginx/sites-available/shymkent-tls-acme. Удалена одна директива. Применение под deploy flock и проверенной advisory блокировкой публикации. Выполнены nginx -t и graceful reload.
- До переключения общий заголовок был на проверенных страницах. После него RU/KK каталог возвращает HTTP 200 через Cloudflare Edge и прямой origin с SNI. Глобального noindex в заголовке и HTML этих страниц нет. Canonical и оба hreflang подтверждены.
- RU/KK поиск вернул HTTP 200 и сохранил meta robots noindex. Индивидуальные правила Frontend не менялись. Публичные /internal/revalidate и /health/ready по-прежнему возвращают 404.
- robots.txt и sitemap.xml вернули HTTP 200 с edge и origin. XML успешно разобран, 9 592 уникальных URL на основном домене, поиск в sitemap отсутствует.
- В браузере GA4 и Метрика вернули HTTP 200 для loader и инициализировались с нужными ID. Collector-запросы операторского браузера блокировались, синтетические события не отправлялись. CSP хеши совпали до и после.
- Образы, env и идентификаторы контейнеров совпали. Frontend не пересобирался и не перезапускался. Snapshot 3eeb803a-d5e6-419e-9de6-fa42226e9a7e, 5 754 предложения и 4 713 карточек. Хеш полного состояния данных до и после — 511e03a736ff1d94f1bfbe8dffd1f3e5072c51f12a0cc5836bcbc238a76c1108.
- Первый скрипт остановился до изменения vhost из-за ошибки в строке тестового Python. После исправления первый reload был проверен до завершения смены workers, проверка остановила релиз и восстановила прежний vhost. При повторе ограниченное ожидание readiness origin устранило гонку. Итоговый smoke прошёл целиком.
- Локально обновлены шаблон vhost и runbook. Runbook предписывает сохранять текущую политику индексации при будущем откате Go API. git diff --check — PASS. Search Console, Яндекс Вебмастер, DNS и Cloudflare не изменялись.

## Откат SEO

Под deploy lock и проверенной блокировкой публикации восстановить
/var/lib/shymkent-app/deploy/seo-launch-a69e860cbdab/before.conf в
/etc/nginx/sites-available/shymkent-tls-acme атомарной заменой файла,
сохранив владельца и текущий режим. Сохранить текущую версию перед заменой,
выполнить nginx -t, затем systemctl reload nginx. Дождаться новых workers
и подтвердить HTTP 200 и возврат глобального X-Robots-Tag через origin и
edge. Frontend и API при этом не перезапускать.
