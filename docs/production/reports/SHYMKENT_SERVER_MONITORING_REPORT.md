# SHYMKENT_SERVER_MONITORING — мониторинг сервера Шымкента

Дата: 2026-12-13. Роль: Backend 2 (решения — Owner). Спецификация:
`docs/superpowers/specs/2026-12-13-server-monitoring-design.md`; план:
`docs/superpowers/plans/2026-12-13-server-monitoring.md`. Базовый SHA `main`: `cd440d9` (merge PR #36).
Итоговый HEAD, ссылка на PR и результат GitHub CI на этом HEAD записываются отдельно (в этот отчёт не входят).

## Что сделано

Унаследованный от Актау монитор API, ежедневный отчёт и команда статуса переведены на Шымкент и упакованы
в Docker-образ на Node 24 с двумя systemd-таймерами. Системный Node 22 на сервере не затрагивается.
На сервере ничего не выполнялось и не устанавливалось; выкат — отдельные команды Owner после merge.

- **Монитор** (`scripts/ops/verify-go-production.mjs`, `monitor-go-production.mjs`, `telegram-notifier.mjs`):
  шесть проб — `live`, `ready` по `http://127.0.0.1:18080`, `categories`, `products`, `dashboard`, `site`
  по публичному домену. `site` считает успехом 2xx и 3xx без перехода по редиректу (публичная `/ru` отвечает 308).
  Здоровая серия — только шесть из шести. Тексты `ALERT/RECOVERED — Shymkent Market API`; переменные
  `AKTAU_MONITOR_*` → `SHYMKENT_MONITOR_*`.
- **Отчёт** (`scripts/ops/sync-report.mjs`): слоты sync 04:00 и 10:00 UTC, пояс UTC+5, заголовок
  `Отчёт Shymkent Market`, хвост `· без карточки: ARBUZ 61` из `skippedUnmapped`, строка Arbuz (файл моложе 26 ч /
  старше / `access-stop` / нет файла), еженедельных прогонов нет.
- **Образ и compose** (`ops/monitor/shymkent/Dockerfile`, `Dockerfile.dockerignore`, `compose.monitor.yml`):
  Node 24 с тем же закреплённым digest, что у sync; в образе ровно пять модулей; read-only, `cap_drop: ALL`,
  лимиты 128 МБ / 0,5 CPU / 64 pids; `network_mode: host`.
- **Юниты** (`shymkent-monitor|report.service|timer`): монитор каждые 5 минут (`SuccessExitStatus=1`, код 2
  оставляет юнит `failed`), отчёт `10:30 UTC`, `Persistent=true`. Токен читает только compose из `env_file`.
- **`ops/status/shymkent_status.py`**: только чтение; секции API, Images, Timers, Sync, Arbuz, Monitor, Host;
  последняя строка `RESULT=OK|WARN n=…`; пути с `telegram.env`, `sync.env`, `/etc/shymkent/secrets` код открыть отказывается.
- **Удалено** (остаётся в истории Git): хостовые юниты `ops/monitor/systemd/aktau-*`, `scripts/ops/render-monitor-units.mjs`
  с тестами рендера, `ops/status/adilbaga_status*.py`; `ops/monitor/README.md` и `ops/status/README.md` переписаны.
- Тесты `ops/monitor/shymkent/{units,compose,image}.test.mjs` подключены в группу `ops` (`scripts/ci/run-checks.mjs`).

## Решения

1. **Исключение Owner (запись по AGENTS.md).** Telegram-бот общий с Актау, хотя AGENTS.md требует для Шымкента
   собственные учётные данные. Решение Owner от 2026-12-13, осознанное. Последствия приняты: один токен лежит на двух
   серверах, смена токена — на обоих сразу, компрометация одного сервера затрагивает оба канала. Сообщения различаются
   префиксом `Shymkent Market`. Ассистент токена не видел и не видит; файл `/etc/shymkent/monitor/telegram.env`
   (root, 0600) Owner создаёт сам. Токен нигде в репозитории не записан.
2. **UID контейнеров 10002** (тот же, что у sync) — уточнение спецификации: отчёту нужно читать и состояние монитора
   (0600), и каталоги sync/Arbuz с правами под 10002; другой UID потребовал бы менять права данных sync. Контейнер
   монитора данные sync не монтирует, отчёт монтирует их `ro`.
3. **HTTPS-доставка Актау оставлена** (режим по умолчанию без `SHYMKENT_MONITOR_DELIVERY`): её удаление дало бы правку
   многих тестов очереди без пользы. В юните задан `telegram`.
4. **Файлы Актау удалены**, а не адаптированы: хостовая установка (отдельный пользователь, `/opt`, рендерер) заменена образом.
5. **`Dockerfile.dockerignore`** с allowlist из пяти модулей: корневой `.dockerignore` рассчитан на образ sync и закрыл бы контекст.
6. Два теста Актау (`inactive units render…`, `Telegram env selection… four inactive templates`) удалены вместе с рендерером.

## Проверки

Команды выполнены из worktree ветки; Linux-тесты — в контейнере `node:24` (`--user 1000`, исходники смонтированы),
образ и compose — на хосте с Docker 29.

| Проверка | Результат |
| --- | --- |
| `node --test scripts/ops/verify-go-production.test.mjs` (Windows) | PASS (26) |
| `node --test scripts/ops/sync-report.test.mjs` (Windows) | PASS (24) |
| `node --test` verify/monitor/lifecycle/telegram/monitor-state в контейнере Node 24 до удаления тестов юнитов Актау | 158 PASS, 2 FAIL — только два удалённых позже теста рендера юнитов Актау (в плане оставлены до Task 4) |
| `node --test ops/monitor/shymkent/compose.test.mjs image.test.mjs` | PASS (6): сборка образа, UID 10002, Node 24, пять файлов, `--offline` без сети, `docker compose config` |
| `node --test ops/monitor/shymkent/units.test.mjs` | PASS (7); `systemd-analyze verify` — SKIP (нет на хосте) |
| `python -B -m unittest discover -s ops/status -p '*_test.py'` | PASS (25) |
| `node scripts/ci/run-checks.mjs ops` в контейнере Node 24 | 205 PASS, 6 SKIP, 1 FAIL: `scripts/ops/check-go-release.test.mjs` — `git rev-parse HEAD` не работает в контейнере (путь worktree в `.git` указывает на хост); файл этой задачей не менялся |
| `run-local.mjs ops,security,contracts` (AdilBaga-local-ci) | PASS (ALL PASSED, 23 с) |

Локальный CI запущен на коммите `8894a1a` (до правок документации): `contracts` PASS 4 с, `security` PASS 7 с, `ops` PASS 12 с — ALL PASSED. Остальные группы (go, schema, frontend, pipeline и др.) не запускались: изменения их не затрагивают. Проверка GitHub CI на финальном HEAD — после push.

## Не делалось

- Ничего на сервере: ни ssh, ни установки, ни создания `telegram.env`, ни запуска таймеров.
- Проверка прав каталогов `runs/` и `sources/` для UID 10002 на сервере — команда Owner до выката.
- Реальная отправка в Telegram (тесты используют только локальные заглушки), `systemd-analyze verify` на Linux с systemd.
- Образ не собирался для выката: сборка из чистого `main` после merge.

## Порядок выката (команды набирает Owner, каждое действие — отдельное «да»)

1. Merge в `main`, зелёный CI на финальном HEAD, сборка образа на рабочей станции, архив + SHA256.
2. `scp`, проверка сумм, `docker load`, раскладка `compose.monitor.yml` и юнитов, каталоги и права UID 10002.
3. Owner создаёт `telegram.env` копированием с сервера Актау без вывода значений.
4. Один синтетический ALERT (команда в `ops/monitor/README.md`), подтверждение в Telegram.
5. Ручной запуск монитора: `OK`, `"queued":0`; затем `enable --now shymkent-monitor.timer`.
6. Ручной запуск отчёта, проверка сообщения; затем `enable --now shymkent-report.timer`.
7. Установка `shymkent-status`, один запуск.
8. Откат: `disable --now` обоих таймеров; каталог состояния монитора не удалять.

## Независимое ревью ветки

Критических замечаний нет. Важное: `SuccessExitStatus=1` скрывал бы отказ `docker compose run` (код 1) при отсутствии `telegram.env` или незагруженном образе. Исправлено: оба юнита перед запуском проверяют читаемость файла и наличие образа (`ExecStartPre`), тест юнитов сначала упал, затем прошёл. В README добавлены требование «в `telegram.env` только `BOT_TOKEN` и `ADMIN_ID`» и шаг снятия зависшей `monitor.lock`.
Отложено как мелкое: любой 3xx у `site` считается здоровым (без проверки `Location`); `Requires=docker.service` перезапускает юнит вместе с docker; `Dockerfile.dockerignore` учитывает только BuildKit; `shymkent-status` предупреждает при любом ненулевом `RestartCount`; фильтр `systemd-analyze` в тесте широкий; молчаливое «нет метки» при нечитаемом `arbuz/`.
Локальный CI после этой правки не перезапускался: изменены два юнита, их тест и README (`units.test.mjs` PASS 7).
