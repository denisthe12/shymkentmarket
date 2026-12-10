import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

// The runner needs flock and stat -c: Linux only. Windows/macOS hosts skip.
const linux = process.platform === 'linux' && spawnSync('flock', ['--version']).status === 0;
const opts = { skip: linux ? false : 'needs Linux with flock' };
const SCRIPT = path.resolve('pipeline/scripts/arbuz-server-run.sh');
const HEAD = 'a'.repeat(40);
const CANDIDATE = '{"candidate":true}\n';
const PREVIOUS = '{"previous":true}\n';

// A fake `node`: answers the offline preflight, otherwise logs its call and acts per STUB_EXIT.
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shymkent-arbuz-run-'));
  const bin = path.join(root, 'bin');
  const data = path.join(root, 'data');
  const sources = path.join(data, 'sources');
  fs.mkdirSync(bin);
  fs.mkdirSync(sources, { recursive: true });
  fs.writeFileSync(path.join(sources, 'arbuz.json'), PREVIOUS, { mode: 0o640 });
  const log = path.join(root, 'calls.log');
  // The runner strips the environment (env -i), so the stub is steered by files next to it, not by variables.
  fs.writeFileSync(path.join(bin, 'node'), [
    '#!/bin/sh',
    'd=$(dirname "$0")',
    'case " $* " in *" --check-szpt "*) echo preflight >> "$d/../calls.log"; exit "$(cat "$d/preflight-exit")";; esac',
    'echo "call $*" >> "$d/../calls.log"',
    'env | sort >> "$d/../calls.log.env"',
    'if [ "$(cat "$d/exit")" = 0 ]; then cp "$d/candidate" "$SOURCES_DIR/arbuz.szpt.candidate.json"; fi',
    'exit "$(cat "$d/exit")"',
    '',
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'candidate'), CANDIDATE);
  const env = {
    PATH: `${bin}:${process.env.PATH}`, HOME: root, ARBUZ_DATA_DIR: data, ARBUZ_RUN_HEAD: HEAD,
    SECRET_SHOULD_NOT_LEAK: 'x', ARBUZ_ALLOW_NO_BASELINE: '1',
  };
  const run = (extra = {}, unset = []) => {
    const { STUB_EXIT = '0', STUB_PREFLIGHT_EXIT = '0', ...rest } = extra;
    fs.writeFileSync(path.join(bin, 'exit'), STUB_EXIT);
    fs.writeFileSync(path.join(bin, 'preflight-exit'), STUB_PREFLIGHT_EXIT);
    const e = { ...env, ...rest };
    for (const k of unset) delete e[k];
    return spawnSync('bash', [SCRIPT], { encoding: 'utf8', timeout: 20000, env: e });
  };
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  const runDirs = () => fs.existsSync(path.join(data, 'arbuz', 'runs'))
    ? fs.readdirSync(path.join(data, 'arbuz', 'runs')).sort() : [];
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  return { root, data, sources, env, run, calls, runDirs, cleanup, log };
}

test('success installs the candidate atomically', opts, () => {
  const t = setup();
  try {
    const r = t.run();
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const target = path.join(t.sources, 'arbuz.json');
    assert.equal(fs.readFileSync(target, 'utf8'), CANDIDATE);
    assert.equal(fs.statSync(target).mode & 0o777, 0o640);
    assert.deepEqual(fs.readdirSync(t.sources), ['arbuz.json'], 'no leftovers next to the file');
    assert.ok(!fs.readdirSync(t.sources).some((n) => n.endsWith('.tmp')));
    // Fixed budgets, manual SZPT mode, and a private layout
    assert.ok(t.calls().includes('call --import tsx src/cli/arbuz-manual.ts --manual-szpt 150 30 13'), t.calls().join('|'));
    for (const d of ['arbuz', 'arbuz/baselines', 'arbuz/runs']) {
      assert.equal(fs.statSync(path.join(t.data, d)).mode & 0o777, 0o700, d);
    }
    // env -i: only the reviewed variables reach the scraper
    const env = fs.readFileSync(t.log + '.env', 'utf8');
    assert.match(env, new RegExp(`^ARBUZ_RUN_HEAD=${HEAD}$`, 'm'));
    assert.match(env, /^ARBUZ_SZPT_BASELINE_FD=\d+$/m);
    assert.match(env, /^SOURCES_DIR=.*\/arbuz\/runs\/arbuz-szpt-run-/m);
    assert.doesNotMatch(env, /SECRET_SHOULD_NOT_LEAK/);
  } finally { t.cleanup(); }
});

