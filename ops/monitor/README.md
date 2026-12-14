# Shymkent Market monitor and daily report

**Status: not installed.** Nothing here runs on the Shymkent server until the Owner rolls it out
(see "Rollout" below). The design is
[`docs/superpowers/specs/2026-12-13-server-monitoring-design.md`](../../docs/superpowers/specs/2026-12-13-server-monitoring-design.md);
the task report is
[`docs/production/reports/SHYMKENT_SERVER_MONITORING_REPORT.md`](../../docs/production/reports/SHYMKENT_SERVER_MONITORING_REPORT.md).
The Aktau version (host install, HTTPS receiver history, Part21/Part22 packets) is in Git history.

Two one-shot jobs run from one Node 24 image (`ops/monitor/shymkent/Dockerfile`) through
`docker compose run` (`ops/monitor/shymkent/compose.monitor.yml`), each started by a systemd timer:

| Unit | When | What |
| --- | --- | --- |
| `shymkent-monitor.timer` → `.service` | 5 min after boot, then 5 min after each run | six probes, ALERT / RECOVERED to Telegram |
| `shymkent-report.timer` → `.service` | daily 10:30 UTC (15:30 Shymkent) | one summary message |

The server's own Node (22) is not touched: the code needs Node 24 and lives in the image.
`ops/status/shymkent_status.py` is the read-only server check
([`ops/status/README.md`](../status/README.md)).

> Telegram bot: shared with the Aktau service by an explicit Owner exception to the "own credentials"
> rule (2026-12-13, see the spec). Messages differ by the `Shymkent Market` prefix.

## What the monitor checks

One run is the six fixed sequential GETs below (8 s each, 50 s in total, bounded bodies, no retries,
redirects not followed). Healthy means **all six** passed.

| Name | URL | Catches |
| --- | --- | --- |
| `live` | `http://127.0.0.1:18080/health/live` | API process |
| `ready` | `http://127.0.0.1:18080/health/ready` | API and database |
| `categories` | `https://shymkent.market/api/categories` | proxy / CDN and API |
| `products` | `https://shymkent.market/api/products?limit=1` | same |
| `dashboard` | `https://shymkent.market/api/dashboard` | same, response schema |
| `site` | `https://shymkent.market/ru` | frontend (2xx or 3xx is healthy, not followed) |

The health endpoints are not served through the public proxy, so they are probed on the loopback
address; the container uses host networking for this.

## State and alert queue policy

State is `state.json` v2 in the monitor state directory (mode 0700, owner UID 10002):
`{"version":2,"phase":"OK","failures":0,"lastUTC":<ms>,"queue":[...]}`. A queue item is
`{"id":"<32 hex>","type":"incident_opened"|"incident_recovered","atUTC":<ms>,"attempts":<n>}`; at most 10,
in order of occurrence. Every run:

1. **Probe always**, regardless of the queue (except `clock_discontinuity`).
2. **Phase**: healthy → OK; first failure → DEGRADED, no event; second consecutive failure → INCIDENT and
   `incident_opened` is queued; healthy after INCIDENT → OK and `incident_recovered` is queued.
3. **Overflow (> 10)**: a leading `incident_recovered` is dropped alone, otherwise the first opened+recovered pair.
4. **Save**, then **send up to 2 events** from the head of the queue (ALERT always before RECOVERED).
   `attempts` is saved before each send. A failed send stops sending and the event stays at the head:
   there is no retry limit or manual reconciliation, delivery is retried every run.

Duplicates are accepted (Telegram has no idempotency key). Every text ends with `· событие #xxxx`; from the
second attempt the first line gets ` (повтор, попытка N)`. Texts: `ALERT — Shymkent Market API` and
`RECOVERED — Shymkent Market API`.

Runs are serialized by an exclusive `monitor.lock`; state writes are fsynced and renamed; a crash after an
accepted send leaves the lock and blocks the next run (BLOCKED, visible). Clock rollback blocks before probing.

Output: `{"outcome":"OK"|"DEGRADED"|"INCIDENT"|"RECOVERED","reason":...,"queued":<n>}` or `BLOCKED` with a
fixed reason; an unhealthy run adds a whitelisted `"failure":{"endpoint","reason","statusClass","latencyMs"}`
that goes to the journal only. Exit codes: 0 OK/RECOVERED, 1 DEGRADED/INCIDENT, 2 BLOCKED.
`SuccessExitStatus=1` keeps an incident from also failing the unit (it is already reported), but **exit 2
leaves the unit `failed` on purpose**: a missing token or broken state directory must not be silent.

## Daily report

Reads the sync run files (`daily-*.json`, read-only), the mtime of `sources/arbuz.json`, the `arbuz/access-stop`
mark and the monitor state, then sends one message (3 attempts, 30 s apart; only `outcome/reason/lines` are logged):

```
Отчёт Shymkent Market · 13 декабря
✅ 09:00 — опубликовано, 3/3 сети · без карточки: ARBUZ 61
✅ 15:00 — опубликовано, 3/3 сети
✅ Arbuz: файл обновлён в 07:00
✅ Бэкап: B2 в 08:30, копий 14/8/12
✅ Монитор API: OK, проверка в 15:27
```

