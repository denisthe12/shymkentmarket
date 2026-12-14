# PostgreSQL Шымкента на VPS (Docker) — этап 1

Постоянный контейнер PostgreSQL 17 со схемой Шымкента, четырьмя сетями (`MAGNUM`, `GRAMAD`, `FMART`,
`ARBUZ`), ролями, проверкой и зашифрованным бэкапом с пробой восстановления.
Дизайн: `docs/superpowers/specs/2026-12-03-vps-database-design.md`. Зона Backend 2.

> Все шаги на сервере выполняет **Owner** вручную. Ассистент готовит команды и разбирает вывод,
> но не подключается к серверу и не видит ключей и паролей. Не публикуйте в репозитории, чате и
> отчётах адрес сервера, имена хостов, пароли и строки подключения: репозиторий публичный.
> Каждому шагу соответствует предпроверка (только чтение) и откат.

## Состав

| Файл | Где запускается | Что делает |
| --- | --- | --- |
| `compose.yml`, `postgres.conf` | VPS | Контейнер `shymkent-postgres`, сеть `shymkent-production`, порт БД **не публикуется**. |
| `bootstrap.sh` | VPS | Однократно: роли, миграции, логины, `ANALYZE`. На непустой БД отказывает (код 3). |
| `apply-migrations.sh` | VPS (из `bootstrap.sh` и для обновлений) | Применяет только новые миграции, ведёт `_prisma_migrations` в формате Prisma. Изменённая контрольная сумма — код 2. |
| `verify.sh` | VPS | Проверки только чтение: `PASS`/`FAIL` по строкам. |
| `backup.sh` | VPS | `pg_dump` → GPG (публичный ключ) → файл и manifest. Открытого дампа на диске нет. |
| `restore-drill.sh` | рабочая станция Owner | Расшифровка приватным ключом, восстановление в одноразовый контейнер, сверка счётчиков. |

Образ: `postgres:17.12@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9`
(тег и digest проверены 2026-12-03; обновляйте осознанно, вместе с отчётом).

Миграции применяются от суперпользователя контейнера по локальному сокету (как в CI), отдельного
логина-владельца схемы нет. Логины приложения (`shymkent_api`, `shymkent_ingest`, `shymkent_retention`)
состоят в группах `aktau_*` без права `SET`.

## 0. Предпроверка сервера (только чтение)

```bash
docker --version && docker compose version
gpg --version | head -1
ss -ltn | grep -E ':5432\b' || echo "5432 свободен"
docker ps -a --format '{{.Names}}' | grep -E '^shymkent-' || echo "имена контейнеров свободны"
docker network ls --format '{{.Name}}' | grep -E '^shymkent-' || echo "имена сетей свободны"
df -h /var/lib && free -m
systemctl is-active <соседний-сервис>
```

Если у пользователя нет доступа к `/var/run/docker.sock` (`permission denied`), шаги 1–5 выполняйте в root-оболочке
(`sudo -i`): тогда владелец файлов секретов и пользователь скриптов совпадают (root). Не добавляйте пользователя в группу
`docker` без отдельного решения Owner: это эквивалент root.

Остановитесь и согласуйте, если: `5432` занят, имена заняты, свободно меньше 5 GB, нет `gpg`
(установка пакета — отдельное согласование), соседний сервис не `active`.

## 1. Каталоги и секреты (вручную, под пользователем, который будет запускать скрипты)

UID 999 в образе `postgres` может совпадать с существующим системным пользователем хоста (`getent passwd 999` из предпроверки).
Чтобы файлы БД были недоступны этому пользователю, родительский каталог закрыт для всех, кроме root: Docker открывает bind mount
от root, а доступ чужого UID 999 обрывается на `/var/lib/shymkent`.

```bash
sudo install -d -m 700 /var/lib/shymkent
sudo install -d -o 999 -g 999 -m 700 /var/lib/shymkent/pgdata
sudo install -d -o "$(id -u)" -g "$(id -g)" -m 700 /etc/shymkent/secrets /etc/shymkent/gpg /var/backups/shymkent
```

Пароли — файлы `0600`, создаются без вывода на экран; допустимы только символы `[A-Za-z0-9_-]`, 24+ знака,
все четыре разные. Каталоги выше принадлежат пользователю, который запускает скрипты (`-o "$(id -u)"`); файлы создаёт он же — `bootstrap.sh` проверяет владельца.

```bash
umask 077
for n in pg_superuser api_password ingest_password retention_password; do
  head -c 36 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n' > "/etc/shymkent/secrets/$n"
done
```

Публичный ключ бэкапа (приватный остаётся только у Owner):

