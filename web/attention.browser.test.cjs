// Render Insights → Your attention (wiki features/attention) from the real
// app.js code in Chromium: the headline and its delta, the weekly trend, the
// strip and its hover, kinds, ranked avoidable causes with example links,
// filters, the calm state, and a server without the record.
// Run: node web/attention.browser.test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
function fn(name) {
  const start = src.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  if (start < 0) throw new Error(`Missing function: ${name}`);
  let parens = 0, open = -1;
  for (let i = src.indexOf('(', start); i < src.length; i++) {
    if (src[i] === '(') parens++;
    else if (src[i] === ')') parens--;
    else if (src[i] === '{' && parens === 0) { open = i; break; }
  }
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`Unterminated function: ${name}`);
}
const insights = src.slice(src.indexOf('// ── insights ──'), src.indexOf('function accountIncidentHtml('));
const data = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '../design/attention/fixture.cjs')], { maxBuffer: 1 << 26 }).toString());

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 }, locale: 'en-US', timezoneId: 'UTC' });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error));
    await page.route('http://insights.test/**', (route) => route.fulfill({
      body: '<!doctype html><html data-theme="light"><body><main class="main"><div id="main" class="main-inner"></div></main></body></html>', contentType: 'text/html' }));
    await page.goto('http://insights.test/');
    await page.clock.setFixedTime(new Date(data.to));
    await page.addStyleTag({ path: path.join(__dirname, 'styles.css') });
    await page.evaluate((data) => {
      window.DATA = data;
      window.$ = (s) => document.querySelector(s);
      window.S = { tab: 'insights', organizationId: 'org_acme', projects: [{ id: 'web', name: 'Storefront', organizationId: 'org_acme' }, { id: 'api', name: 'Payments API', organizationId: 'org_acme' }] };
      window.esc = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
      window.projectById = (id) => S.projects.find((p) => p.id === id);
      window.projectBase = (id) => projectById(id) ? `/acme/${id}` : '';
      window.projectRoute = (id) => `/acme/${id}`;
      window.globalRoute = (tab) => `/acme/${tab}`;
      window.installationRoute = () => '/installation';
      window.firstProjectForOrganization = (id) => S.projects.find((p) => p.organizationId === id);
      window.stageLabel = (v) => v.stage;
      window.newProject = () => {};
      window.automatic = (_, f) => f();
      window.requests = [];
      window.attention = () => DATA.attention;
      window.api = async (url) => {
        requests.push(url);
        if (url.includes('/insights?')) return DATA;
        if (url.includes('/attention?')) { const answer = attention(url); if (answer instanceof Error) throw answer; return answer; }
        if (url.endsWith('/accounts/usage')) return { pollable: [], usage: {} };
        if (url.endsWith('/accounts/status')) return { accounts: [] };
        throw new Error(`unexpected ${url}`);
      };
    }, data);
    await page.addScriptTag({ content: [
      ...['beginAsyncElementRender', 'fmtAgo', 'fmtCountdown', 'usageResetLabel', 'autoRecheckUsage', 'accountShortName', 'safeHref', 'taskAddress', 'policyTip'].map(fn),
      'const asyncElementRenderEpoch = new WeakMap();', insights,
      'window.renderPage = () => { $("#main").innerHTML = insightsView(); wireInsights(); return renderInsights(); };',
    ].join('\n') });
    await page.evaluate(() => renderPage());

    // Right after the live pipeline: the thesis of the page.
    assert.deepEqual(await page.$$eval('#insights-body > section', (els) => els.slice(0, 2).map((el) => el.className)), ['ins-flow card', 'card att']);
    const t = data.attention.totals;
    assert.equal(await page.locator('.att-big').textContent(), t.perTask.toFixed(1));
    assert.ok((await page.locator('.att-n .ins-delta').getAttribute('class')).includes('good'), 'fewer touches per task than before is good news');
    assert.match(await page.locator('.att-facts').textContent(), new RegExp(`${t.touches} touches.*waited on people.*${Math.round(t.avoidable / t.touches * 100)}% avoidable`));
    // Every touch is a tick; weeks before the record began are left out.
    assert.equal(await page.locator('.att-strip rect[fill]').count(), data.attention.touches.length);
    const covered = data.attention.weeks.filter((w) => w.covered).length;
    assert.ok(await page.locator('.att-weeks rect[fill]').count() >= covered, 'a stacked bar per counted week');
    assert.equal(await page.locator('.att-weeks .att-uncovered').count(), 0);
    // The weekly bars count what the headline counts: touches on work per landed task, chats left out (#1627).
    const week = data.attention.weeks.at(-1);
    assert.ok(week.inChats > 0 && (week.touches / week.landed).toFixed(1) !== week.perTask.toFixed(1), 'the fixture has chat touches that would change the bar');
    await page.evaluate((week) => { window.attention = () => ({ ...DATA.attention, days: 7, totals: week }); return renderPage(); }, week);
    const box = await page.locator('.att-weeks svg').boundingBox();
    await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
    const weekTip = page.locator('.att-weeks .ins-tip');
    await weekTip.waitFor();
    const perLanded = (await weekTip.textContent()).match(/Per landed task([\d.]+)/)[1];
    assert.equal(perLanded, await page.locator('.att-big').textContent());
    assert.match(await weekTip.textContent(), new RegExp(`In chats${week.inChats}`));
    const stacked = await page.$$eval('.att-weeks rect[fill]', (rects) => rects.map((r) => ({ x: +r.getAttribute('x'), y: +r.getAttribute('y') })));
    const lastX = Math.max(...stacked.map((r) => r.x));
    const barTop = Math.min(...stacked.filter((r) => r.x === lastX).map((r) => r.y));
    const maxValue = Math.max(1, ...data.attention.weeks.filter((w) => w.covered && w.landed).map((w) => w.work.touches / w.landed));
    assert.ok(Math.abs(barTop - (74 - 14 - (week.work.touches / week.landed / maxValue) * (74 - 14 - 6))) < 0.2, 'the bar is as tall as perTask');
    await page.mouse.move(0, 0);
    await page.evaluate(() => { window.attention = () => DATA.attention; return renderPage(); });
    // Kinds, biggest first; avoidable causes ranked, each with examples linking to tasks.
    const kinds = await page.$$eval('.att-kind .att-count', (els) => els.map((el) => Number(el.textContent)));
    assert.deepEqual(kinds, [...kinds].sort((a, b) => b - a));
    const causes = await page.$$eval('.att-cause', (els) => els.map((el) => el.querySelector('.att-label').textContent));
    const avoidable = data.attention.causes.filter((c) => c.verdict === 'avoidable').slice(0, 6).map((c) => c.label);
    assert.deepEqual(causes, avoidable);
    assert.equal(await page.locator('.att-cause').first().locator('a.att-ex').first().getAttribute('href'), '/acme/web/tasks/1203');
    assert.ok(await page.locator('.att-ex.muted').count(), 'a task of a project the reader cannot open is counted, not named');
    assert.equal(await page.locator('.att-cause .att-sure').first().textContent(), 'likely', 'a model’s or weak rule’s judgment says so');
    assert.match(await page.locator('.att-necessary').textContent(), /Accepting finished work/);
    assert.match(await page.locator('.att-foot').textContent(), /Judged by rules 83%.* · not yet 4%/);
    assert.equal(await page.locator('.att-foot .att-stalled').count(), 0, 'a judge that works says nothing more');
    // A judge that stopped judging says so, with why, in its tooltip (#1627).
    const stalled = await page.evaluate((att) => attentionHtml(att), { ...data.attention,
      judge: { okAt: Date.UTC(2026, 11, 15), failedAt: Date.UTC(2026, 11, 19), error: 'openrouter explanation API 402: Insufficient credits', gaveUp: 0 } });
    assert.match(stalled, /<span class="att-stalled" title="The model could not judge them: openrouter explanation API 402: Insufficient credits[^"]*">not judged 4% ⚠<\/span>/);
    // An organization with nothing to pay the model with is told why, calmly: nothing is failing.
    const keyless = await page.evaluate((att) => attentionHtml(att), { ...data.attention,
      judge: { failedAt: Date.UTC(2026, 11, 19), error: 'Judging needs an OpenRouter API key: add one in Settings → Agents', noKey: true, gaveUp: 0 } });
    assert.match(keyless, /<span class="att-nokey" title="Judging needs an OpenRouter API key: add one in Settings → Agents">not judged \d+%<\/span>/);
    assert.doesNotMatch(keyless, /att-stalled/);
    // Explanations live in tooltips, tap-able on phones (info-dot).
    assert.match(await page.locator('.att-title .info-dot').getAttribute('title'), /Counted since Nov 4/);
    // The strip's hover names the touch.
    const tick = await page.locator('.att-strip rect[fill]').last().boundingBox();
    await page.mouse.move(tick.x + 1, tick.y + 2);
    const tip = page.locator('.att-strip .ins-tip');
    await tip.waitFor();
    assert.match(await tip.textContent(), /Questions|Reviews|Requests|Retries|Follow-ups|Spending|Your steps/);
    await page.mouse.move(0, 0);

    // Filters ask the server again, and keep the choice.
    await page.selectOption('[data-att-filter="project"]', 'web');
    await page.waitForFunction(() => requests.some((url) => url.includes('/attention?') && url.includes('project=web')));
    await page.waitForFunction(() => document.querySelector('[data-att-filter="project"]')?.value === 'web');
    await page.selectOption('[data-att-filter="person"]', 'user:dev');
    await page.waitForFunction(() => requests.some((url) => url.includes('person=user%3Adev') && url.includes('project=web')));

    // Nobody stepped in: one calm line, the filters kept.
    await page.evaluate(() => { window.attention = () => ({ ...DATA.attention, totals: { ...DATA.attention.totals, touches: 0, perTask: null }, touches: [], kinds: [], causes: [] }); S.attentionProject = null; S.attentionPerson = null; return renderPage(); });
    assert.match(await page.locator('.att-none').textContent(), /No one had to step in/);
    assert.equal(await page.locator('.att-filters select').count(), 2);
    // A server without the record: no section, the rest of the page as before.
    await page.evaluate(() => { window.attention = () => new Error('404'); return renderPage(); });
    assert.equal(await page.locator('.att').count(), 0);
    assert.equal(await page.locator('.ins-kpi').count() > 0, true);

    // Phone: one column, nothing wider than the screen.
    await page.evaluate(() => { window.attention = () => DATA.attention; return renderPage(); });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    const overflow = await page.evaluate(() => [...document.querySelectorAll('.att *')].filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1).map((el) => el.className));
    assert.deepEqual(overflow, []);
    assert.deepEqual(errors, []);
    console.log('attention.browser: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
