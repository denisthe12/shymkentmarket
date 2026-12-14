# Offsite DB Backup to Backblaze B2 — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A daily 03:30 UTC systemd job on the Shymkent VPS that makes the existing encrypted dump, uploads it to Backblaze B2 in `daily/`/`weekly/`/`monthly/` layers through a pinned rclone container, keeps 7 local copies, and reports its state in the daily Telegram report and `shymkent-status`.

**Architecture:** A host bash script `ops/backup/shymkent/offsite-backup.sh` calls the already installed `ops/postgres/vps/backup.sh`, then runs `docker run <rclone image>` with the output directory mounted read-only; it never deletes or overwrites in B2 (B2 lifecycle rules and Object Lock do that). It writes `status.json`, which the report container (`scripts/ops/sync-report.mjs`) and `ops/status/shymkent_status.py` read.

**Tech Stack:** bash, systemd, Docker, rclone (official image pinned by digest), Node 24 `node:test`, Python 3 `unittest`.

**Spec:** `docs/superpowers/specs/2026-12-13-offsite-backup-b2-design.md`

## Global Constraints

- Schedule `OnCalendar=*-*-* 03:30:00 UTC`, `Persistent=false`; the timer is enabled only by the Owner.
- Layers: `daily/` 14, `weekly/` 8 (first success of an ISO week, UTC), `monthly/` 12 (first success of a month, UTC); retention days for the missing check: daily 14, weekly 56, monthly 365, minus 1 day grace.
- Local: keep the 7 newest pairs in `/var/backups/shymkent/auto` only; rotation runs only after every upload of the run succeeded; only names matching `^shymkent-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}\.dump\.gpg(\.json)?$`.
- The script never calls `rclone delete|deletefile|purge|move|moveto|sync|cleanup` and never uploads to an existing name.
- Report freshness: ❌ if the last success is older than 26 h or a failure is newer than the last success.
- No secret, bucket name, key id, host name or storage path in Git, logs, stdout, `status.json` or test fixtures beyond obvious fakes. Repository is public.
- Nothing runs on the server except by the Owner's own commands, one approval per action (`AGENTS.md`, memory rule: the assistant never connects).
- Images are prepared on the workstation and delivered as tar + SHA-256; nothing is built or pulled on the server.
- Server paths (fixed): `/etc/shymkent/backup/backup.env` (non-secret), `/etc/shymkent/backup/b2.env` (secret, root 0600), `/var/backups/shymkent/auto` (0700), `/var/lib/shymkent/backup/state/status.json` (dir root:10002 0750, file root:10002 0640), `/var/lib/shymkent/release/backup` (script + units).

## Review Focus

1. **Upload fails half-way (daily ok, weekly fails).** Expect exit ≠ 0, `lastFailure: "upload"`, no local rotation, and the next run uploads the missing weekly copy. Test in Task 2.
2. **Run on the 1st fails, next day succeeds.** Expect the monthly copy from the 2nd. Test in Task 2.
3. **`status.json` missing, unparseable, or from the future.** Report must say ❌, never ✅, and never throw. Test in Task 4.
4. **Manual dumps and foreign files in `/var/backups/shymkent` and in `auto/`.** Must survive any number of runs. Test in Task 2.
5. **`b2.env` content reaching stdout/journal (e.g. rclone error echoing the key, `set -x`).** Expect no value from `b2.env` in combined output of a failing run. Test in Task 1.

---

### Task 1: Core script — config, dump, daily upload, status

**Files:**
- Create: `ops/backup/shymkent/offsite-backup.sh` (mode 0755)
- Create: `ops/backup/shymkent/testlib.mjs` (fixture with stubs)
- Test: `ops/backup/shymkent/offsite-backup.test.mjs`

