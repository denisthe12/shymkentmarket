# Ежедневный бэкап БД Шымкента в Backblaze B2

**Статус: не установлено.** Ничего из этого каталога не работает на сервере, пока Owner не выполнит
«Выкатку». Дизайн: `docs/superpowers/specs/2026-12-13-offsite-backup-b2-design.md`, отчёт:
`docs/production/reports/SHYMKENT_OFFSITE_BACKUP_REPORT.md`. Зона Backend 2.

> Все действия в панели B2 и на сервере выполняет **Owner**, по одному «да» на шаг. Ключи и пароли не
> попадают в чат, репозиторий и логи. Команды с ключами выполняйте в обычном окне PowerShell, **не** в панели
> Terminal приложения Claude: её содержимое ассистент может прочитать. Репозиторий публичный: имя бакета,
> ID ключа и имя сервера есть только на сервере и у Owner.

## Что делает

Каждый день в **03:30 UTC** (08:30 Шымкент) `offsite-backup.sh`:

1. вызывает установленный `ops/postgres/vps/backup.sh`: зашифрованная пара `.dump.gpg` + `.dump.gpg.json`
   в `/var/backups/shymkent/auto`;
2. загружает пару в B2: всегда в `daily/`, в `weekly/` и `monthly/` — если за текущую ISO-неделю и месяц (UTC)
   там ещё нет полной пары (пропущенный запуск догоняется следующим);
3. только после всех успешных загрузок оставляет в `auto/` 7 свежих пар; ручные дампы не трогает;
4. пишет `status.json`: по нему строку «Бэкап» показывают дневной отчёт (10:30 UTC) и `shymkent-status`.

Скрипт ничего не удаляет и не перезаписывает в B2. Старые копии убирает сам B2 по правилам жизненного цикла.

| Слой | Виден | Копий при полном наборе | Удаляется через |
| --- | --- | --- | --- |
| `daily/` | 14 дней | 14 | ещё 7 дней после скрытия |
| `weekly/` | 56 дней | 8 | ещё 7 дней |
| `monthly/` | 365 дней | 12 | ещё 7 дней |

Коды выхода: `0` успех, `1` сбой (`offsite_backup:FAIL dump|list|upload|rotate`, записан в `status.json`),
`64` неверная или неполная настройка (ничего не изменено).

## Файлы на сервере

| Путь | Что | Владелец, права |
| --- | --- | --- |
| `/var/lib/shymkent/release/backup` | скрипт и юниты из release-архива | root, 0700 |
| `/var/lib/shymkent/release/ops/postgres/vps/backup.sh` | уже установлен вместе с БД | — |
| `/etc/shymkent/backup/backup.env` | не секрет | root, 0600 |
| `/etc/shymkent/backup/b2.env` | **секрет**: ключ B2 | root, 0600 |
| `/var/backups/shymkent/auto` | 7 последних автоматических пар | root, 0700 |
| `/var/lib/shymkent/backup/state/status.json` | состояние для отчёта | каталог `root:10002` 0750, файл 0640 |
| `/etc/systemd/system/shymkent-backup.{service,timer}` | юниты | root, 0644 |

## 1. Настройка B2 (веб-панель, до всего остального)

1. Аккаунт Backblaze B2, регион на выбор.
2. **Caps & Alerts:** дневной лимит хранения **$0**, письма на 75 % и 100 %. До создания бакета и ключей.
3. Бакет: **Private**, **Object Lock включить при создании** (позже нельзя). В настройках бакета — Object Lock,
   срок по умолчанию **Governance, 14 дней**. Не Compliance: при ошибке настройки мастер-ключ должен уметь снять блокировку.
4. Lifecycle Settings → Custom, ровно три правила (hide после загрузки → delete после hide):

   | File name prefix | Days from uploading to hiding | Days from hiding to deleting |
   | --- | --- | --- |
   | `daily/` | 14 | 7 |
   | `weekly/` | 56 | 7 |
   | `monthly/` | 365 | 7 |

   **Никогда не добавляйте правило с пустым префиксом:** оно удалит всё.

## 2. Ключ приложения (B2 CLI на рабочей станции, не веб-панель)

Веб-панель даёт только готовые наборы прав (Read and Write, Read Only, Write Only) и не позволяет выбрать их
по одному. Серверу нужен ключ **без `deleteFiles`**, поэтому он создаётся командой. Понадобится мастер-ключ
(панель → Application Keys → Master Application Key; он остаётся только у Owner). Подставьте имя бакета:

