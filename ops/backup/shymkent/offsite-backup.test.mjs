import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
    for (const flag of ['--rm', '--pull never', '--read-only', '--cap-drop ALL', '--security-opt no-new-privileges:true']) assert.ok(line.includes(`${flag} `), line);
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

const at = day => `${day}T03:30:00Z`;
const dumpsIn = (f, layer) => f.dumps(join(f.b2, layer));
const oldPair = (dir, day) => {
  const name = `shymkent-${day}T033000Z-0000000a.dump.gpg`;
  for (const file of [name, `${name}.json`]) writeFileSync(join(dir, file), 'synthetic old\n', { mode: 0o600 });
  return name;
};

withFixture('weekly and monthly copies are made once per period', f => {
  for (const day of ['2026-12-14', '2026-12-15', '2026-12-16']) assert.equal(f.run({ FAKE_NOW: at(day) }).status, 0);
  assert.deepEqual(LAYERS.map(layer => dumpsIn(f, layer).length), [3, 1, 1]);
  assert.deepEqual(f.status().counts, { daily: 3, weekly: 1, monthly: 1 });
});

withFixture('a failed run on the 1st is caught up by the next success', f => {
  assert.equal(f.run({ FAKE_NOW: at('2027-01-01'), TEST_UPLOAD_FAIL_LAYER: 'monthly' }).status, 1);
  assert.deepEqual(dumpsIn(f, 'monthly'), []);
  assert.equal(f.run({ FAKE_NOW: at('2027-01-02') }).status, 0);
  const monthly = dumpsIn(f, 'monthly');
  assert.equal(monthly.length, 1);
  assert.match(monthly[0], /^shymkent-20270102T/);
});

withFixture('a copy whose manifest never arrived does not cover its period', f => {
  assert.equal(f.run({ FAKE_NOW: DAY1, TEST_UPLOAD_FAIL_LAYER: 'weekly', TEST_UPLOAD_FAIL_SUFFIX: '.json' }).status, 1);
  assert.equal(f.run({ FAKE_NOW: at('2026-12-15') }).status, 0);
  const complete = dumpsIn(f, 'weekly').filter(name => f.files(join(f.b2, 'weekly')).includes(`${name}.json`));
  assert.equal(complete.length, 1);
  assert.match(complete[0], /^shymkent-20261215T/);
});

withFixture('a partial failure skips local rotation and the next run retries the missing layer', f => {
  for (let day = 1; day <= 8; day += 1) oldPair(f.auto, `2026120${day}`);
  assert.equal(f.run({ FAKE_NOW: DAY1, TEST_UPLOAD_FAIL_LAYER: 'weekly' }).status, 1);
  assert.equal(f.dumps(f.auto).length, 9);
  assert.equal(f.files(f.auto).length, 18);
  assert.equal(f.status().lastFailure, 'upload');
  assert.equal(f.run({ FAKE_NOW: at('2026-12-15') }).status, 0);
  assert.equal(dumpsIn(f, 'weekly').length, 1);
  const kept = f.dumps(f.auto);
  assert.equal(kept.length, 7);
  assert.equal(f.files(f.auto).length, 14);
  assert.deepEqual(kept.map(name => name.slice(9, 17)),
    ['20261204', '20261205', '20261206', '20261207', '20261208', '20261214', '20261215']);
});

withFixture('rotation keeps foreign files and manual dumps outside auto/', f => {
  const foreign = ['notes.txt', 'shymkent-manual.dump.gpg', 'shymkent-20200101T000000Z-zzzzzzzz.dump.gpg', 'shymkent-20200101T000000Z-0000000a.dump.gpg.bak'];
  for (const name of foreign) writeFileSync(join(f.auto, name), 'keep\n', { mode: 0o600 });
  const manual = oldPair(f.parent, '20200101');
  mkdirSync(join(f.b2, 'daily'), { recursive: true });
  writeFileSync(join(f.b2, 'daily', 'rollout-check.txt'), 'synthetic\n');
  for (let day = 10; day < 20; day += 1) assert.equal(f.run({ FAKE_NOW: at(`2026-12-${day}`) }).status, 0);
  for (const name of foreign) assert.ok(f.files(f.auto).includes(name), name);
  assert.deepEqual(f.files(f.parent), ['auto', manual, `${manual}.json`]);
  assert.equal(f.files(f.auto).filter(name => /^shymkent-202612\d\dT033000Z-[0-9a-f]{8}\.dump\.gpg(\.json)?$/.test(name)).length, 14);
  assert.equal(f.status().counts.daily, 10, 'a foreign file in B2 is not counted as a copy');
});

withFixture('a rotation failure is a failed run with lastFailure "rotate"', f => {
  for (let day = 1; day <= 8; day += 1) oldPair(f.auto, `2026120${day}`);
  const result = f.run({ FAKE_NOW: DAY1, TEST_ROTATE_FAIL: '1' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^offsite_backup:FAIL rotate$/m);
  assert.equal(f.status().lastFailure, 'rotate');
});

withFixture('a file that vanished from B2 before its retention ended is counted as missing', f => {
  for (const day of ['2026-12-14', '2026-12-15', '2026-12-16']) assert.equal(f.run({ FAKE_NOW: at(day) }).status, 0);
  const [first, second] = dumpsIn(f, 'daily');
  rmSync(join(f.b2, 'daily', first));
  let result = f.run({ FAKE_NOW: at('2026-12-17') });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, / missing=1\n$/);
  assert.equal(f.status().missing, 1);
  // A copy without its manifest cannot be restored: it is missing too. The first loss is still reported.
  rmSync(join(f.b2, 'daily', `${second}.json`));
  result = f.run({ FAKE_NOW: at('2026-12-18') });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.status().missing, 2);
});

withFixture('ledger entries older than retention are dropped and not reported missing', f => {
  assert.equal(f.run({ FAKE_NOW: DAY1 }).status, 0);
  const [first] = dumpsIn(f, 'daily');
  rmSync(join(f.b2, 'daily', first));
  rmSync(join(f.b2, 'daily', `${first}.json`));
  assert.equal(f.run({ FAKE_NOW: at('2026-12-26') }).status, 0);
  assert.equal(f.status().missing, 1, '12 days old: still expected');
  assert.equal(f.run({ FAKE_NOW: at('2026-12-27') }).status, 0);
  assert.equal(f.status().missing, 0, '13 days old: B2 may have hidden it');
  assert.ok(!f.status().ledger.daily.includes(first));
  assert.equal(f.status().ledger.daily.length, 2);
  assert.ok(f.status().ledger.weekly.includes(first) && f.status().ledger.monthly.includes(first));
});

withFixture('copies uploaded by a run that failed later are watched too', f => {
  assert.equal(f.run({ FAKE_NOW: DAY1, TEST_UPLOAD_FAIL_LAYER: 'monthly' }).status, 1);
  const [first] = dumpsIn(f, 'weekly');
  assert.deepEqual(f.status().ledger, { daily: [first], weekly: [first], monthly: [] });
  assert.equal(f.status().lastSuccessAt, null);
  rmSync(join(f.b2, 'weekly', first));
  assert.equal(f.run({ FAKE_NOW: at('2026-12-15') }).status, 0);
  assert.equal(f.status().missing, 1);
});

withFixture('list failure is a failed run with lastFailure "list"', f => {
  const result = f.run({ FAKE_NOW: DAY1, TEST_LIST_FAIL: '1' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^offsite_backup:FAIL list$/m);
  assert.equal(f.status().lastFailure, 'list');
  assert.doesNotMatch(f.logText(), / copyto /, 'nothing is uploaded without knowing what is there');
});
