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
| `shymkent-sync.service`, `shymkent-sync.timer` | VPS | Юниты systemd этапа 3: один запуск sync и расписание 10:00 и 15:00 по Шымкенту (05:00 и 10:00 UTC). Раздел 8. |
| `Dockerfile.arbuz` | рабочая станция | Отдельный образ скрапа Arbuz: Node 24 + pnpm 10.32.1 + Chromium Playwright в `/opt/pw-browsers`, пользователь `10002:10002`, коммит сборки в `ARBUZ_RUN_HEAD`. Без БД, `ingest`, словаря и секретов. Раздел 9. |
| `compose.arbuz.yml` | VPS | Проект `shymkent-arbuz`, сервис `arbuz`: без `env_file`, без сети БД, корень read-only, `cap_drop: ALL`, 1,5 ГиБ, 1 CPU, `shm_size` 512 МБ, `pids_limit` 256. Раздел 9. |
| `shymkent-arbuz.service`, `shymkent-arbuz.timer` | VPS | Серверный скрап Arbuz раз в сутки в 07:00 по Шымкенту (02:00 UTC) с повторами. Раздел 9. |
| `*.test.mjs` | рабочая станция | `image` и `image-arbuz` (содержимое и права образов), `compose` и `compose-arbuz`, `schedule` и `schedule-arbuz` (юниты и таймеры), `arbuz-run` (скрипт скрапа на синтетическом кандидате), `e2e` (одноразовая БД: sources → `pnpm sync` → `ingest` → снимок). |

Запуск ничего не пишет вне тома `/data` (`sources/`, `sync/`, `runs/`) и `/tmp`. Словарь `data/mapping` запечён в образ:
изменение словаря = новый образ.

## Важно: обязательны все четыре сети

`ingest` требует прогон источника для **каждой** сети, зарегистрированной в БД (`MAGNUM`, `GRAMAD`, `FMART`, `ARBUZ`),
иначе отказ `ingestion stores mismatch`: бандл из трёх сетей не опубликуется. `daily-sync.sh` скрапит только три сети,
поэтому `sources/arbuz.json` должен лежать в каталоге данных заранее и быть не старше `SYNC_MAX_SOURCE_AGE_HOURS`
(36 ч). Файл собирает серверный скрап Arbuz (раздел 9, отдельный контейнер и таймер); ручная процедура (`arbuz-manual-run.sh`,
доставка `scp`, шаг 5) остаётся запасным путём. Пока свежего `arbuz.json` нет, публикация невозможна (правило «fail closed»
не менялось).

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

В штатном режиме `arbuz.json` собирает на сервере контейнер скрапа Arbuz (раздел 9); тогда доставка `scp` ниже не нужна. Запасной
путь, если серверный скрап не включён или отказал: Owner собирает файл на рабочей станции ручной процедурой
(`pipeline/scripts/arbuz-manual-run.sh`, `pipeline/src/cli/arbuz-manual.ts`) и доставляет его, как описано ниже. Живой запуск
скрапа Arbuz (сервер или станция) делает только Owner, по отдельному «да»; ассистент готовит код и команды и не запускает его.
Файл нужен **свежий**: не старше 36 ч на момент `pnpm sync` (`SYNC_MAX_SOURCE_AGE_HOURS`), поэтому при ручной доставке его
кладут непосредственно перед dry-run и перед живым запуском, и повторно, если между ними прошло больше суток.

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

Файл не проверяется при копировании: формат, дубликаты `sourceProductId`, возраст и соответствие товаров утверждённым
карточкам словаря проверит dry-run ниже. Товар Arbuz без **утверждённой** карточки (карточки нет или она `pending`) пропускается:
в бандл он не попадает, а число пропущенных выводится строкой `[sync] arbuz skipped unmapped: N`, пишется в
`skipped-unmapped.json` рядом с `bundle.json` и в ключ `skippedUnmapped` файла прогона `runs/daily-<UTC>.json`. Если пропущено
**более 20%** товаров файла, sync падает (`ARBUZ: skipped N of M products without approved dictionary mapping (limit 20%)`),
публикации нет: так ловится словарь не от той сети или сломанный формат id. Остальные три сети публикуются и при пропусках. Но `ingest` имеет собственную защиту (`INGEST_MAX_STORE_DROP_PERCENT=10`): если пропущено больше 10% прежде опубликованных товаров Arbuz, публикация отклоняется целиком, для всех четырёх сетей. Действует более строгий из двух порогов. При превышении лимита 20% sync всё равно записывает `unmapped.json` и `skipped-unmapped.json`: по ним готовится PR со словарём.
Такие товары появятся на сайте после отдельной задачи со словарём и нового образа sync (словарь запечён в образ).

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

