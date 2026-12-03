import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { makeSecrets, repoRoot, runScript, skipReason, withDisposablePg } from './testlib.mjs';

const dockerAvailable = spawnSync('docker', ['version'], { stdio: 'ignore' }).status === 0;

// Synthetic doubles for docker and gpg: no database, no key, no real data.
function fixture() {
  const temp = mkdtempSync(join(tmpdir(), 'shymkent-backup-test-'));
  const out = join(temp, 'backups'), home = join(temp, 'keyring'), bin = join(temp, 'bin');
  for (const dir of [out, home, bin]) { mkdirSync(dir, { mode: 0o700 }); chmodSync(dir, 0o700); }
  const script = (name, body) => { writeFileSync(join(bin, name), `#!/bin/sh\nset -eu\n${body}`); chmodSync(join(bin, name), 0o755); };
  script('docker', [
    'case "$1" in inspect) echo true; exit 0;; esac',
    'case " $* " in',
    '  *" pg_dump "*) printf "synthetic custom dump";;',
    '  *" psql "*) cat > /dev/null; printf \'{"pg_version":"17.test","row_counts":{"stores":4,"offers":0}}\\n\';;',
    'esac',
  ].join('\n') + '\n');
  script('gpg', [
    'case " $* " in *" --list-keys "*) test "${TEST_KEY_MISSING:-}" != 1; exit $?;; esac',
    'out=""; while [ "$#" -gt 0 ]; do if [ "$1" = --output ]; then shift; out="$1"; fi; shift; done',
    'cat > "$out.tmp.in"; rm -f "$out.tmp.in"; printf "synthetic ciphertext" > "$out"',
    'test "${TEST_ENCRYPT_FAIL:-}" != 1',
  ].join('\n') + '\n');
  const env = { PATH: `${bin}:${process.env.PATH}`, PG_CONTAINER: 'shymkent-postgres', BACKUP_OUTPUT_DIR: out, BACKUP_GPG_HOME: home, BACKUP_GPG_RECIPIENT: 'A'.repeat(40) };
  return { temp, out, home, env, run: (changes = {}) => runScript('backup.sh', { ...env, ...changes }), cleanup: () => rmSync(temp, { recursive: true, force: true }) };
}

test('backup refuses unsafe configuration and leaves nothing behind', { skip: skipReason }, () => {
  const f = fixture();
  try {
    const bad = [{ PG_CONTAINER: '' }, { BACKUP_OUTPUT_DIR: '' }, { BACKUP_OUTPUT_DIR: 'relative' }, { BACKUP_OUTPUT_DIR: repoRoot },
      { BACKUP_OUTPUT_DIR: repoRoot + '/artifacts' }, { BACKUP_GPG_HOME: '' }, { BACKUP_GPG_HOME: repoRoot }, { BACKUP_GPG_RECIPIENT: '' },
      { BACKUP_GPG_RECIPIENT: 'A'.repeat(39) }, { BACKUP_GPG_RECIPIENT: 'G'.repeat(40) }];
    for (const changes of bad) assert.equal(f.run(changes).status, 64, JSON.stringify(changes));
    symlinkSync(repoRoot, join(f.temp, 'repo-link'));
    assert.equal(f.run({ BACKUP_OUTPUT_DIR: join(f.temp, 'repo-link') }).status, 64, 'symlink into the repository');
    chmodSync(f.out, 0o755);
    assert.equal(f.run().status, 64, 'output directory wider than 0700');
    chmodSync(f.out, 0o700);
    assert.equal(f.run({ TEST_KEY_MISSING: '1' }).status, 64, 'key not in keyring');
    assert.equal(f.run({ TEST_ENCRYPT_FAIL: '1' }).status !== 0, true);
    assert.deepEqual(readdirSync(f.out), [], 'no plaintext, ciphertext or temp file after any refusal or failure');
  } finally { f.cleanup(); }
});