**Interfaces:**
- Produces: script environment contract (all required, no defaults except noted): `BACKUP_SCRIPT` (absolute path to `backup.sh`), `PG_CONTAINER`, `BACKUP_GPG_HOME`, `BACKUP_GPG_RECIPIENT` (passed through to `backup.sh`), `BACKUP_AUTO_DIR`, `BACKUP_STATE_DIR`, `B2_ENV_FILE`, `B2_BUCKET` (`^[a-z0-9][a-z0-9-]{4,48}[a-z0-9]$`), `RCLONE_IMAGE`. Exit: `0` success, `64` unsafe/missing configuration (no state change), `1` failed run (state records it).
- Produces: `status.json` v1, written atomically (temp file in the same dir, fsync via `sync -f` if available, `mv`):
  `{"version":1,"lastSuccessAt":"<ISO>"|null,"lastFile":"<name>"|null,"lastBytes":<int>|null,"lastFailureAt":"<ISO>"|null,"lastFailure":"dump"|"upload"|"list"|"rotate"|null,"counts":{"daily":n,"weekly":n,"monthly":n},"missing":n,"ledger":{"daily":[names],"weekly":[names],"monthly":[names]}}`
  A failing run keeps the previous success fields, counts and ledger and only updates `lastFailureAt`/`lastFailure`.
- Produces: rclone call shape (stubbed in tests, real on the server): `docker run --rm --read-only --cap-drop ALL --security-opt no-new-privileges:true --tmpfs /tmp:size=16m -e HOME=/tmp -e RCLONE_CONFIG=/tmp/none.conf --env-file "$B2_ENV_FILE" -v "$BACKUP_AUTO_DIR:/backups:ro" "$RCLONE_IMAGE" <subcommand> ...` with subcommands only `copyto /backups/<name> b2:<bucket>/<layer>/<name>` and `lsf b2:<bucket>/<layer>/`. Global rclone flags: `-q --retries 3 --low-level-retries 10 --stats 0`. stdout/stderr of rclone go to `/dev/null` except the exit status; the script prints only its own fixed lines.

- [ ] **Step 1: Write `testlib.mjs`**

`fixture()` returns `{ temp, auto, state, b2, env, run(changes), files(dir), cleanup }`. In a `bin/` dir on `PATH` it writes:
- `backup.sh` stub (path given as `BACKUP_SCRIPT`): writes a pair `shymkent-<FAKE_STAMP or now>-<8 hex>.dump.gpg` (`synthetic ciphertext`) + `.json` into `$BACKUP_OUTPUT_DIR`, prints `backup:PASS <name>`; `TEST_DUMP_FAIL=1` → exit 1 with nothing written. Asserts `BACKUP_OUTPUT_DIR` equals `BACKUP_AUTO_DIR`.
- `docker` stub: parses the rclone call above; `copyto` copies into `$FAKE_B2/<layer>/<name>` (fails with 1 if the target exists, or if `TEST_UPLOAD_FAIL_LAYER` equals the layer); `lsf` lists `$FAKE_B2/<layer>/` names one per line (`TEST_LIST_FAIL=1` → 1); records every argv line to `$temp/docker.log`; any other subcommand → write `FORBIDDEN` to the log and exit 99; on any failure prints the content of `$B2_ENV_FILE` to stderr (simulating a leaking tool).
- `date` stub: if `FAKE_NOW` (ISO UTC) is set, delegates to real `date -u -d "$FAKE_NOW"` with the same format arguments; otherwise real `date`.
- `b2.env` with `RCLONE_CONFIG_B2_TYPE=b2`, `RCLONE_CONFIG_B2_ACCOUNT=fakeaccount000000000001`, `RCLONE_CONFIG_B2_KEY=fakekeyMUSTNOTLEAK0000000000000`, mode 0600.
Skip (`skip` option) when `bash` is missing or file modes are not honoured (reuse `modesWork()` from `ops/postgres/vps/testlib.mjs`).

- [ ] **Step 2: Write failing tests in `offsite-backup.test.mjs`**

```js
test('refuses missing or unsafe configuration with 64 and changes nothing')
// each of: unset BACKUP_SCRIPT / relative BACKUP_SCRIPT / B2_BUCKET 'Bad_Name' / BACKUP_AUTO_DIR mode 0755 /
// BACKUP_STATE_DIR missing / B2_ENV_FILE mode 0644 / RCLONE_IMAGE empty
//   -> status 64; files(auto) == []; status.json absent; docker.log absent
test('first run uploads the pair to daily/, weekly/ and monthly/ and writes status v1')
//   FAKE_NOW=2026-12-14T03:30:00Z -> status 0; b2/daily, b2/weekly, b2/monthly each hold the .dump.gpg and .json
//   status: version 1, lastSuccessAt '2026-12-14T03:30:00Z', lastFailure null, counts {daily:1,weekly:1,monthly:1}, missing 0
test('dump failure records lastFailure "dump", keeps earlier success fields, exits 1')
test('no value from b2.env appears in stdout or stderr of a failing run')
//   TEST_UPLOAD_FAIL_LAYER=daily -> status 1; !/fakekeyMUSTNOTLEAK|fakeaccount0000/.test(stdout+stderr)
test('the script never calls a deleting or moving rclone subcommand')
//   after success and failure runs: docker.log has no line matching /\b(delete|deletefile|purge|move|moveto|sync|cleanup)\b/ and no FORBIDDEN
```

