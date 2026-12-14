import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const dir = import.meta.dirname;
const NAMES = ['shymkent-backup.service', 'shymkent-backup.timer'];
const read = name => readFileSync(resolve(dir, name), 'utf8');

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

test('service is one low-priority run of the installed script; the key file is never read by systemd', () => {
  const u = parse(read('shymkent-backup.service')), s = u.Service;
  assert.equal(one(s, 'Type'), 'oneshot');
  assert.deepEqual(s.EnvironmentFile, ['/etc/shymkent/backup/backup.env']);
  assert.deepEqual([...s.Environment].sort(), [
    'B2_ENV_FILE=/etc/shymkent/backup/b2.env',
    'BACKUP_AUTO_DIR=/var/backups/shymkent/auto',
    'BACKUP_STATE_DIR=/var/lib/shymkent/backup/state',
  ]);
  assert.deepEqual(s.ExecStartPre, ['/usr/bin/test -r /etc/shymkent/backup/b2.env', '/usr/bin/docker image inspect --format {{.Id}} ${RCLONE_IMAGE}']);
  assert.equal(one(s, 'ExecStart'), '/var/lib/shymkent/release/backup/offsite-backup.sh');
  assert.equal(one(s, 'TimeoutStartSec'), '30min');
  assert.equal(one(s, 'Nice'), '10');
  assert.equal(one(s, 'IOSchedulingClass'), 'idle');
  assert.ok(u.Unit.Requires.includes('docker.service'));
  assert.equal(one(u.Unit, 'After'), 'network-online.target docker.service');
  for (const key of ['SuccessExitStatus', 'Restart', 'RestartForceExitStatus']) assert.equal(s[key], undefined, key);
  assert.equal(u.Install, undefined, 'only the timer is enabled');
  assert.deepEqual(Object.keys(u.Unit).filter(key => key.startsWith('Condition')), [], 'a missing file must fail the run, not skip it');
});

test('timer: 03:30 UTC, between the Arbuz scrape and the first price load, no catch-up', () => {
  const u = parse(read('shymkent-backup.timer')), t = u.Timer;
  assert.deepEqual(t.OnCalendar, ['*-*-* 03:30:00 UTC']);
  assert.equal(one(t, 'Persistent'), 'false');
  assert.equal(one(t, 'Unit'), 'shymkent-backup.service');
  assert.deepEqual(u.Install.WantedBy, ['timers.target']);
});

test('units name only Shymkent resources and carry no secrets or host details', () => {
  for (const n of NAMES) {
    const text = read(n);
    assert.ok(!/aktau|adilbaga/i.test(text), `${n}: no Aktau names`);
    assert.ok(!/\b\d{1,3}(\.\d{1,3}){3}\b/.test(text), `${n}: no IP address`);
    assert.ok(!/password|secret|token|postgres:\/\/|RCLONE_CONFIG/i.test(text.replace(/^#.*$/gm, '')), `${n}: no secrets`);
  }
  assert.deepEqual(readdirSync(dir).filter(f => /\.(service|timer)$/.test(f)).sort(), [...NAMES].sort());
});

const hasAnalyze = spawnSync('systemd-analyze', ['--version'], { stdio: 'ignore' }).status === 0;
test('systemd-analyze verify accepts both units', { skip: !hasAnalyze && 'systemd-analyze not installed' }, () => {
  const work = mkdtempSync(join(tmpdir(), 'shymkent-backup-units-'));
  try {
    for (const n of NAMES) { copyFileSync(resolve(dir, n), join(work, n)); chmodSync(join(work, n), 0o644); }
    const result = spawnSync('systemd-analyze', ['verify', ...NAMES.map(n => join(work, n))], { encoding: 'utf8' });
    const complaints = (result.stdout + result.stderr).split('\n').filter(l => l.trim()
      && !/docker\.service|network-online\.target|timers\.target|Failed to (open|load|create)|is not executable|No such file/i.test(l));
    assert.deepEqual(complaints, [], complaints.join('\n'));
  } finally { rmSync(work, { recursive: true, force: true }); }
});

test('the runbook keeps the B2 key out of /tmp and database dumps out of the checkout', () => {
  const readme = read('README.md');
  assert.doesNotMatch(readme, /\/tmp\/b2\.env|b2\.env` в `\/tmp/, 'the key never travels through a shared directory');
  const installed = readme.indexOf('/dev/stdin /etc/shymkent/backup/b2.env');
  assert.ok(installed > 0 && installed < readme.indexOf('gunzip -c /tmp/shymkent-rclone'), 'the key is locked away before anything else is done');
  assert.match(readme, /chmod 600 "\$SRC"/);
  const drill = readme.slice(readme.indexOf('## 6.'), readme.indexOf('## 7.'));
  assert.match(drill, /cd "\$HOME\/shymkent-drill"/);
  assert.match(drill, /bash <клон>\/ops\/postgres\/vps\/restore-drill\.sh/);
  const ignored = readFileSync(resolve(dir, '../../../.gitignore'), 'utf8').split(/\r?\n/);
  for (const pattern of ['*.dump.gpg', '*.dump.gpg.json']) assert.ok(ignored.includes(pattern), pattern);
});
