import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRunFile, expectedSlots, pickRun, buildReport, arbuzLine, backupLine, parseBackupStatus, sendReport, main } from './sync-report.mjs';
import { parseStateText } from './monitor-state.mjs';

const NOW = Date.UTC(2026, 11, 13, 10, 30), HOUR = 3600000;
const iso = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const D = (day, h, m = 0, s = 1) => Date.UTC(2026, 11, day, h, m, s);
const daily = (startMs, over = {}) => ({ version: 1, kind: 'daily', startedAt: iso(startMs), finishedAt: iso(startMs + 600000), status: 'finished',
  exitCode: 0, published: true, stores: { magnum: 0, gramad: 0, arbuz: 0 }, stale: [], retention: 'ok', skippedUnmapped: {}, ...over });
const weekly = (startMs, over = {}) => ({ ...daily(startMs), kind: 'weekly', ...over });
const okState = lastUTC => ({ version: 2, phase: 'OK', failures: 0, lastUTC, queue: [] });
const q = n => Array.from({ length: n }, (_, i) => ({ id: String(i).padStart(32, 'a'), type: i % 2 ? 'incident_recovered' : 'incident_opened', atUTC: 1, attempts: 1 }));
const freshArbuz = { mtimeMs: Date.UTC(2026, 11, 13, 2, 0), stopped: false };
// A status.json as offsite-backup.sh writes it: a success at 03:30 UTC of the given day, all layers full.
const ok = (over = {}, day = 14) => ({ version: 1, lastSuccessAt: `2026-12-${day}T03:30:00Z`, lastFile: 'shymkent-20261214T033000Z-0000000a.dump.gpg',
  lastBytes: 1, lastFailureAt: null, lastFailure: null, counts: { daily: 14, weekly: 8, monthly: 12 }, missing: 0,
  ledger: { daily: [], weekly: [], monthly: [] }, ...over });
const freshBackup = ok({}, 13);
const one = (now, runs, monitorState = okState(now - 3 * 60000), arbuz = freshArbuz) => buildReport({ now, runs, monitorState, arbuz, backup: freshBackup }).split('\n');
const regular = [daily(D(13, 5, 0, 3)), daily(D(13, 10, 0, 9))];
const slot10 = over => one(NOW, [daily(D(13, 5)), daily(D(13, 10), over)])[2];