```bash
gpg --homedir /etc/shymkent/gpg --import owner-backup-public.asc
gpg --homedir /etc/shymkent/gpg --list-keys --with-colons | awk -F: '/^fpr:/{print $10; exit}'   # отпечаток
```

## 2. Доставка файлов

На рабочей станции, из корня репозитория на проверенном коммите (только allowlist путей):

```bash
git archive --format=tar.gz -o shymkent-db-release.tar.gz HEAD \
  backend/prisma/migrations backend/prisma/security ops/postgres/security ops/postgres/vps
sha256sum shymkent-db-release.tar.gz
scp shymkent-db-release.tar.gz <пользователь>@<сервер>:/tmp/
```

На сервере: сверить SHA-256 с рабочей станцией, затем

```bash
sudo install -d -m 755 /var/lib/shymkent/release
sudo tar -xzf /tmp/shymkent-db-release.tar.gz -C /var/lib/shymkent/release
```

## 3. Запуск контейнера

```bash
cd /var/lib/shymkent/release/ops/postgres/vps
export PG_IMAGE='postgres:17.12@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9'
export PGDATA_HOST_DIR=/var/lib/shymkent/pgdata SECRETS_DIR=/etc/shymkent/secrets
docker compose up -d
docker ps --filter name=shymkent-postgres --format '{{.Names}} {{.Status}} {{.Ports}}'
```

Ожидаем `(healthy)` и пустой столбец портов. Соседний сервис по-прежнему `active`, правила `ufw` и
конфиги nginx не менялись.

## 4. Схема и проверка

```bash
export PG_CONTAINER=shymkent-postgres
./bootstrap.sh     # ожидаем bootstrap:PASS
./verify.sh        # ожидаем только строки PASS и verify:PASS
```

Повторный `bootstrap.sh` отказывает с кодом 3 — это норма. Если `bootstrap.sh` прервался посередине,
БД остаётся частично созданной: **не** запускайте его снова, покажите вывод ассистенту; пересоздание
каталога данных — только отдельным «да» Owner. Новые миграции (Backend 2) на будущее применяет
`./apply-migrations.sh` (старые не повторяются).

## 5. Бэкап и проба восстановления

Ежедневные копии вне сервера по расписанию — [`ops/backup/shymkent/README.md`](../../backup/shymkent/README.md). Ниже — ручной бэкап.

Не запускайте бэкап одновременно с загрузкой цен (счётчики manifest берутся после дампа).

```bash
export BACKUP_OUTPUT_DIR=/var/backups/shymkent BACKUP_GPG_HOME=/etc/shymkent/gpg BACKUP_GPG_RECIPIENT=<отпечаток>
./backup.sh        # ожидаем backup:PASS и пару файлов .dump.gpg + .dump.gpg.json
```

Копия на рабочую станцию — **pull** (у VPS нет учётных данных чужого хранилища):

```bash
scp '<пользователь>@<сервер>:/var/backups/shymkent/shymkent-<метка>.dump.gpg*' ./
# из клона репозитория; образ тот же, что в PG_IMAGE
DRILL_PG_IMAGE='postgres:17.12@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9' \
BACKUP_FILE=$PWD/shymkent-<метка>.dump.gpg GPG_HOME=$HOME/.gnupg \
  <клон>/ops/postgres/vps/restore-drill.sh   # restore_drill:PASS
```

Условие этапа 2: один бэкап сделан и проба восстановления прошла.

## 6. Откат

- Остановить контейнер: `docker compose down` в каталоге из шага 3. Данные в `/var/lib/shymkent/pgdata` сохраняются.
- Удаление каталога данных и секретов — только отдельным «да» Owner.
- Контейнер не трогает ничего вне `shymkent-*`: соседние юниты, Docker-сети, тома, порты, `nginx`, `ufw` не меняются.

## Запрещено (общие правила проекта)

`ufw reset/disable` и любые правки правил, правки существующих конфигов nginx и сертификатов,
`apt upgrade`, перезагрузка, правка `daemon.json`, `docker system prune`, остановка или правка чужого
юнита и порта, публикация порта БД (`ports:` в compose запрещён тестом), хранение паролей и ключей
в репозитории, чате и логах, перенос данных или паролей Актау.

## Тесты (одноразовые контейнеры `postgres:17-alpine`)

```bash
node --test 'ops/postgres/vps/*.test.mjs'
```

Тесты, зависящие от прав файлов (`bootstrap`, `verify`, `backup`), пропускаются на файловых системах без
`chmod` (Windows/NTFS); запускайте их в Linux/WSL. `compose.test.mjs` требует `docker compose`.
Подключение к `scripts/ci/run-checks.mjs` — отдельное согласование Backend 1.
