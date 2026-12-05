import {createRequire} from 'node:module';
import {readFileSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {privateMarkers, fixtureMarkers} from './analytics-privacy-probe.mjs';
import {request} from 'node:https';
import assert from 'node:assert/strict';
const localPort=Number(process.argv[2]);
assert(localPort>1024 && localPort<=65535);
const [, , , assetDir, mode, diagnostic] = process.argv;
assert(['ga','ym','both','off'].includes(mode),'Expected ga, ym, both or off');
assert(diagnostic===undefined || diagnostic==='--diagnostic');
assert.equal(statSync(assetDir).mode & 0o077,0,'Private asset directory required');
const load=name=>readFileSync(join(assetDir,name));
const cfg=Object.fromEntries(load('counters').toString().trim().split('\n').map(v=>v.split('=')));
const {chromium}=createRequire(import.meta.url)('@playwright/test');
const browser=await chromium.launch({args:['--proxy-server=http://127.0.0.1:1','--host-resolver-rules=MAP * ~NOTFOUND','--disable-background-networking','--disable-quic']});
const page=await browser.newPage({serviceWorkers:'block'});
const sent=[], csp=[], initiators=[], errors=[], loaders=[], privacy=[];
const [queryMarker,hashMarker,referrerMarker]=fixtureMarkers;
const canonical='https://shymkent.market';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function kindPath(path){
  return path.replace(/\b[0-9]{5,}\b/g,'[numeric-id]').replace(/G-[A-Z0-9]{6,20}/g,'[GA4]').replace(/\/products\/[\w-]+/g,'/products/[synthetic]');
}
function urlSafe(input){
  try {
    const u = new URL(input);
    return {
      origin: u.origin,
      path: u.origin === 'https://example.invalid' ? '[fixture referrer path]' : kindPath(u.pathname),
      query: Boolean(u.search),
      hash: Boolean(u.hash),
      private: privateMarkers(u.href).length > 0,
    };
  }
  catch{return {valid:false};}
}
await page.addInitScript(()=>{
 window.trace={manual:[],history:[],csp:[]};
 for(const method of ['pushState','replaceState']){
  const original=history[method];
  history[method]=function(...args){
   const result=original.apply(this,args);
   window.trace.history.push([method,location.pathname,performance.now()]);
   return result;
  };
 }
 addEventListener('popstate',()=>window.trace.history.push(['popstate',location.pathname,performance.now()]));
 addEventListener('securitypolicyviolation',e=>{
  window.trace.csp.push([e.effectiveDirective,e.blockedURI,e.sourceFile]);
 });
});
page.on('pageerror',e=>errors.push(e.name));
const cdp=await page.context().newCDPSession(page);
await cdp.send('Network.enable');
cdp.on('Network.requestWillBeSent',event=>{
 const u=new URL(event.request.url);
 if(!['https://yandex.ru','https://mc.yandex.ru'].includes(u.origin))return;
 const stack=event.initiator.stack?.callFrames??[];
 initiators.push({path:kindPath(u.pathname),origin:u.origin,resource:event.type,
   initiator:stack.map(frame=>urlSafe(frame.url)).filter(x=>x.origin).slice(0,3)});
});
function local(u,req){
 return new Promise((resolve,reject)=>{
  // The only destination the harness can fetch after browser launch.
  const r=request({host:'127.0.0.1',port:localPort,path:u.pathname+u.search,method:req.method(),
    headers:{...req.headers(),host:'shymkent.market','accept-encoding':'identity'},rejectUnauthorized:false,timeout:12000},res=>{
      const body=[];
      res.on('data',buf=>body.push(buf));
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(body)}));
      res.on('error',reject);
    });
  r.on('error',reject);
  r.on('timeout',()=>r.destroy(new Error('fixture request timeout')));
  r.end(req.postDataBuffer()??undefined);
 });
}
const ga=cfg.NEXT_PUBLIC_GA_ID;
const ym=cfg.NEXT_PUBLIC_YANDEX_METRIKA_ID;
assert.equal(/^G-[A-Z0-9]{6,20}$/.test(ga),mode==='ga'||mode==='both');
assert.equal(/^[1-9][0-9]{0,11}$/.test(ym),mode==='ym'||mode==='both');
const pending=new Set();
async function routeRequest(route){
 const req=route.request();
 const u=new URL(req.url());
 if(u.origin===canonical)return route.fulfill(await local(u,req));
 for(const [field, value] of [['url',req.url()],['headers',JSON.stringify(await req.allHeaders())],['payload',req.postData()]]){
  const markers=privateMarkers(value);
  if(markers.length) privacy.push({origin:u.origin,path:kindPath(u.pathname),field,markers});
 }
 if(req.resourceType()==='script'&&((u.origin==='https://www.googletagmanager.com'&&u.pathname==='/gtag/js'&&ga&&u.searchParams.get('id')===ga)
    || (ym&&u.origin==='https://mc.yandex.ru'&&u.pathname==='/metrika/tag.js'))){
  const provider=u.hostname==='mc.yandex.ru'?'ym':'ga';
  loaders.push(provider);
  return route.fulfill({status:200,contentType:'application/javascript',body:load(provider+'.js')});
 }
 if(u.hostname.endsWith('.google-analytics.com')&&/\/collect$/.test(u.pathname)){
  const query=u.searchParams;
  const bodies=(req.postData()??'').split('\n').filter(Boolean);
  for(const body of bodies.length?bodies:['']){
   const data=new URLSearchParams(body);
   const get=k=>data.get(k)??query.get(k);
   sent.push({provider:'ga',path:kindPath(u.pathname),name:get('en'),expectedDestination:get('tid')===ga,
      location:urlSafe(get('dl')),historySourcePresent:get('ep.history_source')!==null,manualEventMarker:get('_ee')!==null,
      referrer:urlSafe(get('dr')),hasPrivateSearch:get('ep.search_term')!==null});
  }
  return route.fulfill({status:204,headers:{'access-control-allow-origin':'*'}});
 }
 if(u.hostname==='mc.yandex.ru'&&['/watch/'+ym,'/watch/'+ym+'/1'].includes(u.pathname)){
  const b=new URLSearchParams(req.postData()??'');
  const get=k=>u.searchParams.get(k)??b.get(k);
  sent.push({provider:'ym',path:'/watch/[counter]',view:!!get('page-url')&&!get('page-url')?.startsWith('goal:')&&get('nohit')!=='1',nohit:get('nohit')==='1',watchEndpoint:u.pathname.endsWith('/1')?'variant':'base',
    goal:get('page-url')?.startsWith('goal:')??false,location:urlSafe(get('page-url')),referrer:urlSafe(get('page-ref'))});
  return route.fulfill({status:200,contentType:'application/json',body:'{}'});
 }
 sent.push({provider:'denied',origin:u.origin,path:kindPath(u.pathname),resource:req.resourceType()});
 return route.abort('blockedbyclient');
}
await page.route('**/*',async route=>{
 const job=routeRequest(route);
 pending.add(job);
 try{await job;}catch(error){if(route.request().headers().rsc!=='1')throw error;}finally{pending.delete(job);}
});
const trace=[];
async function step(label){
 await sleep(850);
 const summary=await page.evaluate(()=>{
  const ga=(window.dataLayer??[]).map(a=>Array.from(a));
  return {history:window.trace.history.map(([method,path])=>[method,path]),
    csp:window.trace.csp,commands:ga.filter(a=>a[0]==='config'||a[0]==='event'&&a[1]==='page_view').map(a=>({
      kind:a[0],destination:a[0]==='config'?a[1]:a[2]?.send_to,path:a[2]?.page_path,location:a[2]?.page_location,
      configFlag:a[2]?.send_page_view
    }))};
 });
 for(const [directive,blocked,source] of summary.csp)
   csp.push({directive,blocked:urlSafe(blocked),source:urlSafe(source)});
 trace.push({label,history:summary.history.map(([method,path])=>[method,kindPath(path)]),
  commands:summary.commands.map(a=>({kind:a.kind,expectedDestination:a.destination===ga,path:kindPath(a.path??''),
    automaticOnConfig:a.configFlag,location:urlSafe(a.location)})),
  gaViews:sent.filter(x=>x.provider==='ga'&&x.name==='page_view').length,ymHits:sent.filter(x=>x.provider==='ym'&&x.view).length});
}
try {
 const response=await page.goto(canonical+'/ru/catalog?q='+queryMarker+'#'+hashMarker,{waitUntil:'domcontentloaded',referer:'https://example.invalid/'+referrerMarker});
 assert.equal(response.status(),200);
 const policy=response.headers()['content-security-policy']??'';
 assert.equal(policy.includes('https://www.googletagmanager.com'),Boolean(ga));
 assert.equal(policy.includes('https://www.google-analytics.com'),Boolean(ga));
 assert.equal(policy.includes('https://mc.yandex.ru'),Boolean(ym));
 assert(policy.includes("frame-ancestors 'none'"));
 await page.getByTestId('product-card').first().waitFor();
 await page.evaluate(()=>window.dispatchEvent(new Event('pointerdown')));
 await sleep(2700);
 await step('initial');
 await page.locator('a[href^="/kk/catalog"]:visible').first().click();
 await page.waitForURL(u=>u.pathname==='/kk/catalog');
 await step('change-language');
 const card=page.getByTestId('product-card').first().getByRole('link').first();
 await card.click();
 await page.waitForURL(u=>u.pathname.startsWith('/kk/products/'));
 await page.getByTestId('offer-list').waitFor();
 await step('product');
 await page.goBack();
 await step('back');
 await page.goForward();
 await step('forward');
 await page.evaluate(([query,hash])=>history.replaceState(null,'','?q='+query+'#'+hash),[queryMarker,hashMarker]);
 await step('query-only');
 // Exercise a vendor goal command with the collector still intercepted.
 if(ym){
  await page.evaluate(id=>window.ym(Number(id),'reachGoal','fixture_goal'),ym);
  await step('manual-fixture-goal');
 }
 // Explicitly verify current CSP rejects both optional endpoint families.
 await page.evaluate(()=>{
   const image=document.createElement('img');
   image.src='https://yandex.ru/an/mapuid/googledctssp/';
   const frame=document.createElement('iframe');
   frame.src='https://mc.yandex.ru/metrika/zzlc.html';
   document.body.append(image,frame);
 });
 await step('synthetic-optional-requests');
 assert.equal(loaders.filter(x=>x==='ym').length,ym?1:0);
 assert.equal(loaders.filter(x=>x==='ga').length,ga?1:0);
 assert.deepEqual(errors,[]);
 assert(csp.some(x=>x.directive==='img-src'&&x.blocked.origin==='https://yandex.ru'));
 assert(csp.some(x=>x.directive==='frame-src'&&x.blocked.origin==='https://mc.yandex.ru'));
 const gaViews=sent.filter(x=>x.provider==='ga'&&x.expectedDestination&&x.name==='page_view');
 const ymViews=sent.filter(x=>x.provider==='ym'&&x.view);
 assert.equal(trace.at(-1).commands.filter(x=>x.kind==='config').length,ga?1:0);
 assert.equal(gaViews.length>=5,Boolean(ga));
 assert.equal(ymViews.length>=5,Boolean(ym));
 assert.equal(sent.some(x=>x.provider==='ga'&&!x.expectedDestination),false,'Unexpected GA destination');
 const privacyFailures=privacy.filter(x=>x.markers.length);
 const automaticSearch=sent.filter(x=>x.provider==='ga'&&(x.name==='view_search_results'||x.hasPrivateSearch)).length;
 const passed=privacyFailures.length===0&&!automaticSearch&&gaViews.length===(ga?5:0)&&ymViews.length===(ym?5:0);
 console.log(JSON.stringify({mode,gate:passed?'PASS':'FAIL',gaViews:gaViews.length,ymViews:ymViews.length,automaticSearch,privacy}));
 if(!passed&&!diagnostic)process.exitCode=1;
 console.log(JSON.stringify({transport:'browser egress denied, fixture served by node loopback, exact vendor JS fulfilled from verified HTTPS downloads',
  mode,loaders, errors,trace,csp:[...new Map(csp.map(x=>[JSON.stringify(x),x])).values()],
  initiators:[...new Map(initiators.map(x=>[JSON.stringify(x),x])).values()],sent},null,2));
} finally {
 await page.goto('about:blank');
 while(pending.size)await Promise.allSettled([...pending]);
 await browser.close();
}
