import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, copyFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const dir = import.meta.dirname;
const read = (name) => readFileSync(resolve(dir, name), 'utf8');

// Minimal unit-file parser: sections, repeated keys kept as arrays, comments ignored.
const parse = (text) => {
  const out = {};
  let section = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const head = line.match(/^\[(\w+)\]$/);
    if (head) { section = out[head[1]] = {}; continue; }
    assert.ok(section, `key outside a section: ${line}`);
    const eq = line.indexOf('=');
    assert.ok(eq > 0, `not a key=value line: ${line}`);
    const key = line.slice(0, eq);
    (section[key] ??= []).push(line.slice(eq + 1));
  }
  return out;
};
const one = (sec, key) => { assert.equal(sec[key]?.length, 1, `${key} exactly once`); return sec[key][0]; };

const service = parse(read('shymkent-sync.service'));
const timer = parse(read('shymkent-sync.timer'));

test('service is a one-shot compose run with a visible exit code and a 20 minute ceiling', () => {
  const s = service.Service;
  assert.equal(one(s, 'Type'), 'oneshot');
  assert.equal(one(s, 'WorkingDirectory'), '/var/lib/shymkent/release/sync');
  assert.equal(one(s, 'ExecStart'),
    '/usr/bin/docker compose -f compose.sync.yml run --rm --name shymkent-sync-run sync');
  assert.equal(one(s, 'TimeoutStartSec'), '20min');
  assert.deepEqual(s.EnvironmentFile, ['/etc/shymkent/sync/image.env']);
  assert.deepEqual(s.Environment, ['SYNC_DATA_DIR=/var/lib/shymkent/sync']);
  // exit codes 3 and 4 (published with a warning) must stay visible as a failed unit, not be mapped to success
  for (const hidden of ['SuccessExitStatus', 'RestartForceExitStatus', 'Restart']) assert.equal(s[hidden], undefined, hidden);
  // a stuck or stale container is removed by its fixed name before and after the run
  assert.deepEqual(s.ExecStartPre, ['-/usr/bin/docker rm -f shymkent-sync-run']);
  assert.deepEqual(s.ExecStopPost, ['-/usr/bin/docker rm -f shymkent-sync-run']);
});

test('service runs at a low priority and does not skip silently', () => {
  const s = service.Service;
  assert.ok(Number(one(s, 'Nice')) > 0);
  assert.equal(one(s, 'IOSchedulingClass'), 'idle');
  assert.equal(service.Unit.ConditionPathExists, undefined, 'a missing file must fail the run, not skip it');
  assert.equal(service.Install, undefined, 'the service is never enabled on its own, only the timer');
  assert.ok(service.Unit.Requires.includes('docker.service'));
});

test('timer fires at 06:00 and 15:00 Shymkent time, written in UTC, with no catch-up', () => {
  const t = timer.Timer;
  assert.deepEqual(t.OnCalendar, ['*-*-* 01:00:00 UTC', '*-*-* 10:00:00 UTC']);
  assert.equal(one(t, 'Unit'), 'shymkent-sync.service');
  assert.equal(one(t, 'Persistent'), 'false');
  assert.equal(t.RandomizedDelaySec, undefined);
  assert.deepEqual(timer.Install.WantedBy, ['timers.target']);
});

test('units name only Shymkent resources and carry no secrets or host details', () => {
  for (const name of ['shymkent-sync.service', 'shymkent-sync.timer']) {
    const text = read(name);
    assert.ok(!/aktau|adilbaga|arbuz-manual/i.test(text), `${name}: no Aktau names, no manual Arbuz entry point`);
    assert.ok(!/\b\d{1,3}(\.\d{1,3}){3}\b/.test(text), `${name}: no IP address`);
    assert.ok(!/password|secret|token|postgres:\/\//i.test(text.replace(/^#.*$/gm, '')), `${name}: no secrets`);
  }
  assert.ok(!/SYNC_STORES/.test(read('shymkent-sync.service')), 'the store list stays in sync.env, not in the unit');
});

const analyze = spawnSync('systemd-analyze', ['--version'], { stdio: 'ignore' });
const hasAnalyze = analyze.status === 0;

test('systemd-analyze verify accepts both units', { skip: !hasAnalyze && 'systemd-analyze not installed' }, () => {
  const work = mkdtempSync(join(tmpdir(), 'shymkent-units-'));
  try {
    for (const name of ['shymkent-sync.service', 'shymkent-sync.timer']) { copyFileSync(resolve(dir, name), join(work, name)); chmodSync(join(work, name), 0o644); }
    // the unit refers to files that exist only on the server; verify the syntax, not the host
    const result = spawnSync('systemd-analyze', ['verify', join(work, 'shymkent-sync.service'), join(work, 'shymkent-sync.timer')], { encoding: 'utf8' });
    const complaints = (result.stdout + result.stderr).split('\n').filter((l) => l.trim()
      && !/docker\.service|network-online\.target|timers\.target|Failed to (open|load|create)|is not executable|No such file/i.test(l));
    assert.deepEqual(complaints, [], complaints.join('\n'));
  } finally { rmSync(work, { recursive: true, force: true }); }
});

test('systemd reads the schedule as 06:00 and 15:00 in Shymkent (UTC+5)', { skip: !hasAnalyze && 'systemd-analyze not installed' }, () => {
  // The host zone is set to Almaty on purpose: the UTC suffix must still give 01:00 and 10:00 UTC, i.e. 06:00 and 15:00 at +05.
  // lines: "Next elapse: Sat 2026-12-05 06:00:00 +05", "(in UTC): Sat 2026-12-05 01:00:00 UTC", "Iter. #2: ..."
  const hours = (out, zone) => [...out.matchAll(new RegExp(`(?:Next elapse|Iter\\. #\\d+|\\(in UTC\\)): \\w+ \\d{4}-\\d\\d-\\d\\d (\\d\\d):00:00 ${zone}$`, 'gm'))].map((m) => m[1]);
  const local = new Set(); const utc = new Set();
  for (const expr of timer.Timer.OnCalendar) {
    const r = spawnSync('systemd-analyze', ['calendar', '--iterations=4', expr], { encoding: 'utf8', env: { ...process.env, TZ: 'Asia/Almaty' } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Normalized form: \*-\*-\* \d\d:00:00 UTC/);
    hours(r.stdout, '\\+05').forEach((h) => local.add(h));
    hours(r.stdout, 'UTC').forEach((h) => utc.add(h));
  }
  assert.deepEqual([...local].sort(), ['06', '15']);
  assert.deepEqual([...utc].sort(), ['01', '10']);
});
