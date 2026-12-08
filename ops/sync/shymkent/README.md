# Sync цен Шымкента на VPS (Docker) — этапы 2 и 3

Образ с парсерами, `pnpm sync` и Go-утилитами `ingest`/`prune`, compose-профиль и порядок **ручного**
запуска обновления цен в контуре Шымкента. Расписание (systemd, этап 3) описано в разделе 8; без «да» Owner таймер не включается.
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
| `shymkent-sync.service`, `shymkent-sync.timer` | VPS | Юниты systemd этапа 3: один запуск sync и расписание 09:00 и 15:00 по Шымкенту (01:00 и 10:00 UTC). Раздел 8. |
| `*.test.mjs` | рабочая станция | `image` (содержимое и права образа), `compose`, `schedule` (юниты и таймер), `e2e` (одноразовая БД: sources → `pnpm sync` → `ingest` → снимок). |

Запуск ничего не пишет вне тома `/data` (`sources/`, `sync/`, `runs/`) и `/tmp`. Словарь `data/mapping` запечён в образ:
изменение словаря = новый образ.

## Важно: обязательны все четыре сети

`ingest` требует прогон источника для **каждой** сети, зарегистрированной в БД (`MAGNUM`, `GRAMAD`, `FMART`, `ARBUZ`),
иначе отказ `ingestion stores mismatch`: бандл из трёх сетей не опубликуется. `daily-sync.sh` скрапит только три сети,
поэтому `sources/arbuz.json` должен лежать в каталоге данных заранее и быть не старше `SYNC_MAX_SOURCE_AGE_HOURS`
(36 ч). Ручная загрузка Arbuz (`arbuz-manual.ts`) — отдельная процедура Owner; доставка файла на сервер описана в шаге 5.
Пока свежего `arbuz.json` нет, публикация невозможна.

## 1. Сборка и перенос образа (рабочая станция → VPS; на VPS образы не собираются)

Сборка только с чистого дерева на нужном коммите: в образ попадают файлы рабочей папки из списка `.dockerignore`, поэтому незакоммиченные правки словаря или кода образ не воспроизводимы.

```bash
test -z "$(git status --porcelain)" || { echo "dirty tree"; exit 1; }
TAG=shymkent-sync:$(date -u +%Y%m%d)-$(git rev-parse --short=12 HEAD)
docker build -f ops/sync/shymkent/Dockerfile -t "$TAG" .
docker save "$TAG" | gzip > shymkent-sync.tar.gz
sha256sum shymkent-sync.tar.gz
scp shymkent-sync.tar.gz <пользователь>@<сервер>:/tmp/

# compose и образец окружения: на сервере репозитория нет, едут отдельным архивом
tar czf shymkent-sync-ops.tar.gz -C ops/sync/shymkent compose.sync.yml sync.env.example shymkent-sync.service shymkent-sync.timer
sha256sum shymkent-sync-ops.tar.gz
scp shymkent-sync-ops.tar.gz <пользователь>@<сервер>:/tmp/
```

На сервере: `sha256sum /tmp/shymkent-sync.tar.gz` (значение должно совпасть), затем `gunzip -c /tmp/shymkent-sync.tar.gz | docker load`.
Затем сверьте SHA-256 второго архива и распакуйте его (шаги 3–6 выполняются в root-оболочке `sudo -i`: env-файл `0600` принадлежит root, каталог данных принадлежит UID 10002):

