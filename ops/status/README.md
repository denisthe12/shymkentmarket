# Server status in one command (Shymkent)

`shymkent_status.py` prints the state of the Shymkent Market server on one screen, so a check is one
paste instead of a dozen commands. It is read-only: it starts, stops and writes nothing, and it never
opens secret files (`telegram.env`, `sync.env`, `b2.env`, anything under `/etc/shymkent/secrets`; the code
refuses those paths). Image tags are read from the non-secret `image.env` files and `backup.env`. It is not installed until the
Owner rolls it out (see [`ops/monitor/README.md`](../monitor/README.md)).

Sections:

| Section | What it shows | Warns when |
| --- | --- | --- |
| API | containers `shymkent-app-api-1`, `shymkent-app-frontend-1`, `shymkent-postgres` (state, health, restarts), `/health/live`, `/health/ready` on the loopback API port, published `snapshotAt` from `/api/dashboard` | container missing, not running/healthy, restarts > 0, health not 200, snapshot older than 20 h |
| Images | the tag named in each of the sync, Arbuz and monitor `image.env` files, and `RCLONE_IMAGE` in `backup.env` | the file is unreadable, or the tag is not in `docker images` |
| Timers | `shymkent-sync`, `shymkent-arbuz`, `shymkent-backup`, `shymkent-monitor`, `shymkent-report`: last/next run and last service result | timer not active, service result not `success` |
| Sync | last 4 daily run files from the sync `runs/` directory | last run exit ≠ 0 (1, 3, 4 explained), running > 25 min, no run for 20 h |
| Arbuz | age of `sources/arbuz.json`, the `arbuz/access-stop` mark | file missing or older than 26 h, mark present |
| Backup | `status.json` of the [offsite backup](../backup/shymkent/README.md): last success, file, copies per layer in B2, lost copies | file unreadable, last success older than 26 h or in the future, a failure newer than the last success, copies missing in B2 (fewer than 14/8/12 is not a warning) |
| Monitor | `state.json`: phase, failures, last run, queue; last journal line | phase ≠ OK, undelivered alerts, no run for 15 min |
| Host | uptime, load, available memory, disk `/` and `/var/lib/docker`, reboot flag | disk ≥ 85 %, reboot required |

Lines starting with `! ` are warnings; they are repeated under `== Warnings` at the end. The last line is
`RESULT=OK` (exit 0) or `RESULT=WARN n=<count>` (exit 1); exit 2 is a usage error. A section that fails is
reported as a warning and the other sections still run. Python standard library only.

## Install on the server (once, and after each change)

Copy the file from a reviewed checkout of `main`, check its hash on both sides, and install it as root:

```bash
sha256sum ops/status/shymkent_status.py
scp ops/status/shymkent_status.py <server>:/tmp/shymkent_status.py
```

On the server (the hash must match):

```bash
sha256sum /tmp/shymkent_status.py
sudo install -o root -g root -m 0755 /tmp/shymkent_status.py /usr/local/sbin/shymkent-status && rm /tmp/shymkent_status.py
```

## Run

```bash
sudo python3 -I -B /usr/local/sbin/shymkent-status
```

Use it before and after a release, after an alert, and for routine checks. Root is needed for Docker,
the root-only state directory and the journal.

Tests: `python3 -B -m unittest discover -s ops/status -p '*_test.py'` (part of `run-checks.mjs security`).
