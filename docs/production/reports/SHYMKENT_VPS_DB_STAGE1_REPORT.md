# Shymkent VPS database — stage 1 report

Status: implementation, local checks and VPS execution (Task 6) done on 2026-12-03; stage 2 not started (needs an Owner "yes").
Design: `docs/superpowers/specs/2026-12-03-vps-database-design.md`. Plan: `docs/superpowers/plans/2026-12-03-vps-database-stage1.md`.

## Baseline

- Branch `claude/shymkenta-vps-stage1-99f074`, baseline `origin/main` = `445e581` (PR #15 merge).
- Changes are **not committed**: Owner has not yet approved a commit. Final HEAD, PR URL and hosted CI
  conclusions are recorded in separate evidence after that approval.

## Changed files

- New: `ops/postgres/vps/` — `compose.yml`, `postgres.conf`, `lib.sh`, `apply-migrations.sh`, `bootstrap.sh`,
  `verify.sh`, `backup.sh`, `restore-drill.sh`, `testlib.mjs`, tests (`compose`, `bootstrap`, `verify`, `backup`),
  `README.md` (runbook).
- Modified: `docs/README.md` (runbook link), `ops/postgres/README.md` (pointer).
- Spec and plan copied into `docs/superpowers/`. `scripts/ci/run-checks.mjs` is **untouched**; wiring the new
  tests into CI needs a separate agreement with Backend 1.

## Decisions and deviations

1. **Deviation from the design doc:** migrations are applied by the container superuser over the local socket
   (as CI and `backend-go/scripts/local-ingest-db.sh` do), not by a separate schema-owner login. Application
   logins `shymkent_api|ingest|retention` are members of the `aktau_*` groups with `ADMIN FALSE, INHERIT TRUE, SET FALSE`.
2. Own migration runner (`apply-migrations.sh`) writes `_prisma_migrations` in Prisma's format (insert, apply, mark
   finished); changed checksum or an unfinished row stops it with exit 2 before anything is applied.
   `prisma migrate status` (5.22) on a bootstrapped disposable DB reported "Database schema is up to date!" for 12 migrations.
3. `bootstrap.sh` refuses a non-empty database (exit 3) and unsafe secrets (exit 4, before any SQL). Passwords reach
   `psql` only via stdin; `log_min_error_statement=panic` is set for that session.
4. `verify.sh` checks "reader cannot write" through `has_table_privilege`, because in a read-only session PostgreSQL
   raises the read-only error before the permission check, so an attempted INSERT would prove nothing.
5. Extra test beyond the plan: a real round trip (bootstrap → backup with a throwaway GPG key → restore drill),
   a tampered-manifest negative case, and a check that a foreign container is left alone.
6. Image pinned: `postgres:17.12@sha256:97fb5337…f1a9` (tag and digest agree on 2026-12-03).

## Checks

Tests run in a Linux container (host Windows/NTFS ignores `chmod`), against disposable `postgres:17-alpine`.

| Check | Result |
| --- | --- |
| `node --test ops/postgres/vps/compose.test.mjs` (host, docker compose) | PASS 2/2 |
| `node --test 'ops/postgres/vps/*.test.mjs'` (Linux container) | PASS 8/8; 2 compose tests SKIP there (no compose plugin; they PASS on host) |
| `prisma migrate status` against bootstrapped disposable DB | PASS (up to date, 12 migrations) |
| `node scripts/ci/check-source.mjs` | PASS (1018 files) |
| `git diff --check` | PASS |
| `node --test` inherited `ops/postgres/backup.test.mjs`, `psql-run.test.mjs`, `scripts/ci/guard*.test.mjs` (Linux container) | PASS 22/22 |
| Same inherited two backup/psql tests on the Windows host | FAIL (host chmod/path semantics; files not modified by this task) |
| `node scripts/ci/run-checks.mjs security` on the Windows host | FAIL: `python3` is a Microsoft Store stub (exit 9009); not run to completion — NOT_RUN as a group |
| `node scripts/ci/run-checks.mjs ops` (host) | NOT_RUN to completion: stopped after the openssl prerequisite PASS, no further output (inherited Aktau tests; none touch this change) |
| Same `ops` test files in a Linux container | INCONCLUSIVE: `check-go-release.test.mjs` FAIL (`git rev-parse` cannot read the worktree `.git` pointer inside the container); the run then hung and was stopped. Other files seen passing: `daily-sync` shell tests (partial output only) |
| GitHub CI on final HEAD | NOT_RUN (nothing pushed) |
| VPS steps (Task 6) | NOT_RUN |

## Final review

One fresh review of the whole branch (`/code-review`, medium): 7 findings. Fixed: runbook directory ownership,
restore drill now requires the pinned production image (`DRILL_PG_IMAGE`, test RED→GREEN), runbook drill command.
Minors fixed afterwards on Owner's request (each with a test that failed first): backup file names now carry a random
8-hex suffix so same-second runs cannot clobber each other; `apply-migrations.sh` stops (exit 2) when a recorded
migration is missing on disk; scripts report "docker is not available" when docker itself is down. Still deferred:
the round-trip test needs `gpg` and does not skip without it. After the fixes: `ops/postgres/vps` tests PASS 10/10 on
Linux (+2 compose tests PASS on host), `check-source` PASS, `git diff --check` clean.

## Risks

- Backup counts come from a snapshot taken after the dump; a writer running in between would make the drill
  mismatch. Runbook: do not back up during a sync.
- A `bootstrap.sh` failure midway leaves a partial database; it must be recreated under a separate Owner "yes".
- The three mode-dependent test files skip on filesystems without `chmod`; they must run on Linux/WSL.
- Postgres on the shared host is capped at 1 GiB; sync (stage 2) must not run concurrently with other heavy work.

## Execution on the VPS (2026-12-03, commands typed by Owner, output reviewed by the assistant)

| Step | Result |
| --- | --- |
| Read-only preflight | PASS: 5432 free, `shymkent-*` names free, no custom Docker networks or `daemon.json`, 28 GB free, 2 GB swap on, ufw only 22/80/443, `gpg` 2.4.4, Docker 29 / Compose v5 |
| Finding: user not in the `docker` group | steps 1–5 run from a root shell (`sudo -i`); group membership not changed |
| Finding: UID 999 belongs to a host service account | parent directory `/var/lib/shymkent` is 0700 root so that account cannot reach the data directory; runbook updated |
| Directories, secrets (four files, 0600, 48 bytes each), public backup key imported | PASS; archive SHA-256 and key fingerprint matched the workstation values |
| `docker compose up -d` (pinned image) | PASS: `healthy`, no host port, 5432 not listening on the host, neighbor service and nginx stayed `active` |
| `bootstrap.sh` | PASS: 12 migrations applied |
| `verify.sh` | PASS: all 16 checks; database 8.5 MB, 26.9 GiB free; `postgres.conf` applied (256 MB buffers, 30 connections) |
| `backup.sh` | PASS: encrypted dump 13815 bytes and manifest, both 0600 |
| Copy to the workstation (pull) and `restore-drill.sh` there | PASS (`restore_drill:PASS`, row counts and four store codes matched) |
| Temporary copies in `/tmp` on the server | to be removed by Owner (listed in the runbook) |

Stop condition: stage 2 (sync image, first publication) does not start without an Owner "yes".
