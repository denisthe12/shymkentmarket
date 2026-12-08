import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeSecrets, repoRoot, runScript, skipReason, withDisposablePg } from './testlib.mjs';

const migrationCount = readdirSync(join(repoRoot, 'backend/prisma/migrations'), { withFileTypes: true }).filter((d) => d.isDirectory()).length;

test('bootstrap builds the Shymkent schema, is refused twice, and the runner is idempotent and checksum-strict', { skip: skipReason }, async () => {
  const secrets = makeSecrets();
  try {
    await withDisposablePg(async ({ name, psql }) => {
      const env = { PG_CONTAINER: name, SECRETS_DIR: secrets.dir };
      const first = runScript('bootstrap.sh', env);
      assert.equal(first.status, 0, first.stderr + first.stdout);
      assert.equal(psql('SELECT string_agg(code, \',\' ORDER BY code) FROM stores').stdout.trim(), 'ARBUZ,FMART,GRAMAD,MAGNUM');
      assert.equal(psql('SELECT count(*) FROM store_locations').stdout.trim(), '47');
      assert.equal(psql('SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL').stdout.trim(), String(migrationCount));
      assert.equal(psql("SELECT count(*) FROM pg_roles WHERE rolname IN ('shymkent_api','shymkent_ingest','shymkent_retention') AND NOT rolsuper AND NOT rolbypassrls AND rolcanlogin").stdout.trim(), '3');
      const second = runScript('bootstrap.sh', env);
      assert.equal(second.status, 3, 'second bootstrap must refuse');
      assert.equal(psql('SELECT count(*) FROM _prisma_migrations').stdout.trim(), String(migrationCount));
      const again = runScript('apply-migrations.sh', { PG_CONTAINER: name });
      assert.equal(again.status, 0, again.stderr);
      assert.equal(psql('SELECT count(*) FROM _prisma_migrations').stdout.trim(), String(migrationCount));
      const partial = mkdtempSync(join(tmpdir(), 'shymkent-partial-release-'));
      try {
        cpSync(join(repoRoot, 'backend/prisma/migrations'), join(partial, 'backend/prisma/migrations'), { recursive: true });
        const names = readdirSync(join(partial, 'backend/prisma/migrations'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
        rmSync(join(partial, 'backend/prisma/migrations', names.at(-1)), { recursive: true });
        const stale = runScript('apply-migrations.sh', { PG_CONTAINER: name, REPO_ROOT: partial });
        assert.equal(stale.status, 2, 'recorded migration missing on disk must stop the runner');
        assert.match(stale.stderr, /missing on disk/);
      } finally { rmSync(partial, { recursive: true, force: true }); }
      psql(`UPDATE _prisma_migrations SET checksum = repeat('0', 64) WHERE migration_name = (SELECT min(migration_name) FROM _prisma_migrations)`);
      assert.equal(runScript('apply-migrations.sh', { PG_CONTAINER: name }).status, 2, 'changed checksum must stop the runner');
    });
  } finally { secrets.cleanup(); }
});

test('bootstrap rejects unsafe or malformed secret files before running any SQL', { skip: skipReason }, async () => {
  await withDisposablePg(async ({ name, psql }) => {
    const cases = {
      'mode 0644': (s) => chmodSync(join(s.dir, 'api_password'), 0o644),
      'contains a space': (s) => s.file('ingest_password', 'has space inside-this-long-password-xx\n'),
      'shorter than 24 characters': (s) => s.file('retention_password', 'short-pass\n'),
      'missing file': (s) => rmSync(join(s.dir, 'api_password')),
    };
    for (const [label, mutate] of Object.entries(cases)) {
      const secrets = makeSecrets();
      try {
        mutate(secrets);
        const result = runScript('bootstrap.sh', { PG_CONTAINER: name, SECRETS_DIR: secrets.dir });
        assert.equal(result.status, 4, label + ': ' + result.stderr);
        assert.match(result.stderr, /bootstrap_refused:secrets/);
        assert.equal(psql("SELECT to_regclass('public.stores') IS NULL AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aktau_api_reader')").stdout.trim(), 't', label + ': no SQL may have run');
      } finally { secrets.cleanup(); }
    }
  });
});
