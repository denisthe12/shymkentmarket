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

const service = parse(read('shymkent-arbuz.service'));
const timer = parse(read('shymkent-arbuz.timer'));
const syncTimer = parse(read('shymkent-sync.timer'));

// systemd time spans used here: "15min", "20min", "3h"
const minutes = (span) => {
  const m = span.match(/^(\d+)(min|h)$/);
  assert.ok(m, `unsupported time span ${span}`);
  return Number(m[1]) * (m[2] === 'h' ? 60 : 1);
};
const clock = (expr) => {
  const m = expr.match(/^\*-\*-\* (\d\d):(\d\d):00 UTC$/);
  assert.ok(m, `unsupported OnCalendar ${expr}`);
  return Number(m[1]) * 60 + Number(m[2]);
};

test('service is a one-shot compose run of the scraper with a 15 minute ceiling and a fixed container name', () => {
  const s = service.Service;
  assert.equal(one(s, 'Type'), 'oneshot');
  assert.equal(one(s, 'WorkingDirectory'), '/var/lib/shymkent/release/sync');
  assert.equal(one(s, 'ExecStart'),
    '/usr/bin/docker compose -f compose.arbuz.yml run --rm --name shymkent-arbuz-run arbuz');
  assert.equal(one(s, 'TimeoutStartSec'), '15min');
  assert.deepEqual(s.EnvironmentFile, ['/etc/shymkent/sync/arbuz-image.env']);
  assert.deepEqual(s.Environment, ['SYNC_DATA_DIR=/var/lib/shymkent/sync']);
  assert.ok(service.Unit.Requires.includes('docker.service'));
  assert.equal(service.Install, undefined, 'the service is never enabled on its own, only the timer');
  assert.equal(s.SuccessExitStatus, undefined, 'no exit code is hidden behind success');
  assert.deepEqual(s.ExecStopPost, ['-/usr/bin/docker rm shymkent-arbuz-run']);
});

test('before a run: stale scraper container is removed, and a running sync blocks the start visibly', () => {
  const pre = service.Service.ExecStartPre;
  assert.equal(pre.length, 2);
  assert.ok(pre.includes('-/usr/bin/docker rm shymkent-arbuz-run'));
  const guard = pre.find((l) => l !== '-/usr/bin/docker rm shymkent-arbuz-run');
  assert.ok(!guard.startsWith('-'), 'the sync check must not ignore its own failure: a failure must stop the unit');
  assert.match(guard, /shymkent-sync-run/);
  assert.match(guard, /docker ps/);
  assert.match(guard, /exit 1/);
  assert.match(guard, /\$\$/, 'dollar signs are escaped for systemd');
});

test('retries: only source-neutral failures, 20 minute pause, at most three starts, never after a source refusal', () => {
  const s = service.Service;
  assert.equal(one(s, 'Restart'), 'on-failure');
  assert.equal(one(s, 'RestartSec'), '20min');
  const prevented = one(s, 'RestartPreventExitStatus').split(/\s+/).map(Number);
  assert.ok(prevented.includes(3), 'exit 3 (source refusal) is never retried');
  assert.ok(prevented.includes(2), 'exit 2 (configuration) is never retried');
  assert.equal(one(service.Unit, 'StartLimitBurst'), '3');
  assert.ok(minutes(one(service.Unit, 'StartLimitIntervalSec')) >= 180, 'start-limit window of at least 3 hours');
});

test('worst case (three attempts plus two pauses) ends before the 04:00 UTC sync', () => {
  const start = clock(one(timer.Timer, 'OnCalendar'));
  const attempts = Number(one(service.Unit, 'StartLimitBurst'));
  const worst = start + attempts * minutes(one(service.Service, 'TimeoutStartSec')) + (attempts - 1) * minutes(one(service.Service, 'RestartSec'));
  const firstSync = Math.min(...syncTimer.Timer.OnCalendar.map(clock));
  assert.ok(worst < firstSync, `worst case ends at ${Math.floor(worst / 60)}:${String(worst % 60).padStart(2, '0')} UTC, sync starts at ${firstSync / 60}:00 UTC`);
  assert.ok(firstSync - worst >= 15, 'at least a quarter of an hour of slack before the sync');
});