Counts count only `.dump.gpg` names (json manifests are not counted).

- [ ] **Step 3: Run tests, expect failures**

Run: `node --test ops/backup/shymkent/offsite-backup.test.mjs` (in WSL/Linux)
Expected: FAIL (script missing).

- [ ] **Step 4: Implement `offsite-backup.sh`**

`set -euo pipefail; set +x; umask 077`. Validate config first (exit 64 before touching anything; paths absolute and existing, `BACKUP_AUTO_DIR` mode 0700, `B2_ENV_FILE` regular file mode 0600). Run `BACKUP_OUTPUT_DIR="$BACKUP_AUTO_DIR" "$BACKUP_SCRIPT"`; take the new name from its `backup:PASS <name>` line and check the pair exists. Layer choice (final, Task 2 only adds tests): `lsf` each layer; upload to `daily/` always, to `weekly/` if no listed name has the current ISO week key (`date -u -d <stamp> +%G-W%V`), to `monthly/` if none has the current `%Y-%m`; stamps come from names (`YYYYMMDDTHHMMSSZ`). Upload order per layer: `.dump.gpg`, then `.json`. JSON state: `jq` is not on the host, so read the previous `status.json` and write the new one with one `python3 -I -c` helper inside the script (python3 is on the server: `shymkent-status` uses it); arguments passed as argv, never interpolated into code. Print only `offsite_backup:PASS <name> counts=<d>/<w>/<m> missing=<n>` or `offsite_backup:FAIL <reason>`.

- [ ] **Step 5: Run tests, expect PASS**

Run: `node --test ops/backup/shymkent/offsite-backup.test.mjs`

- [ ] **Step 6: Commit**

```bash
git add ops/backup/shymkent/offsite-backup.sh ops/backup/shymkent/testlib.mjs ops/backup/shymkent/offsite-backup.test.mjs
git commit -m "feat(backup): offsite backup script for B2 (config, dump, upload, status)"
```

### Task 2: Layers catch-up, ledger and missing check, local rotation

**Files:**
- Modify: `ops/backup/shymkent/offsite-backup.sh`
- Test: `ops/backup/shymkent/offsite-backup.test.mjs`

**Interfaces:**
- Consumes: Task 1 fixture and `status.json` v1.
- Produces: final semantics of `counts`, `missing`, `ledger`; ledger entries older than the layer retention are dropped on each successful run.

- [ ] **Step 1: Write failing tests**

```js
test('weekly and monthly copies are made once per period')
//   runs at 2026-12-14, 12-15, 12-16 (Mon..Wed, same ISO week, same month)
//   -> daily 3 dumps, weekly 1, monthly 1
test('a failed run on the 1st is caught up by the next success')
//   2027-01-01 with TEST_UPLOAD_FAIL_LAYER=monthly -> status 1; then 2027-01-02 ok -> monthly has one 202701.. file
test('a partial failure skips local rotation and the next run retries the missing layer')
//   pre-fill auto/ with 8 old pairs; TEST_UPLOAD_FAIL_LAYER=weekly -> status 1, all pairs still present, lastFailure 'upload'
//   next run ok -> weekly uploaded, auto/ keeps exactly the 7 newest pairs
test('rotation keeps foreign files and manual dumps outside auto/')
//   auto/ has 'notes.txt', 'shymkent-manual.dump.gpg'; parent dir has a manual pair -> all survive 10 runs
test('a file that vanished from B2 before its retention ended is counted as missing')
//   after 3 runs, remove one daily dump from FAKE_B2 -> next run: missing 1, exit 0 (the run itself succeeded)
test('ledger entries older than retention are dropped and not reported missing')
//   FAKE_NOW jumps 20 days; daily files from the first runs removed from FAKE_B2 -> missing 0, ledger.daily has no names older than 13 days
test('list failure is a failed run with lastFailure "list"')
```

