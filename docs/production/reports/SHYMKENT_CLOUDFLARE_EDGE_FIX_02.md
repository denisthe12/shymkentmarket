# SHYMKENT_CLOUDFLARE_EDGE_FIX_02

**READY_FOR_REVIEW.** Локальная ветка `fix/shymkent-cloudflare-edge-02`, baseline `756ab8aa3b8cf460d2ac7f54c16c64a734b4f656`.

Go опционально принимает очищенный IP через выделенный Unix socket. Доверие задаётся в `ConnContext`; Unix-запрос с отсутствующим, дублированным, составным или некорректным XFF отклоняется с 400. При включении сокета конфигурация запрещает trusted TCP CIDR. SSR и healthchecks идут по прежнему TCP-пути. Публичный и TCP rate limiter используют отдельные наборы buckets с теми же 20 RPS / burst 40.

Compose override монтирует только API-контейнеру каталог `/var/lib/shymkent-proxy` в `/run/shymkent-proxy`. Каталог `10001:33` с режимом 2750, сокет `10001:33` с режимом 0660. На VPS read-only проверкой подтверждён Nginx worker `33:33`, у GID 33 нет перечисленных дополнительных членов, одна учётная запись имеет этот основной GID. В Go эксклюзивная блокировка каталога защищает создание сокета. Stale socket удаляется после проверки типа и подтверждённого ECONNREFUSED. Оба listener входят в graceful shutdown общего HTTP-сервера.

Конфигурация Nginx ограничивает real-IP официальными Cloudflare IPv4/IPv6 CIDR в каноническом HTTPS vhost и формирует единственный XFF из проверенного адреса. Альтернативные IP-заголовки очищаются. Сохранены HTTP-01, WWW, TLS и закрытые internal/health endpoints. Процедуры переключения и отката находятся в `ops/shymkent-app/README.md`. [Cloudflare IP ranges](https://www.cloudflare.com/ips/)

| Проверка | Результат |
|---|---|
| Go Quality | PASS. Unit, race, vet, staticcheck и govulncheck, сборка API и штатных команд. |
| Ops, Security | PASS. Штатные локальные группы. |
| Compose и Nginx | PASS. Compose 5.8.1 проверил итоговый override. `nginx -t` проверил полный шаблон с тестовым TLS. |
| Docker E2E | PASS. Настоящие Go HTTP-сервер и Nginx с HTTPS и Unix socket в изолированной сети. Раздельные IPv4/IPv6 client buckets, 429 при исчерпании корзины, поддельные CF/XFF на TCP и прямом HTTPS, некорректный XFF, доступ только к предназначенному сокету, отказ непривилегированному процессу даже при тестовом монтировании, восстановление после SIGKILL и удаление сокета при SIGTERM. Проверены TCP live/ready и запрос категории со стороны SSR при насыщении публичного лимита. |
| Ограничения стенда | Тестовый Go использует синтетический каталог и readiness без PostgreSQL. SSR проверен отдельным TCP-клиентом, без запуска Next.js. Cloudflare peer в изолированной сети имитируется одним доверенным контейнером; IPv4/IPv6 адреса посетителей синтетические. Тест не измеряет production p95. |
| Hosted CI, VPS deploy, production smoke | NOT_RUN. Нет коммитов, push, PR или записей на VPS. Production, Frontend, PostgreSQL и настройки Cloudflare вне изменений. |

При подготовке тестов исправили отсутствие обработки Unix XFF, обнаруженное первым прогоном E2E. Локальную группу Go повторили с закреплённым Go 1.27.4 после несовместимости системной версии; замечание staticcheck по сообщению ошибки исправлено. Итоговые проверки прошли на локальном diff.