test('timer fires once a day at 02:00 UTC with no catch-up', () => {
  const t = timer.Timer;
  assert.deepEqual(t.OnCalendar, ['*-*-* 02:00:00 UTC']);
  assert.equal(one(t, 'Unit'), 'shymkent-arbuz.service');
  assert.equal(one(t, 'Persistent'), 'false');
  assert.equal(t.RandomizedDelaySec, undefined);
  assert.deepEqual(timer.Install.WantedBy, ['timers.target']);
});

test('units carry no secrets, IP addresses or Aktau names and keep the store list out of the unit', () => {
  for (const name of ['shymkent-arbuz.service', 'shymkent-arbuz.timer']) {
    const text = read(name);
    assert.ok(!/aktau|adilbaga/i.test(text), `${name}: no Aktau names`);
    assert.ok(!/\b\d{1,3}(\.\d{1,3}){3}\b/.test(text), `${name}: no IP address`);
    assert.ok(!/password|secret|token|postgres:\/\//i.test(text.replace(/^#.*$/gm, '')), `${name}: no secrets`);
  }
  assert.equal(service.Service.EnvironmentFile.length, 1, 'only the non-secret image file is loaded');
});

const hasAnalyze = spawnSync('systemd-analyze', ['--version'], { stdio: 'ignore' }).status === 0;

test('systemd-analyze verify accepts both units', { skip: !hasAnalyze && 'systemd-analyze not installed' }, () => {
  const work = mkdtempSync(join(tmpdir(), 'shymkent-arbuz-units-'));
  try {
    for (const name of ['shymkent-arbuz.service', 'shymkent-arbuz.timer']) { copyFileSync(resolve(dir, name), join(work, name)); chmodSync(join(work, name), 0o644); }
    const result = spawnSync('systemd-analyze', ['verify', join(work, 'shymkent-arbuz.service'), join(work, 'shymkent-arbuz.timer')], { encoding: 'utf8' });
    const complaints = (result.stdout + result.stderr).split('\n').filter((l) => l.trim()
      && !/docker\.service|network-online\.target|timers\.target|Failed to (open|load|create)|is not executable|No such file/i.test(l));
    assert.deepEqual(complaints, [], complaints.join('\n'));
  } finally { rmSync(work, { recursive: true, force: true }); }
});

test('systemd reads the schedule as 02:00 UTC, whatever the host zone', { skip: !hasAnalyze && 'systemd-analyze not installed' }, () => {
  const r = spawnSync('systemd-analyze', ['calendar', '--iterations=3', one(timer.Timer, 'OnCalendar')], { encoding: 'utf8', env: { ...process.env, TZ: 'Asia/Almaty' } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Normalized form: \*-\*-\* 02:00:00 UTC/);
});

test('the scraper wall-time budget ends before the systemd ceiling, so a slow run fails cleanly instead of being killed', () => {
  const script = read('../../../pipeline/scripts/arbuz-server-run.sh');
  const minutesBudget = Number(script.match(/readonly [^\n]*MINUTES=(\d+)/)?.[1]);
  assert.ok(Number.isInteger(minutesBudget), 'MINUTES constant found');
  assert.ok(minutesBudget < minutes(one(service.Service, 'TimeoutStartSec')), `${minutesBudget} min must be below TimeoutStartSec`);
});

test('a hand-started scraper container is never force-removed by the unit (a live one makes the start fail visibly)', () => {
  const lines = [...service.Service.ExecStartPre, ...service.Service.ExecStopPost];
  assert.ok(!lines.some((l) => /docker rm -f shymkent-arbuz-run/.test(l)));
});
