import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, mkdtempSync, copyFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const dir = import.meta.dirname;
const read = name => readFileSync(resolve(dir, name), 'utf8');
const NAMES = ['shymkent-monitor.service', 'shymkent-monitor.timer', 'shymkent-report.service', 'shymkent-report.timer'];

// Minimal unit-file parser: sections, repeated keys kept as arrays, comments ignored.
const parse = text => {
  const out = {}; let section = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const head = line.match(/^\[(\w+)\]$/);
    if (head) { section = out[head[1]] = {}; continue; }
    assert.ok(section, `key outside a section: ${line}`);
    const eq = line.indexOf('='); assert.ok(eq > 0, `not a key=value line: ${line}`);
    (section[line.slice(0, eq)] ??= []).push(line.slice(eq + 1));
  }
  return out;
};
const one = (sec, key) => { assert.equal(sec[key]?.length, 1, `${key} exactly once`); return sec[key][0]; };
const units = Object.fromEntries(NAMES.map(n => [n, parse(read(n))]));

for (const [name, run, service, timeout] of [['monitor', 'shymkent-monitor-run', 'monitor', '90s'], ['report', 'shymkent-report-run', 'report', '150s']]) {
  test(`${name} service is a one-shot compose run of the ${service} service`, () => {
    const u = units[`shymkent-${name}.service`], s = u.Service;
    assert.equal(one(s, 'Type'), 'oneshot');
    assert.equal(one(s, 'WorkingDirectory'), '/var/lib/shymkent/release/monitor');
    assert.equal(one(s, 'ExecStart'), `/usr/bin/docker compose -f compose.monitor.yml run --rm --name ${run} ${service}`);
    assert.deepEqual(s.EnvironmentFile, ['/etc/shymkent/monitor/image.env']);
    assert.deepEqual([...s.Environment].sort(), ['BACKUP_STATE_DIR=/var/lib/shymkent/backup/state', 'MONITOR_STATE_DIR=/var/lib/shymkent/monitor/state', 'SYNC_DATA_DIR=/var/lib/shymkent/sync']);
    assert.equal(s.ExecStartPre[0], `-/usr/bin/docker rm -f ${run}`);
    assert.deepEqual(s.ExecStartPre.slice(1), ['/usr/bin/test -r /etc/shymkent/monitor/telegram.env', '/usr/bin/docker image inspect --format {{.Id}} ${MONITOR_IMAGE}']);
    assert.deepEqual(s.ExecStopPost, [`-/usr/bin/docker rm -f ${run}`]);
    assert.equal(one(s, 'TimeoutStartSec'), timeout);
    assert.ok(u.Unit.Requires.includes('docker.service'));
    assert.equal(one(u.Unit, 'After'), 'network-online.target docker.service');
    assert.equal(u.Unit.ConditionPathExists, undefined, 'a missing file must fail the run, not skip it');
    assert.equal(u.Install, undefined, 'only the timer is enabled');
  });
}

test('monitor exit 1 (incident reported) is success, exit 2 (BLOCKED) leaves the unit failed; report has no SuccessExitStatus', () => {
  const m = units['shymkent-monitor.service'].Service;
  assert.equal(one(m, 'SuccessExitStatus'), '1');
  assert.ok(!/2/.test(one(m, 'SuccessExitStatus')));
  assert.equal(units['shymkent-report.service'].Service.SuccessExitStatus, undefined);
  for (const hidden of ['RestartForceExitStatus', 'Restart']) for (const n of NAMES.filter(x => x.endsWith('.service'))) assert.equal(units[n].Service[hidden], undefined);
});

test('secrets are read by compose only: units only test that the Telegram env file is readable', () => {
  for (const n of NAMES) assert.ok(!/telegram\.env/.test(read(n).replace(/^#.*$/gm, '').replace(/^ExecStartPre=\/usr\/bin\/test -r \/etc\/shymkent\/monitor\/telegram\.env$/gm, '')), n);
  for (const n of NAMES.filter(x => x.endsWith('.service'))) assert.ok(!(units[n].Service.EnvironmentFile ?? []).some(p => /telegram/.test(p)), n);
});

test('monitor timer: every 5 minutes after the last run, no catch-up', () => {
  const t = units['shymkent-monitor.timer'].Timer;
  assert.equal(one(t, 'OnBootSec'), '5min');
  assert.equal(one(t, 'OnUnitInactiveSec'), '5min');
  assert.equal(one(t, 'Persistent'), 'false');
  assert.equal(t.OnCalendar, undefined);
  assert.equal(one(t, 'Unit'), 'shymkent-monitor.service');
  assert.deepEqual(units['shymkent-monitor.timer'].Install.WantedBy, ['timers.target']);
});

test('report timer: 10:30 UTC (15:30 Shymkent), persistent', () => {
  const t = units['shymkent-report.timer'].Timer;
  assert.deepEqual(t.OnCalendar, ['*-*-* 10:30:00 UTC']);
  assert.equal(one(t, 'Persistent'), 'true');
  assert.equal(one(t, 'Unit'), 'shymkent-report.service');
  assert.deepEqual(units['shymkent-report.timer'].Install.WantedBy, ['timers.target']);
});

test('units name only Shymkent resources and carry no secrets or host details', () => {
  for (const n of NAMES) {
    const text = read(n);
    assert.ok(!/aktau|adilbaga/i.test(text), `${n}: no Aktau names`);
    assert.ok(!/\b\d{1,3}(\.\d{1,3}){3}\b/.test(text), `${n}: no IP address`);
    assert.ok(!/password|secret|token|postgres:\/\//i.test(text.replace(/^#.*$/gm, '')), `${n}: no secrets`);
  }
  assert.deepEqual(readdirSync(dir).filter(f => /\.(service|timer)$/.test(f)).sort(), [...NAMES].sort());
});

const hasAnalyze = spawnSync('systemd-analyze', ['--version'], { stdio: 'ignore' }).status === 0;
test('systemd-analyze verify accepts all four units', { skip: !hasAnalyze && 'systemd-analyze not installed' }, () => {
  const work = mkdtempSync(join(tmpdir(), 'shymkent-monitor-units-'));
  try {
    for (const n of NAMES) { copyFileSync(resolve(dir, n), join(work, n)); chmodSync(join(work, n), 0o644); }
    const result = spawnSync('systemd-analyze', ['verify', ...NAMES.map(n => join(work, n))], { encoding: 'utf8' });
    const complaints = (result.stdout + result.stderr).split('\n').filter(l => l.trim()
      && !/docker\.service|network-online\.target|timers\.target|Failed to (open|load|create)|is not executable|No such file/i.test(l));
    assert.deepEqual(complaints, [], complaints.join('\n'));
  } finally { rmSync(work, { recursive: true, force: true }); }
});