test('backup writes an encrypted dump and a manifest with the plaintext hash and row counts', { skip: skipReason }, () => {
  const f = fixture();
  try {
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    const files = readdirSync(f.out).sort();
    assert.equal(files.length, 2, files.join());
    const dump = files.find((n) => /^shymkent-\d{8}T\d{6}Z-[0-9a-f]{8}\.dump\.gpg$/.test(n));
    assert.ok(dump && files.includes(dump + '.json'));
    const manifest = JSON.parse(readFileSync(join(f.out, dump + '.json'), 'utf8'));
    assert.equal(manifest.plaintext_sha256, createHash('sha256').update('synthetic custom dump').digest('hex'));
    assert.equal(manifest.encrypted_bytes, 'synthetic ciphertext'.length);
    assert.equal(manifest.file, dump);
    assert.equal(manifest.pg_version, '17.test');
    assert.deepEqual(manifest.row_counts, { stores: 4, offers: 0 });
    assert.match(manifest.created_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  } finally { f.cleanup(); }
});

test('two backups in the same second keep both files', { skip: skipReason }, () => {
  const f = fixture();
  try {
    assert.equal(f.run().status, 0);
    assert.equal(f.run().status, 0);
    assert.equal(readdirSync(f.out).filter((n) => n.endsWith('.dump.gpg')).length, 2);
    assert.equal(f.run({ TEST_ENCRYPT_FAIL: '1' }).status !== 0, true);
    assert.equal(readdirSync(f.out).length, 4, 'a failed run removes only its own files');
  } finally { f.cleanup(); }
});

test('restore-drill refuses a missing dump or manifest before touching Docker', { skip: skipReason }, () => {
  const temp = mkdtempSync(join(tmpdir(), 'shymkent-drill-test-'));
  try {
    const run = (env) => runScript('restore-drill.sh', { GPG_HOME: temp, ...env });
    assert.equal(run({ BACKUP_FILE: join(temp, 'missing.dump.gpg') }).status, 64);
    writeFileSync(join(temp, 'x.dump.gpg'), 'c');
    assert.equal(run({ BACKUP_FILE: join(temp, 'x.dump.gpg') }).status, 64, 'manifest next to the dump is required');
    assert.equal(run({ BACKUP_FILE: '' }).status, 64);
    writeFileSync(join(temp, 'x.dump.gpg.json'), '{}');
    assert.equal(run({ BACKUP_FILE: join(temp, 'x.dump.gpg'), DRILL_PG_IMAGE: '' }).status, 64, 'the production image must be named explicitly');
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test('backup then restore-drill round-trips a real bootstrapped database and leaves foreign containers alone', { skip: skipReason || (dockerAvailable ? false : 'docker is not available') }, async () => {
  const secrets = makeSecrets();
  const temp = mkdtempSync(join(tmpdir(), 'shymkent-drill-e2e-'));
  const gpgHome = join(temp, 'gpg'), out = join(temp, 'backups');
  mkdirSync(gpgHome, { mode: 0o700 }); mkdirSync(out, { mode: 0o700 });
  const decoy = `shymkent-drill-decoy-${randomBytes(4).toString('hex')}`;
  const docker = (...args) => spawnSync('docker', args, { encoding: 'utf8' });
  try {
    const gen = spawnSync('gpg', ['--homedir', gpgHome, '--batch', '--passphrase', '', '--quick-generate-key', 'shymkent-test-only <test@invalid>', 'rsa2048', 'encr', '1d'], { encoding: 'utf8' });
    assert.equal(gen.status, 0, gen.stderr);
    const fpr = spawnSync('gpg', ['--homedir', gpgHome, '--list-keys', '--with-colons'], { encoding: 'utf8' }).stdout.split('\n').find((l) => l.startsWith('fpr:')).split(':')[9];
    assert.equal(docker('run', '-d', '--name', decoy, '--label', 'shymkent.vps-test=1', 'postgres:17-alpine', 'sleep', '600').status, 0);
    await withDisposablePg(async ({ name }) => {
      assert.equal(runScript('bootstrap.sh', { PG_CONTAINER: name, SECRETS_DIR: secrets.dir }).status, 0);
      const backup = runScript('backup.sh', { PG_CONTAINER: name, BACKUP_OUTPUT_DIR: out, BACKUP_GPG_HOME: gpgHome, BACKUP_GPG_RECIPIENT: fpr });
      assert.equal(backup.status, 0, backup.stderr);
      const dump = join(out, readdirSync(out).find((n) => n.endsWith('.dump.gpg')));
      const drill = runScript('restore-drill.sh', { BACKUP_FILE: dump, GPG_HOME: gpgHome, DRILL_PG_IMAGE: 'postgres:17-alpine' });
      assert.equal(drill.status, 0, drill.stdout + drill.stderr);
      assert.match(drill.stdout, /restore_drill:PASS/);
      // A manifest that no longer matches the data must fail the drill.
      const manifest = JSON.parse(readFileSync(dump + '.json', 'utf8'));
      manifest.row_counts.stores = 5;
      writeFileSync(dump + '.json', JSON.stringify(manifest));
      assert.notEqual(runScript('restore-drill.sh', { BACKUP_FILE: dump, GPG_HOME: gpgHome, DRILL_PG_IMAGE: 'postgres:17-alpine' }).status, 0);
    });
    assert.equal(docker('inspect', '-f', '{{.State.Running}}', decoy).stdout.trim(), 'true', 'drill must not touch containers it did not create');
    assert.equal(docker('ps', '-aq', '--filter', 'name=^shymkent-drill-[0-9a-f]{12}$').stdout.trim(), '', 'drill containers are removed');
  } finally {
    docker('rm', '-f', '-v', decoy);
    secrets.cleanup();
    rmSync(temp, { recursive: true, force: true });
  }
});
