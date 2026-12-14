# Ежедневный бэкап БД Шымкента в Backblaze B2 — отчёт по задаче

Baseline: `dc47c7a` (`main`). Ветка: `claude/database-backup-google-drive-f6e532`.
Дизайн: `docs/superpowers/specs/2026-12-13-offsite-backup-b2-design.md`,
план: `docs/superpowers/plans/2026-12-13-offsite-backup-b2.md`.

**Условие остановки:** код, тесты и инструкция в ветке. Push, PR и мерж — по «да» Owner. На сервере и в B2
ничего не делалось (`NOT_RUN`): выкатка — команды Owner из `ops/backup/shymkent/README.md`.

## Изменения

| Файл | Что |
| --- | --- |
| `ops/backup/shymkent/offsite-backup.sh` | дамп существующим `backup.sh`, слои `daily/weekly/monthly`, журнал загрузок и пропажи, 7 локальных пар, `status.json` |
| `ops/backup/shymkent/shymkent-backup.{service,timer}` | oneshot; 03:30 UTC, без догона |
| `ops/backup/shymkent/{offsite-backup,units}.test.mjs`, `testlib.mjs` | офлайн-тесты с заглушками `backup.sh`, rclone, `date`, `rm` |
| `ops/backup/shymkent/README.md`, `ops/postgres/vps/README.md` | инструкция Owner; ссылка из раздела бэкапа |
| `scripts/ops/sync-report.mjs` (+ тест) | строка «Бэкап» |
| `ops/monitor/shymkent/compose.monitor.yml`, `shymkent-{monitor,report}.service` (+ тесты), `ops/monitor/README.md` | `/backup` только для отчёта; `BACKUP_STATE_DIR` |
| `ops/status/shymkent_status.py` (+ тест, README) | раздел Backup, таймер, образ rclone |
| `scripts/ci/run-checks.mjs` | два новых теста в группе `ops` |

Код монитора и отчёта и `ops/status` — зона Backend 1 / Owner по `AGENTS.md`; объём изменений одобрен планом.
`backup.sh`, схема БД, sync и API не менялись.

## Отступления от плана и дизайна

1. **Ключ B2 нельзя создать в веб-панели** с правами `listBuckets, listFiles, writeFiles`: панель даёт только
   готовые наборы. README создаёт ключ через B2 CLI (официальный образ, рабочая станция).
2. **Проверка отказа удаления** делается с `--b2-hard-delete`: без него `rclone deletefile` только скрывает файл,
   что `writeFiles` разрешает.
3. `docker run` получил `--pull never`; на сервере образ называется локальным тегом `shymkent-rclone:1.76.1`
   (ссылка по digest после `docker load` не работает), digest закрепляется при скачивании.
4. `BACKUP_STATE_DIR` задан и в `shymkent-monitor.service`: compose вычисляет обязательные переменные всего
   файла, без этого монитор API перестал бы запускаться.
5. Неделя или месяц считаются закрытыми только **полной парой** (дамп и manifest).
6. Неуспешный запуск тоже записывает в журнал слои, которые успел загрузить.
7. Периоды считаются в Python-помощнике скрипта, а не через `date -d`.
8. Linux-тесты выполнялись в контейнере локального CI: WSL-дистрибутива на рабочей станции нет.

## Проверки

| Команда | Где | Результат |
| --- | --- | --- |
| `node --test ops/backup/shymkent/offsite-backup.test.mjs` | Linux-контейнер | PASS (16) |
| `node --test ops/backup/shymkent/units.test.mjs` (с `systemd-analyze verify`) | Linux-контейнер | PASS (4) |
| мутации выбора слоёв (всё загружать; дамп без manifest закрывает период) | Linux-контейнер | тесты падают, как должны |
| `node --test scripts/ops/sync-report.test.mjs ops/monitor/shymkent/units.test.mjs` | Linux-контейнер | PASS |
| `node --test ops/monitor/shymkent/compose.test.mjs ops/monitor/shymkent/image.test.mjs` | Windows + Docker | PASS (7); в контейнере CI compose-тесты SKIP (нет плагина compose) |
| `python3 -B -m unittest discover -s ops/status -p '*_test.py'` | Linux-контейнер | PASS (34) |
| `node scripts/ops/sync-report.mjs --offline` | Windows | PASS |
| `run-local.mjs ops,security` | локальный CI | PASS |
| GitHub CI | — | NOT_RUN (ветка не запушена) |
| B2: ключ, бакет, загрузка, отказ удаления; сервер; отчёт в Telegram; `restore-drill.sh` копии из B2 | — | NOT_RUN (выкатка) |
| запуск `b2v5` внутри образа `backblazeit/b2:5.0.4`; поведение `rclone lsf` на пустом префиксе B2 | — | NOT_RUN (проверяется при выкатке) |

## Риски

- Загрузка новой версии поверх старого имени ключом сервера не видна проверке пропаж (сравниваются имена);
  копии старше 14 дней тогда удалятся через 7 дней после подмены. Ловится пробой восстановления и панелью B2.
- Root на сервере может подделать отчёт; копии в B2 это не удаляет.
- До включения таймера `shymkent-status` будет показывать предупреждения по бэкапу.