```powershell
docker run --rm -it --entrypoint sh backblazeit/b2:5.0.4@sha256:6ca3265302668b06c59ce322c04e67d1ad1c526eb7646a64192fbb6a70c74dda -c 'b2v5 account authorize && b2v5 key create --bucket ИМЯ-БАКЕТА shymkent-backup-server listBuckets,listFiles,writeFiles && b2v5 key list --long'
```

`account authorize` спросит ID и ключ (мастер), `key create` напечатает **keyID и applicationKey нового
ключа** — они показываются один раз. В строке `shymkent-backup-server` списка `key list --long` должны быть
ровно `listBuckets,listFiles,writeFiles`: без `deleteFiles`, `writeBuckets`, `writeBucketRetentions`,
`writeFileRetentions`, `bypassGovernance`. Это и есть проверка прав ключа. Контейнер после выхода удаляется
вместе с сохранённой авторизацией мастер-ключом. Вывод этой команды в чат не копируйте.

Затем файл ключа на рабочей станции (Блокнот, три строки, значения свои):

```powershell
notepad $env:USERPROFILE\b2.env
```

```
RCLONE_CONFIG_B2_TYPE=b2
RCLONE_CONFIG_B2_ACCOUNT=keyID
RCLONE_CONFIG_B2_KEY=applicationKey
```

## 3. Артефакты (готовит ассистент на рабочей станции из чистого `main`)

```bash
git archive --format=tar.gz -o shymkent-backup-ops.tar.gz HEAD:ops/backup/shymkent \
  offsite-backup.sh shymkent-backup.service shymkent-backup.timer
git archive --format=tar.gz -o shymkent-monitor-ops.tar.gz HEAD:ops/monitor/shymkent \
  compose.monitor.yml shymkent-monitor.service shymkent-report.service
docker build -f ops/monitor/shymkent/Dockerfile -t shymkent-monitor:<дата>-<sha12> .
docker save shymkent-monitor:<дата>-<sha12> | gzip > shymkent-monitor.tar.gz

docker pull rclone/rclone:1.76.1@sha256:62dae32d3bf7a5d665b6bdb184ae8a154f94a4ef3481de0172d9f25768166134
docker tag rclone/rclone@sha256:62dae32d3bf7a5d665b6bdb184ae8a154f94a4ef3481de0172d9f25768166134 shymkent-rclone:1.76.1
docker save shymkent-rclone:1.76.1 | gzip > shymkent-rclone.tar.gz

sha256sum shymkent-backup-ops.tar.gz shymkent-monitor-ops.tar.gz shymkent-monitor.tar.gz shymkent-rclone.tar.gz ops/status/shymkent_status.py
```

`RCLONE_IMAGE` на сервере — локальный тег `shymkent-rclone:1.76.1`: после `docker load` ссылка по digest не
работает, поэтому digest закрепляется здесь, при скачивании. Скрипт запускает образ с `--pull never`.

## 4. Выкатка (сервер, root-оболочка `sudo -i`; по одному «да» на шаг)

**4.1. Ключ — первым.** Файл копируется в домашнюю папку вашего пользователя (не в `/tmp`, который читают все
службы сервера) и сразу убирается под root. С рабочей станции:

```powershell
scp $env:USERPROFILE\b2.env <пользователь>@<сервер>:b2.env
```

Сразу на сервере (Windows-переводы строк убираются; проверка печатает только имена и длины):

```bash
SRC="$(getent passwd "${SUDO_USER:-root}" | cut -d: -f6)/b2.env"
chmod 600 "$SRC"
install -d -o root -g root -m 700 /etc/shymkent/backup
tr -d '\r' < "$SRC" | install -o root -g root -m 600 /dev/stdin /etc/shymkent/backup/b2.env && rm "$SRC"
awk -F= '/^RCLONE_CONFIG_B2_(TYPE|ACCOUNT|KEY)=/{print $1": "length($0)-length($1)-1; next}{print "посторонняя строка "NR}' /etc/shymkent/backup/b2.env
```

Ожидаем три строки с длинами больше нуля. Удалите `b2.env` и на рабочей станции:
`Remove-Item $env:USERPROFILE\b2.env`.

