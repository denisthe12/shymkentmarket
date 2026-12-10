// Builds the Arbuz scraper image once and checks its contents and runtime hardening.
// Disposable only: the image is created here with a random tag and removed by exact name. No network from the containers:
// Chromium is only launched and closed, never pointed at a site.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { hasDocker, repoRoot } from '../../postgres/vps/testlib.mjs';

const tag = `shymkent-arbuz-test-${randomBytes(6).toString('hex')}`;
const volume = `${tag}-data`;
const head = 'b'.repeat(40);
const docker = (args, options = {}) => spawnSync('docker', args, { encoding: 'utf8', ...options });
const inImage = (script, extra = []) => docker(['run', '--rm', '--network', 'none', ...extra, '--entrypoint', 'sh', tag, '-c', script]);
const skip = hasDocker ? false : 'docker is not available';
const LAUNCH = `node -e "import('playwright').then(async ({ chromium }) => { const b = await chromium.launch(); await b.close(); console.log('chromium-ok') })"`;

before(() => {
  if (skip) return;
  const build = docker(['build', '-q', '-f', 'ops/sync/shymkent/Dockerfile.arbuz', '--build-arg', `ARBUZ_RUN_HEAD=${head}`, '-t', tag, '.'], { cwd: repoRoot });
  assert.equal(build.status, 0, `image build failed: ${build.stderr}`);
});
after(() => {
  if (skip) return;
  docker(['volume', 'rm', '-f', volume], { stdio: 'ignore' });
  docker(['rmi', '-f', tag], { stdio: 'ignore' });
});

test('image runs unprivileged with the pinned toolchain and a working Chromium', { skip }, () => {
  const r = inImage(`id -u; node -v; pnpm -v; ${LAUNCH}`);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines[0], '10002');
  assert.match(lines[1], /^v24\./);
  assert.equal(lines[2], '10.32.1');
  assert.equal(lines[3], 'chromium-ok');
});

test('image config: user, entrypoint, environment, volume', { skip }, () => {
  const cfg = JSON.parse(docker(['image', 'inspect', tag, '--format', '{{json .Config}}']).stdout);
  assert.equal(cfg.User, '10002:10002');
  assert.deepEqual(cfg.Entrypoint, ['bash', '/app/pipeline/scripts/arbuz-server-run.sh']);
  for (const want of ['ARBUZ_DATA_DIR=/data', 'PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers', `ARBUZ_RUN_HEAD=${head}`]) {
    assert.ok(cfg.Env.includes(want), `ENV ${want}`);
  }
  assert.deepEqual(Object.keys(cfg.Volumes ?? {}), ['/data']);
  assert.ok(!cfg.Env.some((e) => /GEMINI|SECRET|PASSWORD|DATABASE_URL|TOKEN|API_KEY/i.test(e)), 'no secrets in image env');
});

test('image has no DB tooling, dictionary, deployment config, VCS data or secrets', { skip }, () => {
  const r = inImage(
    'test ! -e /usr/local/bin/ingest && test ! -e /usr/local/bin/prune && echo no-go-binaries; ' +
    'test ! -e /app/data/mapping && echo no-dictionary; test ! -e /etc/shymkent && echo no-etc-shymkent; ' +
    'for p in ".env*" .git "*.dump*" .superpowers; do find /app -not -path "*/node_modules/*" -name "$p"; done; ' +
    'echo ---; ls /app; echo ---; ls -A /app/pipeline; echo ---; ls -A /data; echo ---; ls /opt/pw-browsers | sed "s/-.*//"');
  assert.equal(r.status, 0, r.stderr);
  const [head1, top, files, data, browsers] = r.stdout.split('---\n').map((s) => s.trim());
  assert.equal(head1, 'no-go-binaries\nno-dictionary\nno-etc-shymkent', `unexpected: ${head1}`);
  assert.deepEqual(top.split('\n'), ['pipeline']);
  // positive allowlist: nothing else from the working tree may enter the image
  assert.deepEqual(files.split('\n').sort(), ['node_modules', 'package.json', 'pnpm-lock.yaml', 'scripts', 'src', 'tsconfig.json']);
  assert.equal(data, '', '/data starts empty');
  assert.ok(browsers.split('\n').includes('chromium'), `browsers: ${browsers}`);
});

test('hardened runtime like the compose file: read-only root, no caps, writable /data and /tmp only', { skip }, () => {
  docker(['volume', 'create', volume]);
  const r = inImage(
    'echo ok > /data/probe && echo data-ok; echo ok > /tmp/probe && echo tmp-ok; ' +
    '(echo x > /app/probe) 2>/dev/null && echo app-WRITABLE; (echo x > /opt/pw-browsers/probe) 2>/dev/null && echo browsers-WRITABLE; ' + LAUNCH,
    ['--read-only', '--tmpfs', '/tmp:rw,size=256m', '--shm-size', '512m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--memory', '1536m', '--pids-limit', '256', '--user', '10002:10002', '-v', `${volume}:/data`]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split('\n'), ['data-ok', 'tmp-ok', 'chromium-ok']);
});

test('the build fails without a valid ARBUZ_RUN_HEAD build-arg', { skip }, () => {
  for (const args of [[], ['--build-arg', 'ARBUZ_RUN_HEAD=not-a-commit'], ['--build-arg', `ARBUZ_RUN_HEAD=${'B'.repeat(40)}`]]) {
    const r = docker(['build', '-q', '-f', 'ops/sync/shymkent/Dockerfile.arbuz', ...args, '.'], { cwd: repoRoot });
    assert.notEqual(r.status, 0, `build must fail for ${args.join(' ') || 'no build-arg'}`);
  }
});