test('failure keeps the previous file byte for byte (exit codes 1, 2 and 3 pass through)', opts, () => {
  for (const code of [1, 2, 3]) {
    const t = setup();
    try {
      const r = t.run({ STUB_EXIT: String(code) });
      assert.equal(r.status, code, `code ${code}: ${r.stderr}`);
      assert.equal(fs.readFileSync(path.join(t.sources, 'arbuz.json'), 'utf8'), PREVIOUS);
      assert.deepEqual(fs.readdirSync(t.sources), ['arbuz.json'], 'no .tmp left behind');
    } finally { t.cleanup(); }
  }
});

test('a successful scraper that left no candidate fails with 1 and keeps the previous file', opts, () => {
  const t = setup();
  try {
    // this stub reports success but never writes a candidate
    fs.writeFileSync(path.join(t.root, 'bin', 'node'), [
      '#!/bin/sh', 'case " $* " in *" --check-szpt "*) exit 0;; esac', 'exit 0', ''].join('\n'), { mode: 0o755 });
    const r = t.run();
    assert.equal(r.status, 1, r.stderr);
    assert.equal(fs.readFileSync(path.join(t.sources, 'arbuz.json'), 'utf8'), PREVIOUS);
    assert.deepEqual(fs.readdirSync(t.sources), ['arbuz.json']);
  } finally { t.cleanup(); }
});

test('refuses a second concurrent run', opts, async () => {
  const t = setup();
  const baselines = path.join(t.data, 'arbuz', 'baselines');
  fs.mkdirSync(baselines, { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(t.data, 'arbuz'), 0o700);
  fs.chmodSync(baselines, 0o700);
  const holder = spawn('flock', [baselines, '-c', 'echo held; sleep 8'], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise((resolve) => holder.stdout.once('data', resolve));
    const r = t.run();
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /another .*run holds the baseline lock/);
    assert.ok(!t.calls().includes('call --import tsx src/cli/arbuz-manual.ts --manual-szpt 150 30 13'));
    assert.equal(fs.readFileSync(path.join(t.sources, 'arbuz.json'), 'utf8'), PREVIOUS);
  } finally { holder.kill('SIGKILL'); t.cleanup(); }
});

test('rejects bad config with exit 2 and never starts the scraper', opts, () => {
  const t = setup();
  try {
    const cases = [
      ['missing head', {}, ['ARBUZ_RUN_HEAD']],
      ['short head', { ARBUZ_RUN_HEAD: 'abc123' }, []],
      ['uppercase head', { ARBUZ_RUN_HEAD: 'A'.repeat(40) }, []],
      ['CI set', { CI: '1' }, []],
      ['relative data dir', { ARBUZ_DATA_DIR: 'relative/data' }, []],
      ['missing sources dir', { ARBUZ_DATA_DIR: path.join(t.root, 'empty') }, []],
    ];
    fs.mkdirSync(path.join(t.root, 'empty'));
    for (const [name, extra, unset] of cases) {
      const r = t.run(extra, unset);
      assert.equal(r.status, 2, `${name}: ${r.stderr}`);
    }
    assert.deepEqual(t.calls(), [], 'node was never invoked');
    assert.equal(fs.readFileSync(path.join(t.sources, 'arbuz.json'), 'utf8'), PREVIOUS);
    // Extra arguments are not accepted either
    const r = spawnSync('bash', [SCRIPT, '--anything'], { encoding: 'utf8', env: { ...t.env } });
    assert.equal(r.status, 2);
    assert.deepEqual(t.calls(), []);
  } finally { t.cleanup(); }
});

test('a failing offline preflight exits with its code before any lock or run directory', opts, () => {
  const t = setup();
  try {
    const r = t.run({ STUB_PREFLIGHT_EXIT: '2' });
    assert.equal(r.status, 2);
    assert.deepEqual(t.runDirs(), []);
    assert.deepEqual(t.calls(), ['preflight']);
  } finally { t.cleanup(); }
});

test('keeps only the 7 newest run directories', opts, () => {
  const t = setup();
  try {
    const runs = path.join(t.data, 'arbuz', 'runs');
    fs.mkdirSync(runs, { recursive: true, mode: 0o700 });
    fs.chmodSync(path.join(t.data, 'arbuz'), 0o700);
    fs.chmodSync(runs, 0o700);
    for (let i = 1; i <= 9; i++) {
      fs.mkdirSync(path.join(runs, `arbuz-szpt-run-2026010${i}T000000Z-ABCDEFGH`), { mode: 0o700 });
    }
    fs.mkdirSync(path.join(runs, 'unrelated-dir')); // never touched
    const r = t.run();
    assert.equal(r.status, 0, r.stderr);
    const left = t.runDirs().filter((n) => n.startsWith('arbuz-szpt-run-'));
    assert.equal(left.length, 7);
    assert.ok(left.some((n) => !n.includes('2026010')), 'the new run is kept');
    assert.ok(!left.includes('arbuz-szpt-run-20260101T000000Z-ABCDEFGH'));
    assert.ok(!left.includes('arbuz-szpt-run-20260103T000000Z-ABCDEFGH'));
    assert.ok(left.includes('arbuz-szpt-run-20260109T000000Z-ABCDEFGH'));
    assert.ok(t.runDirs().includes('unrelated-dir'));
  } finally { t.cleanup(); }
});