- [ ] **Step 2: Run tests, expect failures** — `node --test ops/backup/shymkent/offsite-backup.test.mjs`
- [ ] **Step 3: Implement** — period presence stays decided from `lsf` (Task 1), not from the ledger, so a lost state file never causes duplicate months. Missing = ledger names with `age < retention_days − 1` that are absent from the `lsf` result. Rotation: sort matching `.dump.gpg` names, delete pairs beyond the newest 7 with `rm -f --` on explicit names only.
- [ ] **Step 4: Run tests, expect PASS**
- [ ] **Step 5: Commit** — `git commit -m "feat(backup): weekly/monthly catch-up, missing-copy check, local rotation"`

### Task 3: systemd units

**Files:**
- Create: `ops/backup/shymkent/shymkent-backup.service`, `ops/backup/shymkent/shymkent-backup.timer`
- Test: `ops/backup/shymkent/units.test.mjs` (reuse the parser style of `ops/monitor/shymkent/units.test.mjs`)

**Interfaces:**
- Consumes: script path `/var/lib/shymkent/release/backup/offsite-backup.sh`, env from `/etc/shymkent/backup/backup.env`.

- [ ] **Step 1: Write failing tests** asserting:
  - service: `Type=oneshot`; `EnvironmentFile=/etc/shymkent/backup/backup.env` only (never `b2.env`); `Environment=` exactly `BACKUP_AUTO_DIR=/var/backups/shymkent/auto`, `BACKUP_STATE_DIR=/var/lib/shymkent/backup/state`, `B2_ENV_FILE=/etc/shymkent/backup/b2.env`; `ExecStartPre=/usr/bin/test -r /etc/shymkent/backup/b2.env` and `ExecStartPre=/usr/bin/docker image inspect --format {{.Id}} ${RCLONE_IMAGE}`; `ExecStart=/var/lib/shymkent/release/backup/offsite-backup.sh`; `TimeoutStartSec=30min`; `Nice=10`, `IOSchedulingClass=idle`; `Requires=docker.service`; `After=network-online.target docker.service`; no `SuccessExitStatus`, no `Restart`, no `[Install]`, no `Condition*`.
  - timer: exactly one `OnCalendar=*-*-* 03:30:00 UTC`, `Persistent=false`, `Unit=shymkent-backup.service`, `WantedBy=timers.target`.
- [ ] **Step 2: Run, expect FAIL** — `node --test ops/backup/shymkent/units.test.mjs`
- [ ] **Step 3: Write the units** with header comments in the style of `ops/sync/shymkent/shymkent-sync.service` (what it does, how to install, that only the Owner enables the timer, exit codes 0/1/64).
- [ ] **Step 4: Run, expect PASS**
- [ ] **Step 5: Commit** — `git commit -m "feat(backup): systemd service and 03:30 UTC timer"`

### Task 4: Backup line in the daily report

**Files:**
- Modify: `scripts/ops/sync-report.mjs`, `scripts/ops/sync-report.test.mjs`
- Modify: `ops/monitor/shymkent/compose.monitor.yml`, `ops/monitor/shymkent/compose.test.mjs`
- Modify: `ops/monitor/shymkent/shymkent-report.service`, `ops/monitor/shymkent/units.test.mjs`

**Interfaces:**
- Consumes: `status.json` v1 (Task 1/2).
- Produces: `export function backupLine(now: number, status: object|null): string`; `buildReport({ ..., backup })` appends it after the Arbuz line and before the monitor line; `main` reads `/backup/status.json` (`deps.backupStatusPath` override) and passes `null` on any read/parse/shape error.
- Compose: `report` service gets a third bind mount `source: ${BACKUP_STATE_DIR:?set BACKUP_STATE_DIR to an absolute path}`, `target: /backup`, `read_only: true`. The `monitor` service does not get it.
- Unit: `shymkent-report.service` gets `Environment=BACKUP_STATE_DIR=/var/lib/shymkent/backup/state`.

- [ ] **Step 1: Write failing tests** (`now` = 2026-12-14T05:30:00Z = 10:30 local):

