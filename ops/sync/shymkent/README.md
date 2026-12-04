# Sync цен Шымкента на VPS (Docker) — этап 2

Образ с парсерами, `pnpm sync` и Go-утилитами `ingest`/`prune`, compose-профиль и порядок **ручного**
запуска обновления цен в контуре Шымкента. Расписание не входит (этап 3).
Дизайн: `docs/superpowers/specs/2026-12-03-vps-database-design.md`. Зона Backend 2.

> Все шаги на сервере выполняет **Owner** вручную. Ассистент готовит команды и разбирает вывод,
> не подключается к серверу и не видит ключей, паролей и содержимого env-файлов. Не публикуйте в репозитории,
> чате и отчётах адрес сервера, имена хостов, пароли и строки подключения: репозиторий публичный.
> Живой запуск (скрап и запись в боевую БД) делается только по отдельному «да» Owner на каждый запуск.

## Состав

| Файл | Где | Что делает |
| --- | --- | --- |
| `Dockerfile`, корневой `.dockerignore` | рабочая станция | Двухстадийный образ: Go-стадия собирает `ingest` и `prune`, рантайм Node 24 + pnpm 10.32.1 по lockfile. Без браузеров Playwright, без секретов. Пользователь `10002:10002`. |
| `compose.sync.yml` | VPS | Проект `shymkent-sync`, сервис `sync`, внешняя сеть `shymkent-production`. Без портов и без `restart`, корень read-only, `cap_drop: ALL`, 1 ГиБ и 1 CPU. |
| `sync.env.example` | VPS | Образец `/etc/shymkent/sync/sync.env`. |
| `*.test.mjs` | рабочая станция | `image` (содержимое и права образа), `compose`, `e2e` (одноразовая БД: sources → `pnpm sync` → `ingest` → снимок). |

Запуск ничего не пишет вне тома `/data` (`sources/`, `sync/`, `runs/`) и `/tmp`. Словарь `data/mapping` запечён в образ:
изменение словаря = новый образ.

## Важно: обязательны все четыре сети

`ingest` требует прогон источника для **каждой** сети, зарегистрированной в БД (`MAGNUM`, `GRAMAD`, `FMART`, `ARBUZ`),
иначе отказ `ingestion stores mismatch`: бандл из трёх сетей не опубликуется. `daily-sync.sh` скрапит только три сети,
поэтому `sources/arbuz.json` должен лежать в каталоге данных заранее и быть не старше `SYNC_MAX_SOURCE_AGE_HOURS`
(36 ч). Ручная загрузка Arbuz (`arbuz-manual.ts`) — отдельная задача. Пока свежего `arbuz.json` нет, публикация невозможна.

## 1. Сборка и перенос образа (рабочая станция → VPS; на VPS образы не собираются)

```bash
TAG=shymkent-sync:$(date -u +%Y%m%d)-$(git rev-parse --short=12 HEAD)
docker build -f ops/sync/shymkent/Dockerfile -t "$TAG" .
docker save "$TAG" | gzip > shymkent-sync.tar.gz
sha256sum shymkent-sync.tar.gz
scp shymkent-sync.tar.gz <пользователь>@<сервер>:/tmp/
```

На сервере: `sha256sum /tmp/shymkent-sync.tar.gz` (значение должно совпасть), затем `gunzip -c /tmp/shymkent-sync.tar.gz | docker load`.
Предыдущий образ не удаляйте до успешного запуска: он нужен для отката.

## 2. Предпроверка сервера (только чтение)

```bash
free -m && df -h /var/lib
docker ps --format '{{.Names}}' | grep -E '^shymkent-postgres$'
docker network ls --format '{{.Name}}' | grep -E '^shymkent-production$'
docker compose ls | grep -E 'shymkent-(db|sync)' || true
systemctl is-active <соседний-сервис>
```

Остановитесь и согласуйте, если БД не работает, сети нет, места меньше 5 GB или соседний сервис не `active`.

## 3. Каталоги и `sync.env` (вручную, root-оболочка: `sudo -i`)

