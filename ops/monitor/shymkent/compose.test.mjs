import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';

const dir = import.meta.dirname;
const composeSource = resolve(dir, 'compose.monitor.yml');
const SERVER_ENV = '/etc/shymkent/monitor/telegram.env';
// Compose refuses to render when an env_file is missing, and the real one exists only on the server.
// The test renders a copy whose env_file points at an empty temp file; the original path is asserted on the text.
const work = mkdtempSync(join(tmpdir(), 'shymkent-monitor-compose-'));
process.on('exit', () => rmSync(work, { recursive: true, force: true }));
const fakeEnv = join(work, 'telegram.env');
writeFileSync(fakeEnv, '');
const compose = join(work, 'compose.monitor.yml');
writeFileSync(compose, readFileSync(composeSource, 'utf8').replace(SERVER_ENV, fakeEnv.replaceAll('\\', '/')));
const hasDocker = spawnSync('docker', ['compose', 'version'], { stdio: 'ignore' }).status === 0;
const base = { MONITOR_IMAGE: 'shymkent-monitor:test', MONITOR_STATE_DIR: '/var/lib/shymkent/monitor/state', SYNC_DATA_DIR: '/var/lib/shymkent/sync', BACKUP_STATE_DIR: '/var/lib/shymkent/backup/state' };
// --no-env-resolution: the env file lives on the server, it does not exist where the test runs
const config = vars => spawnSync('docker', ['compose', '-f', compose, 'config', '--no-env-resolution', '--format', 'json'], {
  env: { ...process.env, MONITOR_IMAGE: '', MONITOR_STATE_DIR: '', SYNC_DATA_DIR: '', BACKUP_STATE_DIR: '', ...vars }, encoding: 'utf8',
});

test('monitor and report services are hardened, bounded, one-shot and unpublished', { skip: !hasDocker }, () => {
  const result = config(base);
  assert.equal(result.status, 0, result.stderr);
  const cfg = JSON.parse(result.stdout);
  assert.equal(cfg.name, 'shymkent-monitor');
  assert.deepEqual(Object.keys(cfg.services).sort(), ['monitor', 'report']);
  for (const [name, svc] of Object.entries(cfg.services)) {
    assert.equal(svc.image, base.MONITOR_IMAGE, name);
    assert.equal(svc.user, '10002:10002', name);
    assert.equal(svc.read_only, true, name);
    assert.equal(svc.init, true, name);
    assert.equal(svc.network_mode, 'host', name);
    assert.equal(svc.ports, undefined, name);
    assert.equal(svc.restart, undefined, name);
    assert.deepEqual(svc.cap_drop, ['ALL'], name);
    assert.ok(svc.security_opt.includes('no-new-privileges:true'), name);
    assert.equal(Number(svc.mem_limit), 128 * 1024 ** 2, name);
    assert.equal(Number(svc.cpus), 0.5, name);
    assert.equal(Number(svc.pids_limit), 64, name);
    assert.ok(svc.tmpfs.some(t => t.startsWith('/tmp')), name);
    // Some Compose versions drop env_file from the rendered config with --no-env-resolution: check it only when present.
    if (svc.env_file) assert.deepEqual(svc.env_file.map(e => e.path.replaceAll('\\', '/').split('/').pop()), ['telegram.env'], name);
    assert.equal(svc.logging.driver, 'json-file', name);
    assert.equal(svc.logging.options['max-size'], '10m', name);
    assert.equal(svc.logging.options['max-file'], '3', name);
  }
  assert.deepEqual(cfg.services.monitor.command, ['scripts/ops/monitor-go-production.mjs', '--run']);
  assert.deepEqual(cfg.services.report.command, ['scripts/ops/sync-report.mjs', '--run']);
});

test('monitor writes only its state; report reads state, sync data and backup status read-only', { skip: !hasDocker }, () => {
  const cfg = JSON.parse(config(base).stdout);
  const monitor = cfg.services.monitor, report = cfg.services.report;
  assert.equal(monitor.environment.SHYMKENT_MONITOR_DELIVERY, 'telegram');
  assert.equal(monitor.environment.SHYMKENT_MONITOR_STATE_DIR, '/state');
  assert.deepEqual(monitor.volumes.map(v => [v.source, v.target, !!v.read_only]), [[base.MONITOR_STATE_DIR, '/state', false]]);
  assert.ok(!monitor.volumes.some(v => v.target === '/data'), 'the monitor does not mount sync data');
  assert.deepEqual(report.volumes.map(v => [v.source, v.target, v.read_only]).sort(),
    [[base.MONITOR_STATE_DIR, '/state', true], [base.SYNC_DATA_DIR, '/data', true], [base.BACKUP_STATE_DIR, '/backup', true]].sort());
});

test('compose refuses to render without required variables', { skip: !hasDocker }, () => {
  for (const missing of Object.keys(base)) {
    const vars = { ...base }; delete vars[missing];
    assert.notEqual(config(vars).status, 0, `${missing} must be required`);
  }
});

test('both services read only the server-side Telegram env file', () => {
  const text = readFileSync(composeSource, 'utf8');
  assert.equal(text.split(SERVER_ENV).length - 1, 1, 'the anchor defines it once for both services');
  assert.match(text, /x-common: &common[\s\S]*?env_file:\n\s+- \/etc\/shymkent\/monitor\/telegram\.env\n/);
  assert.equal(text.split('<<: *common').length - 1, 2, 'monitor and report both inherit it');
});

test('compose file carries no secret values', () => {
  const text = readFileSync(composeSource, 'utf8');
  assert.ok(!/BOT_TOKEN\s*[:=]|ADMIN_ID\s*[:=]|\d{6,}:[A-Za-z0-9_-]{20,}/.test(text));
});
