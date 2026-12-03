import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const compose = resolve(import.meta.dirname, 'compose.yml');
const hasDocker = spawnSync('docker', ['compose', 'version'], { stdio: 'ignore' }).status === 0;
const base = { PG_IMAGE: 'postgres:17', PGDATA_HOST_DIR: '/var/lib/shymkent/pgdata', SECRETS_DIR: '/etc/shymkent/secrets' };
const config = (vars) => spawnSync('docker', ['compose', '-f', compose, 'config', '--format', 'json'], {
  env: { ...process.env, PG_IMAGE: '', PGDATA_HOST_DIR: '', SECRETS_DIR: '', ...vars }, encoding: 'utf8',
});

test('compose renders an isolated, bounded, unpublished PostgreSQL service', { skip: !hasDocker }, () => {
  const result = config(base);
  assert.equal(result.status, 0, result.stderr);
  const cfg = JSON.parse(result.stdout);
  const svc = cfg.services.postgres;
  assert.ok(svc, 'service postgres');
  assert.equal(svc.container_name, 'shymkent-postgres');
  assert.equal(svc.ports, undefined, 'database port must never be published');
  assert.ok(Number(svc.mem_limit) > 0 && Number(svc.mem_limit) <= 1.5 * 1024 ** 3, 'mem_limit <= 1.5GiB');
  assert.equal(svc.restart, 'unless-stopped');
  assert.ok(svc.logging?.options?.['max-size'] && svc.logging.options['max-file'], 'log rotation');
  assert.ok(svc.healthcheck, 'healthcheck');
  assert.match(svc.healthcheck.test.join(' '), /pg_isready/);
  assert.equal(svc.environment.POSTGRES_DB, 'shymkent');
  assert.equal(svc.environment.POSTGRES_PASSWORD_FILE, '/run/secrets/pg_superuser');
  assert.ok(Object.keys(cfg.networks).length > 0);
  for (const net of Object.values(cfg.networks)) assert.match(net.name, /^shymkent-/);
  assert.equal(cfg.networks.production.name, 'shymkent-production');
});

test('compose refuses to render without required variables', { skip: !hasDocker }, () => {
  for (const missing of Object.keys(base)) {
    const vars = { ...base }; delete vars[missing];
    assert.notEqual(config(vars).status, 0, `${missing} must be required`);
  }
});