```bash
install -d -m 700 /etc/shymkent/sync
install -d -o 10002 -g 10002 -m 750 /var/lib/shymkent/sync /var/lib/shymkent/sync/sources
cp ops/sync/shymkent/sync.env.example /etc/shymkent/sync/sync.env && chmod 600 /etc/shymkent/sync/sync.env
```

Пароли подставляйте из файлов секретов, не печатая их (имя контейнера БД и роли — как в `ops/postgres/vps/README.md`). Сначала уберите пустые заготовки, затем допишите значения:

```bash
umask 077
sed -i "/^INGEST_DATABASE_URL=$/d;/^RETENTION_DATABASE_URL=$/d" /etc/shymkent/sync/sync.env
printf 'INGEST_DATABASE_URL=postgres://shymkent_ingest:%s@shymkent-postgres:5432/shymkent\n' "$(cat /etc/shymkent/secrets/ingest_password)" >> /etc/shymkent/sync/sync.env
printf 'RETENTION_DATABASE_URL=postgres://shymkent_retention:%s@shymkent-postgres:5432/shymkent\n' "$(cat /etc/shymkent/secrets/retention_password)" >> /etc/shymkent/sync/sync.env
```

Не выводите файл на экран. `REVALIDATE_DISABLED=1` оставляет кэш фронтенда без уведомления: production `ingest -apply` без этого значения
и без `REVALIDATE_*` отказывает. Настройка сброса кэша — отдельная задача.

## 4. Бэкап до запуска

`backup.sh` по `ops/postgres/vps/README.md`. Без свежего бэкапа живой запуск не делается.

## 5. Dry-run без записи (на готовых источниках)

Положите проверенные `*.json` источников в `/var/lib/shymkent/sync/sources/` (владелец `10002`), затем:

```bash
export SYNC_IMAGE=<загруженный тег> SYNC_DATA_DIR=/var/lib/shymkent/sync
cd ops/sync/shymkent
docker compose -f compose.sync.yml run --rm --entrypoint bash sync -c \
  'cd /app/pipeline && pnpm sync && ingest -bundle "$SYNC_OUT_DIR/bundle.json"'
```

Скрапинга нет, запись в БД не выполняется (`ingest` без `-apply`). Вывод разбирает ассистент: отчёт качества, `unmapped`,
`"applied":false`, ошибки валидации.

## 6. Живой запуск (только по «да» Owner на этот запуск)

```bash
docker compose -f compose.sync.yml run --rm sync
echo "exit=$?"
```

Скраперы идут параллельно, затем sync, dry-run и публикация, очистка старых snapshot по `RETENTION_DATABASE_URL`.

| Код | Значение |
| --- | --- |
| `0` | все скраперы удачны, snapshot опубликован |
| `1` | ошибка sync/ingest или упали все скраперы; ничего не опубликовано, на сайте прежние цены |
| `3` | опубликовано, но часть сетей взята из прошлого удачного файла (`[sync] stale stores: …`) |
| `4` | опубликовано, очистка старых snapshot упала (`[sync] retention failed`) |

Файлы прогонов: `/var/lib/shymkent/sync/runs/daily-<UTC>.json` (статус, коды по сетям, `published`, `retention`).
Источники с IP дата-центра могут вести себя иначе; расхождения фиксируются в отчёте, обходы в репозиторий не добавляются.

## 7. Проверка после запуска

`ops/postgres/vps/verify.sh`; повторный `backup.sh` (бэкап после загрузки); проверка сайта разработчиком (ответ `/api/szpt` не пуст).

## Откат

Sync ничего не меняет вне тома и БД. Остановить прогон: `docker stop <контейнер>` (запись на этапе публикации транзакционна, неполный
снимок не публикуется). Убрать sync: `docker image rm <тег>`, каталог `/var/lib/shymkent/sync` и `/etc/shymkent/sync`.
Опубликованный снимок откатывается только по отдельному решению Owner (восстановление из бэкапа). БД и приложение не затрагиваются.

## Чего не делать

Не включать расписание (этап 3), не менять nginx и приложение, не запускать скрап без «да» Owner, не добавлять
`GEMINI_API_KEY*`, не выводить `sync.env`, не собирать образ на VPS, не копировать данные и секреты других городов.
