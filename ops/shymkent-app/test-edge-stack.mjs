// Disposable, exact-name Docker operations only. No production inputs.
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { root, temporary, run, wait } from '../../scripts/ci/common.mjs';
import { postgres } from '../../scripts/ci/postgres.mjs';

await postgres(async ({ name, docker, sql, login, load }) => {
  const network = name + '-edge';
  const api = name + '-api', next = name + '-next', nginx = name + '-nginx';
  const image = name + ':edge-api', frontend = name + ':next';
  const baseline = 'shymkent-market-api:86dcdb216f1dd6b81a1a52b39fd920629ce989fb';
  const d = (args, options) => docker(args.slice(0, 2).join(' '), args, options);
  const p = 19173, origin = 'http://127.0.0.1:' + p;
  const dir = join(temporary, 'edge');
  mkdirSync(dir);
  const socket = join(dir, 'socket');
  const nginxImage = 'nginx@sha256:8eb04fe3b385090e9aa02961f77398ad09b6bf33ab07f6669a5bb7acce22c0d3';
  let connected = false;
  const owned = new Set();
  const started = [];
  function start(tag, container, args) {
    d(['run', '-d', '--name', container, '--network', network, ...args, tag]);
    owned.add(container);
  }
  function remove(container) {
    d(['rm', '-f', container]);
    owned.delete(container);
  }
  try {
    login('shymkent_api', 'aktau_api_reader');
    load('shymkent');
    const count = sql('shymkent', `
      INSERT INTO canonical_products (id,name,brand,"categoryId",attributes)
        SELECT 'test-'||i,'Молоко синтетическое '||i,'A','milk','{"volumeMl":1000,"fatPercent":3.2}'
        FROM generate_series(1,4697) i;
      INSERT INTO offers (id,"canonicalProductId","rawProductId","storeId",price,"inStock","snapshotAt","snapshotId")
        SELECT 'scale-offer-'||i,'test-'||i,'r1','store-a',100+i,true,'2026-10-05','fixture-internal-v1'
        FROM generate_series(1,4697) i;
      ANALYZE;
      SELECT count(DISTINCT "canonicalProductId") FROM offers WHERE "inStock" AND price>0;
    `);
    if (count !== '4701') throw new Error('fixture size mismatch');
    console.log('Synthetic fixture: 4701 visible cards');
    const revision = d(['image', 'inspect', '--format', '{{index .Config.Labels "org.opencontainers.image.revision"}}', baseline]);
    if (revision !== '86dcdb216f1dd6b81a1a52b39fd920629ce989fb') throw new Error('baseline image identity mismatch');
    run('Unchanged baseline Go tree', 'git', ['diff','--exit-code',revision,'756ab8aa3b8cf460d2ac7f54c16c64a734b4f656','--','backend-go']);
    d(['network', 'create', network]);
    started.push(network);
    d(['network', 'connect', network, name]);
    connected = true;
    d(['build', '-t', image, join(root, 'backend-go')]);
    started.push(image);
    const context = join(dir, 'frontend');
    mkdirSync(context);
    // The standalone image is built from Git bytes and modes, without local files.
    run('archive frontend context', 'bash', ['-o','pipefail','-c',
      'git archive HEAD:frontend | tar --same-permissions -xf - -C "$1"', '_', context]);
    rmSync(join(context,'.env.example'), {force:true});
    d(['build', '-t', frontend, '--build-arg', 'NEXT_PUBLIC_API_MODE=http', '--build-arg',
      'NEXT_PUBLIC_SITE_URL='+origin, '--build-arg', 'NEXT_PUBLIC_API_BASE_URL='+origin, '--build-arg',
      'API_BASE_URL=http://shymkent-api:8080', context]);
    started.push(frontend);
    d(['run','--rm','--network','none','-v',dir+':/fixture','alpine:3.24','sh','-ec',
      'install -d -o 0 -g 33 -m 0710 /fixture/socket; install -d -o 10001 -g 33 -m 2750 /fixture/socket/api']);

    const measure = async (path, options = {}) => {
      const start = performance.now();
      const response = await fetch(origin + path, {signal: AbortSignal.timeout(45_000), ...options});
      const body = await response.text();
      return { path, status: response.status, ms: Math.round(performance.now() - start), body };
    };
    const metrics = [];
    for (const candidate of [false, true]) {
      const extra = candidate ? ['-v', socket+'/api:/run/shymkent-proxy', '-e', 'ENABLE_PROXY_UNIX_SOCKET=true'] : [];
      start(candidate ? image : baseline, api, ['--network-alias','shymkent-api','--read-only','--cap-drop','ALL',
        '-e','APP_ENV=production','-e','PRODUCTION_DB_PROFILE=shymkent','-e','VOICE_ENABLED=false',
        '-e','CORS_ALLOWED_ORIGINS=https://app.example.invalid',
        '-e','DATABASE_URL=postgres://shymkent_api:ci-local-only@'+name+'/shymkent?sslmode=disable',
        '-e','RATE_LIMIT_RPS=20','-e','RATE_LIMIT_BURST=40', ...extra]);
      start(frontend, next, ['--network-alias','next','-e','API_BASE_URL=http://shymkent-api:8080',
        '-e','NEXT_PUBLIC_API_MODE=http','-e','NEXT_PUBLIC_API_BASE_URL='+origin,'-e','NEXT_PUBLIC_SITE_URL='+origin]);
      const upstream = candidate ? readFileSync(join(root,'ops/shymkent-app/nginx/api-unix.conf'),'utf8')
        : 'proxy_pass http://shymkent-api:8080;';
      const conf = join(dir,'default.conf');
      writeFileSync(conf, `pid /tmp/nginx.pid;
        events {}
        http {
          access_log off;
          client_body_temp_path /tmp/client;
          proxy_temp_path /tmp/proxy;
          fastcgi_temp_path /tmp/fastcgi;
          uwsgi_temp_path /tmp/uwsgi;
          scgi_temp_path /tmp/scgi;
          server { listen 8081; location /api/ { ${upstream} }
            location / { proxy_pass http://next:3000; } }
        }`);
      start(nginxImage, nginx, ['-p','127.0.0.1:'+p+':8081','--user','33:33',
        '-v',socket+':/var/lib/shymkent-proxy:ro','-v',conf+':/etc/nginx/nginx.conf:ro']);
      await wait('Go healthy', () => d(['inspect','--format','{{.State.Health.Status}}',api])==='healthy');
      await wait('Next started', async () => {try {return (await measure('/robots.txt')).status===200;} catch {return false;}});
      const responses = [];
      // Hit the cold sitemap before warming catalog data.
      const flood = Promise.all(Array.from({length:84}, () => measure('/api/categories')));
      const sitemap = await measure('/sitemap.xml');
      const traffic = await flood;
      if (!traffic.some(x=>x.status===429)) throw new Error('public bucket did not saturate');
      responses.push(sitemap);
      responses.push(await measure('/sitemap.xml'));

      if (sitemap.status===200) {
        const xml = join(dir,'sitemap.xml');
        writeFileSync(xml, sitemap.body);
        run('XML parser and exact product count', 'python3', ['-c',
          'import sys,xml.etree.ElementTree as E; root=E.parse(sys.argv[1]); urls=[x.text for x in root.iter("{http://www.sitemaps.org/schemas/sitemap/0.9}loc") if "/products/" in x.text]; assert len(urls)==len(set(urls))==9402',xml]);
      }
      for (const lang of ['ru','kk']) {
        for (const path of ['catalog','search?q=Молоко','dashboard','products/p1','szpt/milk']) {
          responses.push(await measure('/'+lang+'/'+encodeURI(path)));
        }
      }
      for (const path of ['/api/dashboard','/api/products/p1','/api/szpt']) responses.push(await measure(path));
      const summarize = ({path,status,ms}) => ({path,status,ms});
      const statuses = Object.fromEntries([...new Set(traffic.map(x=>x.status))].map(status=>[status,traffic.filter(x=>x.status===status).length]));
      if (responses.find(x=>x.path==='/api/dashboard').status===200 &&
          JSON.parse(responses.find(x=>x.path==='/api/dashboard').body).summary.canonicalProducts !== 4701) {
        throw new Error('dashboard lost catalog data');
      }
      metrics.push({mode:candidate?'unix':'tcp', requests:responses.map(summarize), burstStatuses:statuses});
      console.log(JSON.stringify(metrics.at(-1)));
      if (responses.some(x=>x.status!==200) || traffic.some(x=>![200,429].includes(x.status))) {
        console.error('Catalog stack failed; sanitized HTTP outcomes above');
      }
      if (candidate && responses.every(x=>x.status===200)) {
        const { chromium } = createRequire(join(root,'frontend/package.json'))('@playwright/test');
        const browser = await chromium.launch();
        try {
          const page = await browser.newPage();
          await page.route('**/*', route => {
            if (new URL(route.request().url()).origin === origin) return route.continue();
            return route.abort();
          });
          for (const lang of ['ru','kk']) {
            for (const [path, testId] of [['catalog','product-card'],['search?q=Молоко','product-card'],
              ['dashboard','summary-card'],['products/p1','offer-list'],['szpt/milk','unit-price']]) {
              const response = await page.goto(origin+'/'+lang+'/'+encodeURI(path), {waitUntil:'domcontentloaded'});
              if (response.status()!==200 || await page.locator('html').getAttribute('lang')!==lang) {
                throw new Error('unexpected browser status or language');
              }
              await page.getByTestId(testId).first().waitFor({timeout:10_000});
              console.log(`Browser ${lang}/${path}: PASS`);
            }
          }
        } finally { await browser.close(); }
      }
      for (const container of [nginx,next,api]) remove(container);
    }
    if (metrics.some(m=>m.requests.some(x=>x.status!==200) ||
      Object.keys(m.burstStatuses).some(x=>!['200','429'].includes(x)))) throw new Error('stack acceptance failed');
  } finally {
    for (const container of owned) remove(container);
    if (connected) d(['network','disconnect',network,name]);
    for (const thing of started.reverse()) {
      if (thing===network) d(['network','rm',thing]);
      else d(['image','rm',thing]);
    }
    d(['run','--rm','--network','none','-v',dir+':/fixture','alpine:3.24','rm','-rf','/fixture/socket']);
  }
}, ['shymkent']);