```js
backupLine(now, null)                                  === '❌ Бэкап: status.json не найден'
backupLine(now, ok({counts:{daily:14,weekly:8,monthly:12}}))   === '✅ Бэкап: B2 в 08:30, копий 14/8/12'
backupLine(now, ok({counts:{daily:3,weekly:1,monthly:1}}))     === '⚠️ Бэкап: B2 в 08:30, копий 3/1/1 (идёт накопление)'
backupLine(now, ok({missing:2}))                       === '❌ Бэкап: в B2 пропало копий: 2 (B2 в 08:30, копий 14/8/12)'
backupLine(now, {...ok(), lastFailureAt:'2026-12-14T03:31:00Z', lastFailure:'upload'})
  === '❌ Бэкап: последний успешный 13 декабря в 08:30 (сбой: upload)'   // ok() has lastSuccessAt 2026-12-13T03:30Z here
backupLine(now, {...ok(), lastSuccessAt:'2026-12-13T03:00:00Z'}) // older than 26 h
  starts with '❌ Бэкап: последний успешный 13 декабря в 08:00'
backupLine(now, {...ok(), lastSuccessAt:null, lastFailureAt:'2026-12-14T03:31:00Z', lastFailure:'dump'})
  === '❌ Бэкап: успешных бэкапов ещё не было (сбой: dump)'
backupLine(now, {...ok(), lastSuccessAt:'2026-12-15T03:30:00Z'})  // from the future
  starts with '❌'
// buildReport order: header, sync lines, Arbuz, Бэкап, Монитор API
// compose test: report mounts /backup read-only from BACKUP_STATE_DIR; monitor has no /backup mount
// units test: report.service Environment set gains BACKUP_STATE_DIR=/var/lib/shymkent/backup/state
```

`ok(over)` = a valid v1 status with `lastSuccessAt` today 03:30 UTC (08:30 local), `lastFailure` null, counts 14/8/12, missing 0, merged with `over`. Counts are full at `>= 14/8/12`. Freshness limit 26 h (`BACKUP_FRESH = 26 * HOUR`).

- [ ] **Step 2: Run, expect FAIL** — `node --test scripts/ops/sync-report.test.mjs ops/monitor/shymkent/compose.test.mjs ops/monitor/shymkent/units.test.mjs`
- [ ] **Step 3: Implement** `backupLine` and a `parseBackupStatus(text)` validator (version 1, ISO strings or null, integer counts ≥ 0, integer missing ≥ 0; otherwise `null`), wire `main`, edit compose and the unit. Update the header comment of `compose.monitor.yml` with the new variable and `ops/monitor/README.md` (report example and files table).
- [ ] **Step 4: Run, expect PASS** (same command; also `node scripts/ops/sync-report.mjs --offline`).
- [ ] **Step 5: Commit** — `git commit -m "feat(report): daily backup line from the offsite backup status"`

### Task 5: `shymkent-status` backup section

**Files:**
- Modify: `ops/status/shymkent_status.py`, `ops/status/shymkent_status_test.py`, `ops/status/README.md`

**Interfaces:**
- Consumes: `status.json` v1 at `/var/lib/shymkent/backup/state/status.json`.

- [ ] **Step 1: Write failing tests** (style of existing tests, fake host):
  - `TIMERS` includes `'shymkent-backup'`; `IMAGE_ENVS['rclone'] == '/etc/shymkent/backup/backup.env'`, `IMAGE_KEYS['rclone'] == 'RCLONE_IMAGE'`.
  - `FORBIDDEN` contains `'b2.env'`; the tool never reads `/etc/shymkent/backup/b2.env`.
  - `section_backup`: valid fresh status → line `last=<utc> (<age> ago) file=<name> counts=14/8/12 missing=0`, no warn; missing > 0 → warn `backup: N copies missing in B2`; older than 26 h → warn `backup has not succeeded for <age>`; failure newer than success → warn `backup failed: <reason>`; unreadable → warn `backup status unreadable (...)`.
  - `SECTIONS` order: `section_backup` right after `section_arbuz`.
- [ ] **Step 2: Run, expect FAIL** — `python3 -B -m unittest discover -s ops/status -p '*_test.py'`
- [ ] **Step 3: Implement** with `BACKUP_STATUS` and `BACKUP_MAX_AGE = 26 * 3600` constants.
- [ ] **Step 4: Run, expect PASS**
- [ ] **Step 5: Commit** — `git commit -m "feat(status): backup section in shymkent-status"`

### Task 6: README, CI wiring, task report