```bash
install -d -m 700 /var/lib/shymkent/release/sync
tar xzf /tmp/shymkent-sync-ops.tar.gz -C /var/lib/shymkent/release/sync
```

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
cp /var/lib/shymkent/release/sync/sync.env.example /etc/shymkent/sync/sync.env && chmod 600 /etc/shymkent/sync/sync.env
```

Пароли подставляйте из файлов секретов, не печатая их (имя контейнера БД и роли — как в `ops/postgres/vps/README.md`). Сначала уберите пустые заготовки, затем допишите значения:

```bash
umask 077
sed -i "/^INGEST_DATABASE_URL=$/d;/^RETENTION_DATABASE_URL=$/d" /etc/shymkent/sync/sync.env
printf 'INGEST_DATABASE_URL=postgres://shymkent_ingest:%s@shymkent-postgres:5432/shymkent\n' "$(cat /etc/shymkent/secrets/ingest_password)" >> /etc/shymkent/sync/sync.env
printf 'RETENTION_DATABASE_URL=postgres://shymkent_retention:%s@shymkent-postgres:5432/shymkent\n' "$(cat /etc/shymkent/secrets/retention_password)" >> /etc/shymkent/sync/sync.env
```

Заголовки запросов Gramad и F-Mart (`GRAMAD_REQUEST_HEADERS`, `FMART_REQUEST_HEADERS`, JSON-объект в одну строку) без них скраперы этих сетей не стартуют; значения берутся у разработчика (локальный `pipeline/.env`). Вставка длинной строки в терминал по SSH может обрезать значение (на первом запуске пришло 78 символов из 147): передавайте их временным файлом `KEY=value` по `scp` и подставьте `awk` по ключу (`tr -d '\r'` для CRLF), затем удалите файл на обоих концах; проверьте только длины (`awk` по `sync.env`) и разбор JSON командой `node -e` внутри контейнера (число заголовков), не выводя значений. Не выводите файл на экран. `REVALIDATE_DISABLED=1` оставляет кэш фронтенда без уведомления: production `ingest -apply` без этого значения
и без `REVALIDATE_*` отказывает. Настройка сброса кэша — отдельная задача.

## 4. Бэкап до запуска

`backup.sh` по `ops/postgres/vps/README.md`. Без свежего бэкапа живой запуск не делается.

## 5. Доставка `arbuz.json`, затем dry-run без записи

`arbuz.json` создаёт Owner на своей рабочей станции отдельной ручной процедурой Arbuz (`pipeline/scripts/arbuz-manual-run.sh`,
`pipeline/src/cli/arbuz-manual.ts`; её порядок, учётные данные и параметры в репозиторий не вносятся). Ассистент этот шаг
не выполняет. Файл нужен **свежий**: не старше 36 ч на момент `pnpm sync` (`SYNC_MAX_SOURCE_AGE_HOURS`), поэтому его доставляют
непосредственно перед dry-run и перед живым запуском, и повторно, если между ними прошло больше суток.

На рабочей станции (путь к файлу — каталог источников вашего запуска):

```bash
sha256sum arbuz.json
scp arbuz.json <пользователь>@<сервер>:/tmp/arbuz.json
```

На сервере (root-оболочка), значения SHA-256 должны совпасть:

```bash
sha256sum /tmp/arbuz.json
install -o 10002 -g 10002 -m 640 /tmp/arbuz.json /var/lib/shymkent/sync/sources/arbuz.json
rm /tmp/arbuz.json
```

Файл не проверяется при копировании: формат, дубликаты `sourceProductId`, возраст и соответствие каждого товара утверждённой
карточке словаря проверит dry-run ниже. Для Arbuz товар без утверждённого соответствия — ошибка (`ARBUZ: source product … has no
approved dictionary mapping`), бандл не строится, ничего не публикуется. Такой файл замените, а словарь пополняйте отдельной задачей
и новым образом.

Остальные источники (`magnum.json`, `gramad.json`, `fmart.json`) для dry-run берутся из `/var/lib/shymkent/sync/sources/` (владелец `10002`).
Если их нет, их создаёт живой запуск; для dry-run без живого запуска положите проверенные файлы так же, как `arbuz.json`. Затем:

```bash
export SYNC_IMAGE=<загруженный тег> SYNC_DATA_DIR=/var/lib/shymkent/sync
cd /var/lib/shymkent/release/sync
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
| `0` | три скрапера (Magnum, Gramad, F-Mart) удачны, snapshot опубликован. Заранее положенные источники (`arbuz.json`) скриптом не проверяются: возраст файла контролирует только лимит 36 ч в `pnpm sync` |
| `1` | ошибка sync/ingest или упали все скраперы; ничего не опубликовано, на сайте прежние цены |
| `3` | опубликовано, но часть сетей взята из прошлого удачного файла (`[sync] stale stores: …`) |
| `4` | опубликовано, очистка старых snapshot упала (`[sync] retention failed`) |

Файлы прогонов: `/var/lib/shymkent/sync/runs/daily-<UTC>.json` (статус, коды по сетям, `published`, `retention`).
Источники с IP дата-центра могут вести себя иначе; расхождения фиксируются в отчёте, обходы в репозиторий не добавляются.

## 7. Проверка после запуска

`ops/postgres/vps/verify.sh`; повторный `backup.sh` (бэкап после загрузки); проверка сайта разработчиком (ответ `/api/szpt` не пуст).

## 8. Расписание (этап 3, включается только по «да» Owner)