test('a failed run keeps its directory for --resume and does not prune', opts, () => {
  const t = setup();
  try {
    const runs = path.join(t.data, 'arbuz', 'runs');
    fs.mkdirSync(runs, { recursive: true, mode: 0o700 });
    fs.chmodSync(path.join(t.data, 'arbuz'), 0o700);
    fs.chmodSync(runs, 0o700);
    for (let i = 1; i <= 9; i++) {
      fs.mkdirSync(path.join(runs, `arbuz-szpt-run-2026010${i}T000000Z-ABCDEFGH`), { mode: 0o700 });
    }
    const r = t.run({ STUB_EXIT: '1' });
    assert.equal(r.status, 1);
    assert.equal(t.runDirs().length, 10, 'nine old plus the failed one');
    const failed = t.runDirs().find((n) => !n.includes('2026010'));
    assert.ok(failed && fs.existsSync(path.join(runs, failed, 'run.log')), 'log kept in the failed run directory');
  } finally { t.cleanup(); }
});

test('exit 3 leaves a stop marker: the next run refuses before any network until the Owner removes it', opts, () => {
  const t = setup();
  try {
    const first = t.run({ STUB_EXIT: '3' });
    assert.equal(first.status, 3);
    const marker = path.join(t.data, 'arbuz', 'access-stop');
    assert.ok(fs.existsSync(marker), 'marker written');
    assert.equal(fs.statSync(marker).mode & 0o777, 0o600);
    const scrapes = () => t.calls().filter((c) => c.startsWith('call '));
    assert.equal(scrapes().length, 1);
    // next day's timer start: refused with 3, the scraper is not started again
    const second = t.run();
    assert.equal(second.status, 3, second.stderr);
    assert.match(second.stderr, /access-stop/);
    assert.equal(scrapes().length, 1, 'no second contact with the source');
    assert.equal(fs.readFileSync(path.join(t.sources, 'arbuz.json'), 'utf8'), PREVIOUS);
    // the Owner removes the marker: the run proceeds and installs the candidate
    fs.rmSync(marker);
    const third = t.run();
    assert.equal(third.status, 0, third.stderr);
    assert.equal(fs.readFileSync(path.join(t.sources, 'arbuz.json'), 'utf8'), CANDIDATE);
  } finally { t.cleanup(); }
});

test('retryable failures (1) and config errors (2) leave no stop marker', opts, () => {
  for (const code of ['1', '2']) {
    const t = setup();
    try {
      t.run({ STUB_EXIT: code });
      assert.ok(!fs.existsSync(path.join(t.data, 'arbuz', 'access-stop')), `code ${code}`);
    } finally { t.cleanup(); }
  }
});

test('without an accepted baseline the runner refuses (exit 2) unless the one-time bootstrap flag is set', opts, () => {
  const t = setup();
  try {
    const refused = t.run({ ARBUZ_ALLOW_NO_BASELINE: '' });
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, /baseline/);
    assert.deepEqual(t.calls(), ['preflight'].slice(0, t.calls().length), 'the scraper never ran');
    assert.ok(!t.calls().some((c) => c.startsWith('call ')));
    // a baseline file delivered from the workstation satisfies the guard without the flag
    fs.writeFileSync(path.join(t.data, 'arbuz', 'baselines', 'accepted-test.json'), '{}', { mode: 0o600 });
    const ok = t.run({ ARBUZ_ALLOW_NO_BASELINE: '' });
    assert.equal(ok.status, 0, ok.stderr);
    // the explicit flag also works on an empty baseline directory
    fs.rmSync(path.join(t.data, 'arbuz', 'baselines', 'accepted-test.json'));
    assert.equal(t.run({ ARBUZ_ALLOW_NO_BASELINE: '1' }).status, 0);
  } finally { t.cleanup(); }
});

test('stale install temp files from an interrupted run are removed once the run lock is held', opts, () => {
  const t = setup();
  try {
    fs.writeFileSync(path.join(t.sources, '.arbuz-install.OLD12345'), 'partial');
    fs.writeFileSync(path.join(t.sources, 'magnum.json'), '{}');
    const r = t.run();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(fs.readdirSync(t.sources).sort(), ['arbuz.json', 'magnum.json']);
  } finally { t.cleanup(); }
});