test('Sunday example with skippedUnmapped tail', () => {
  const runs = [daily(D(13, 5, 0, 3), { skippedUnmapped: { ARBUZ: 61 } }), daily(D(13, 10, 0, 9), { skippedUnmapped: { ARBUZ: 61 } })];
  assert.equal(buildReport({ now: NOW, runs, monitorState: okState(Date.UTC(2026, 11, 13, 10, 27)), arbuz: freshArbuz, backup: freshBackup }),
    ['Отчёт Shymkent Market · 13 декабря', '✅ 10:00 — опубликовано, 3/3 сети · без карточки: ARBUZ 61',
      '✅ 15:00 — опубликовано, 3/3 сети · без карточки: ARBUZ 61', '✅ Arbuz: файл обновлён в 07:00',
      '✅ Бэкап: B2 в 08:30, копий 14/8/12', '✅ Монитор API: OK, проверка в 15:27'].join('\n'));
});
test('parseRunFile keeps skippedUnmapped', () => {
  assert.deepEqual(parseRunFile(JSON.stringify(daily(D(13, 5), { skippedUnmapped: { ARBUZ: 61 } }))).skippedUnmapped, { ARBUZ: 61 });
});
test('skippedUnmapped: empty or zeros give no tail; several networks keep file key order', () => {
  assert.equal(slot10({ skippedUnmapped: {} }), '✅ 15:00 — опубликовано, 3/3 сети');
  assert.equal(slot10({ skippedUnmapped: { ARBUZ: 0, MAGNUM: 0 } }), '✅ 15:00 — опубликовано, 3/3 сети');
  assert.equal(slot10({ skippedUnmapped: undefined }), '✅ 15:00 — опубликовано, 3/3 сети');
  assert.equal(slot10({ skippedUnmapped: { ARBUZ: 61, GRAMAD: 0, MAGNUM: 2 } }), '✅ 15:00 — опубликовано, 3/3 сети · без карточки: ARBUZ 61, MAGNUM 2');
});
test('skippedUnmapped is ignored for code 1; kept for codes 3 and 4', () => {
  const big = { skippedUnmapped: { ARBUZ: 61 } };
  assert.equal(slot10({ exitCode: 1, published: false, ...big }), '❌ 15:00 — не опубликовано: сбой публикации (код 1)');
  assert.equal(slot10({ exitCode: 4, retention: 'failed', ...big }), '⚠️ 15:00 — опубликовано, сбой очистки старых snapshot (код 4) · без карточки: ARBUZ 61');
  assert.equal(slot10({ exitCode: 3, stale: ['magnum'], stores: { magnum: 1, gramad: 0, arbuz: 0 }, ...big }),
    '⚠️ 15:00 — опубликовано, magnum из прошлого файла (скрапер упал) · без карточки: ARBUZ 61');
});
test('expectedSlots: 05:00 and 10:00 UTC inside (now-24h, now]', () => {
  assert.deepEqual(expectedSlots(NOW), [{ kind: 'daily', slotUTC: D(13, 5, 0, 0) }, { kind: 'daily', slotUTC: D(13, 10, 0, 0) }]);
  assert.deepEqual(expectedSlots(Date.UTC(2026, 11, 13, 3, 0)), [{ kind: 'daily', slotUTC: D(12, 5, 0, 0) }, { kind: 'daily', slotUTC: D(12, 10, 0, 0) }]);
  assert.equal(expectedSlots(NOW).filter(s => s.kind !== 'daily').length, 0);
});
test('weekly files are ignored', () => {
  assert.equal(parseRunFile(JSON.stringify(weekly(D(13, 5)))), null);
  assert.equal(pickRun({ kind: 'daily', slotUTC: D(13, 5, 0, 0) }, [weekly(D(13, 5))]), undefined);
});
test('daily rows', () => {
  assert.equal(slot10(), '✅ 15:00 — опубликовано, 3/3 сети');
  assert.equal(slot10({ exitCode: 3, stale: ['magnum', 'gramad'], stores: { magnum: 1, gramad: 1, arbuz: 0 } }), '⚠️ 15:00 — опубликовано, magnum, gramad из прошлого файла (скрапер упал)');
  assert.equal(slot10({ exitCode: 4, retention: 'failed' }), '⚠️ 15:00 — опубликовано, сбой очистки старых snapshot (код 4)');
  assert.equal(slot10({ exitCode: 1, published: false, stores: { magnum: 1, gramad: 1, arbuz: 2 } }), '❌ 15:00 — не опубликовано: все скраперы упали (код 1)');
  assert.equal(slot10({ exitCode: 1, published: false, stores: { magnum: 1, gramad: 0, arbuz: 1 } }), '❌ 15:00 — не опубликовано: сбой публикации (код 1)');
  assert.equal(slot10({ exitCode: 7 }), '❌ 15:00 — не опубликовано (код 7)');
});
test('running rows', () => {
  const run = ageMin => ({ status: 'running', finishedAt: null, exitCode: null, retention: null, startedAt: iso(NOW - ageMin * 60000) });
  assert.equal(one(NOW, [daily(D(13, 5)), daily(D(13, 10), run(25))])[2], '❌ 15:00 — не завершился');
  assert.equal(one(NOW, [daily(D(13, 5)), daily(D(13, 10), run(24))])[2], '⏳ 15:00 — ещё идёт');
});
test('missing row', () => {
  assert.equal(one(NOW, [daily(D(13, 5))])[2], '❌ 15:00 — прогон не найден');
});
test('Arbuz line', () => {
  assert.equal(arbuzLine(NOW, { mtimeMs: Date.UTC(2026, 11, 13, 2, 0), stopped: false }), '✅ Arbuz: файл обновлён в 07:00');
  assert.equal(arbuzLine(NOW, { mtimeMs: Date.UTC(2026, 11, 11, 2, 0), stopped: false }), '⚠️ Arbuz: файл старше суток, обновлён 11 декабря в 07:00');
  assert.equal(arbuzLine(NOW, { mtimeMs: NOW - 26 * HOUR, stopped: false }).slice(0, 1), '✅');
  assert.equal(arbuzLine(NOW, { mtimeMs: NOW - 26 * HOUR - 1, stopped: false }).slice(0, 1), '⚠');
  assert.equal(arbuzLine(NOW, { mtimeMs: NOW - HOUR, stopped: true }), '❌ Arbuz: скрап остановлен (access-stop), нужен Owner');
  assert.equal(arbuzLine(NOW, { mtimeMs: null, stopped: true }), '❌ Arbuz: скрап остановлен (access-stop), нужен Owner');
  assert.equal(arbuzLine(NOW, { mtimeMs: null, stopped: false }), '❌ Arbuz: arbuz.json не найден');
});
test('line order: header, sync rows, Arbuz, backup, monitor', () => {
  const lines = one(NOW, regular);
  assert.match(lines[0], /^Отчёт Shymkent Market · 13 декабря$/); assert.match(lines[3], /^✅ Arbuz/); assert.match(lines[4], /^✅ Бэкап/); assert.match(lines[5], /Монитор API/); assert.equal(lines.length, 6);
});
test('monitor rows and plurals', () => {
  const last = l => l.at(-1), fresh = NOW - 3 * 60000;
  assert.equal(last(one(NOW, [], okState(fresh))), '✅ Монитор API: OK, проверка в 15:27');
  const withQ = n => last(one(NOW, [], { ...okState(fresh), queue: q(n) }));
  assert.equal(withQ(1), '⚠️ Монитор API: 1 неотправленная тревога, проверка в 15:27');
  assert.equal(withQ(2), '⚠️ Монитор API: 2 неотправленные тревоги, проверка в 15:27');
  assert.equal(withQ(5), '⚠️ Монитор API: 5 неотправленных тревог, проверка в 15:27');
  assert.equal(withQ(10), '⚠️ Монитор API: 10 неотправленных тревог, проверка в 15:27');
  assert.equal(last(one(NOW, [], okState(NOW - 50 * 60000))), '⚠️ Монитор API: не запускался с 14:40');
  assert.equal(last(one(NOW, [], { version: 2, phase: 'INCIDENT', failures: 2, lastUTC: fresh, queue: [] })), '⚠️ Монитор API: INCIDENT, проверка в 15:27');
  assert.equal(last(one(NOW, [], null)), '❌ Монитор API: состояние не прочитано');
  assert.equal(last(one(NOW, [], { ...okState(null) })), '⚠️ Монитор API: ещё не запускался');
});
test('v1 latched monitor state is read', () => {
  const v1 = { version: 1, phase: 'INCIDENT', failures: 2, lastUTC: 1792869347441, pending: { id: 'a'.repeat(32), type: 'incident_opened', atUTC: 1792869347441, nextAttemptUTC: 1792869407441, attempts: 1, manualReconciliation: true } };
  const st = parseStateText(JSON.stringify(v1) + '\n');
  assert.match(one(NOW, [], st).at(-1), /^⚠️ Монитор API: не запускался с 00:15 \(25 октября\), 1 неотправленная тревога$/);
});
test('stale monitor with queued alerts: staleness first, date only on another local day', () => {
  const st = (lastUTC, n) => ({ version: 2, phase: 'INCIDENT', failures: 2, lastUTC, queue: q(n) });
  assert.equal(one(NOW, [], st(NOW - 50 * 60000, 2)).at(-1), '⚠️ Монитор API: не запускался с 14:40, 2 неотправленные тревоги');
  assert.equal(one(NOW, [], st(Date.UTC(2026, 11, 12, 9, 5), 5)).at(-1), '⚠️ Монитор API: не запускался с 14:05 (12 декабря), 5 неотправленных тревог');
});
test('manual rerun inside the slot hour wins', () => {
  const runs = [daily(D(13, 5)), daily(D(13, 10), { exitCode: 1, published: false, stores: { magnum: 1, gramad: 0, arbuz: 0 } }), daily(D(13, 10, 20, 0))];
  assert.equal(one(NOW, runs)[2], '✅ 15:00 — опубликовано, 3/3 сети');
});
test('pickRun: other kind or outside hour is ignored', () => {
  const slot = { kind: 'daily', slotUTC: D(13, 10, 0, 0) };
  assert.equal(pickRun(slot, [daily(D(13, 11, 0, 0))]), undefined);
  assert.equal(pickRun(slot, [daily(D(13, 9, 59, 59))]), undefined);
  assert.ok(pickRun(slot, [daily(D(13, 10, 59, 59))]));
});
test('parseRunFile validates shape', () => {
  assert.ok(parseRunFile(JSON.stringify(daily(D(13, 5)))));
  assert.equal(parseRunFile('{"version":1'), null);
  assert.equal(parseRunFile('[]'), null);
  assert.equal(parseRunFile(JSON.stringify({ ...daily(D(13, 5)), version: 2 })), null);
  assert.equal(parseRunFile(JSON.stringify({ ...daily(D(13, 5)), startedAt: 'nope' })), null);
  assert.equal(parseRunFile(JSON.stringify({ ...daily(D(13, 5)), status: 'weird' })), null);
});
test('sendReport retries three times 30 s apart then fails', async () => {
  const sleeps = []; let n = 0;
  assert.equal(await sendReport('x', { send: async () => { n++; return false; }, sleep: async ms => { sleeps.push(ms); } }), false);
  assert.equal(n, 3); assert.deepEqual(sleeps, [30000, 30000]);
  const s2 = []; let k = 0;
  assert.equal(await sendReport('x', { send: async () => ++k === 2, sleep: async ms => { s2.push(ms); } }), true);
  assert.deepEqual(s2, [30000]);
  assert.equal(await sendReport('x', { send: async () => { throw Error('boom'); }, sleep: async () => {} }), false);
});