Два запуска в сутки: 09:00 и 15:00 по Шымкенту (UTC+5), то есть 04:00 и 10:00 UTC. Раньше 09:00 не запускаем: пока
магазин Gramad в сервисе доставки закрыт, источник отдаёт неполный каталог (с 4 по 8 декабря 2026 все прогоны в 06:00 и 00:00
не прошли проверку покрытия Gramad, дневные проходили). Зона записана в самом выражении
(`OnCalendar=*-*-* 04:00:00 UTC`), поэтому расписание не зависит от часового пояса хоста. `Persistent=false`: пропущенный
из-за простоя запуск не догоняется, прогон начинают только таймер или вы вручную.

**Условие каждого запуска: свежий `arbuz.json` (не старше 36 ч).** Расписание не собирает Arbuz (сбор ручной, шаг 5), а `ingest`
требует прогон всех четырёх сетей. Решение Owner: файл доставляется вручную перед окном. При двух запусках в сутки файл
нужно обновлять не реже чем раз в 36 часов, иначе запуск завершится кодом 1 до публикации, и на сайте останутся прежние цены.
`SYNC_STORES` остаётся в `sync.env` (четыре сети), в юнит он не вынесен.

Установка (root-оболочка на сервере; юниты едут во втором архиве шага 1 вместе с compose, распаковываются в `/var/lib/shymkent/release/sync`):

```bash
install -m 644 /var/lib/shymkent/release/sync/shymkent-sync.service /etc/systemd/system/shymkent-sync.service
install -m 644 /var/lib/shymkent/release/sync/shymkent-sync.timer /etc/systemd/system/shymkent-sync.timer
printf 'SYNC_IMAGE=%s
' 'shymkent-sync:<загруженный тег>' > /etc/shymkent/sync/image.env
chmod 600 /etc/shymkent/sync/image.env
systemctl daemon-reload
systemd-analyze verify /etc/systemd/system/shymkent-sync.service /etc/systemd/system/shymkent-sync.timer
```

Тег образа лежит в `image.env` (не секрет): новый образ = правка одной строки, юнит не меняется. Установка юнитов ничего не запускает.
Пробный запуск вручную (скрап и запись в БД, только по «да» Owner): `systemctl start shymkent-sync.service`; он ждёт конца запуска.

Включение расписания (только по «да» Owner, после бэкапа и свежего `arbuz.json`):

```bash
systemctl enable --now shymkent-sync.timer
systemctl list-timers shymkent-sync.timer
```

Состояние и код выхода:

```bash
systemctl status shymkent-sync.service --no-pager
systemctl show shymkent-sync.service -p Result -p ExecMainStatus -p ExecMainExitTimestamp
journalctl -u shymkent-sync.service -n 40 --no-pager
```

`ExecMainStatus` — код из таблицы шага 6 (0, 1, 3, 4). Любой ненулевой код оставляет юнит в состоянии `failed`
(`systemctl --failed`): коды 3 и 4 означают «опубликовано, но есть замечание» и намеренно не маскируются под успех.
`TimeoutStartSec=20min`; запуск обычно занимает около двух минут. Пока запуск идёт, второй не стартует (фиксированное имя
контейнера `shymkent-sync-run`). `Nice`/`IOSchedulingClass=idle` относятся к клиенту docker; сам контейнер ограничен compose
(1 CPU, 1 ГиБ).

Выключение и откат расписания: `systemctl disable --now shymkent-sync.timer`; убрать юниты: удалить два файла из
`/etc/systemd/system/` и `image.env`, затем `systemctl daemon-reload`. Данные, БД и образ не затрагиваются.
Расписание бэкапа и внешней копии — отдельная задача после этапа 3.

## Откат

Sync ничего не меняет вне тома и БД. Остановить прогон: `docker stop <контейнер>` (запись на этапе публикации транзакционна, неполный
снимок не публикуется). Убрать sync: `docker image rm <тег>`, каталог `/var/lib/shymkent/sync` и `/etc/shymkent/sync`.
Опубликованный снимок откатывается только по отдельному решению Owner (восстановление из бэкапа). БД и приложение не затрагиваются.

## Чего не делать

Не включать таймер без «да» Owner, не менять nginx и приложение, не запускать скрап без «да» Owner, не добавлять
`GEMINI_API_KEY*`, не выводить `sync.env`, не собирать образ на VPS, не копировать данные и секреты других городов.