Два запуска в сутки: 10:00 и 15:00 по Шымкенту (UTC+5), то есть 05:00 и 10:00 UTC. Раньше 10:00 не запускаем: пока
магазин Gramad в сервисе доставки закрыт, источник отдаёт неполный каталог (с 4 по 8 декабря 2026 все прогоны в 06:00 и 00:00
не прошли проверку покрытия Gramad, дневные проходили; в 09:00 с 10 по 21 декабря 2026 Gramad не прошёл 4 раза из 12, в 15:00
ни разу). Помогает ли запуск в 10:00, ещё не проверено. Зона записана в самом выражении
(`OnCalendar=*-*-* 05:00:00 UTC`), поэтому расписание не зависит от часового пояса хоста. `Persistent=false`: пропущенный
из-за простоя запуск не догоняется, прогон начинают только таймер или вы вручную.

**Условие каждого запуска: свежий `arbuz.json` (не старше 36 ч).** Сам sync Arbuz не собирает, а `ingest` требует прогон всех
четырёх сетей. Файл обновляет серверный скрап Arbuz (раздел 9, 02:00 UTC, за три часа до первого sync); пока он не включён, файл
доставляется вручную перед окном (шаг 5). Если файл старше 36 часов, запуск завершится кодом 1 до публикации, и на сайте останутся
прежние цены (правило «fail closed» не менялось). `SYNC_STORES` остаётся в `sync.env` (четыре сети), в юнит он не вынесен.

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

## 9. Серверный скрап Arbuz (включается только по «да» Owner)

Отдельный контейнер собирает `sources/arbuz.json` раз в сутки; образ sync остаётся без браузера. Таймер: 07:00 по Шымкенту
(`OnCalendar=*-*-* 02:00:00 UTC`), за три часа до первого sync. Те же защиты, что у ручного скрапера, без ослаблений: потолок
150 запросов, 30 страниц на категорию, 13 минут на сервере (не больше прежних 20 и меньше потолка юнита в 15, чтобы медленный прогон завершался сам, а не убивался), 19 листьев SZPT, остановка на challenge и на 401/403/429 без обходов,
отклонение файла при падении числа товаров более чем на 10% к принятой базе. Секретов у скрапа нет (`env_file` отсутствует).

Результат ставится в `sources/arbuz.json` атомарно (временный файл рядом, `mv -T`, права `0640`) и только после полностью принятого
прогона; при любом сбое прежний файл остаётся байт-в-байт. Состояние скрапа лежит в томе: `arbuz/baselines` (принятая база),
`arbuz/runs/arbuz-szpt-run-<UTC>-XXXXXXXX` (лог `run.log`, 7 последних; каталог неудачного прогона сохраняется для разбора
(лог, чекпоинт); возобновления серверного прогона нет, следующий запуск начинает новый).

| Код | Значение | Повтор |
| --- | --- | --- |
| `0` | новый `arbuz.json` установлен | нет |
| `1` | сбой, который имеет смысл повторить (сеть, таймаут, потеря сессии) | да: через 20 мин, всего до трёх запусков |
| `2` | конфигурация (нет/неверный `ARBUZ_RUN_HEAD`, `CI`, каталог, второй одновременный запуск) | нет |
| `3` | отказ источника (challenge, 401/403/429, в том числе посреди сбора, активный `Retry-After`) или отклонение результата защитами приёмки (падение числа товаров более чем на 10%, дрейф каталога, покрытие) | **нет, нужен человек**; скрипт создаёт метку `arbuz/access-stop`, и пока Owner её не удалит, следующие запуски (в том числе завтрашний таймер) выходят с кодом 3 без обращения к источнику |

Худший случай в 02:00 UTC: три попытки по 15 минут и две паузы по 20 минут заканчиваются к 03:25 UTC, до sync в 05:00 UTC. Перед
каждым стартом юнит проверяет, что контейнер `shymkent-sync-run` не работает (иначе не стартует и пишет причину): скрап и sync
не идут одновременно (память сервера). После трёх неудачных стартов за три часа systemd отказывает в новом старте до конца окна;
для осознанного ручного запуска: `systemctl reset-failed shymkent-arbuz.service`.

Установка (рабочая станция → VPS; на VPS ничего не собирается). Сборка только с чистого дерева на нужном коммите,
коммит сборки передаётся build-arg и запоминается в образе (`ARBUZ_RUN_HEAD`); сборка без него завершается ошибкой:

```bash
test -z "$(git status --porcelain)" || { echo "dirty tree"; exit 1; }
HEAD_SHA=$(git rev-parse HEAD)
TAG=shymkent-arbuz:$(date -u +%Y%m%d)-$(git rev-parse --short=12 HEAD)
docker build -f ops/sync/shymkent/Dockerfile.arbuz --build-arg ARBUZ_RUN_HEAD="$HEAD_SHA" -t "$TAG" .
docker save "$TAG" | gzip > shymkent-arbuz.tar.gz
sha256sum shymkent-arbuz.tar.gz
tar czf shymkent-arbuz-ops.tar.gz -C ops/sync/shymkent compose.arbuz.yml shymkent-arbuz.service shymkent-arbuz.timer
sha256sum shymkent-arbuz-ops.tar.gz
```

Образ занимает около 1,9 ГБ на диске (Chromium с системными библиотеками); чистить образы и build cache на сервере не требуется
при 24 ГБ свободного места. Оба архива доставляются `scp` в `/tmp`, на сервере сверяются SHA-256, образ загружается
`gunzip -c /tmp/shymkent-arbuz.tar.gz | docker load`, архив ops распаковывается в `/var/lib/shymkent/release/sync`
(рядом с compose sync). Затем, в root-оболочке:

