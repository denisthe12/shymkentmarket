// End-to-end check of the sync image against a disposable PostgreSQL: bootstrap -> synthetic sources ->
// `pnpm sync` -> ingest dry run -> ingest -apply. Scrapers are not run (no network). Disposable only:
// the database container, network, volume and image are created here with random names and removed by exact name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeSecrets, repoRoot, runScript, skipReason, withDisposablePg } from '../../postgres/vps/testlib.mjs';

const docker = (args, options = {}) => spawnSync('docker', args, { encoding: 'utf8', ...options });
const STORES = ['MAGNUM', 'GRAMAD', 'FMART', 'ARBUZ'];
const dictionary = JSON.parse(readFileSync(join(repoRoot, 'data/mapping/dictionary.json'), 'utf8'));

// Source files whose products come from the dictionary, so every one of them maps to an approved card.
function sourceFile(store, count) {
  const ids = Object.keys(dictionary.products).filter((k) => k.startsWith(`${store}:`)).sort().slice(0, count)
    .map((k) => k.slice(store.length + 1));
  const products = ids.map((id, i) => {
    const card = dictionary.canonicals[dictionary.products[`${store}:${id}`]];
    return { sourceProductId: id, name: card.name, price: 1000 + i, oldPrice: null, imageUrl: null, sourceUrl: null,
      brand: card.brand ?? null, sourceCategoryPath: ['Synthetic'], rawPayload: {} };
  });
  return JSON.stringify({ storeCode: store, city: 'Shymkent', capturedAt: new Date().toISOString(), errorCount: 0, sourceStats: {}, products });
}

test('sync image publishes synthetic sources to a disposable database and refuses unsafe runs', { skip: skipReason }, async () => {
  const suffix = randomBytes(6).toString('hex');
  const image = `shymkent-sync-e2e-${suffix}`;
  const network = `${image}-net`;
  const volume = `${image}-data`;
  const secrets = makeSecrets();
  try {
    const build = docker(['build', '-q', '-f', 'ops/sync/shymkent/Dockerfile', '-t', image, '.'], { cwd: repoRoot });
    assert.equal(build.status, 0, `image build failed: ${build.stderr}`);
    assert.equal(docker(['network', 'create', network]).status, 0);
    assert.equal(docker(['volume', 'create', volume]).status, 0);
    await withDisposablePg(async ({ name, psql }) => {
      const boot = runScript('bootstrap.sh', { PG_CONTAINER: name, SECRETS_DIR: secrets.dir });
      assert.equal(boot.status, 0, boot.stderr + boot.stdout);
      assert.equal(docker(['network', 'connect', network, name]).status, 0);
      const password = readFileSync(join(secrets.dir, 'ingest_password'), 'utf8').trim();
      const dsn = `postgres://shymkent_ingest:${password}@${name}:5432/shymkent`;
      const put = (file, text) => {
        const r = docker(['run', '--rm', '-i', '--user', '10002:10002', '-v', `${volume}:/data`, '--entrypoint', 'sh', image,
          '-c', `mkdir -p /data/sources && cat > /data/sources/${file}`], { input: text });
        assert.equal(r.status, 0, r.stderr);
      };
      const write = (counts) => { for (const s of STORES) put(`${s.toLowerCase()}.json`, sourceFile(s, counts)); };
      // The production container shape: read-only root, no capabilities, unprivileged, only the DB network.
      const sync = (env = {}, steps = 'pnpm sync && ingest -bundle "$SYNC_OUT_DIR/bundle.json" && ingest -bundle "$SYNC_OUT_DIR/bundle.json" -apply') => {
        const vars = { APP_ENV: 'production', INGEST_PRODUCTION_APPLY_CONFIRM: '1', INGEST_MAX_STORE_DROP_PERCENT: '10',
          SYNC_STORES: STORES.join(','), REVALIDATE_DISABLED: '1', INGEST_DATABASE_URL: dsn, ...env };
        const args = ['run', '--rm', '--network', network, '--read-only', '--tmpfs', '/tmp', '--user', '10002:10002',
          '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '-v', `${volume}:/data`];
        for (const k of Object.keys(vars)) if (vars[k] !== null) args.push('-e', k);
        args.push('--entrypoint', 'sh', image, '-c', `cd /app/pipeline && ${steps}`);
        const env2 = { ...process.env, ...Object.fromEntries(Object.entries(vars).filter(([, v]) => v !== null)) };
        return docker(args, { env: env2 });
      };
      const count = (table, where = 'true') => Number(psql(`SELECT count(*) FROM ${table} WHERE ${where}`).stdout.trim());

      write(40);
      // (c) production apply without REVALIDATE_DISABLED=1 is refused and publishes nothing
      const noOptOut = sync({ REVALIDATE_DISABLED: null });
      assert.notEqual(noOptOut.status, 0, 'apply without opt-out must fail');
      assert.match(noOptOut.stderr + noOptOut.stdout, /"mode":"apply","phase":"configuration","outcome_class":"failure"/);
      assert.equal(count('snapshots', "status = 'published'"), 0);

      // (a) the full run publishes exactly one snapshot with one source run per registered store
      const full = sync();
      assert.equal(full.status, 0, full.stderr + full.stdout);
      assert.equal(count('snapshots', "status = 'published'"), 1);
      assert.equal(count('source_runs'), 4);
      assert.ok(count('offers') > 0, 'offers published');
      assert.equal(count('store_locations'), 47);
      const offers = count('offers');

      // (b) a store shrinking past the threshold is refused by the dry run (the apply step is never reached): non-zero exit, no new published snapshot, offers unchanged
      write(30);
      const dropped = sync();
      assert.notEqual(dropped.status, 0, 'drop guard must fail the run');
      assert.match(dropped.stderr + dropped.stdout, /"mode":"dry_run","phase":"validation","outcome_class":"failure"/);
      assert.equal(count('snapshots', "status = 'published'"), 1);
      assert.equal(count('offers'), offers);

      // (d) a bundle that omits a registered store (ARBUZ) is refused, not published partially
      write(40);
      const partial = sync({ SYNC_STORES: 'MAGNUM,GRAMAD,FMART' });
      assert.notEqual(partial.status, 0, 'a bundle without a registered store must fail');
      assert.equal(count('snapshots', "status = 'published'"), 1);
    });
  } finally {
    secrets.cleanup();
    docker(['volume', 'rm', '-f', volume], { stdio: 'ignore' });
    docker(['network', 'rm', network], { stdio: 'ignore' });
    docker(['rmi', '-f', image], { stdio: 'ignore' });
  }
});