const env = { BOT_TOKEN: '123456789:' + 'S'.repeat(35), ADMIN_ID: '123456789' };
const harness = (files, state, over = {}, stats = { '/data/sources/arbuz.json': Date.UTC(2026, 11, 13, 2, 0) }) => {
  const out = [], sent = [], statted = [];
  const deps = { now: () => NOW, log: l => out.push(l), sleep: async () => {},
    readdir: async () => { if (files === null) throw Object.assign(Error('x'), { code: 'ENOENT' }); return Object.keys(files); },
    readFile: async p => {
      const name = p.split('/').pop();
      if (name === 'state.json') { if (state === null) throw Error('ENOENT'); return state; }
      return files[name];
    },
    stat: async p => { statted.push(p); if (!(p in stats)) throw Object.assign(Error('ENOENT'), { code: 'ENOENT' }); return { mtimeMs: stats[p] }; },
    send: async t => { sent.push(t); return true; }, ...over };
  return { deps, out, sent, statted };
};
test('main offline does no I/O', async () => {
  const boom = async () => { throw Error('io'); };
  const h = harness({}, null, { readdir: boom, readFile: boom, send: boom, stat: boom });
  assert.equal(await main([], {}, h.deps), 0);
  assert.equal(await main(['--offline'], {}, h.deps), 0);
  assert.deepEqual(h.out, ['{"outcome":"OFFLINE"}', '{"outcome":"OFFLINE"}']);
});
test('main --run sends report, prints only fixed JSON, ignores foreign names and weekly files', async () => {
  const files = { 'daily-20261213T050003Z.json': JSON.stringify(daily(D(13, 5))), 'daily-20261213T100009Z.json': JSON.stringify(daily(D(13, 10))),
    'weekly-20261213T100009Z.json': JSON.stringify(weekly(D(13, 10), { exitCode: 9 })),
    '.tmp-daily-x.json': '{"version":1', 'notes.txt': 'secret', 'daily-bad.json': JSON.stringify(daily(D(13, 10), { exitCode: 9 })) };
  const h = harness(files, JSON.stringify(okState(Date.UTC(2026, 11, 13, 10, 27))) + '\n');
  assert.equal(await main(['--run'], env, h.deps), 0);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].split('\n')[2], '✅ 15:00 — опубликовано, 3/3 сети');
  assert.equal(h.sent[0].split('\n')[3], '✅ Arbuz: файл обновлён в 07:00');
  assert.deepEqual(h.out, ['{"outcome":"SENT","reason":null,"lines":6}']);
  assert.deepEqual(h.statted.sort(), ['/data/arbuz/access-stop', '/data/sources/arbuz.json']);
});
test('access-stop mark wins over a fresh Arbuz file', async () => {
  const h = harness({}, null, {}, { '/data/sources/arbuz.json': NOW - HOUR, '/data/arbuz/access-stop': NOW - HOUR });
  assert.equal(await main(['--run'], env, h.deps), 0);
  assert.equal(h.sent[0].split('\n')[3], '❌ Arbuz: скрап остановлен (access-stop), нужен Owner');
});
test('stat failing for both paths still builds the report with a failed Arbuz line', async () => {
  const h = harness({}, null, {}, {});
  assert.equal(await main(['--run'], env, h.deps), 0);
  assert.equal(h.sent[0].split('\n')[3], '❌ Arbuz: arbuz.json не найден');
});
test('missing runs dir and invalid file still produce a report', async () => {
  for (const files of [null, { 'daily-20261213T100009Z.json': '{"version":1' }]) {
    const h = harness(files, null);
    assert.equal(await main(['--run'], env, h.deps), 0);
    const lines = h.sent[0].split('\n');
    assert.equal(lines[1], '❌ 10:00 — прогон не найден');
    assert.equal(lines[2], '❌ 15:00 — прогон не найден');
    assert.equal(lines[4], '❌ Бэкап: status.json не найден');
    assert.equal(lines[5], '❌ Монитор API: состояние не прочитано');
  }
});
test('main maps failures and missing config; never prints secrets', async () => {
  let h = harness({}, null, { send: async () => false });
  assert.equal(await main(['--run'], env, h.deps), 1);
  assert.deepEqual(h.out, ['{"outcome":"FAILED","reason":"delivery_failed","lines":6}']);
  h = harness({}, null);
  assert.equal(await main(['--run'], {}, h.deps), 2);
  assert.deepEqual(h.out, ['{"outcome":"BLOCKED","reason":"delivery_not_configured"}']);
  assert.equal(h.sent.length, 0);
  h = harness({}, null);
  assert.equal(await main(['--bogus'], env, h.deps), 2);
  assert.ok(!h.out.join('').includes(env.BOT_TOKEN));
});

