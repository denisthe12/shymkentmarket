import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const dir = import.meta.dirname;
const compose = resolve(dir, 'compose.sync.yml');
const hasDocker = spawnSync('docker', ['compose', 'version'], { stdio: 'ignore' }).status === 0;
const base = { SYNC_IMAGE: 'shymkent-sync:test', SYNC_DATA_DIR: '/var/lib/shymkent/sync' };
// --no-env-resolution: the env file lives on the server, it does not exist where the test runs
const config = (vars) => spawnSync('docker', ['compose', '-f', compose, 'config', '--no-env-resolution', '--format', 'json'], {
  env: { ...process.env, SYNC_IMAGE: '', SYNC_DATA_DIR: '', ...vars }, encoding: 'utf8',
});

test('compose renders a hardened, bounded, one-shot sync service on the DB network', { skip: !hasDocker }, () => {
  const result = config(base);
  assert.equal(result.status, 0, result.stderr);
  const cfg = JSON.parse(result.stdout);
  assert.equal(cfg.name, 'shymkent-sync');
  const svc = cfg.services.sync;
  assert.ok(svc, 'service sync');
  assert.equal(svc.image, base.SYNC_IMAGE);
  assert.equal(svc.ports, undefined, 'nothing is published');
  assert.equal(svc.restart, undefined, 'a one-shot run must never restart');
  assert.equal(svc.user, '10002:10002');
  assert.equal(svc.read_only, true);
  assert.deepEqual(svc.cap_drop, ['ALL']);
  assert.ok(svc.security_opt.includes('no-new-privileges:true'));
  assert.ok(Number(svc.mem_limit) > 0 && Number(svc.mem_limit) <= 1.5 * 1024 ** 3, 'mem_limit <= 1.5GiB');
  assert.ok(Number(svc.cpus) > 0 && Number(svc.cpus) <= 1, 'cpus <= 1');
  assert.ok(svc.tmpfs.some((t) => t.startsWith('/tmp')), 'tmpfs /tmp');
  assert.deepEqual(svc.env_file.map((e) => e.path), ['/etc/shymkent/sync/sync.env']);
  const data = svc.volumes.filter((v) => v.target === '/data');
  assert.equal(data.length, 1);
  assert.equal(data[0].source, base.SYNC_DATA_DIR);
  assert.equal(svc.volumes.length, 1, 'only the data volume is mounted');
  assert.deepEqual(Object.keys(svc.networks), ['production']);
  assert.equal(cfg.networks.production.name, 'shymkent-production');
  assert.equal(cfg.networks.production.external, true);
  assert.ok(svc.logging?.options?.['max-size'], 'log rotation');
});

test('compose refuses to render without required variables', { skip: !hasDocker }, () => {
  for (const missing of Object.keys(base)) {
    const vars = { ...base }; delete vars[missing];
    assert.notEqual(config(vars).status, 0, `${missing} must be required`);
  }
});

test('sync.env.example lists the production settings with empty secrets', () => {
  const text = readFileSync(resolve(dir, 'sync.env.example'), 'utf8');
  assert.match(text, /\/etc\/shymkent\/sync\/sync\.env/);
  assert.match(text, /chmod 600/);
  const vars = Object.fromEntries(text.split('\n').filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  assert.equal(vars.APP_ENV, 'production');
  assert.equal(vars.INGEST_PRODUCTION_APPLY_CONFIRM, '1');
  assert.equal(vars.RETENTION_PRODUCTION_APPLY_CONFIRM, '1');
  assert.equal(vars.INGEST_MAX_STORE_DROP_PERCENT, '10');
  assert.equal(vars.SYNC_STORES, 'MAGNUM,GRAMAD,FMART,ARBUZ');
  assert.equal(vars.REVALIDATE_DISABLED, '1');
  assert.equal(vars.INGEST_DATABASE_URL, '');
  // Gramad and F-Mart scrapers refuse to start without their request headers (JSON object); they stay out of git
  assert.equal(vars.GRAMAD_REQUEST_HEADERS, '');
  assert.equal(vars.FMART_REQUEST_HEADERS, '');
  assert.equal(vars.RETENTION_DATABASE_URL, '');
  assert.ok(!/GEMINI/i.test(text), 'no Gemini settings');
  assert.ok(!/REVALIDATE_HMAC_SECRET|FRONTEND_REVALIDATE_URL/.test(text), 'revalidation is disabled, not configured');
});
