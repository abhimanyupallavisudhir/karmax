// Screens of Insights (and its "Your attention" section) rendered from the real
// app.js code and styles, at desktop and phone widths, light and dark. Input is
// a saved Insights response; `attention` in it is what
// GET /api/organizations/:id/attention answers (design/attention/fixture.cjs
// writes one, or save a real one). Run:
//   node design/attention/shoot.cjs insights.json [outDir=/tmp/attention-shots]
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '../..');
const web = path.join(root, 'web');
const src = fs.readFileSync(path.join(web, 'app.js'), 'utf8');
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
const [input, out = '/tmp/attention-shots'] = process.argv.slice(2);
if (!input) throw new Error('usage: shoot.cjs insights.json [outDir]');
const data = JSON.parse(fs.readFileSync(input, 'utf8'));
fs.mkdirSync(out, { recursive: true });
const SIZES = [{ name: 'desktop', width: 1280, height: 1000, scale: 2 }, { name: 'phone', width: 390, height: 844, scale: 3 }];

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    for (const size of SIZES) for (const theme of ['light', 'dark']) {
      const page = await browser.newPage({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: size.scale, locale: 'en-US', timezoneId: 'UTC' });
      page.on('pageerror', (error) => console.error(error));
      await page.route('http://insights.test/**', (route) => {
        const pathname = new URL(route.request().url()).pathname;
        if (pathname.startsWith('/fonts/')) return route.fulfill({ body: fs.readFileSync(path.join(web, pathname)), contentType: 'font/woff2' });
        return route.fulfill({ body: `<!doctype html><html data-theme="${theme}"><body><main class="main"><div id="main" class="main-inner"></div></main></body></html>`, contentType: 'text/html' });
      });
      await page.goto('http://insights.test/');
      await page.clock.setFixedTime(new Date(data.to));
      await page.addStyleTag({ path: path.join(web, 'styles.css') });
      await page.addStyleTag({ content: `body { background: var(--bg); } .main-inner { padding: ${size.width < 600 ? 12 : 24}px; }` });
      await page.evaluate(({ data, days }) => {
        localStorage.setItem('karmax.insightsDays', String(days));
        window.$ = (s) => document.querySelector(s);
        window.$$ = (s, el = document) => [...el.querySelectorAll(s)];
        const names = new Map((data.projects || []).map((p) => [p.id, p.name]));
        for (const p of data.attention?.projects || []) names.set(p.id, p.name);
        window.S = { tab: 'insights', organizationId: 'org', projects: [...names].map(([id, name]) => ({ id, name, organizationId: 'org' })) };
        window.esc = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
        window.projectById = (id) => S.projects.find((p) => p.id === id);
        window.projectBase = (id) => `/org/${id}`;
        window.projectRoute = (id) => `/org/${id}`;
        window.globalRoute = (tab) => `/org/${tab}`;
        window.installationRoute = () => '/installation';
        window.firstProjectForOrganization = () => S.projects[0];
        window.stageLabel = (v) => v.stage;
        window.newProject = () => {};
        window.automatic = (_, f) => f();
        window.api = async (url) => {
          if (url.includes('/insights?')) return data;
          if (url.includes('/attention?')) return data.attention;
          if (url.endsWith('/accounts/usage')) return { pollable: [], usage: {} };
          if (url.endsWith('/accounts/status')) return { accounts: [] };
          // Operations (metrics) has its own screens: left out here.
          if (url.includes('/metrics')) return null;
          return {};
        };
      }, { data, days: data.days });
      await page.addScriptTag({ content: [
        ...['beginAsyncElementRender', 'fmtAgo', 'fmtCountdown', 'usageResetLabel', 'autoRecheckUsage', 'accountShortName', 'safeHref', 'taskAddress', 'policyTip'].map(fn),
        'const asyncElementRenderEpoch = new WeakMap();', insights,
        'window.renderPage = () => { $("#main").innerHTML = insightsView(); wireInsights(); return renderInsights(); };',
      ].join('\n') });
      await page.evaluate(() => renderPage());
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(400);
      const file = `${size.name}-${theme}`;
      await page.screenshot({ path: path.join(out, `${file}-top.png`) });
      await page.screenshot({ path: path.join(out, `${file}-page.png`), fullPage: true });
      if (await page.locator('.att').count()) {
        await page.locator('.att').screenshot({ path: path.join(out, `${file}-attention.png`) });
        await page.locator('.att-grid > div').last().screenshot({ path: path.join(out, `${file}-causes.png`) });
        // A touch on the strip, hovered: its task, cause, kind, wait and who.
        const strip = await page.locator('.att-strip svg').boundingBox();
        const tick = await page.locator('.att-strip svg rect[fill]').last().boundingBox();
        await page.mouse.move(tick.x + 1, strip.y + 20);
        await page.waitForTimeout(100);
        await page.locator('.att').screenshot({ path: path.join(out, `${file}-hover.png`) });
        await page.mouse.move(0, 0);
      }
      await page.close();
    }
    console.log(`screens in ${out}`);
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
