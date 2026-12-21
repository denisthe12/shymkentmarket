# Morning price sync moved from 04:00 to 05:00 UTC

- Baseline: `main` at `0410727`. Code change: `8c72227`.
- Owner approval: 2026-12-21 (branch, push and PR; no merge, no rollout).

## Why

Server journal, 2026-12-10..21: the Gramad scraper failed in 4 of 12 runs at 04:00 UTC (two partial catalogues, two
HTTP 400 on one section) and in 0 of 12 runs at 10:00 UTC. Each time the previous Gramad file was published and the
day run recovered. **Whether 05:00 UTC avoids these failures is not proven**: there are no runs at that hour yet.

## Change

- `shymkent-sync.timer`: 04:00 → 05:00 UTC (10:00 Shymkent); 10:00 UTC unchanged.
- `scripts/ops/sync-report.mjs`: expected slots 05:00 and 10:00 UTC.
- `ops/status/shymkent_status.py`: snapshot and daily-run age limits 19 h → 20 h, because the 10:00 → 05:00 gap is 19 h.
- Tests, comments and READMEs follow. Arbuz (02:00 UTC) and backup (03:30 UTC) schedules are unchanged.

## Checks on `8c72227`

The changed tests were run before the code change and failed as expected.

| Check | Result |
| --- | --- |
| `run-local.mjs` (contracts, go, schema, pipeline, frontend, guard, security, ops, postgres, staging) | PASS |
| `node --test` in WSL: sync and Arbuz schedule, backup and monitor units, sync report (57 tests, `systemd-analyze` present) | PASS |
| `python3 -m unittest discover -s ops/status` (34 tests) | PASS |
| Server rollout | NOT_RUN |

## Rollout (needs a separate Owner approval)

New monitor image (for the report slots), new `shymkent-sync.timer`, new `shymkent-status`; the sync image does not
change. Install after 10:30 UTC, so that the same day gets neither an extra 05:00 run nor a false "run not found"
line. Rollback: restore the previous timer, status script and monitor image tag.

## After rollout

Watch the 05:00 UTC runs. If Gramad still fails there, the next candidate is a retry for HTTP 400 and for a coverage
shortfall, not a later hour.
