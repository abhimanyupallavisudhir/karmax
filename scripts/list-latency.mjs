#!/usr/bin/env node
// Console list latency, measured in a real browser (wiki ops/performance-history
// § Task list). Read-only: every write the console would make is refused, so it
// is safe against production.
//
//   KARMAX_TOKEN=… node scripts/list-latency.mjs https://tavya.io /personal/thesis /personal/tavya
//   … --console web/app.js   serve this console instead of the instance's own
//   … --runs 5               repetitions per measurement (median is reported)
//
// For each list path it reports: a direct load (navigation → rows painted and no
// "Searching…"), arriving from the organization home through the sidebar, and a
// typed search (keystroke → result painted), with the time the search request
// itself took on the wire.
import fs from 'node:fs';
import { chromium } from 'playwright';

const args = process.argv.slice(2);
const flag = (name, fallback) => { const i = args.indexOf(name); if (i < 0) return fallback; const [v] = args.splice(i, 2).slice(1); return v; };
const consoleFile = flag('--console', null);
const runs = Number(flag('--runs', '3'));
const query = flag('--query', 'chapter');
const [base, ...paths] = args;
if (!base || !paths.length || !process.env.KARMAX_TOKEN) {
  console.error('usage: KARMAX_TOKEN=… node scripts/list-latency.mjs <base url> <list path>… [--console web/app.js] [--runs n]');
  process.exit(2);
}
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? Math.round(s[Math.floor(s.length / 2)]) : NaN; };

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 860 } });
await context.route('**/*', async (route) => {
  const request = route.request();
  if (!['GET', 'HEAD'].includes(request.method())) return route.fulfill({ status: 204, body: '' }); // read-only
  // A token is no browser session: the console is handed it as a self-hosted one is (S.token).
  if (new URL(request.url()).pathname === '/api/session') return route.fulfill({ json: { authRequired: true, authenticated: true,
    token: process.env.KARMAX_TOKEN, user: { id: 'list-latency', name: 'List latency' } } });
  if (consoleFile && /\/app\.js(\?|$)/.test(new URL(request.url()).pathname + new URL(request.url()).search)) {
    const response = await route.fetch();
    return route.fulfill({ response, body: fs.readFileSync(consoleFile, 'utf8') });
  }
  return route.continue();
});
const page = await context.newPage();

// The list is settled when it shows rows or an empty state, without "Searching…".
const settled = () => page.waitForFunction(() => {
  const main = document.querySelector('#main');
  return !!main && !main.querySelector('.search-pending') && !main.querySelector('.route-loading')
    && !!main.querySelector('.task-row, .queue-empty');
}, null, { timeout: 30_000, polling: 'raf' });
const searchTime = async () => page.evaluate(() => {
  const entries = performance.getEntriesByType('resource').filter((e) => /\/search\?/.test(e.name));
  return entries.length ? entries[entries.length - 1].duration : NaN;
});

const result = {};
for (const path of paths) {
  const home = path.split('/').slice(0, 2).join('/');
  const r = result[path] = { direct: [], fromHome: [], typed: [], searchRequest: [] };
  for (let i = 0; i < runs; i++) {
    let start = Date.now();
    await page.goto(base + path);
    await settled();
    r.direct.push(Date.now() - start);
    r.searchRequest.push(await searchTime());

    await page.goto(base + home);
    await settled();
    const slug = path.split('/')[2];
    start = Date.now();
    await page.locator(`.project-link[href="${home}/${slug}"]`).first().click();
    await page.waitForURL((url) => url.pathname === path);
    await settled().catch(() => { r.fromHome.push(Infinity); });
    if (r.fromHome.length <= i) r.fromHome.push(Date.now() - start);

    await page.evaluate(() => performance.clearResourceTimings());
    const box = page.locator('#task-search');
    await box.fill('');
    start = Date.now();
    const typedAt = await page.evaluate(() => performance.now());
    await box.pressSequentially(` ${query}`, { delay: 0 });
    await page.waitForFunction(() => performance.getEntriesByType('resource').some((e) => /\/search\?/.test(e.name) && e.responseEnd > 0), null, { timeout: 30_000 });
    await settled();
    r.typed.push(Date.now() - start);
    // Where a typed search spends its time: the debounce before the request, the
    // request on the wire, and painting its answer.
    const phases = await page.evaluate((typedAt) => {
      const e = performance.getEntriesByType('resource').filter((x) => /\/search\?/.test(x.name)).pop();
      return { wait: e.startTime - typedAt, request: e.responseEnd - e.startTime, paint: performance.now() - e.responseEnd };
    }, typedAt);
    (r.phases ||= []).push(phases);
  }
}
await browser.close();
for (const [path, r] of Object.entries(result)) {
  const phase = (k) => median((r.phases || []).map((x) => x[k]));
  console.log(`${path}: typed search = ${phase('wait')} ms before the request + ${phase('request')} ms request + ${phase('paint')} ms to paint`);
  console.log(`${path}: direct load ${median(r.direct)} ms · from the home ${r.fromHome.includes(Infinity) ? `STUCK ${r.fromHome.filter((x) => x === Infinity).length}/${r.fromHome.length}` : `${median(r.fromHome)} ms`} · typed search ${median(r.typed)} ms · search request ${median(r.searchRequest)} ms`);
}
console.log(JSON.stringify(result));
