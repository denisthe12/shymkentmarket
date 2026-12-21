# Flaky timer race in the production verifier test

- Baseline: `main` at `047a276`. Test-only change.
- Owner approval: 2026-12-21 (fix and PR).

## Why

CI run 50800569374 on `047a276` failed in the Security job (`ops` group): `https transport uses https.get for the
public host` got `PASS, BLOCKED` instead of `PASS, PASS`. The test shortened every `setTimeout` to 1 ms to make the
public request time out, which also raced the two synthetic local replies.

## Change

`scripts/ops/verify-go-production.test.mjs`: timers are no longer mocked; the synthetic public request emits an error
at once, so the expected reason is `transport` instead of `timeout`. The timeout path stays covered by
`plain http transport timeout`. The verifier itself is unchanged.

## Checks

| Check | Result |
| --- | --- |
| Original test with a temporary delay in the local mock | FAIL, as in CI |
| Fixed test file with a temporary 50 ms delay (26 tests) | PASS |
| `run-local.mjs ops,security` on the final test file | PASS |
| Other local CI groups | NOT_RUN (not touched by the change) |
