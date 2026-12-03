import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeSecrets, runScript, skipReason, withDisposablePg } from './testlib.mjs';

const lines = (result) => result.stdout.split('\n').filter((l) => /^(PASS|FAIL) /.test(l));

test('verify passes on a fresh bootstrap and fails closed on drift', { skip: skipReason }, async () => {
  const secrets = makeSecrets();
  try {
    await withDisposablePg(async ({ name, psql }) => {
      const env = { PG_CONTAINER: name };
      const boot = runScript('bootstrap.sh', { ...env, SECRETS_DIR: secrets.dir });
      assert.equal(boot.status, 0, boot.stderr);

      const clean = runScript('verify.sh', env);
      assert.equal(clean.status, 0, clean.stdout + clean.stderr);
      assert.ok(lines(clean).length >= 10, 'expected the full check list');
      assert.ok(lines(clean).every((l) => l.startsWith('PASS ')), clean.stdout);
      assert.match(clean.stdout, /^INFO db-size /m);
      assert.match(clean.stdout, /^INFO data-dir-free /m);

      psql("INSERT INTO stores (id, code, name, \"sortOrder\") VALUES (gen_random_uuid()::text, 'FIFTH', 'Fifth', 50)");
      const extra = runScript('verify.sh', env);
      assert.equal(extra.status, 1);
      assert.match(extra.stdout, /^FAIL stores-codes$/m);
      psql("DELETE FROM stores WHERE code = 'FIFTH'");

      psql('GRANT aktau_ingest_writer TO shymkent_ingest WITH SET TRUE');
      const setRight = runScript('verify.sh', env);
      assert.equal(setRight.status, 1);
      assert.match(setRight.stdout, /^FAIL ingest-login-no-set$/m);
      assert.match(setRight.stdout, /^PASS api-login-no-set$/m);
    });
  } finally { secrets.cleanup(); }
});

test('verify runs every statement in a read-only session', { skip: skipReason }, async () => {
  const secrets = makeSecrets();
  const bin = mkdtempSync(join(tmpdir(), 'shymkent-verify-bin-'));
  try {
    await withDisposablePg(async ({ name, psql }) => {
      assert.equal(runScript('bootstrap.sh', { PG_CONTAINER: name, SECRETS_DIR: secrets.dir }).status, 0);
      const real = spawnSync('sh', ['-c', 'command -v docker'], { encoding: 'utf8' }).stdout.trim();
      // Wrapper that appends a write to every SQL stream sent to psql through `docker exec`.
      writeFileSync(join(bin, 'docker'), `#!/bin/sh\nif [ "$1" = exec ]; then { cat; printf '\nCREATE TABLE verify_must_not_write (x int);\n'; } | "${real}" "$@"; else exec "${real}" "$@"; fi\n`);
      chmodSync(join(bin, 'docker'), 0o755);
      const result = runScript('verify.sh', { PG_CONTAINER: name, PATH: `${bin}:${process.env.PATH}` });
      assert.equal(result.status, 1, 'an attempted write must make verify fail');
      assert.equal(psql("SELECT to_regclass('public.verify_must_not_write') IS NULL").stdout.trim(), 't');
    });
  } finally { secrets.cleanup(); rmSync(bin, { recursive: true, force: true }); }
});

test('scripts say plainly when docker itself is unavailable', { skip: skipReason }, () => {
  const bin = mkdtempSync(join(tmpdir(), 'shymkent-nodocker-'));
  try {
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(bin, 'docker'), 0o755);
    const result = runScript('verify.sh', { PG_CONTAINER: 'shymkent-postgres', PATH: `${bin}:${process.env.PATH}` });
    assert.equal(result.status, 64);
    assert.match(result.stderr, /docker is not available/);
  } finally { rmSync(bin, { recursive: true, force: true }); }
});
