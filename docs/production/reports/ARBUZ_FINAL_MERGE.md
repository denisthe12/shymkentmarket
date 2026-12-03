# ARBUZ_FINAL_MERGE — финальное имя сети и объединение PR

PART_01–PART_06 получили независимый APPROVED. Owner разрешил финальную правку интерфейса и штатное объединение PR №14 при успешных проверках. Одобренный исходный HEAD `b5688f2c37f5d7147142787ea1944fb3b63a4b47`, проверенный main до объединения `c8b476bf2688a3a180e44c57508924d82c9d4486`.

В карточке каталога, деталях товара, аналитике и корзинах используется имя из реестра — `Arbuz`. Удалены отдельные варианты имени RU/KK. Компонент PriceProvenance сохраняет пояснение о ценах Алматы и Шымкента на страницах сравнения. Технический источник Arbuz — `Almaty`, City ID 21. Начальные этапы и сквозная проверка на одноразовой PostgreSQL описаны в [отчёте PART_06](ARBUZ_PART_06.md). Финальный diff ограничен интерфейсом, тестом и этим отчётом.

| Статус | Локальная проверка |
| --- | --- |
| FAIL → PASS | Две новые проверки имени на русском и казахском воспроизвели прежнюю подпись. После исправления 24 целевых теста прошли, включая предупреждение о географии. |
| PASS | `node scripts/ci/run-checks.mjs frontend`: typecheck, lint, 374 unit, audit, build и 83 browser. |
| PASS | `CI_BASE_SHA=<main> node scripts/ci/run-checks.mjs security`: проверка tracked source и workflow, security guards, 57 тестов release broker. |
| PASS | `node --test scripts/deploy/auto-gate.test.mjs scripts/deploy/verify-part15.test.mjs`, `node scripts/deploy/verify-auto-deploy.mjs`, `node scripts/deploy/verify-part15.mjs`, `git diff --check`. |
| SKIP | 11 браузерных сценариев по штатной матрице CI. |
| NOT_RUN | Рабочие миграции, production, SSH, deploy, новые запросы к магазинам. |

Порядок объединения: подтвердить 9/9 CI на точном итоговом HEAD, актуальный main, отсутствие конфликтов и active ruleset с обязательным CI Gate. Использовать штатный merge commit с проверкой HEAD. Подтвердить результат на точном merge SHA через push-main CI и offline release job. Итоговые SHAs, URL и вывод проверок записываются во внешний evidence после объединения.
