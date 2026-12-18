// Render Insights → Operations (wiki features/metrics) from the real app.js
// code in Chromium: open incidents (a link in a summary shown as a link, a red
// branch not yet an incident), the tiles with deltas whose colour says good or
// bad news, daily bars, spend left out for readers without payment:read, the
// quiet state, a server without metrics, and a phone width.
// Run: node web/operations.browser.test.cjs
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


const cmp = (now, prev) => ({ now, prev, change: prev ? Math.round(((now - prev) / prev) * 100) / 100 : null });
const days = (values) => values;
const METRICS = {
  organizationId: 'org_acme', period: { days: 7, from: '2026-11-27', to: '2026-12-03', previousFrom: '2026-11-20' },
  coverage: { from: '2026-11-03 12:00 UTC', previousPartial: false },
  tasks: { started: cmp(40, 30), landed: cmp(30, 20), reports: cmp(4, 2), cancelled: cmp(2, 1), failed: cmp(6, 2), abandoned: cmp(1, 0), open: cmp(3, 1), stuck: 1,
    landedShare: cmp(0.83, 0.91), failures: [],
    hoursToLand: { median: cmp(2.5, 4), p90: cmp(20, 22) } },
  reliability: { turnAttempts: cmp(300, 280), restarts: cmp(12, 5), restartRate: cmp(0.04, 0.018), setupFailures: cmp(3, 0),
    setupByCause: [{ cause: 'branch', label: 'The task’s branch does not exist', now: 3, prev: 0 }], resized: { memory: 4 }, stops: cmp(9, 2), stopsByStage: { do: 6, setup: 3 } },
  setup: { runs: cmp(38, 30), unfinished: cmp(2, 0), minutes: { median: cmp(21.8, 3.1), p90: cmp(31, 5) }, machineHours: cmp(14.2, 1.8),
    machineMinutesPerTask: cmp(21.3, 3.6), slowestPhase: { phase: 'data', label: 'Restoring project data', hours: 11.3, share: 0.82, minutesPerRun: 18.1 },
    byPhase: [], byProject: [{ id: 'web', name: 'Storefront', runs: 30, medianMinutes: 22.2, p90Minutes: 31, machineHours: 13.5 },
      { id: 'api', name: 'Backend', runs: 8, medianMinutes: 0.9, p90Minutes: 1.4, machineHours: 0.7 }] },
  ci: { failures: { infrastructure: cmp(1, 0), shared: cmp(2, 0), own: cmp(9, 12) }, reruns: cmp(3, 1), rerunsByReason: {},
    hoursWaitedOnTarget: { total: cmp(3, 0), median: 1 }, defaultBranchRedHours: cmp(5, 0),
    releaseRunsFailing: [],
    redNow: [{ repository: 'acme/web', workflow: 'web · Desktop', hours: 0.5, url: 'https://github.com/acme/web/actions/runs/9', projectId: 'web' },
      { repository: 'acme/web', workflow: 'web · CI', hours: 3, url: 'https://github.com/acme/web/actions/runs/8', projectId: 'web' }] },
  cost: { usd: cmp(300, 200), modelUsd: cmp(280, 190), computeUsd: cmp(20, 10), perLandedUsd: cmp(10, 10), byProject: [], byModel: [], byRole: [], basis: '' },
  attention: {},
  daily: { from: '2026-11-20', series: { started: Array(14).fill(3), landed: days([1, 2, 0, 3, 2, 2, 1, 4, 5, 3, 6, 4, 5, 3]), failed: Array(14).fill(0),
    cancelled: Array(14).fill(0), restarts: [0, 0, 1, 0, 0, 0, 1, 2, 1, 3, 2, 1, 2, 1], setupFailures: Array(13).fill(0).concat(3), ciOwn: Array(14).fill(1),
    ciShared: Array(14).fill(0), ciInfrastructure: Array(14).fill(0), setupHours: [0.2, 0.3, 0.2, 0.3, 0.2, 0.3, 0.3, 1.5, 2, 2.4, 2.1, 1.9, 2.2, 2.1],
    costUsd: Array(14).fill(20) } },
  weekly: { from: '2026-10-09', series: {} },
  incidents: [{ id: 'i1', rule: 'masterRed', label: 'Default branch red', scope: 'web · CI', projectId: 'web', openedAt: '2026-12-03 10:00 UTC',
    summary: 'web · CI: CI has failed on the newest commit of the default branch for 3.0 h (https://github.com/acme/web/actions/runs/8)', examples: [] },
    { id: 'i2', rule: 'projectSetup', label: 'A project failing setup', scope: 'Storefront', projectId: 'web', openedAt: '2026-12-03 11:00 UTC',
    summary: '3 setup failures in the last 24 h (The task’s branch does not exist)', examples: [] }],
  thresholds: {},
};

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
    await page.evaluate(({ data, report }) => {
      window.DATA = data;
      window.METRICS = report;
      window.$ = (s) => document.querySelector(s);
      window.S = { tab: 'insights', organizationId: 'org_acme', projects: [{ id: 'web', name: 'Storefront', organizationId: 'org_acme' }] };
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
      window.metrics = () => METRICS;
      window.api = async (url) => {
        requests.push(url);
        if (url.includes('/insights?')) return DATA;
        if (url.includes('/attention?')) return DATA.attention;
        if (url.includes('/metrics?')) { const answer = metrics(url); if (answer instanceof Error) throw answer; return answer; }
        if (url.endsWith('/accounts/usage')) return { pollable: [], usage: {} };
        if (url.endsWith('/accounts/status')) return { accounts: [] };
        throw new Error(`unexpected ${url}`);
      };
    }, { data, report: METRICS });
    await page.addScriptTag({ content: [
      ...['beginAsyncElementRender', 'fmtAgo', 'fmtCountdown', 'usageResetLabel', 'autoRecheckUsage', 'accountShortName', 'safeHref', 'taskAddress', 'policyTip'].map(fn),
      'const asyncElementRenderEpoch = new WeakMap();', insights,
      'window.renderPage = () => { $("#main").innerHTML = insightsView(); wireInsights(); return renderInsights(); };',
    ].join('\n') });
    await page.evaluate(() => renderPage());

    // After Your attention, asked for the page's period with the open incidents.
    assert.deepEqual(await page.$$eval('#insights-body > section', (els) => els.slice(0, 3).map((el) => el.className)), ['ins-flow card', 'card att', 'card ops']);
    assert.ok(await page.evaluate(() => requests.some((url) => /\/api\/organizations\/org_acme\/metrics\?days=\d+&incidents=open$/.test(url))));
    // Incidents first; the red branch that is already one is not listed twice, the one too young is.
    const alerts = await page.$$eval('.ops-alert', (els) => els.map((el) => [...el.children].map((child) => child.textContent.trim()).join(' | ')));
    assert.deepEqual(alerts, [
      '! | Default branch red | web · CI: CI has failed on the newest commit of the default branch for 3.0 h · run',
      '! | A project failing setup · Storefront | 3 setup failures in the last 24 h (The task’s branch does not exist)',
      '! | web · Desktop | CI red on the default branch for 30m · run']);
    assert.equal(await page.locator('.ops-alert').first().locator('a').getAttribute('href'), 'https://github.com/acme/web/actions/runs/8');
    // Tiles: value, the change, and whether it is good news.
    const tiles = await page.$$eval('.ops-kpi', (els) => els.map((el) => {
      const delta = el.querySelector('.ins-delta');
      return [el.querySelector('.ins-kpi-l').textContent, el.querySelector('.ins-kpi-n').firstChild.textContent.trim(),
        delta ? `${delta.textContent.trim()}${delta.classList.contains('good') ? ' good' : delta.classList.contains('bad') ? ' bad' : ''}` : null,
        el.querySelector('.ins-kpi-s').textContent.trim()];
    }));
    assert.deepEqual(tiles, [
      ['Landed', '30', '▲ 50% good', 'of 40 started'],
      ['Failed', '6', '▲ 200% bad', '83% landed'],
      ['Time to land', '2h 30m', '▼ 37% good', 'p90 20h'],
      ['Restarts', '4%', '▲ 122% bad', '12 of 300 turns'],
      ['Setup failures', '3', null, 'mostly branch missing'],
      ['Setup time', '22m', '▲ 603% bad', 'p90 31m · data'],
      ['CI failures', '9', '▼ 25% good', '+2 shared, 1 infra'],
      ['Per landed task', '$10.00', '0%', '$300 in all'],
    ]);
    // Daily bars where there is something to show; none for a median.
    assert.equal(await page.locator('.ops-kpi .ops-spark').count(), 8 - 1 - 1, 'every tile but Time to land and the empty Failed has its days');
    // Setup time: machine time, where it went and the slowest projects, in its tooltip only.
    assert.equal(await page.locator('.ops-kpi', { hasText: 'Setup time' }).getAttribute('title'),
      'From asking for a computer to it being ready, waiting for a machine included. 14h 12m of machine time, 21m per task started. '
      + 'Most of it: restoring project data (82%, 18m a run). Slowest: Storefront 22m, Backend 54s. 2 more failed or were stopped.');
    if (process.env.OPERATIONS_SHOTS) await page.locator('.ops').screenshot({ path: path.join(process.env.OPERATIONS_SHOTS, 'operations-setup-light.png') });
    assert.ok(await page.locator('.ops-kpi .ops-spark rect').count() > 20);
    assert.match(await page.locator('.ops .att-title .info-dot').getAttribute('title'), /UTC day.*CEO is told; counted since 2026-11-03/);

    // A reader without payment:read: no spend tile.
    await page.evaluate(() => { window.metrics = () => ({ ...METRICS, cost: null }); return renderPage(); });
    assert.equal(await page.locator('.ops-kpi').count(), 7);
    // No setup run in the period: no setup tile.
    await page.evaluate(() => { window.metrics = () => ({ ...METRICS, cost: null, setup: { ...METRICS.setup, runs: { now: 0, prev: 3, change: -1 }, machineHours: { now: 0, prev: 1, change: -1 } } }); return renderPage(); });
    assert.equal(await page.locator('.ops-kpi').count(), 6);
    // A server from before setup time: none either.
    await page.evaluate(() => { const { setup, ...rest } = METRICS; window.metrics = () => rest; return renderPage(); });
    assert.equal(await page.locator('.ops-kpi').count(), 7);
    // Nothing happened: no section. A server without metrics: none either, the page as before.
    await page.evaluate(() => { const zero = { now: 0, prev: 0, change: null };
      window.metrics = () => ({ ...METRICS, incidents: [], ci: { ...METRICS.ci, redNow: [] }, tasks: { ...METRICS.tasks, started: zero, landed: zero, failed: zero },
        reliability: { ...METRICS.reliability, turnAttempts: zero } }); return renderPage(); });
    assert.equal(await page.locator('.ops').count(), 0);
    await page.evaluate(() => { window.metrics = () => new Error('404'); return renderPage(); });
    assert.equal(await page.locator('.ops').count(), 0);
    assert.ok(await page.locator('.ins-kpi').count() > 0);

    // Phone: incidents wrap, nothing wider than the screen.
    await page.evaluate(() => { window.metrics = () => METRICS; return renderPage(); });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    const overflow = await page.evaluate(() => [...document.querySelectorAll('.ops *')].filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1).map((el) => el.className));
    assert.deepEqual(overflow, []);
    if (process.env.OPERATIONS_SHOTS) await page.locator('.ops').screenshot({ path: path.join(process.env.OPERATIONS_SHOTS, 'operations-setup-phone.png') });
    assert.deepEqual(errors, []);
    console.log('operations.browser: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
