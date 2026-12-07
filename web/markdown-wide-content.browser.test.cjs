// Wide Markdown on a phone: a table, a long code line and a wide equation each
// scroll sideways in a box of their own, and the page itself never does. The
// table keeps readable columns (no cell wrapped to a word per line), and a box
// that scrolls fades at the edge that has more.
// Run: node web/markdown-wide-content.browser.test.cjs
//   WIDE_SCREENSHOTS=<dir> also saves phone screenshots (light and dark);
//   MATHJAX_PACKAGE=<unpacked mathjax@3.2.2> serves MathJax locally, else the CDN is used if reachable.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const shots = process.env.WIDE_SCREENSHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });
const { fakeConsole, launch } = require('../tests/helpers/fake-console.cjs');

const TABLE = `| Provider | Region | vCPU | Memory | Price per hour | Notes |
|---|---|---:|---:|---:|---|
| E2B | us-east-1 | 2 | 4 GB | $0.10 | Fast cold starts; pauses after an hour on Hobby |
| Daytona | eu-central | 2 | 2 GB | $0.07 | Toolbox closes big PTY frames |
| Hetzner | Falkenstein | 4 | 8 GB | $0.02 | Billed while the server exists |
| Fly.io | Amsterdam | 2 | 4 GB | $0.05 | One app per world |`;
const CODE = '```ts\nconst world = await provider.open({ taskId, projectId, computer: { cpu: 4, memoryMb: 8192, diskGb: 29 }, restoreFrom: checkpoint });\n```';
const MATH = String.raw`$$\int_0^\infty e^{-x^2}\,dx = \frac{\sqrt{\pi}}{2} \quad\text{and}\quad \sum_{n=1}^{\infty} \frac{1}{n^2} = \frac{\pi^2}{6} \quad\text{and}\quad \prod_{p\ \text{prime}} \frac{1}{1-p^{-s}} = \zeta(s)$$`;
const NARROW = `| Key | Value |\n|---|---|\n| a | 1 |`;
// What fits a desktop conversation column must still fit it, unscrolled.
const TYPICAL = `| Plan | Price | Computers | What you get |
|---|---:|---:|---|
| Free | $0 | 1 | One project, the included model, 2 GB of storage |
| Team | $20 | 4 | Every project of the organization, priority on shared logins |`;
const REPLY = `Here is the comparison:\n\n${TABLE}\n\nOpen it with:\n\n${CODE}\n\nAnd the identities:\n\n${MATH}\n\nA small one:\n\n${NARROW}\n\nAnd the plans:\n\n${TYPICAL}`;

