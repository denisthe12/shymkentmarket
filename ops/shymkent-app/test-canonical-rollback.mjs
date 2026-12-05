// Uses existing release images and a disposable PostgreSQL fixture.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { root, temporary, run, wait } from '../../scripts/ci/common.mjs';
import { postgres } from '../../scripts/ci/postgres.mjs';

const [tcpConfig, realipConfig] = process.argv.slice(2);
assert(tcpConfig && realipConfig, 'Supply the approved canonical TCP vhost and Cloudflare include');
const old = 'shymkent-market-api:86dcdb216f1dd6b81a1a52b39fd920629ce989fb';
const edge = 'shymkent-market-api:d15f5823b6685db73cd0c78ff491d293e601b86e-edge-v1';
const frontend = 'shymkent-market-frontend:756ab8aa3b8cf460d2ac7f54c16c64a734b4f656-domain-v1';
const nginxImage = 'nginx@sha256:8eb04fe3b385090e9aa02961f77398ad09b6bf33ab07f6669a5bb7acce22c0d3';
await postgres(async ({ name, docker, login, load }) => {
  const net = name + '-rollback', api = net + '-api', next = net + '-next', nginx = net + '-nginx';
  const dir = join(temporary, 'rollback');
  mkdirSync(dir, {mode: 0o755});
  const d = (...args) => docker(args.slice(0, 2).join(' '), args);
  const start = (container, image, ...args) => d('run','-d','--name',container,'--network',net,...args,image);
  let network = false, connected = false;
  try {
    login('shymkent_api','aktau_api_reader');
    load('shymkent');
    d('network','create',net);
    network = true;
    d('network','connect',net,name);
    connected = true;
    d('run','--rm','--network','none','-v',dir+':/fixture','alpine:3.24','sh','-ec',
      'install -d -o 0 -g 33 -m 0710 /fixture/socket; install -d -o 10001 -g 33 -m 2750 /fixture/socket/api');
    run('local canonical TLS fixture','openssl',['req','-x509','-nodes','-newkey','rsa:2048','-days','1',
      '-subj','/CN=shymkent.market','-addext','subjectAltName=DNS:shymkent.market,DNS:www.shymkent.market',
      '-out',join(dir,'cert.pem'),'-keyout',join(dir,'key.pem')]);
    const acme = join(dir,'acme','.well-known','acme-challenge');
    mkdirSync(acme,{recursive:true});
    writeFileSync(join(acme,'fixture'),'rollback-acme-fixture');
    const source = join(root,'ops/shymkent-app/nginx');
    const unix = readFileSync(join(source,'api-unix.conf'),'utf8');
    const cloudflare = readFileSync(realipConfig,'utf8');
    writeFileSync(join(dir,'api-unix.conf'),unix);
    writeFileSync(join(dir,'cloudflare-realip.conf'),cloudflare);
    // The worker uses the production socket group. Only the master starts as root.
    writeFileSync(join(dir,'nginx.conf'),`user nginx socketworker;
pid /tmp/nginx.pid;
error_log stderr;
events {}
http { access_log off; include /fixture/current.conf; }`);
    const configure = (isEdge) => {
      const original = readFileSync(isEdge ? join(source,'shymkent-tls-acme.conf') : tcpConfig,'utf8');
      assert(!original.includes('adalbaspana'));
      const fixture = original
        .replaceAll(/listen (\[::\]:)?80;/g,(_, ipv6 = '') => 'listen '+ipv6+'8081;')
        .replaceAll(/listen (\[::\]:)?443 ssl;/g,(_, ipv6 = '') => 'listen '+ipv6+'8443 ssl;')
        .replaceAll('/etc/letsencrypt/live/shymkent.market/fullchain.pem','/fixture/cert.pem')
        .replaceAll('/etc/letsencrypt/live/shymkent.market/privkey.pem','/fixture/key.pem')
        .replaceAll('/etc/nginx/shymkent/','/fixture/')
        .replaceAll('/var/www/acme-shymkent-market','/fixture/acme')
        .replaceAll('127.0.0.1:18080','shymkent-api:8080')
        .replaceAll('127.0.0.1:13000','next:3000');
      writeFileSync(join(dir,'next.conf'),fixture);
      renameSync(join(dir,'next.conf'),join(dir,'current.conf'));
    };
    const startApi = async (isEdge) => {
      start(api,isEdge ? edge : old,'--network-alias','shymkent-api','--ip',apiAddress,'--read-only',
        '--cap-drop','ALL','-e','APP_ENV=production','-e','PRODUCTION_DB_PROFILE=shymkent','-e','VOICE_ENABLED=false',
        '-e','CORS_ALLOWED_ORIGINS=https://shymkent.market','-e','RATE_LIMIT_RPS=20','-e','RATE_LIMIT_BURST=40',
        '-e','DATABASE_URL=postgres://shymkent_api:ci-local-only@'+name+'/shymkent?sslmode=disable',
        ...(isEdge ? ['-v',dir+'/socket/api:/run/shymkent-proxy','-e','ENABLE_PROXY_UNIX_SOCKET=true'] : []));
      await wait('Go healthy',()=>d('inspect','-f','{{.State.Health.Status}}',api)==='healthy');
    };
    const cidr = d('network','inspect','-f','{{(index .IPAM.Config 0).Subnet}}',net);
    const apiAddress = cidr.split('/')[0].split('.').slice(0,3).concat('100').join('.');
    assert(cidr.endsWith('/16') || cidr.endsWith('/24'));
    await startApi(true);
    start(next,frontend,'--network-alias','next','-e','API_BASE_URL=http://shymkent-api:8080');
    const frontendIdentity = d('inspect','-f','{{.Id}} {{.Config.Image}}',next);
    configure(true);
    d('run','-d','--name',nginx,'--network',net,'-p','127.0.0.1::8081','-p','127.0.0.1::8443',
      '-v',dir+':/fixture:ro','-v',dir+'/socket:/var/lib/shymkent-proxy:ro',
      '--entrypoint','sh',nginxImage,'-ec','addgroup -g 33 socketworker; exec nginx -c /fixture/nginx.conf -g "daemon off;"');
    const port = (p) => d('port',nginx,p+'/tcp').split(':').at(-1);
    const check = (scheme, host, path, extra = []) => {
      const p = port(scheme==='https'?8443:8081);
      return run('local '+path,'curl',['--noproxy','*','--silent','--show-error','--max-time','15',
        '--resolve',host+':'+p+':127.0.0.1','--cacert',join(dir,'cert.pem'),...extra,scheme+'://'+host+':'+p+path]);
    };
    const code = (path) => check('https','shymkent.market',path,['-o','/dev/null','-w','%{http_code}']);
    const validation = () => d('exec',nginx,'nginx','-t','-c','/fixture/nginx.conf');
    const smoke = async (phase) => {
      validation();
      await wait('canonical site ready',()=>{try{return code('/ru/catalog')==='200';}catch{return false;}});
      for (const path of ['/api/categories','/ru/catalog','/kk/catalog','/ru/products/p1','/kk/products/p1'])
        assert.equal(code(path),'200',path);
      for (const locale of ['ru','kk']) {
        const html = check('https','shymkent.market','/'+locale+'/products/p1');
        assert(html.includes('<html lang="'+locale+'"'), 'Unexpected SSR language');
      }
      assert(Array.isArray(JSON.parse(check('https','shymkent.market','/api/categories'))),
        'Expected real category API data');
      for (const path of ['/health','/health/ready','/internal','/internal/revalidate']) assert.equal(code(path),'404',path);
      for (const [scheme, host] of [['http','shymkent.market'],['http','www.shymkent.market'],['https','www.shymkent.market']]) {
        assert.match(check(scheme,host,'/kk/catalog?q=a%20b&x=1',['-o','/dev/null','-D','-']),
          /location: https:\/\/shymkent\.market\/kk\/catalog\?q=a%20b&x=1\r?$/im);
      }
      assert.equal(check('http','shymkent.market','/.well-known/acme-challenge/fixture'),'rollback-acme-fixture');
      assert.equal(d('inspect','-f','{{.Id}} {{.Config.Image}}',next),frontendIdentity);
      console.log(phase+': TLS, redirects, ACME, health, closed paths, API, bilingual SSR, frontend identity PASS');
    };
    const reload = () => {validation(); d('exec',nginx,'nginx','-s','reload','-c','/fixture/nginx.conf');};
    await smoke('edge before rollback');
    configure(false);
    reload();
    await smoke('edge API via TCP');
    d('rm','-f',api);
    await startApi(false);
    await smoke('canonical-only TCP rollback');
    d('rm','-f',api);
    await startApi(true);
    configure(true);
    reload();
    await smoke('edge restore');

    // Emergency rollback must still work when no current TCP readiness exists.
    d('stop',api);
    assert.equal(code('/api/categories'),'502','failed API must be observable');
    d('rm','-f',api);
    configure(false);
    await startApi(false);
    reload();
    await smoke('canonical-only emergency rollback after edge outage');
  } finally {
    for (const container of [nginx,next,api]) {
      if (d('ps','-aq','--filter','name=^/'+container+'$')) d('rm','-f',container);
    }
    if (connected) d('network','disconnect',net,name);
    if (network) d('network','rm',net);
    d('run','--rm','--network','none','-v',dir+':/fixture','alpine:3.24','rm','-rf','/fixture/socket');
  }
}, ['shymkent']);
