# ARBUZ_PART_04_RESCOPE_B — подготовка B0

## Допуск и границы

Owner утвердил только витрину **Алматы** (City ID 21, `/ru/almaty/`, `SourceFile.city = 'Almaty'`), 19 существующих листьев в исходном порядке и одну ограниченную чистую ручную выгрузку после независимого **APPROVED** нового HEAD. Отдельный обход скидок, родителей, тематических и спорных категорий исключён. Разрешение источника известно по сообщению Owner о предварительном согласовании с магазинами в рамках проекта акимата. [Актуальные решения](ARBUZ_DECISIONS.md)

Исходный одобренный HEAD `cd120249fd7e9c0eb3b52e94cdd7b1d7192bc21c`, актуальный `main` на момент проверки `c8b476bf2688a3a180e44c57508924d82c9d4486`, общий предок `65a49a9d619bbfbb49128959831f0657f41f560a`. Продолжение в той же теме и Draft PR. Точный новый HEAD, совместное дерево и результаты hosted jobs фиксируются во внешнем evidence. [Draft PR №14](https://github.com/denisthe12/shymkentmarket/pull/14)

- `pipeline/src/scrape/stores/arbuz/szpt.ts` сверяет SHA256 UTF-8 представления `ARBUZ_SZPT_IDENTITY` с независимо зафиксированным `be6223ba75d030ff0a63e2f7a12662d8e3a8f10bc599114714e884d62bdb7569`. Вход содержит режим, `Almaty`, normalization 1 и полный ordered plan, включая ID, пути, родителей, потенциальные слаги и минимумы. Смена любого поля требует нового допуска.
- `pipeline/src/cli/arbuz-manual.ts` выполняет `--check-szpt` офлайн без аргументов и сохраняет отказ в CI, старому full режиму и прямому запуску без изолированного контекста. Обычный scrape и старый smoke закрыты. Bash проверяет точный чистый HEAD, приватные каталоги, блокировку baseline и папки запуска, изолирует env и фиксирует exit status и sidecar.
- `pipeline/src/scrape/stores/arbuz/manual.ts` ограничивает ручной SZPT-запуск и resume потолками 150 попыток каталога с повторами, 30 страниц на лист и 20 минут на вызов. Concurrency 1, 0,45 RPS, до 36 запросов bootstrap и одно штатное восстановление сессии сохраняются. Временные повторы 5/60 с учитывают Retry-After.
- В `pipeline/test/arbuz-module.test.ts` проверены допуск точной идентичности, отказы изменённым планам и режимам, потолки и URL фактически запланированных синтетических запросов. Остальные изменения — этот отчёт и решения Owner.

Хеш совместимости checkpoint/baseline остаётся `e80ccc1d425286908946036fadf8febde55c90d39eb9061be72603f4113640f7`. Coverage, drift, порядок, пагинация, checkpoint/resume, дедупликация, отмена и drop guard >10% продолжают действовать. При временном сбое допустим resume той же незавершённой папки. Завершённый старый checkpoint для обновления baseline не использовать. Перед автоматизацией нужен отдельный age guard. Старый полный снимок сохранён, его SHA256 проверен.

## Выполненные проверки

| Команда или проверка | Результат |
| --- | --- |
| `rtk pnpm test test/arbuz-module.test.ts test/arbuz-parse.test.ts test/arbuz-guest.test.ts test/arbuz-transport.test.ts` | PASS, 203 теста. |
| `rtk pnpm test test/scrape-core- test/fmart- test/gramad- test/magnum- test/scrape-accept` | PASS, 319 тестов, включая core boundary. Сохраняется [предыдущий аудит opt-in ядра](ARBUZ_PART_04_RESCOPE_FIX_01.md). |
| `rtk proxy pnpm typecheck`, `rtk proxy node scripts/ci/run-checks.mjs pipeline` | PASS, `tsc --noEmit`, frozen install, 751 тест в 47 файлах. Node 24.10.0, pnpm 10.32.1. |
| Chromium headless shell 153.0.8010.12, offline `about:blank` | PASS. |
| `bash -n`, синтетический Bash runner, `git diff --check` | PASS, включая locks, env, проверку SHA, sidecar и сохранение кода выхода resume. |
| `rtk proxy node scripts/ci/run-checks.mjs security` | PASS на совместном дереве с актуальным `CI_BASE_SHA`. Привилегированный локальный VPS fixture — SKIP. |
| Offline release guard | PASS, тесты `auto-gate.test.mjs`, `auto_*_test.py`, `verify-part15.test.mjs`, оба статических release verifier. |
| Live Arbuz, новый кандидат, UI, B1, C, БД локально, matching, ingest, sync, production и merge | NOT_RUN. |

Первая security-проверка была запущена с актуальным `CI_BASE_SHA` прямо на feature-дереве. Она вернула FAIL, поскольку в этом дереве отсутствуют миграции, добавленные коллегами в main после общего предка. Повтор выполнен на совместном дереве, как при событии pull_request. Миграции и проверки не менялись.

## Следующий шаг

После APPROVED новый точный HEAD из внешнего evidence можно использовать для одной ручной выгрузки. При FAIL сохраняются лог, checkpoint, partial и старый baseline. При сохранённом access-stop, действующем Retry-After или устойчивом отказе повторный вход закрыт. Для C передаётся папка результата и статус. До отдельной офлайн-приёмки и классификации не подтверждены фактические 12 слагов, смешанные листья и применение кандидата для публикации.

Точка остановки B0 — **READY_FOR_REVIEW / READY_FOR_MANUAL_RUN** при зелёном exact-HEAD CI.