(async () => {
  const browser = await launch();
  try {
    const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
    const task = { id: 't', projectId: 'p', num: 1, title: 'Compare providers', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'waiting' } };
    const view = { taskId: 't', projectId: 'p', title: task.title, stage: 'do', status: 'waiting', workflow: 'software-dev',
      messages: [{ id: 'm1', role: 'user', author: 'user:u', text: 'Compare the providers.', ts: Date.now() - 60_000 },
        { id: 'm2', role: 'agent', text: REPLY, ts: Date.now() - 30_000 }],
      actions: [{ name: 'followUp', label: 'Send', enabled: true }], waitingFor: { kind: 'human', reason: 'question' } };

    const open = async ({ width, height, colorScheme = 'light' }) => {
      const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width, height }, colorScheme, hasTouch: width < 600, isMobile: width < 600, deviceScaleFactor: 2 });
      const mathjax = process.env.MATHJAX_PACKAGE;
      if (mathjax) await context.route('https://cdn.jsdelivr.net/**', (route) => {
        const file = path.join(mathjax, 'es5', new URL(route.request().url()).pathname.replace('/npm/mathjax@3.2.2/es5/', ''));
        return fs.existsSync(file) ? route.fulfill({ contentType: 'text/javascript', headers: { 'access-control-allow-origin': '*' }, body: fs.readFileSync(file) })
          : route.fulfill({ status: 404, body: '' });
      });
      await fakeConsole(context, { project, tasks: [task], api: (p) => {
        if (p === '/api/tasks/t') return view;
        if (p.endsWith('/events')) return [];
        return undefined;
      } });
      context.setDefaultTimeout(10_000);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto('http://console.test/org/workspace/tasks/1');
      await page.locator('#ck-thread .msg.agent .md-table').first().waitFor();
      // MathJax typesets when it can load (offline, the TeX stays as text); the equation is wide either way.
      if (await page.evaluate(() => KarmaxMarkdown.ensureMathJax()))
        await page.locator('#ck-thread .msg.agent mjx-container').first().waitFor();
      await page.waitForTimeout(300);
      return { context, page, errors };
    };

    const measure = (page) => page.evaluate(() => {
      const doc = document.scrollingElement;
      const message = document.querySelector('#ck-thread .msg.agent .msg-text');
      const box = (el) => {
        const scroller = el.closest('.md-scroll') || el;
        return { scrollWidth: scroller.scrollWidth, clientWidth: scroller.clientWidth, overflowX: getComputedStyle(scroller).overflowX,
          right: scroller.getBoundingClientRect().right, mask: getComputedStyle(scroller).maskImage || getComputedStyle(scroller).webkitMaskImage };
      };
      const [wide, narrow, typical] = message.querySelectorAll('.md-table');
      // A squeezed cell breaks its text into more lines than it has words to spare:
      // each line should carry three words or more (a short value, one line).
      const lineHeight = parseFloat(getComputedStyle(wide.querySelector('td')).lineHeight);
      const squeezed = [...wide.querySelectorAll('th, td')].map((cell) => {
        const range = document.createRange();
        range.selectNodeContents(cell);
        const rects = [...range.getClientRects()];
        const lines = Math.round((Math.max(...rects.map((r) => r.bottom)) - Math.min(...rects.map((r) => r.top))) / lineHeight);
        const words = cell.textContent.trim().split(/\s+/).length;
        return { text: cell.textContent.trim(), lines, words, header: cell.tagName === 'TH' };
      }).filter((cell) => cell.lines > Math.ceil(cell.words / 3));
      const math = message.querySelector('mjx-container') || message.querySelector('.md-math');
      return {
        docScroll: doc.scrollWidth, viewport: innerWidth, bodyScroll: document.body.scrollWidth,
        message: message.getBoundingClientRect().right,
        table: box(wide), narrow: box(narrow), typical: box(typical), code: box(message.querySelector('.md-code code')), math: box(math), typeset: !!message.querySelector('mjx-container'),
        squeezed,
      };
    });

    // ── Phone: nothing pushes the page sideways; each wide thing scrolls on its own.
    for (const colorScheme of ['light', 'dark']) {
      const { context, page, errors } = await open({ width: 375, height: 812, colorScheme });
      if (shots) {
        await page.evaluate(() => document.querySelector('#ck-thread .msg.agent').scrollIntoView({ block: 'start' }));
        await page.waitForTimeout(200);
        await page.screenshot({ path: path.join(shots, `phone-${colorScheme}.png`) });
      }
      const m = await measure(page);
      assert.ok(m.docScroll <= m.viewport, `the page scrolls sideways (${m.docScroll}px > ${m.viewport}px)`);
      assert.ok(m.message <= m.viewport + 0.5, `the message is wider than the screen (${m.message}px)`);
      assert.ok(m.table.scrollWidth > m.table.clientWidth + 40, `the table is squeezed into the column instead of scrolling (${JSON.stringify(m.table)})`);
      assert.equal(m.table.overflowX, 'auto');
      assert.deepEqual(m.squeezed, [], 'table cells are squeezed to a word or two per line');
      assert.ok(m.code.scrollWidth > m.code.clientWidth, 'the long code line does not scroll');
      assert.ok(m.math.right <= m.viewport + 0.5, 'the equation runs off the screen');
      if (m.typeset) assert.ok(m.math.scrollWidth > m.math.clientWidth, 'the typeset equation does not scroll');
      // A table that fits neither scrolls nor fades.
      assert.equal(m.narrow.scrollWidth, m.narrow.clientWidth);
      // The fade sits where there is more: the right edge before scrolling, both mid-way, the left at the end.
      if (await page.evaluate(() => CSS.supports('animation-timeline: scroll()'))) {
        const fades = await page.evaluate(async () => {
          const box = document.querySelector('#ck-thread .msg.agent .md-scroll');
          const at = async (x) => {
            box.scrollLeft = x;
            await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const style = getComputedStyle(box);
            return [style.getPropertyValue('--md-fade-start').trim(), style.getPropertyValue('--md-fade-end').trim()];
          };
          return { start: await at(0), middle: await at((box.scrollWidth - box.clientWidth) / 2), end: await at(box.scrollWidth) };
        });
        assert.equal(fades.start[0], '0px', `no fade before the start: ${fades.start}`);
        assert.notEqual(fades.start[1], '0px', `no hint that more is to the right: ${fades.start}`);
        assert.notEqual(fades.middle[0], '0px');
        assert.notEqual(fades.middle[1], '0px');
        assert.equal(fades.end[1], '0px', `fades past the end: ${fades.end}`);
        await page.evaluate(() => { document.querySelector('#ck-thread .msg.agent .md-scroll').scrollLeft = 0; });
      }
      // A sideways swipe on the table scrolls the table, not the page; a downward
      // one scrolls the conversation, not the table (the browser locks the axis).
      const cdp = await context.newCDPSession(page);
      const swipe = async (dx, dy) => {
        const box = await page.locator('#ck-thread .msg.agent .md-scroll').first().boundingBox();
        const x = Math.round(box.x + box.width * .7), y = Math.round(box.y + box.height / 2);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        for (let step = 1; step <= 10; step++) {
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx * step / 10, y: y + dy * step / 10 }] });
          await page.waitForTimeout(16);
        }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await page.waitForTimeout(400);
      };
      const scrolled = () => page.evaluate(() => {
        const box = document.querySelector('#ck-thread .msg.agent .md-scroll');
        let pane = box.parentElement;
        while (pane && !(pane.scrollHeight > pane.clientHeight && /auto|scroll/.test(getComputedStyle(pane).overflowY))) pane = pane.parentElement;
        return { table: box.scrollLeft, pageX: document.scrollingElement.scrollLeft, paneY: (pane || document.scrollingElement).scrollTop };
      });
      // The table at the top, the conversation scrolled to it (room above for the downward swipe).
      await page.evaluate(() => document.querySelector('#ck-thread .msg.agent .md-scroll').scrollIntoView({ block: 'start' }));
      await page.waitForTimeout(200);
      const before = await scrolled();
      assert.ok(before.paneY > 60, `the conversation is not scrolled down to the table (${JSON.stringify(before)})`);
      await swipe(-160, -10);
      const sideways = await scrolled();
      assert.ok(sideways.table > 60, `a sideways swipe did not scroll the table (${JSON.stringify(sideways)})`);
      assert.equal(sideways.pageX, 0);
      assert.ok(Math.abs(sideways.paneY - before.paneY) < 2, `a sideways swipe also scrolled the conversation (${JSON.stringify([before, sideways])})`);
      await swipe(10, 160);
      const downward = await scrolled();
      assert.ok(Math.abs(downward.table - sideways.table) < 2, `a downward swipe scrolled the table (${JSON.stringify([sideways, downward])})`);
      assert.ok(downward.paneY < sideways.paneY - 40, `a downward swipe on the table did not scroll the conversation (${JSON.stringify([sideways, downward])})`);
      await page.evaluate(() => { document.querySelector('#ck-thread .msg.agent .md-scroll').scrollLeft = 0; });
      // Every other surface (to-do bodies, docs, previews) gets the same boxes from the renderer alone.
      if (colorScheme === 'light') {
        const bare = await page.evaluate((source) => {
          const host = document.createElement('div');
          host.className = 'todo-md md';
          host.style.cssText = 'position:absolute;left:16px;top:0;width:300px';
          host.innerHTML = KarmaxMarkdown.renderMarkdown(source, { math: true });
          document.body.append(host);
          const scroller = host.querySelector('.md-scroll');
          const result = { doc: document.scrollingElement.scrollWidth, scroll: scroller.scrollWidth, client: scroller.clientWidth, code: getComputedStyle(host.querySelector('.md-code code')).overflowX };
          host.remove();
          return result;
        }, REPLY);
        assert.ok(bare.doc <= 375, `a to-do body pushes the page sideways (${bare.doc}px)`);
        assert.ok(bare.scroll > bare.client, 'a to-do body\'s table does not scroll');
        assert.equal(bare.code, 'auto');
      }
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── Desktop: tables that fit the column (all three here) still do — no scrolling, no fade.
    {
      const { context, page } = await open({ width: 1280, height: 900 });
      const m = await measure(page);
      for (const name of ['table', 'narrow', 'typical'])
        assert.equal(m[name].scrollWidth, m[name].clientWidth, `the ${name} table scrolls on a desktop (${JSON.stringify(m[name])})`);
      assert.ok(m.docScroll <= m.viewport);
      // Values stay whole; a header may wrap between its words where that lets the table fit.
      assert.deepEqual(m.squeezed.filter((cell) => !cell.header), []);
      await context.close();
    }
    console.log('markdown-wide-content: ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
