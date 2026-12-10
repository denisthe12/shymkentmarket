# Автоматический серверный скрап Arbuz — отчёт реализации

Зона Backend 2. Дата: 2026-12-10. План: `docs/superpowers/plans/2026-12-10-arbuz-server-automation.md`,
дизайн: `docs/superpowers/specs/2026-12-10-arbuz-server-automation-design.md`.
Остановка: после локальной реализации и проверки. Push, PR, перенос образов, SSH, установка юнитов, включение таймера и живой
скрап не выполнялись; каждый из них требует отдельного «да» Owner.

## Коммиты

- Базовый коммит: `5c1eef1` (`main` после PR #35).
- Ветка: `claude/arbuz-server-automation-eeeac1`. Итоговый HEAD, хостовый CI и ссылка на PR фиксируются отдельно (изменяемые данные,
  AGENTS.md); отчёт закоммичен до них.
- Состав: `7e776bc` (план и дизайн), `9b6baeb` (sync пропускает Arbuz без карточки), `d56682b` (счётчик в файле прогона),
  `214160b` (код выхода 3), `9514292` (скрипт серверного скрапа), `4b00883` (образ), `4604418` (compose), `42ad8a7` (юниты),
  далее README и этот отчёт.

## Что сделано

1. **Sync** (`pipeline/src/sync/sync.ts`, `cli/sync.ts`). Товар Arbuz без утверждённой карточки (карточки нет или статус `pending`)
   больше не роняет sync: он не попадает в бандл, попадает в `unmapped`, считается в `skippedUnmapped.ARBUZ`. Если пропущено более 20% товаров
   файла, sync падает с ошибкой, публикации нет (`ARBUZ_SKIP_LIMIT = 0.2`). Пустой файл Arbuz даёт 0 без деления на ноль. CLI пишет
   `skipped-unmapped.json` и строку `[sync] arbuz skipped unmapped: N`. Другие сети не изменились.
2. **Файл прогона** (`pipeline/scripts/daily-sync.sh`). Ключ `skippedUnmapped` в `daily-<UTC>.json` (`version` остаётся 1,
   `sync-report.mjs` ключ игнорирует). Содержимое вставляется в JSON без экранирования, поэтому принимается только строго
   проверенный вид `{"STORE":N,...}`, иначе `{}`. Файл счётчика прошлого прогона удаляется при старте, чтобы не попасть в новый отчёт.
3. **Код выхода 3** (`arbuz/manual.ts`, `cli/arbuz-manual.ts`). `arbuzManualExitCode`: 3 для challenge, 401/403/429, незакрытого отказа
   в checkpoint и активного `Retry-After`; иначе 1. Код 2 (конфигурация) не менялся.
4. **Серверный запуск** (`pipeline/scripts/arbuz-server-run.sh`). Фиксированные бюджеты 150/30/20, `env -i`, `flock` на baseline и на
   каталоге прогона, офлайн-предпроверка, результат ставится в `sources/arbuz.json` атомарно (`mv -T`, `0640`), при любом сбое прежний
   файл не трогается, хранятся 7 каталогов прогонов, каталог неудачного прогона остаётся.
5. **Образ** (`ops/sync/shymkent/Dockerfile.arbuz`): тот же пинованный `node:24-bookworm-slim`, pnpm 10.32.1, Chromium в
   `/opt/pw-browsers`, пользователь `10002:10002`, обязательный build-arg `ARBUZ_RUN_HEAD` (40 hex). Нет `ingest`, `prune`, словаря,
   `/etc/shymkent`. **Размер образа: 1 922 068 700 байт (около 1,79 ГиБ, без сжатия).**
6. **Compose** (`compose.arbuz.yml`, проект `shymkent-arbuz`): `10002:10002`, `read_only`, `cap_drop: ALL`, `no-new-privileges`,
   1536 МБ, 1 CPU, `pids_limit` 256, `shm_size` 512 МБ, tmpfs `/tmp` 256 МБ, единственный том `/data`, без `env_file`, портов, `restart` и
   сети БД.
7. **Юниты** (`shymkent-arbuz.service`, `.timer`): 02:00 UTC, `Persistent=false`, `TimeoutStartSec=15min`, `Restart=on-failure`,
   `RestartSec=20min`, `StartLimitBurst=3` за 3 ч, `RestartPreventExitStatus=2 3`; перед стартом проверка, что `shymkent-sync-run` не
   работает (без `-`, отказ останавливает юнит). Худший случай 02:00 + 3×15 + 2×20 = 03:25 UTC, до sync в 04:00 (тест считает это из значений юнита).
8. **Документация**: `ops/sync/shymkent/README.md` (состав, «все четыре сети», шаг 5, раздел 8, новый раздел 9 с установкой, порядком
   включения, кодами выхода, остановкой и откатом, строка про 04:00 UTC вместо опечатки 01:00), `sync.env.example`.

## Решения и отступления от плана

- Время таймера 02:00 UTC вместо 03:00 из первой версии дизайна (повторы заходили бы на окно sync); уже зафиксировано в спеке.
- `RestartPreventExitStatus=2 3` вместо `3`: дизайн повторяет только код 1, ошибка конфигурации повтором не лечится.
- Подход A, порог пропуска 20%, правило «fail closed» при `arbuz.json` старше 36 ч, повторы через 20 минут — решения Owner, не менялись.
- Рабочая папка: сессия привязана к worktree `arbuz-server-automation-eeeac1`, а хук запрещает правку соседнего `arbuz-json-automation-942095`
  (оба были на `5c1eef1`). По ответу Owner два уже сделанных коммита перенесены `cherry-pick` в `eeeac1`. В `942095` осталась одна
  незакоммиченная правка `scripts/ops/daily-sync.test.mjs` (брошенный набросок), её стоит откатить Owner.
- Сборка тестового образа выполнена по отдельному «да» Owner (в границах задачи сборка образов была запрещена); образ одноразовый,
  с случайным тегом, удалён по имени, никуда не переносился.
- `ops/sync/shymkent/*.test.mjs` ни в одной группе `scripts/ci/run-checks.mjs` и `.github/workflows/` не запускаются (проверено
  `grep`); по плану охват не расширялся. Новые файлы `arbuz-run`, `compose-arbuz`, `schedule-arbuz`, `image-arbuz` запускаются вручную.
  `scripts/ops/daily-sync.test.mjs` в группе `ops` есть и покрывает новый ключ.

## Проверки (отдельно PASS / FAIL / SKIP / NOT_RUN)

Среда: Windows 11, Docker Desktop 29.9.3; тесты Linux (flock, `stat -c`) выполнялись в контейнере `node:24-bookworm-slim` или в
Ubuntu 24.04 (`systemd 255`), потому что отдельного дистрибутива WSL нет.

**PASS**

- `pipeline`: `vitest run` целиком в Linux-контейнере — 48 файлов, 798 тестов; `pnpm typecheck` — чисто.
- `vitest run test/sync.test.ts test/daily-sync-stores.test.ts` (Task 1) — 24 из 24; `arbuz-module/-exit-code/-guest/-transport` в Linux — 104 из 104.
- `node --test` в Linux-контейнере: `scripts/ops/daily-sync.test.mjs`, `sync-report.test.mjs`, `ops/sync/shymkent/arbuz-run.test.mjs`,
  `schedule.test.mjs`, `schedule-arbuz.test.mjs` — 47 pass, 0 fail.
- `node --test` на хосте Windows: `compose-arbuz.test.mjs`, `schedule-arbuz.test.mjs`, `image-arbuz.test.mjs` — 13 pass, 0 fail
  (`image-arbuz`: Docker-сборка, Chromium запускается от 10002 в жёстких флагах compose, образ без `ingest`/словаря/секретов, сборка без
  build-arg падает).
- `systemd-analyze verify` обоих юнитов и `calendar` (Ubuntu 24.04 контейнер, systemd 255) — замечаний нет, `02:00:00 UTC` = 07:00 +05.
- Локальный CI (`AdilBaga-local-ci/run-local.mjs pipeline,ops,security`, он вызывает `run-checks.mjs`): группы `pipeline` (23 с), `security` (8 с), `ops` (12 с) — ALL PASSED (код `42ad8a7` плюс незакоммиченные README/отчёт)

**FAIL (не относятся к изменению, воспроизводятся на базовом коде)**

- Нативно на Windows 9 тестов `pipeline/test/arbuz-module.test.ts` и `ops/sync/shymkent/compose.test.mjs` (sync) падают (приватный каталог/flock
  и искажение пути `env_file` в compose на Windows). В Linux те же файлы проходят (см. PASS).

**SKIP**

- 4 теста `systemd-analyze` в Linux-контейнере с Node (утилиты нет в образе) и 2 на хосте Windows. Покрыты отдельным ручным
  `systemd-analyze verify` в Ubuntu (см. PASS).

**NOT_RUN**

- Живой скрап Arbuz, обращение к `arbuz.kz`, SSH, установка юнитов, `systemctl start/enable`, перенос и загрузка образов на VPS, push, PR.
- `ops/sync/shymkent/compose.test.mjs` и `e2e.test.mjs` (прежние) в Linux; compose-образ скрапа проверен рендером `docker compose config`
  на Windows.

## Риски

- **IP дата-центра.** Cloudflare может выдать challenge серверу, а не рабочей станции. Это проверяется только первым ручным запуском
  по «да» Owner; при отказе автоматизация на этом сервере невозможна, обходы не добавляются.
- **Правило README и robots.txt Arbuz.** Расписание меняет «ручной» характер процедуры; решение о запуске за Owner.
- **Потолок 15 минут против бюджета 20 минут.** Нормальный прогон около 4 минут. Если прогон идёт дольше 15 минут, systemd его убьёт, попытка
  считается неудачной и повторится (до трёх). Бюджет скрапера (20 минут) умышленно не менялся.
- **Окно `StartLimit`.** После трёх стартов за три часа ручной запуск потребует `systemctl reset-failed shymkent-arbuz.service`.
- **Остановка контейнера.** `docker stop` шлёт сигнал только процессу 1 (bash); Node корректно закроется только при завершении сам,
  иначе контейнер убьётся через 10 с. Каталог прогона и прежний `arbuz.json` при этом остаются целыми.
- **Новые товары Arbuz** остаются невидимыми до PR со словарём и нового образа sync; доля пропусков видна в журнале и в `skippedUnmapped`.
- Стоп скрапа более 36 часов по-прежнему останавливает публикацию всех сетей (fail closed, решение Owner).

## Не сделано (по границам задачи)

Живой запуск, установка и включение на сервере, перенос образов, push и PR, изменение прав каталога данных на сервере.

## Независимая проверка всей ветки и исправления

Проверку выполнил свежий ревьюер (модель Opus: запрошенная более сильная модель Fable недоступна без кредитов). Исправлено одним проходом,
каждое со своим тестом (сначала падал):

- **Critical: отказ источника посреди сбора давал код 1 и повтор.** `collectManualArbuz` теперь выбрасывает ошибку отказа источника, если
  в checkpoint есть access-отказ или активный `Retry-After`; тест `retains 76 … 401` проверяет `arbuzManualExitCode === 3`.
- **Important: отказ не останавливал завтрашний запуск.** Скрипт при коде 3 пишет метку `arbuz/access-stop`; пока Owner её не удалил,
  запуск выходит с 3 без обращения к источнику (тесты `arbuz-run`).
- **Important: на сервере не было принятой базы, защита 10% молчала.** Без `accepted-*.json` скрипт выходит с кодом 2, если не задан
  однократный `ARBUZ_ALLOW_NO_BASELINE=1` (только для ручного первого запуска; юнит его не задаёт). README, шаг 0.
- **Important: детерминированные отклонения (падение более 10%, дрейф каталога, покрытие) повторялись трижды.** Теперь код 3 (классификатор
  и обёртка `candidate rejected`).

Дополнительный проход по замечаниям ревью (по решению Owner, с тестами, сначала падавшими): бюджет скрапа 13 минут вместо 20 (меньше
потолка юнита 15); юнит не удаляет контейнер принудительно (`docker rm` без `-f`), живой ручной запуск не убивается; при превышении
лимита 20% sync пишет `unmapped.json` и `skipped-unmapped.json` до падения (`ArbuzSkipLimitError`); остатки `.arbuz-install.*` удаляются
после взятия блокировки; регулярка счётчика отвергает ведущие нули; README: возобновления серверного прогона нет, первый
`systemctl start` может повторяться (как остановить), ingest-защита 10% действует строже порога 20%.

Остаются отложенными: сигнал остановки не доходит до Node (`trap ':'`; Chromium гибнет вместе с контейнером, прежний `arbuz.json` цел) и
не проверяется код `tee` (сбой только лога). Выравнивание порога 20% с порогом ingest 10% решает Owner.
