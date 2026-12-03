import { test } from 'node:test';
import assert from 'node:assert/strict';
import { env, goTestArgs, localURL, browserInstallArgs, platformEnvKeys, usesShell } from './common.mjs';
import { eventBase } from './select-event-base.mjs';

test('disposable database allowlist remains exact', () => {
  const good = 'postgres://postgres:ci-local-only@127.0.0.1:15432/part08?sslmode=disable';
  for (const database of ['part04_fixture', 'part04_security', 'part04_reader_rollback', 'part08', 'part10_security', 'part11_recovery', 'part13_retention', 'part14_identities']) {
    assert.equal(localURL(good.replace('part08', database)).pathname, '/' + database);
  }
});
test('database does not bypass host, credentials or URL guards', () => {
  const good = 'postgres://postgres:ci-local-only@127.0.0.1:15432/part08?sslmode=disable';
  for (const value of [good.replace('part08', 'part08x'), good.replace('part08', 'arbitrary'),
    good.replace('127.0.0.1', 'remote.invalid'), good.replace('127.0.0.1', 'localhost'),
    good.replace('ci-local-only', 'wrong-password'), good + '&extra=1', good.replace(':15432', '')]) {
    assert.throws(() => localURL(value));
  }
});
test('setup refuses caller-controlled hosts/options/database/credentials', () => {
  const good = 'postgres://postgres:ci-local-only@127.0.0.1:15432/part04_fixture?sslmode=disable';
  assert.ok(localURL(good));
  for (const value of [undefined, '', good.replace('127.0.0.1', 'remote.invalid'),
    good + '&host=remote.invalid', good.replace('part04_fixture', 'production'),
    good.replace('ci-local-only', 'owner-secret'), good.replace(':15432', ''),
    good.replace('127.0.0.1', 'localhost')]) assert.throws(() => localURL(value));
});
test('browser setup distinguishes hosted CI and local reproduction without sudo', () => {
  assert.deepEqual(browserInstallArgs({ CI: 'true', PW_CHANNEL: 'chrome' }), ['exec', 'playwright', 'install', 'chromium']);
  assert.deepEqual(browserInstallArgs({ CI: 'true' }), ['exec', 'playwright', 'install', 'chromium']);
  assert.equal(browserInstallArgs({ PW_CHANNEL: 'chrome' }), null);
  assert.deepEqual(browserInstallArgs({}), ['exec', 'playwright', 'install', 'chromium']);
  assert.deepEqual(browserInstallArgs({ CI: 'false' }), ['exec', 'playwright', 'install', 'chromium']);
});
test('event base uses PR base, push before and no fabricated dispatch base', () => {
  const a = 'a'.repeat(40), b = 'b'.repeat(40);
  assert.equal(eventBase('pull_request', { pull_request: { base: { sha: a }, head: { sha: b } }, before: b }), a);
  assert.equal(eventBase('push', { before: b, after: a }), b);
  assert.equal(eventBase('push', { before: '0'.repeat(40) }), '0'.repeat(40));
  assert.equal(eventBase('workflow_dispatch', { before: b }), '');
  for (const [name, event] of [['pull_request', {}], ['push', {}], ['push', { before: 'not-a-sha' }],
    ['push', { before: `${a}\nUNTRUSTED=1` }], ['pull_request_target', {}]]) assert.throws(() => eventBase(name, event));
});
test('child environment contains no provider/live/backup fallback', () => {
  for (const key of Object.keys(env)) assert.doesNotMatch(key, /^(LIVE_|TEST_|BACKUP_|PG|UPSTASH|GEMINI)/);
  assert.equal(env.DATABASE_URL, 'postgres://ci:ci@127.0.0.1:1/unused');
  assert.equal(env.DIRECT_URL, env.DATABASE_URL);
});

test('removed C2 database is no longer allowed', () => { assert.throws(() => localURL('postgres://postgres:ci-local-only@127.0.0.1:15432/part16_c2?sslmode=disable')); });
test('Windows support stays off on Linux', () => {
  assert.equal(usesShell('pnpm', 'win32'), true);
  assert.equal(usesShell('docker', 'win32'), false);
  assert.equal(usesShell('pnpm', 'linux'), false);
  assert.deepEqual(platformEnvKeys('linux'), []);
  assert.ok(platformEnvKeys('win32').includes('SystemRoot'));
  assert.deepEqual(goTestArgs(['test', '-race'], 'linux'), ['test', '-race']);
  assert.deepEqual(goTestArgs(['test', '-race'], 'win32'), ['test']);
});


test('requires explicit disposable profile for the Shymkent database name', () => {
  const value = 'postgres://postgres:ci-local-only@127.0.0.1:15432/shymkent?sslmode=disable';
  assert.throws(() => localURL(value));
  assert.equal(localURL(value, { allowDisposableShymkent: true }).pathname, '/shymkent');
  assert.throws(() => localURL(value.replace('127.0.0.1', 'example.invalid'), { allowDisposableShymkent: true }));
});