**4.2. Доставка артефактов** (с рабочей станции `scp` пяти файлов из раздела 3 в `/tmp/`), затем на сервере:

```bash
cd /tmp && sha256sum shymkent-backup-ops.tar.gz shymkent-monitor-ops.tar.gz shymkent-monitor.tar.gz shymkent-rclone.tar.gz shymkent_status.py
```

Значения должны совпасть с рабочей станцией.

```bash
gunzip -c /tmp/shymkent-rclone.tar.gz | docker load && gunzip -c /tmp/shymkent-monitor.tar.gz | docker load
```

**4.3. Каталоги, скрипт, настройки:**

```bash
install -d -o root -g root -m 700 /var/lib/shymkent/release/backup /var/backups/shymkent/auto
install -d -o root -g root -m 755 /var/lib/shymkent/backup
install -d -o root -g 10002 -m 750 /var/lib/shymkent/backup/state
tar -xzf /tmp/shymkent-backup-ops.tar.gz -C /var/lib/shymkent/release/backup
test -x /var/lib/shymkent/release/ops/postgres/vps/backup.sh && echo "backup.sh есть"
```

```bash
read -r -p 'Имя бакета: ' BUCKET
RECIPIENT=$(gpg --homedir /etc/shymkent/gpg --list-keys --with-colons | awk -F: '/^fpr:/{print $10; exit}')
printf '%s\n' BACKUP_SCRIPT=/var/lib/shymkent/release/ops/postgres/vps/backup.sh PG_CONTAINER=shymkent-postgres \
  BACKUP_GPG_HOME=/etc/shymkent/gpg "BACKUP_GPG_RECIPIENT=$RECIPIENT" "B2_BUCKET=$BUCKET" RCLONE_IMAGE=shymkent-rclone:1.76.1 \
  > /etc/shymkent/backup/backup.env
chmod 600 /etc/shymkent/backup/backup.env && cat /etc/shymkent/backup/backup.env
```

**4.4. Проверка отказа удаления** (синтетический файл; он заблокирован Object Lock 14 дней и сам уйдёт по
правилу `daily/`):

```bash
. /etc/shymkent/backup/backup.env && mkdir -p /tmp/rollout-check && date -u > /tmp/rollout-check/rollout-check.txt
docker run --rm --pull never --env-file /etc/shymkent/backup/b2.env -v /tmp/rollout-check:/check:ro "$RCLONE_IMAGE" \
  copyto /check/rollout-check.txt "b2:$B2_BUCKET/daily/rollout-check.txt" && echo "загрузка OK"
docker run --rm --pull never --env-file /etc/shymkent/backup/b2.env "$RCLONE_IMAGE" \
  deletefile --b2-hard-delete "b2:$B2_BUCKET/daily/rollout-check.txt" && echo "ОШИБКА: ключ смог удалить" || echo "отказ: OK"
rm -rf /tmp/rollout-check
```

Без `--b2-hard-delete` rclone только **скрывает** файл, а это `writeFiles` разрешает — такая проверка ничего
не доказывает. Ожидаем `загрузка OK` и `отказ: OK`. Если загрузка отказала из-за прав, добавьте ключу только
`readFiles` (новый ключ той же командой). Отсутствие `deleteFiles` у ключа подтверждает список из шага 2:
одного отказа мало, свежий файл защищает и Object Lock.

**4.5. Юнит и первый запуск:**

```bash
install -m 644 /var/lib/shymkent/release/backup/shymkent-backup.service /var/lib/shymkent/release/backup/shymkent-backup.timer /etc/systemd/system/
systemctl daemon-reload && systemctl start shymkent-backup.service
journalctl -u shymkent-backup.service -n 5 --no-pager -o cat
cat /var/lib/shymkent/backup/state/status.json
```

Ожидаем `offsite_backup:PASS … counts=1/1/1 missing=0`, а в панели B2 — пару файлов в каждом из трёх слоёв.

**4.6. Проба восстановления** этой копии на рабочей станции (раздел 6) → `restore_drill:PASS`. Обязательна.

**4.7. Отчёт и `shymkent-status`.** Сначала юниты (лишняя переменная старому compose не мешает), потом compose:
он требует `BACKUP_STATE_DIR` для **обоих** сервисов, без нового `shymkent-monitor.service` перестанет
запускаться и монитор API.

