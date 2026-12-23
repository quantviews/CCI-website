// Run from the repository root with Playwright installed.
const { chromium, request } = require('playwright');
const fs = require('node:fs');
const {setTimeout: wait} = require('node:timers/promises');
const base = 'https://pbc-index.ru/';
const release = process.env.CHECK_RELEASE === 'true';
const files = fs.readdirSync('docs', {recursive:true})
  .filter(f => f.endsWith('.html') && !/site_libs|copy/.test(f))
  .map(f => f.replaceAll('\\','/'));
const pages = new Map(), links = new Map(), issues = [], warnings = [];
const queue = new Set([base, ...files.map(f=>new URL(f,base).href)]);
const local = u => u.startsWith(base);
const normalize = s => s.replace(/\r\n/g,'\n').trim();
const message = e => e.message.split('\n')[0].slice(0,250);
async function pool(items,n,fn) {
  const iterator = items.values();
  await Promise.all(Array.from({length:n},async()=>{
    for (const item of iterator) await fn(item);
  }));
}
async function published(api) {
  let pending = files;
  for (const delay of [0,30000,60000,90000,120000]) {
    await wait(delay);
    const missing = [];
    await pool(pending,4,async f=>{
      try {
        const res = await api.get(new URL(f,base).href,{headers:{'Cache-Control':'no-cache'}});
        const ok = res.ok() && normalize(await res.text()) === normalize(fs.readFileSync('docs/'+f,'utf8'));
        await res.dispose();
        if(ok) return;
      } catch {}
      missing.push(f);
    });
    if(!missing.length) return;
    console.log('Waiting for publication:',missing.length,missing.slice(0,3));
    pending = missing;
  }
  for(const f of pending) issues.push('HTML отличается от коммита: '+f);
}
async function visit(ctx,url) {
  const p = await ctx.newPage(), errors = new Set();
  p.on('pageerror',e=>errors.add(message(e)));
  p.on('response',r=>{if(local(r.url()) && r.status()>=400) errors.add(r.status()+' '+r.url())});
  p.on('requestfailed',r=>{if(local(r.url())) errors.add(r.failure().errorText+' '+r.url())});
  try {
    const res = await p.goto(url,{waitUntil:'domcontentloaded',timeout:25000});
    if(!res?.ok()) throw Error('HTTP '+res?.status());
    await p.evaluate(()=>document.querySelectorAll('img[loading=lazy]').forEach(i=>i.loading='eager'));
    await p.waitForLoadState('load',{timeout:15000});
    await p.waitForTimeout(600);
    const data = await p.evaluate(()=>({
      ids:[...document.querySelectorAll('[id],a[name]')].map(e=>e.id||e.name),
      charts:document.querySelectorAll('.highcharts-root').length,
      brokenChart:[...document.querySelectorAll('.highchart.html-widget')].some(e=>!e.querySelector('.highcharts-root')),
      empty:!document.body.innerText.trim(),
      urls:[...document.querySelectorAll('a[href],embed[src],iframe[src],img[src],object[data]')]
        .map(a=>a.href?.baseVal||a.href||a.src||a.data).filter(u=>typeof u==='string' && /^https?:/.test(u))
    }));
    if(data.empty) errors.add('Пустая страница');
    if(data.brokenChart) errors.add('График не отобразился');
    return {...data,errors:[...errors],final:p.url()};
  } catch(e) {return {errors:[message(e)],urls:[],ids:[]}}
  finally {await p.close()}
}
async function probe(api,url) {
  try {
    let r = await api.head(url);
    if(!r.ok() || !local(url)) {
      await r.dispose();
      r = await api.get(url,{headers:{Range:'bytes=0-2047'}});
    }
    const status = r.status(), type = r.headers()['content-type']||'';
    await r.dispose();
    if(status>=400) return 'HTTP '+status;
    if(/\.pdf($|\?)/i.test(url)&&type.includes('text/html')) return 'Вместо PDF получен HTML';
  } catch(e) {return message(e)}
}
async function main() {
  const api = await request.newContext({timeout:15000});
  const browser = await chromium.launch(process.platform==='win32'?{channel:'msedge'}:{});
  try {
    if(release) await published(api);
    const ctx = await browser.newContext({serviceWorkers:'block'});
    // Third-party embeds are checked as URLs, not executed.
    await ctx.route('**/*',r=>local(r.request().url())?r.continue():r.abort());
    try {
      const search = await (await api.get(base+'search.json')).json();
      if(!search.length) throw Error('Пустой индекс');
      for(const row of search) {
        const u=new URL(row.href,base);
        if(local(u.href)) queue.add(base+u.pathname.slice(1));
      }
    } catch(e) {issues.push('search.json: '+message(e))}
    await pool(queue,4,async url=>{
      let d = await visit(ctx,url);
      if(d.errors.length) d = await visit(ctx,url);
      pages.set(url,d);
      for(const err of d.errors) issues.push(url+' — '+err);
      for(const href of d.urls) {
        const target = href.split('#')[0];
        if(local(target)&&target.endsWith('.html')) queue.add(target);
        if(!links.has(href)) links.set(href,new Set());
        links.get(href).add(url);
      }
    });
    const check = new Map();
    for(const [href,from] of links) {
      const target = href.split('#')[0], hash = new URL(href).hash;
      if(pages.has(target)) {
        if(hash && !pages.get(target).ids.includes(decodeURIComponent(hash.slice(1))))
          issues.push('Нет якоря '+href+' ← '+[...from].join(', '));
      } else {
        if(!check.has(target)) check.set(target,new Set());
        for(const src of from) check.get(target).add(src);
      }
    }
    await pool(check,5,async ([url,from])=>{
      let problem = await probe(api,url);
      if(problem) {await wait(1500); problem = await probe(api,url)}
      if(!problem) return;
      const list = local(url)||/^HTTP (404|410)$/.test(problem)?issues:warnings;
      list.push(problem+' '+url+' ← '+[...from].join(', '));
    });
  } finally {await browser.close(); await api.dispose()}
}
main().catch(e=>issues.push(message(e))).finally(()=>{
  const report = {commit:process.env.GITHUB_SHA,release,pages:pages.size,links:links.size,issues,warnings};
  fs.writeFileSync(process.env.AUDIT_REPORT || 'site-check.json',JSON.stringify(report,null,2));
  const summary = ['## pbc-index.ru', 'Страниц: '+pages.size+', ссылок: '+links.size+
    ', ошибок: '+issues.length+', предупреждений: '+warnings.length,
    ...issues.map(s=>'Ошибка: '+s),...warnings.map(s=>'Предупреждение: '+s)]
    .map(s=>s.slice(0,700)).slice(0,60).join('\n\n');
  console.log(summary);
  if(process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,summary+'\n');
  if(issues.length) process.exitCode=1;
});

