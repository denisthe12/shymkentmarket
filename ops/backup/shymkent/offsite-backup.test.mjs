import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { FAKE_ACCOUNT, FAKE_KEY, fixture, skipReason } from './testlib.mjs';

const withFixture = (name, body) => test(name, { skip: skipReason }, () => {
  const f = fixture();
  try { body(f); } finally { f.cleanup(); }
});
const DAY1 = '2026-12-14T03:30:00Z';
const LAYERS = ['daily', 'weekly', 'monthly'];

test('refuses missing or unsafe configuration with 64 and changes nothing', { skip: skipReason }, () => {
  const cases = {
    'unset BACKUP_SCRIPT': () => ({ BACKUP_SCRIPT: undefined }),
    'relative BACKUP_SCRIPT': () => ({ BACKUP_SCRIPT: 'backup.sh' }),
    'bad bucket name': () => ({ B2_BUCKET: 'Bad_Name' }),
    'auto dir mode 0755': f => { chmodSync(f.auto, 0o755); return {}; },
    'state dir missing': f => ({ BACKUP_STATE_DIR: join(f.temp, 'nowhere') }),
    'b2.env mode 0644': f => { chmodSync(f.b2Env, 0o644); return {}; },
    'empty RCLONE_IMAGE': () => ({ RCLONE_IMAGE: '' }),
    'unset PG_CONTAINER': () => ({ PG_CONTAINER: undefined }),
  };
  for (const [name, prepare] of Object.entries(cases)) {
    const f = fixture();
    try {
      const result = f.run(prepare(f));
      assert.equal(result.status, 64, `${name}: ${result.stderr}`);
      assert.match(result.stderr, /^offsite_backup:FAIL /m, name);
      assert.deepEqual(f.files(f.auto), [], name);
      assert.equal(f.status(), null, name);
      assert.equal(f.logText(), '', name);
    } finally { f.cleanup(); }
  }
});

withFixture('first run uploads the pair to daily/, weekly/ and monthly/ and writes status v1', f => {
  const result = f.run({ FAKE_NOW: DAY1 });
  assert.equal(result.status, 0, result.stderr);
  const [name] = f.dumps(f.auto);
  assert.match(name, /^shymkent-20261214T033000Z-[0-9a-f]{8}\.dump\.gpg$/);
  for (const layer of LAYERS) assert.deepEqual(f.files(join(f.b2, layer)), [name, `${name}.json`], layer);
  assert.equal(result.stdout, `offsite_backup:PASS ${name} counts=1/1/1 missing=0\n`);
  const status = f.status();
  assert.deepEqual(Object.keys(status).sort(),
    ['counts', 'lastBytes', 'lastFailure', 'lastFailureAt', 'lastFile', 'lastSuccessAt', 'ledger', 'missing', 'version']);
  assert.equal(status.version, 1);
  assert.equal(status.lastSuccessAt, DAY1);
  assert.equal(status.lastFile, name);
  assert.equal(status.lastBytes, statSync(join(f.auto, name)).size);
  assert.equal(status.lastFailureAt, null);
  assert.equal(status.lastFailure, null);
  assert.deepEqual(status.counts, { daily: 1, weekly: 1, monthly: 1 });
  assert.equal(status.missing, 0);
  // Readable by the report container through the directory's group, and by nobody else.
  const written = statSync(join(f.state, 'status.json'));
  assert.equal(written.mode & 0o777, 0o640);
  assert.equal(written.gid, statSync(f.state).gid);
  assert.deepEqual(f.files(f.state), ['status.json']);
  // The container sees the dumps read-only and gets the key only as an env file.
  for (const line of f.logText().trim().split('\n')) {
    assert.ok(line.includes(`-v ${f.auto}:/backups:ro `), line);
    assert.ok(line.includes(`--env-file ${f.b2Env} `), line);
    for (const flag of ['--rm', '--read-only', '--cap-drop ALL', '--security-opt no-new-privileges:true']) assert.ok(line.includes(`${flag} `), line);
  }
});

withFixture('dump failure records lastFailure "dump", keeps earlier success fields, exits 1', f => {
  assert.equal(f.run({ FAKE_NOW: DAY1 }).status, 0);
  const before = f.status();
  const result = f.run({ FAKE_NOW: '2026-12-15T03:30:00Z', TEST_DUMP_FAIL: '1' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^offsite_backup:FAIL dump$/m);
  assert.deepEqual(f.status(), { ...before, lastFailureAt: '2026-12-15T03:30:00Z', lastFailure: 'dump' });
});

withFixture('a failure before any success is recorded too', f => {
  assert.equal(f.run({ FAKE_NOW: DAY1, TEST_DUMP_FAIL: '1' }).status, 1);
  assert.deepEqual(f.status(), {
    version: 1, lastSuccessAt: null, lastFile: null, lastBytes: null, lastFailureAt: DAY1, lastFailure: 'dump',
    counts: { daily: 0, weekly: 0, monthly: 0 }, missing: 0, ledger: { daily: [], weekly: [], monthly: [] },
  });
});

withFixture('no value from b2.env appears in stdout or stderr of a failing run', f => {
  for (const changes of [{ TEST_UPLOAD_FAIL_LAYER: 'daily' }, { TEST_LIST_FAIL: '1' }]) {
    const result = f.run({ FAKE_NOW: DAY1, ...changes });
    assert.equal(result.status, 1, JSON.stringify(changes));
    const output = result.stdout + result.stderr + JSON.stringify(f.status());
    assert.ok(!output.includes(FAKE_KEY) && !output.includes(FAKE_ACCOUNT), output);
  }
});

withFixture('the script never calls a deleting or moving rclone subcommand', f => {
  assert.equal(f.run({ FAKE_NOW: DAY1 }).status, 0);
  assert.equal(f.run({ FAKE_NOW: '2026-12-15T03:30:00Z', TEST_UPLOAD_FAIL_LAYER: 'daily' }).status, 1);
  const log = f.logText();
  assert.match(log, / copyto /);
  assert.doesNotMatch(log, /\b(delete|deletefile|purge|move|moveto|sync|cleanup)\b|FORBIDDEN/);
});