```bash
install -d -o 10002 -g 10002 -m 700 /var/lib/shymkent/sync/arbuz
printf 'ARBUZ_IMAGE=%s\n' 'shymkent-arbuz:<загруженный тег>' > /etc/shymkent/sync/arbuz-image.env
chmod 600 /etc/shymkent/sync/arbuz-image.env
install -m 644 /var/lib/shymkent/release/sync/shymkent-arbuz.service /etc/systemd/system/shymkent-arbuz.service
install -m 644 /var/lib/shymkent/release/sync/shymkent-arbuz.timer /etc/systemd/system/shymkent-arbuz.timer
systemctl daemon-reload
systemd-analyze verify /etc/systemd/system/shymkent-arbuz.service /etc/systemd/system/shymkent-arbuz.timer
```

Установка юнитов ничего не запускает. Порядок включения, каждый шаг по отдельному «да» Owner:

0. Принятая база. Каталог `arbuz/baselines` на сервере пуст, а без базы защита «падение более чем на 10%» молчит, поэтому скрипт отказывает с кодом 2 (`no accepted baseline`). Доставьте `accepted-*.json` с рабочей станции (владелец `10002`, права `0600`, каталог `0700`) или, один раз и осознанно, запустите первый раз без базы: `docker compose -f compose.arbuz.yml run --rm -e ARBUZ_ALLOW_NO_BASELINE=1 --name shymkent-arbuz-run arbuz` вместо шага 1 ниже. Юнит этот флаг никогда не задаёт.
1. Первый запуск вручную (живой скрап, обращение к источнику): `systemctl start shymkent-arbuz.service`; команда ждёт конца запуска. Юнит с `Restart=on-failure`: при коде 1 он сам повторит запуск через 20 минут (до трёх стартов), а одобрен один запуск. Если первый запуск не удался, сразу `systemctl stop shymkent-arbuz.service` (останавливает и отложенные повторы) и разбор по журналу.
   Таймер не убивает параллельный ручной `docker compose run`: юнит не удаляет контейнер принудительно, и при живом `shymkent-arbuz-run` его старт завершается ошибкой имени.
   Проверка: `systemctl show shymkent-arbuz.service -p Result -p ExecMainStatus`, `ls -l /var/lib/shymkent/sync/sources/arbuz.json`
   (владелец `10002`, права `-rw-r-----`, свежее время), `journalctl -u shymkent-arbuz.service -n 60 --no-pager`.
2. Dry-run sync на новом файле (шаг 5), отчёт ассистенту: сколько товаров пропущено (`skipped unmapped`).
3. `systemctl enable --now shymkent-arbuz.timer`; `systemctl list-timers shymkent-arbuz.timer`.

**Сбой источника.** Код 3 означает, что Arbuz отказал серверу (например, challenge для IP дата-центра, чего у рабочей станции
может не быть). Повторов нет (ни сегодня, ни завтра, пока Owner не удалит метку `/var/lib/shymkent/sync/arbuz/access-stop` после разбора), обходы не добавляются: прежний файл остаётся годным 36 часов, дальше нужен человек (ручная процедура,
шаг 5, или решение Owner). Решает только первый ручной запуск: если сервер получает отказ сразу, автоматизация на этом сервере
невозможна. Сигнал о сбое: `systemctl --failed`, журнал юнита, `ExecMainStatus`; после выката мониторинга ([`ops/monitor/README.md`](../../monitor/README.md)) итог прогонов sync и строка про Arbuz приходят ежедневным отчётом в Telegram, а `shymkent-status` показывает всё одной командой.

**Остановка.** `systemctl stop shymkent-arbuz.service` останавливает контейнер за 10 секунд docker (корректного закрытия Chromium
не гарантирует); при следующем запуске каталог прогона создаётся заново, прежний `arbuz.json` не меняется.

**Откат:** `systemctl disable --now shymkent-arbuz.timer`; ручная процедура (шаг 5) продолжает работать. Полное удаление:
два файла юнитов из `/etc/systemd/system/` и `arbuz-image.env`, `systemctl daemon-reload`, `docker image rm <тег>`, каталог
`/var/lib/shymkent/sync/arbuz`.

## Откат

Sync ничего не меняет вне тома и БД. Остановить прогон: `docker stop <контейнер>` (запись на этапе публикации транзакционна, неполный
снимок не публикуется). Убрать sync: `docker image rm <тег>`, каталог `/var/lib/shymkent/sync` и `/etc/shymkent/sync`.
Опубликованный снимок откатывается только по отдельному решению Owner (восстановление из бэкапа). БД и приложение не затрагиваются.

## Чего не делать

Не включать таймеры (sync и Arbuz) без «да» Owner, не менять nginx и приложение, не запускать скрап (в том числе Arbuz) без «да» Owner, не добавлять
`GEMINI_API_KEY*`, не выводить `sync.env`, не собирать образ на VPS, не копировать данные и секреты других городов.