const MORNING = Date.UTC(2026, 11, 14, 5, 30);
const line = status => backupLine(MORNING, status);
test('backup line: fresh success is complete, accumulating or has lost copies', () => {
  assert.equal(line(null), '❌ Бэкап: status.json не найден');
  assert.equal(line(ok()), '✅ Бэкап: B2 в 08:30, копий 14/8/12');
  assert.equal(line(ok({ counts: { daily: 15, weekly: 9, monthly: 12 } })), '✅ Бэкап: B2 в 08:30, копий 15/9/12');
  assert.equal(line(ok({ counts: { daily: 3, weekly: 1, monthly: 1 } })), '⚠️ Бэкап: B2 в 08:30, копий 3/1/1 (идёт накопление)');
  assert.equal(line(ok({ missing: 2 })), '❌ Бэкап: в B2 пропало копий: 2 (B2 в 08:30, копий 14/8/12)');
  assert.equal(line(ok({ missing: 1, counts: { daily: 3, weekly: 1, monthly: 1 } })).slice(0, 1), '❌');
});
test('backup line: a newer failure, a stale or an impossible success is never ✅', () => {
  const failed = { lastFailureAt: '2026-12-14T03:31:00Z', lastFailure: 'upload' };
  assert.equal(line(ok(failed, 13)), '❌ Бэкап: последний успешный 13 декабря в 08:30 (сбой: upload)');
  assert.equal(line(ok({ lastSuccessAt: '2026-12-13T03:00:00Z' })), '❌ Бэкап: последний успешный 13 декабря в 08:00');
  assert.equal(backupLine(Date.parse('2026-12-15T05:30:00Z'), ok()).slice(0, 1), '✅', '26 h exactly is still fresh');
  assert.equal(backupLine(Date.parse('2026-12-15T05:30:01Z'), ok()).slice(0, 1), '❌');
  assert.equal(line(ok({ ...failed, lastSuccessAt: null, lastFailure: 'dump' })), '❌ Бэкап: успешных бэкапов ещё не было (сбой: dump)');
  assert.equal(line(ok({ lastSuccessAt: null })), '❌ Бэкап: успешных бэкапов ещё не было');
  assert.equal(line(ok({}, 15)).slice(0, 1), '❌', 'a success from the future');
  // A failure older than the last success is history.
  assert.equal(line(ok({ lastFailureAt: '2026-12-13T03:31:00Z', lastFailure: 'list' })).slice(0, 1), '✅');
});
test('parseBackupStatus accepts only a well-formed v1 status', () => {
  assert.deepEqual(parseBackupStatus(JSON.stringify(ok())), ok());
  const broken = ['', '{', 'null', '[]', JSON.stringify(ok({ version: 2 })), JSON.stringify(ok({ lastSuccessAt: 'yesterday' })),
    JSON.stringify(ok({ lastSuccessAt: undefined })), JSON.stringify(ok({ lastFailureAt: 5 })), JSON.stringify(ok({ lastFailure: '<b>x</b>' })),
    JSON.stringify(ok({ counts: { daily: 1, weekly: 1 } })), JSON.stringify(ok({ counts: { daily: -1, weekly: 1, monthly: 1 } })),
    JSON.stringify(ok({ counts: null })), JSON.stringify(ok({ missing: '0' })), JSON.stringify(ok({ missing: undefined }))];
  for (const text of broken) assert.equal(parseBackupStatus(text), null, text);
});
test('main reads /backup/status.json; an unreadable or damaged file still sends a ❌ line', async () => {
  const state = JSON.stringify(okState(Date.UTC(2026, 11, 13, 10, 27)));
  const sentLine = async content => {
    const h = harness(content === undefined ? {} : { 'status.json': content }, state);
    const paths = [], readFile = h.deps.readFile;
    h.deps.readFile = async p => { paths.push(p); if (p.endsWith('status.json') && content === undefined) throw Error('ENOENT'); return readFile(p); };
    assert.equal(await main(['--run'], env, h.deps), 0);
    assert.ok(paths.includes('/backup/status.json'));
    return h.sent[0].split('\n')[4];
  };
  assert.equal(await sentLine(JSON.stringify(ok({}, 13))), '✅ Бэкап: B2 в 08:30, копий 14/8/12');
  assert.equal(await sentLine(undefined), '❌ Бэкап: status.json не найден');
  assert.equal(await sentLine('{"version":1'), '❌ Бэкап: status.json не найден');
});