```bash
tar -xzf /tmp/shymkent-monitor-ops.tar.gz -C /tmp shymkent-monitor.service shymkent-report.service
install -m 644 /tmp/shymkent-monitor.service /tmp/shymkent-report.service /etc/systemd/system/
systemctl daemon-reload
tar -xzf /tmp/shymkent-monitor-ops.tar.gz -C /var/lib/shymkent/release/monitor compose.monitor.yml
cp /etc/shymkent/monitor/image.env /root/monitor-image.env.previous
```

Впишите новый тег в `/etc/shymkent/monitor/image.env` (`MONITOR_IMAGE=shymkent-monitor:<дата>-<sha12>`), затем:

```bash
systemctl start shymkent-monitor.service; systemctl start shymkent-report.service
install -o root -g root -m 0755 /tmp/shymkent_status.py /usr/local/sbin/shymkent-status
python3 -I -B /usr/local/sbin/shymkent-status
```

В Telegram — отчёт со строкой `⚠️ Бэкап: … копий 1/1/1 (идёт накопление)`.

**4.8. Таймер** (отдельное «да»):

```bash
systemctl enable --now shymkent-backup.timer && systemctl list-timers 'shymkent-*' --no-pager
```

На следующий день проверьте строку «Бэкап» в отчёте 10:30 UTC и `shymkent-status`.

## 5. Откат

`systemctl disable --now shymkent-backup.timer`. Файлы в B2 и `auto/` остаются; ключ при необходимости
отзывается в панели B2. Монитор: вернуть прежний тег из `/root/monitor-image.env.previous` в `image.env`
(новый compose можно оставить, пока существует каталог состояния бэкапа).

## 6. Проба восстановления (раз в месяц, после 1-го числа; рабочая станция)

Из панели B2 скачайте свежую пару из `monthly/` (`.dump.gpg` и `.dump.gpg.json`) в папку `shymkent-drill` в
домашнем каталоге. **Не в клон репозитория:** он публичный. В Git Bash, с приватным ключом; `<клон>` — путь к
репозиторию (образ — тот же, что в `ops/postgres/vps/README.md`):

```bash
cd "$HOME/shymkent-drill"
DRILL_PG_IMAGE='postgres:17.12@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9' \
BACKUP_FILE="$PWD/shymkent-<метка>.dump.gpg" GPG_HOME="$HOME/.gnupg" bash <клон>/ops/postgres/vps/restore-drill.sh
```

Ожидаем `restore_drill:PASS`.

## 7. Если отчёт показывает ❌

| Строка | Что делать |
| --- | --- |
| `status.json не найден` | запуска ещё не было, нет каталога состояния или он не примонтирован в отчёт |
| `последний успешный … (сбой: …)` | `journalctl -u shymkent-backup.service -n 20`. `dump` — база или GPG; `list`/`upload` — сеть, ключ, лимит B2; `rotate` — локальный диск. Вывод rclone скрыт намеренно: для разбора повторите команды из шага 4.4 с `lsf "b2:$B2_BUCKET/daily/"` |
| `последний успешный …` без причины | таймер не срабатывал: `systemctl list-timers`, `systemctl --failed` |
| `в B2 пропало копий: N` | **срочно.** Возможно, файлы скрыли украденным ключом. До удаления есть 7 дней: в панели B2 (мастер-ключ Owner) откройте версии файлов, удалите hide-маркеры, отзовите ключ сервера и создайте новый |

Строка про пропажу держится, пока не выйдет срок пропавших копий.

## Чего эта защита не ловит

- Ключ сервера может **загрузить новую версию поверх** старого имени. Прежняя версия защищена Object Lock
  14 дней с загрузки; для копий старше — удалится через 7 дней. Проверка пропаж сравнивает только имена и этого
  не видит: такую подмену покажет проба восстановления (в панели B2 берите предыдущую версию файла).
- Тот, кто получил root на сервере, может подделать `status.json` и отчёт. Копии в B2 это не удаляет, но
  раз в месяц смотрите панель B2 сами.

## Проверки без сети

```bash
node --test ops/backup/shymkent/offsite-backup.test.mjs ops/backup/shymkent/units.test.mjs
```

Тесты скрипта работают с заглушками вместо `backup.sh`, rclone и B2 и пропускаются на файловых системах без
`chmod` (Windows): их выполняет группа `ops` в Linux.
