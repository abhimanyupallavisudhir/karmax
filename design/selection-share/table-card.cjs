// Screenshot of a table selected on its own (owner's report, 29 Dec 2026): the
// overlay on the real console (fake API) at 1280×800 light and dark and on a
// 390 px phone. Run from a checkout:
//   node design/selection-share/table-card.cjs [outDir] [prefix]
// (run it from an older checkout's copy for "before" shots).
const fs = require('node:fs');
const path = require('node:path');
const { fakeConsole, launch, taskView } = require('../../tests/helpers/fake-console.cjs');

const OUT = process.argv[2] || path.join(__dirname, '..', '..', 'docs', 'screenshots', 'table-card');
const PREFIX = process.argv[3] || '';
const T0 = Date.parse('2026-12-29T15:04:00Z');
const text = `Search still hasn't recovered, and the newsletter now brings more visitors than search does. I pulled these numbers from both dashboards just now; the latest full day is 21 Nov.

| | Search impressions/day | Search clicks/day | Mail impressions/day | Mail clicks/day |
|---|--:|--:|--:|--:|
| 2 Oct – 16 Oct (before the redesign) | ≈ 3,800 | ≈ 55 | ≈ 70 | ≈ 3 |
| 1–14 Nov | 42 | 5.1 | ≈ 210 | ≈ 9 |
| **15–21 Nov** | **58** | **6.2** | **243** | **≈ 12** |

**Search:**

- On 30 Oct the redesign changed every page's address.`;

async function shoot(browser, name, { width, height, scheme, phone = false }) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width, height }, colorScheme: scheme, locale: 'en-US', timezoneId: 'UTC',
    deviceScaleFactor: 2, ...(phone ? { isMobile: true, hasTouch: true } : {}) });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'https://tavya.io' });
  const project = { id: 'p', organizationId: 'o', name: 'Growth', config: {} };
  const task = { id: 't', projectId: 'p', num: 4, title: 'Weekly traffic report', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'waiting' } };
  const view = taskView(task, { num: 4, messages: [{ id: 'a1', role: 'agent', text, ts: T0 }], stage: 'do', status: 'waiting', actions: [{ name: 'followUp', label: 'Send', enabled: true }] });
  await fakeConsole(context, { origin: 'https://tavya.io', project, tasks: [task], api(p) {
    if (p === '/api/meta') return { siteName: 'tavya', hosted: true, consoleRevision: 'one', agent: { provider: 'mock' }, worldProviders: [] };
    if (p === '/api/tasks/t') return view;
    if (p === '/api/tasks/t/events') return { events: [], turns: [], from: 0, seq: 0 };
    return undefined;
  } });
  await context.route('https://cdn.jsdelivr.net/**', (route) => route.abort());
  context.setDefaultTimeout(15000);
  const page = await context.newPage();
  await page.goto('https://tavya.io/org/growth/tasks/4');
  const table = page.locator('#ck-thread .msg.agent .md-table');
  await table.waitFor();
  // Only the table: from its first header to the end of its last cell.
  await table.evaluate((el) => {
    el.scrollIntoView({ block: 'center' });
    const range = document.createRange();
    range.setStartBefore(el.querySelector('th'));
    const last = [...el.querySelectorAll('td')].at(-1);
    range.setEnd(last, last.childNodes.length);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  await page.locator('.sel-menu:not([hidden])').waitFor();
  await page.evaluate(() => document.querySelector('.sel-menu [data-sel="shot"]').click());
  const img = page.locator('.shot-overlay .shot-view img');
  await img.waitFor();
  await img.evaluate((el) => el.decode());
  await page.waitForTimeout(300);
  // A phone shows its whole screen; a desktop, the dialog.
  await (phone ? page : page.locator('.shot-dialog')).screenshot({ path: path.join(OUT, `${PREFIX}${name}.png`) });
  await context.close();
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await launch();
  try {
    await shoot(browser, 'desktop-light', { width: 1280, height: 800, scheme: 'light' });
    await shoot(browser, 'desktop-dark', { width: 1280, height: 800, scheme: 'dark' });
    await shoot(browser, 'phone-light', { width: 390, height: 844, scheme: 'light', phone: true });
  } finally { await browser.close(); }
  console.log(`saved to ${OUT}`);
})().catch((error) => { console.error(error); process.exit(1); });
