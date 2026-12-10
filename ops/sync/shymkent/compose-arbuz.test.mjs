import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const compose = resolve(import.meta.dirname, 'compose.arbuz.yml');
const hasDocker = spawnSync('docker', ['compose', 'version'], { stdio: 'ignore' }).status === 0;
const base = { ARBUZ_IMAGE: 'shymkent-arbuz:test', SYNC_DATA_DIR: '/var/lib/shymkent/sync' };
const MiB = 1024 ** 2;
const config = (vars) => spawnSync('docker', ['compose', '-f', compose, 'config', '--no-env-resolution', '--format', 'json'], {
  env: { ...process.env, ARBUZ_IMAGE: '', SYNC_DATA_DIR: '', ...vars }, encoding: 'utf8',
});

test('compose renders a hardened, bounded, one-shot Arbuz scraper with no secrets and no database network', { skip: !hasDocker }, () => {
  const result = config(base);
  assert.equal(result.status, 0, result.stderr);
  const cfg = JSON.parse(result.stdout);
  assert.equal(cfg.name, 'shymkent-arbuz');
  const svc = cfg.services.arbuz;
  assert.ok(svc, 'service arbuz');
  assert.equal(Object.keys(cfg.services).length, 1);
  assert.equal(svc.image, base.ARBUZ_IMAGE);
  assert.equal(svc.user, '10002:10002');
  assert.equal(svc.read_only, true);
  assert.deepEqual(svc.cap_drop, ['ALL']);
  assert.deepEqual(svc.security_opt, ['no-new-privileges:true']);
  assert.equal(Number(svc.mem_limit), 1536 * MiB);
  assert.equal(Number(svc.cpus), 1);
  assert.equal(Number(svc.pids_limit), 256);
  assert.equal(Number(svc.shm_size), 512 * MiB);
  assert.equal(svc.tmpfs.length, 1);
  assert.match(svc.tmpfs[0], /^\/tmp:/);
  assert.match(svc.tmpfs[0], /size=(256m|268435456)\b/i);
  // data volume is the only mount; the scraper holds no credentials and publishes nothing
  assert.equal(svc.volumes.length, 1);
  assert.equal(svc.volumes[0].target, '/data');
  assert.equal(svc.volumes[0].source, base.SYNC_DATA_DIR);
  assert.equal(svc.env_file, undefined, 'no env_file: the scraper has no secrets');
  assert.equal(svc.environment, undefined, 'no inline environment either');
  assert.equal(svc.ports, undefined);
  assert.equal(svc.restart, undefined, 'a one-shot run must never restart (systemd decides)');
  // outbound network only: not the database network
  assert.deepEqual(Object.keys(svc.networks ?? { default: null }), ['default']);
  assert.equal(cfg.networks?.production, undefined);
  assert.ok(!JSON.stringify(cfg).includes('shymkent-production'));
  assert.ok(svc.logging?.options?.['max-size'], 'log rotation');
});

test('compose refuses to render without required variables', { skip: !hasDocker }, () => {
  for (const missing of Object.keys(base)) {
    const vars = { ...base }; delete vars[missing];
    assert.notEqual(config(vars).status, 0, `${missing} must be required`);
  }
});