**Files:**
- Create: `ops/backup/shymkent/README.md` (Russian, like other server runbooks)
- Modify: `ops/postgres/vps/README.md` (section 5: one line pointing to the new README for scheduled offsite copies)
- Modify: `scripts/ci/run-checks.mjs` (ops group: add `ops/backup/shymkent/offsite-backup.test.mjs`, `ops/backup/shymkent/units.test.mjs`)
- Create: `docs/production/reports/SHYMKENT_OFFSITE_BACKUP_REPORT.md`

- [ ] **Step 1: README** covering, with copy-ready commands and no placeholders except values only the Owner has (bucket name, key — entered by the Owner in files, never shown):
  1. B2 setup in the web panel: account; **Caps & Alerts: daily storage cap $0, alerts 75 %/100 %** before anything else; private bucket with **Object Lock on at creation**, default retention **governance 14 days**; lifecycle rules exactly `daily/` 14→7, `weekly/` 56→7, `monthly/` 365→7 (hide after upload → delete after hide), and a warning never to add an empty-prefix rule; application key limited to the bucket with `listBuckets, listFiles, writeFiles` (+ `readFiles` only if the rollout check needs it), without `deleteFiles`, `writeBuckets`, `writeBucketRetentions`, `writeFileRetentions`, `bypassGovernance`.
  2. `b2.env` format (three `RCLONE_CONFIG_B2_*` lines), created on the workstation, copied by `scp`, installed root 0600; checks print only line count and value lengths.
  3. `backup.env` keys and values (`BACKUP_SCRIPT=/var/lib/shymkent/release/ops/postgres/vps/backup.sh`, `PG_CONTAINER=shymkent-postgres`, `BACKUP_GPG_HOME=/etc/shymkent/gpg`, `BACKUP_GPG_RECIPIENT`, `B2_BUCKET`, `RCLONE_IMAGE`).
  4. Directories with owners/modes from Global Constraints.
  5. Rollout order (see "Rollout" below), rollback, restore drill monthly from `monthly/` with `ops/postgres/vps/restore-drill.sh`, and how to recover hidden files with the master key.
- [ ] **Step 2: CI wiring**, then run `node scripts/ci/run-checks.mjs ops` and `node scripts/ci/run-checks.mjs security` (Node 24, Linux/WSL) — expect both to finish without failure.
- [ ] **Step 3: Task report** per `AGENTS.md` (baseline SHA, changed files, decisions, commands with PASS/FAIL/SKIP/NOT_RUN; server steps marked NOT_RUN until the Owner does them).
- [ ] **Step 4: Full local CI** — `AdilBaga-local-ci/run-local.mjs` in the background (memory rule), all groups green.
- [ ] **Step 5: Commit** — `git commit -m "docs(backup): offsite backup runbook, CI wiring, task report"`; then PR into `main` per `AGENTS.md`.

## Rollout (after merge; Owner types every server command, one approval per step)

The assistant prepares workstation artifacts itself (memory rule): the release archive `git archive` of `ops/backup/shymkent` and `ops/monitor/shymkent/compose.monitor.yml` + units from clean `main`, the new `shymkent-monitor:<date>-<sha12>` image, and the rclone image: `docker pull rclone/rclone:<latest stable>` → record the digest → `docker save` → SHA-256. The Owner then:

1. Sets up B2 (README step 1) and creates `b2.env` on the workstation.
2. `scp` of the three artifacts and `b2.env`; SHA-256 check on the server; `docker load` of both images.
3. Creates directories, `backup.env`, installs `b2.env`; installs the release files and units; `systemctl daemon-reload`.
4. **Negative check:** with the server key, upload a synthetic file to `daily/` and try `rclone deletefile` on it — must be refused. (One-off `docker run` command given in the README; the synthetic file then expires by lifecycle.)
5. `systemctl start shymkent-backup.service`; journal shows `offsite_backup:PASS`; the B2 panel shows the pair in all three layers; `status.json` counts 1/1/1.
6. Restore drill of that copy on the workstation → `restore_drill:PASS`.
7. Switches `image.env` of the monitor to the new image; `systemctl start shymkent-report.service` → the Telegram report has the `Бэкап` line.
8. `systemctl enable --now shymkent-backup.timer`; next day check the 10:30 UTC report and `shymkent-status`.

Rollback: `systemctl disable --now shymkent-backup.timer`; monitor `image.env` back to the previous image; B2 files and `auto/` stay; revoke the key in the B2 panel if needed.
