// Builds the monitor image once and checks its contents and runtime hardening.
// Disposable only: the image is created here with a random name and removed by exact name.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { hasDocker, repoRoot } from '../../postgres/vps/testlib.mjs';

const tag = `shymkent-monitor-test-${randomBytes(6).toString('hex')}`;
const docker = (args, options = {}) => spawnSync('docker', args, { encoding: 'utf8', ...options });
const skip = hasDocker ? false : 'docker is not available';
const FILES = ['monitor-go-production.mjs', 'monitor-state.mjs', 'sync-report.mjs', 'telegram-notifier.mjs', 'verify-go-production.mjs'];

before(() => {
  if (skip) return;
  const build = docker(['build', '-q', '-f', 'ops/monitor/shymkent/Dockerfile', '-t', tag, '.'], { cwd: repoRoot });
  assert.equal(build.status, 0, `image build failed: ${build.stderr}`);
});
after(() => {
  if (skip) return;
  docker(['rmi', '-f', tag], { stdio: 'ignore' });
});

test('image runs as 10002 on Node 24 with exactly the five monitor modules', { skip }, () => {
  const r = docker(['run', '--rm', '--entrypoint', 'sh', tag, '-c', 'id -u; node -v; ls -A /app; echo ---; ls -A /app/scripts/ops']);
  assert.equal(r.status, 0, r.stderr);
  const [head, files] = r.stdout.split('---\n');
  const lines = head.trim().split('\n');
  assert.equal(lines[0], '10002');
  assert.match(lines[1], /^v24\./);
  assert.deepEqual(lines.slice(2), ['scripts']);
  assert.deepEqual(files.trim().split('\n').sort(), FILES);
  const cfg = JSON.parse(docker(['image', 'inspect', tag, '--format', '{{json .Config}}']).stdout);
  assert.equal(cfg.User, '10002:10002');
  assert.deepEqual(cfg.Entrypoint, ['node', '--network-family-autoselection-attempt-timeout=2000']);
  assert.equal(cfg.Cmd ?? null, null);
  assert.ok(!cfg.Env.some(e => /TOKEN|SECRET|PASSWORD|BOT_|ADMIN_/i.test(e)), 'no secrets in image env');
});

test('offline modes print OFFLINE and need no network', { skip }, () => {
  for (const [script, want] of [['scripts/ops/monitor-go-production.mjs', '"outcome":"OFFLINE"'], ['scripts/ops/sync-report.mjs', '{"outcome":"OFFLINE"}']]) {
    const r = docker(['run', '--rm', '--network', 'none', '--read-only', tag, script, '--offline']);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(want), r.stdout);
  }
});