Times are Shymkent (UTC+5). Sync slots are 04:00 and 10:00 UTC (window 1 h). A missing report is itself a signal
(server or Docker down). `без карточки` lists products skipped for lack of a dictionary card: a reason for a
dictionary PR. The Arbuz line is ❌ if `access-stop` exists or the file is missing, ⚠️ if the file is older than 26 h.

The `Бэкап` line comes from `status.json` of the [offsite backup](../backup/shymkent/README.md): ❌ if the file is
missing or unreadable, the last success is older than 26 h, a failure is newer than it, or a copy vanished from B2
before its retention ended; ⚠️ «идёт накопление» while the layers hold fewer than 14/8/12 copies.

## Files on the server

| Path | Content |
| --- | --- |
| `/var/lib/shymkent/release/monitor` | `compose.monitor.yml` (from the release archive) |
| `/etc/shymkent/monitor/image.env` | one line `MONITOR_IMAGE=shymkent-monitor:<tag>` (not secret) |
| `/etc/shymkent/monitor/telegram.env` | exactly `BOT_TOKEN` and `ADMIN_ID` (compose passes the whole file to the container, so no other variables); root, mode 0600; units only test that it is readable |
| `/var/lib/shymkent/monitor/state` | monitor state; owner UID 10002, mode 0700; never delete on rollback |
| `/var/lib/shymkent/sync` | sync data; mounted read-only into the report container only |
| `/var/lib/shymkent/backup/state` | offsite backup status; mounted read-only into the report container only (create it before installing this compose file) |
| `/etc/systemd/system/shymkent-{monitor,report}.{service,timer}` | the four units from this directory |

## Rollout

Every server step is typed by the Owner, one approval per action. The image is built on a workstation from a
clean `main` (`docker build -f ops/monitor/shymkent/Dockerfile -t shymkent-monitor:<date>-<sha12> .`),
saved, copied with a SHA-256 and loaded; nothing is built on the server.

1. Create the state directory (UID 10002, 0700), `image.env`, and `telegram.env` (copied from the Aktau
   server without printing the values). Check that UID 10002 can read `runs/` and `sources/` under the sync directory.
2. Install the units and run `systemctl daemon-reload`.
3. **One synthetic ALERT**, to prove delivery before enabling anything:

   ```bash
   cd /var/lib/shymkent/release/monitor
   sudo env $(cat /etc/shymkent/monitor/image.env) MONITOR_STATE_DIR=/var/lib/shymkent/monitor/state SYNC_DATA_DIR=/var/lib/shymkent/sync \
     BACKUP_STATE_DIR=/var/lib/shymkent/backup/state \
     docker compose -f compose.monitor.yml run --rm --entrypoint node monitor --input-type=module -e '
   import {randomBytes} from "node:crypto";
   import {createTelegramNotifier} from "./scripts/ops/telegram-notifier.mjs";
   try{
    const send=createTelegramNotifier({token:process.env.BOT_TOKEN,admin:process.env.ADMIN_ID});
    const ok=await send({id:randomBytes(16).toString("hex"),type:"incident_opened",atUTC:Date.now(),attempts:1});
    console.log(JSON.stringify({outcome:ok?"ACCEPTED":"REJECTED"}));process.exitCode=ok?0:2;
   }catch{console.log("{\"outcome\":\"CONFIG_BLOCKED\"}");process.exitCode=2;}'
   ```

   Confirm the message arrived in Telegram.
4. Run the monitor by hand: `sudo systemctl start shymkent-monitor.service`, then
   `sudo journalctl -u shymkent-monitor.service -n 10 --no-pager -o cat`. Expect `"outcome":"OK"` and `"queued":0`.
   Only then `sudo systemctl enable --now shymkent-monitor.timer`.
5. Run the report by hand (`systemctl start shymkent-report.service`), read the message, then
   `sudo systemctl enable --now shymkent-report.timer`.
6. Install `shymkent-status` and run it once (see the status README).

**A stuck lock.** A run killed mid-flight (timeout, reboot) leaves `monitor.lock` in the state directory and the next runs end `BLOCKED` (exit 2, unit `failed`). After checking in the journal that no run is alive, remove `monitor.lock` there by hand; the state is intact.

**Rollback:** `sudo systemctl disable --now shymkent-monitor.timer shymkent-report.timer`, then stop the
services. Keep the state directory. A new image is a one-line edit of `image.env`; the units do not change.

## Offline checks

```bash
node scripts/ops/monitor-go-production.mjs --offline
node scripts/ops/sync-report.mjs --offline
node scripts/ci/run-checks.mjs ops        # Node 24, Linux, openssl, Docker
```

Tests never reach Telegram or the real addresses: they use loopback fixtures and synthetic streams.

## Limits

A monitor on the same server cannot report that the whole server or Docker is down; that is caught by the
missing daily report and by `shymkent-status`. An external watchdog is not part of this work.
