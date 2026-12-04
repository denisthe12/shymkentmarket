// Builds the sync image once and checks its contents and runtime hardening.
// Disposable only: the image and the volume are created here with random names and removed by exact name.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { hasDocker, repoRoot } from '../../postgres/vps/testlib.mjs';

const tag = `shymkent-sync-test-${randomBytes(6).toString('hex')}`;
const volume = `${tag}-data`;
const docker = (args, options = {}) => spawnSync('docker', args, { encoding: 'utf8', ...options });
const inImage = (script, extra = []) => docker(['run', '--rm', ...extra, '--entrypoint', 'sh', tag, '-c', script]);
const skip = hasDocker ? false : 'docker is not available';

before(() => {
  if (skip) return;
  const build = docker(['build', '-q', '-f', 'ops/sync/shymkent/Dockerfile', '-t', tag, '.'], { cwd: repoRoot });
  assert.equal(build.status, 0, `image build failed: ${build.stderr}`);
});
after(() => {
  if (skip) return;
  docker(['volume', 'rm', '-f', volume], { stdio: 'ignore' });
  docker(['rmi', '-f', tag], { stdio: 'ignore' });
});

test('image runs unprivileged with the pinned toolchain and baked binaries', { skip }, () => {
  const r = inImage('id -u; node -v; pnpm -v; test -x /usr/local/bin/ingest && echo ingest-ok; test -x /usr/local/bin/prune && echo prune-ok; test -f /app/data/mapping/dictionary.json && echo dict-ok');
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines[0], '10002');
  assert.match(lines[1], /^v24\./);
  assert.equal(lines[2], '10.32.1');
  assert.deepEqual(lines.slice(3), ['ingest-ok', 'prune-ok', 'dict-ok']);
  const env = docker(['image', 'inspect', tag, '--format', '{{json .Config}}']);
  const cfg = JSON.parse(env.stdout);
  assert.equal(cfg.User, '10002:10002');
  assert.deepEqual(cfg.Entrypoint, ['bash', '/app/pipeline/scripts/daily-sync.sh']);
  for (const want of ['INGEST_BIN=/usr/local/bin/ingest', 'PRUNE_BIN=/usr/local/bin/prune', 'SOURCES_DIR=/data/sources', 'SYNC_OUT_DIR=/data/sync', 'RUN_STATUS_DIR=/data/runs']) {
    assert.ok(cfg.Env.includes(want), `ENV ${want}`);
  }
  assert.ok(!cfg.Env.some((e) => /GEMINI|SECRET|PASSWORD|DATABASE_URL/i.test(e)), 'no secrets in image env');
});

test('image carries no secrets, VCS data, dumps, other sources or browsers', { skip }, () => {
  const r = inImage(
    'for p in ".env*" .git "*.dump*" .superpowers; do find /app -not -path "*/node_modules/*" -name "$p"; done; ' +
    "echo ---; ls /app; echo ---; ls -A /app/pipeline; echo ---; ls -A /app/data/mapping; echo ---; find / -xdev -name 'ms-playwright*' 2>/dev/null | head; echo ---; ls -A /data");
  assert.equal(r.status, 0, r.stderr);
  const [bad, top, files, mapping, browsers, data] = r.stdout.split('---\n').map((s) => s.trim());
  assert.equal(bad, '', `unexpected files: ${bad}`);
  assert.deepEqual(top.split('\n').sort(), ['data', 'pipeline']);
  // positive allowlist: nothing else from the working tree (tests, logs, traces, HAR files) may enter the image
  assert.deepEqual(files.split('\n').sort(), ['node_modules', 'package.json', 'pnpm-lock.yaml', 'scripts', 'src', 'tsconfig.json']);
  assert.deepEqual(mapping.split('\n').sort(), ['dictionary.json', 'overrides.json']);
  assert.equal(browsers, '', 'no Playwright browsers');
  assert.equal(data, '', '/data starts empty');
});

test('root filesystem is read-only: only /data and /tmp are writable', { skip }, () => {
  docker(['volume', 'create', volume]);
  const r = inImage(
    'echo ok > /data/probe && echo data-ok; echo ok > /tmp/probe && echo tmp-ok; ' +
    '(echo x > /app/probe) 2>/dev/null && echo app-WRITABLE; (echo x > /usr/local/bin/probe) 2>/dev/null && echo bin-WRITABLE; true',
    ['--read-only', '--tmpfs', '/tmp', '--user', '10002:10002', '-v', `${volume}:/data`]);
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout.trim().split('\n');
  assert.deepEqual(out, ['data-ok', 'tmp-ok']);
});
