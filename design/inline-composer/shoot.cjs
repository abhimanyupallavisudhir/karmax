// Screens of the message box at the end of the conversation (task #1301).
// Run: node design/inline-composer/shoot.cjs <out-dir>   (before/ is master as of 060ce9e7;
// after/ also holds SCREENSHOT_DIR shots of web/inline-composer.browser.test.cjs)
const fs = require('node:fs');
const path = require('node:path');
const { fakeConsole, launch, taskView } = require('../../tests/helpers/fake-console.cjs');

const out = path.resolve(process.argv[2] || path.join(__dirname, 'after'));
fs.mkdirSync(out, { recursive: true });
const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
const task = { id: 't1', projectId: 'p', num: 12, title: 'Tidy the landing page', workflow: 'software-dev', params: {}, tags: [],
  lastView: { stage: 'do', status: 'waiting' } };
const schema = [{ name: 'software-dev', params: [], stages: [{ key: 'do', label: 'Working' }, { key: 'review', label: 'Review' }] }];
const para = 'The hero now leads with what tavya does, the pricing table lines up on phones, and the footer links point at the new docs. ';
const messages = Array.from({ length: 16 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? 'agent' : 'user', text: i % 2 ? para.repeat(3) : `Could you look at part ${i / 2 + 1} of the page?`, ts: 1_700_000_000_000 + i * 60_000 }));
const actions = [{ name: 'followUp', enabled: true, args: ['text'] }, { name: 'openPr', label: 'Open PR', enabled: true }, { name: 'cancel', label: 'Cancel', enabled: true }];

(async () => {
  const browser = await launch();
  try {
    const todos = { items: [{ id: 'hero', section: 'work', title: 'Hero that says what tavya does', status: 'working' }] };
    for (const [name, viewport, mobile, extra] of [['desktop', { width: 1280, height: 800 }, false], ['phone', { width: 390, height: 844 }, true],
      ['phone-status', { width: 390, height: 844 }, true, { todos }]]) {
      const context = await browser.newContext({ serviceWorkers: 'block', viewport, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: 2 });
      await fakeConsole(context, { project, tasks: [task], schema, api(p) {
        if (p === '/api/tasks/t1') return taskView(task, { messages, actions, ...extra });
      } });
      const page = await context.newPage();
      await page.goto('http://console.test/org/workspace/tasks/12');
      await page.locator('.followup-input').waitFor();
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(out, `${name}-opened.png`) });
      await page.locator('#ck-thread').evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await page.waitForTimeout(200);
      await page.screenshot({ path: path.join(out, `${name}-bottom.png`) });
      await page.locator('.followup-input').fill(Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of a long draft`).join('\n'));
      await page.waitForTimeout(200);
      await page.screenshot({ path: path.join(out, `${name}-long-draft.png`) });
      await page.locator('#ck-thread').evaluate((el) => { el.scrollTop = el.scrollHeight / 3; });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `${name}-scrolled-up.png`) });
      await context.close();
    }
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
