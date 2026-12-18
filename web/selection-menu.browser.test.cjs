// The selection menu (web/selection-share.js) on the console: it appears
// beside a real selection in the conversation or a file, never for tiny ones,
// in the composer or on a select-all; Esc and click-away dismiss it; Tab
// reaches it. Copy puts the selection's Markdown and HTML on the clipboard,
// while Ctrl/Cmd+C stays the browser's own. Screenshot puts a PNG on the
// clipboard through a ClipboardItem made in the click and holding a promise
// (what Safari needs), then offers Download; the card shows only the
// selection and its source line, never an address, e-mail or token.
// Run: node web/selection-menu.browser.test.cjs (light, phone) and selection-menu-dark.browser.test.cjs
// (SHOTS=dir also saves screenshots)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fakeConsole, launch } = require('../tests/helpers/fake-console.cjs');

const T0 = Date.parse('2026-12-16T14:02:00Z');
const SHOTS = process.env.SHOTS || '';
// The dark page runs from selection-menu-dark.browser.test.cjs: each file stays well inside the suite's 20 s.
const SCHEMES = process.env.SELECTION_MENU_SCHEME ? [process.env.SELECTION_MENU_SCHEME] : ['light'];
const PHONE = !process.env.SELECTION_MENU_SCHEME;
const answer = [
  '## Plan',
  '',
  '1. **Pick the learning rate** $\\eta = \\sqrt{8\\ln K / T}$.',
  '2. Update every weight:',
  '   - multiply by $e^{-\\eta \\ell}$',
  '   - renormalize',
  '3. Sample an expert. See [the report](https://reports.example.com/r?token=s3cr3tT0ken123456789abc) for runs.',
  '',
  '```ts',
  'export function hedge(losses: number[][], eta: number): number[] {',
  '  const w = losses[0].map(() => 1);',
  '  return w;',
  '}',
  '```',
  '',
  '| Rounds | Bound |',
  '| ---: | ---: |',
  '| 100 | 0.30 |',
  '| 10 000 | 0.03 |',
].join('\n');
const messages = [
  { id: 'm0', role: 'user', author: 'user:u', text: 'Why does Hedge get vanishing regret?', ts: T0 },
  { id: 'a1', role: 'agent', text: answer, ts: T0 + 90_000 },
];
const FILE = 'export function hedge(eta: number) {\n  const w = [1, 1];\n  return w;\n}\n';

async function open(browser, scheme, viewport, mobile = false) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport, colorScheme: scheme, deviceScaleFactor: SHOTS ? 2 : 1,
    ...(mobile ? { isMobile: true, hasTouch: true } : {}) });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'https://tavya.io' });
  const project = { id: 'p', organizationId: 'o', name: 'Research', config: {} };
  // A title holding an address and an e-mail: the card's footer must still say neither.
  const title = 'Hedge regret notes bob@example.com https://x.example/s?token=zzz';
  const task = { id: 't', projectId: 'p', num: 1501, title, workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'waiting' } };
  const view = { taskId: 't', num: 1501, title, stage: 'do', status: 'waiting', workflow: 'software-dev', messages, actions: [{ name: 'followUp', label: 'Send', enabled: true }] };
  await fakeConsole(context, { origin: 'https://tavya.io', project, tasks: [task], async api(p, request, url) {
    // As on tavya.io: hosted, the site called tavya, the card's wordmark its address.
    if (p === '/api/meta') return { siteName: 'tavya', hosted: true, consoleRevision: 'one', agent: { provider: 'mock' }, worldProviders: [] };
    if (p === '/api/tasks/t') return view;
    if (p.endsWith('/events')) return [];
    if (p === '/api/projects/p/files') {
      const at = url.searchParams.get('path') || '';
      if (at === 'src/hedge.ts') return { kind: 'file', path: at, size: FILE.length, source: { kind: 'repository', branch: 'main', commit: 'a1b2c3d4e5' } };
      return { kind: 'directory', path: at, entries: [] };
    }
    return undefined;
  } });
  await context.route('**/api/projects/p/files/raw**', (route) => route.fulfill({ contentType: 'text/plain; charset=utf-8', body: FILE }));
  // MathJax is fetched from a CDN: kept offline here, so math shows as its TeX (as it does offline).
  if (!SHOTS) await context.route('https://cdn.jsdelivr.net/**', (route) => route.abort());
  context.setDefaultTimeout(10000);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('https://tavya.io/org/research');
  await page.locator('[data-id="t"] .row-link').click();
  await page.locator('#ck-thread .msg.agent .md-table').waitFor();
  return { context, page, errors };
}

/** Drag the mouse from the start of `from` to the end of `to` (texts in the thread). */
async function drag(page, from, to, root = '#ck-thread') {
  const points = await page.evaluate(([from, to, root]) => {
    const area = document.querySelector(root);
    // Text may run across elements (highlighted code): find it in the area's text, then its node.
    const nodes = [];
    const walker = document.createTreeWalker(area, NodeFilter.SHOW_TEXT);
    let all = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) { nodes.push([node, all.length]); all += node.data; }
    const nodeAt = (offset) => { let i = nodes.length - 1; while (i > 0 && nodes[i][1] > offset) i--; return [nodes[i][0], offset - nodes[i][1]]; };
    const locate = (needle, end) => {
      const at = all.indexOf(needle);
      if (at < 0) throw new Error(`no ${needle}`);
      const [node, offset] = nodeAt(end ? at + needle.length - 1 : at);
      const range = document.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + 1);
      const rect = range.getBoundingClientRect();
      return { x: end ? rect.right - 1 : rect.left + 1, y: rect.top + rect.height / 2 };
    };
    // Bring the start into view first: the mouse can only reach what shows.
    const at = all.indexOf(from);
    if (at >= 0) nodeAt(at)[0].parentElement.scrollIntoView({ block: 'center' });
    return [locate(from, false), locate(to, true)];
  }, [from, to, root]);
  await page.mouse.move(points[0].x, points[0].y);
  await page.mouse.down();
  await page.mouse.move((points[0].x + points[1].x) / 2, (points[0].y + points[1].y) / 2, { steps: 4 });
  await page.mouse.move(points[1].x, points[1].y, { steps: 4 });
  await page.mouse.up();
}
const menu = (page) => page.locator('.sel-menu');
const shown = (page) => page.evaluate(() => { const m = document.querySelector('.sel-menu'); return !!m && !m.hidden && m.style.visibility !== 'hidden'; });
const settle = (page) => page.waitForTimeout(450);

(async () => {
  const browser = await launch();
  try {
    for (const scheme of SCHEMES) {
      const { context, page, errors } = await open(browser, scheme, { width: 1280, height: 900 });
      await page.evaluate(() => { const t = document.querySelector('#ck-thread'); t.scrollTop = t.scrollHeight; });

      // A selection from the middle of item 2 into the code block: the menu, beside where the pointer let go.
      await drag(page, 'Update every', 'map(() => 1);');
      await menu(page).waitFor();
      const box = await page.evaluate(() => {
        const m = document.querySelector('.sel-menu').getBoundingClientRect();
        const rects = [...getSelection().getRangeAt(0).getClientRects()].filter((r) => r.width > 0);
        const last = rects.at(-1);
        const buttons = [...document.querySelectorAll('.sel-menu .sel-btn')];
        return { top: m.top, left: m.left, right: m.right, lastBottom: last.bottom, lastRight: last.right,
          labels: buttons.map((b) => b.getAttribute('aria-label')), titles: buttons.map((b) => b.title), words: buttons.map((b) => b.textContent.trim()) };
      });
      assert.deepEqual(box.labels, ['Copy as Markdown', 'Copy as image'], `${scheme}: two actions`);
      assert.deepEqual(box.titles, ['Copy as Markdown', 'Copy as image'], `${scheme}: their names are tooltips`);
      assert.deepEqual(box.words, ['', ''], `${scheme}: icons, not words`);
      assert.ok(box.top >= box.lastBottom && box.top - box.lastBottom < 20, `${scheme}: just below the selection's end (${box.top} vs ${box.lastBottom})`);
      assert.ok(box.left <= box.lastRight && box.right >= box.lastRight, `${scheme}: centred on where it ended`);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `menu-${scheme}.png`), clip: { x: box.left - 520, y: box.top - 260, width: 760, height: 340 } });

      // Copy: the selection's Markdown, and its HTML beside it.
      await page.locator('.sel-menu [data-sel="copy"]').click();
      await page.locator('.sel-menu [data-sel="copy"].done').waitFor();
      const copied = await page.evaluate(async () => {
        const [item] = await navigator.clipboard.read();
        return { types: item.types, text: await (await item.getType('text/plain')).text(), html: await (await item.getType('text/html')).text() };
      });
      assert.equal(copied.text, [
        '2. Update every weight:',
        '   - multiply by $e^{-\\eta \\ell}$',
        '   - renormalize',
        '3. Sample an expert. See [the report](https://reports.example.com/r?token=s3cr3tT0ken123456789abc) for runs.',
        '',
        '```ts',
        'export function hedge(losses: number[][], eta: number): number[] {',
        '  const w = losses[0].map(() => 1);',
        '```',
      ].join('\n'), `${scheme}: Copy gives the selection's Markdown`);
      assert.match(copied.html, /<ol start="2"><li>Update every weight:/, `${scheme}: and HTML for rich editors`);
      assert.match(copied.html, /\$e\^\{-\\eta \\ell\}\$/, `${scheme}: math as its TeX in the HTML`);
      await page.waitForTimeout(1000);
      assert.equal(await shown(page), false, `${scheme}: the menu goes once it copied`);

      // Ctrl/Cmd+C stays the browser's: the text as shown, not Markdown.
      await drag(page, 'Sample an expert', 'for runs.');
      await menu(page).waitFor();
      const native = await page.evaluate(() => getSelection().toString());
      await page.keyboard.press('ControlOrMeta+C');
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), native, `${scheme}: Ctrl+C copies the text as shown`);
      assert.ok(!native.includes('](https://'), `${scheme}: …without the Markdown link`);

      // Esc dismisses (the selection stays); a click elsewhere dismisses.
      await page.keyboard.press('Escape');
      assert.equal(await shown(page), false, `${scheme}: Esc hides the menu`);
      assert.ok(await page.evaluate(() => !getSelection().isCollapsed), `${scheme}: …and keeps the selection`);
      await drag(page, 'Why does Hedge', 'regret?');
      await menu(page).waitFor({ state: 'visible' });
      await page.mouse.click(1240, 880);
      await settle(page);
      assert.equal(await shown(page), false, `${scheme}: a click elsewhere hides it`);

      // Never for a tiny selection, in the composer, or for a select-all.
      await drag(page, 'Rounds', 'R');
      await settle(page);
      assert.equal(await shown(page), false, `${scheme}: one character is no selection to act on`);
      await page.locator('.ck-compose .followup-input').fill('draft words here');
      await page.locator('.ck-compose .followup-input').focus();
      await page.evaluate(() => document.querySelector('.ck-compose .followup-input').setSelectionRange(0, 11));
      await page.keyboard.press('Shift+End');
      await settle(page);
      assert.equal(await shown(page), false, `${scheme}: not in the composer`);
      await page.locator('#ck-thread').click({ position: { x: 5, y: 5 } });
      await page.keyboard.press('ControlOrMeta+A');
      await settle(page);
      assert.equal(await shown(page), false, `${scheme}: not for a select-all`);

      // Keyboard: Tab reaches the menu, arrows move along it, Enter acts, Esc gives focus back.
      await page.evaluate(() => {
        const cell = [...document.querySelectorAll('#ck-thread .md-table td')].find((td) => td.textContent === '10 000');
        const range = document.createRange();
        range.selectNodeContents(cell.closest('tr'));
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      });
      await menu(page).waitFor({ state: 'visible' });
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement.dataset.sel), 'copy', `${scheme}: Tab reaches the menu`);
      await page.keyboard.press('ArrowRight');
      assert.equal(await page.evaluate(() => document.activeElement.dataset.sel), 'shot', `${scheme}: → moves to Screenshot`);
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('Enter');
      await page.locator('.sel-menu [data-sel="copy"].done').waitFor();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '| Rounds | Bound |\n| ---: | ---: |\n| 10 000 | 0.03 |', `${scheme}: a table row comes with its header`);
      await page.keyboard.press('Escape');
      assert.equal(await shown(page), false, `${scheme}: Esc from the menu closes it`);

      // Screenshot: a ClipboardItem made in the click, holding a promise of the PNG (Safari's way, every browser's).
      await page.evaluate(() => {
        const Native = window.ClipboardItem;
        window.__items = [];
        let inClick = false;
        document.addEventListener('click', () => { inClick = true; }, true);
        window.addEventListener('click', () => { inClick = false; });
        window.ClipboardItem = function ClipboardItem(items, options) {
          window.__items.push({ inClick, types: Object.keys(items), promises: Object.values(items).map((value) => value instanceof Promise) });
          return new Native(items, options);
        };
        window.ClipboardItem.supports = Native.supports;
        // Each card as drawn: what it says, kept for the checks below.
        window.__cards = [];
        new MutationObserver((records) => records.forEach((record) => record.addedNodes.forEach((node) => {
          if (node.classList?.contains('shot-frame')) setTimeout(() => window.__cards.push({ html: node.innerHTML, foot: node.querySelector('.shot-foot')?.textContent, where: node.querySelector('.shot-where')?.textContent, who: node.querySelector('.shot-who')?.textContent, brand: node.querySelector('.shot-brand')?.textContent, links: node.querySelectorAll('a').length, width: node.querySelector('.shot-card').offsetWidth }), 0);
        }))).observe(document.body, { childList: true });
      });
      await drag(page, 'Update every', 'map(() => 1);');
      await menu(page).waitFor({ state: 'visible' });
      await page.locator('.sel-menu [data-sel="shot"]').click();
      await page.locator('.sel-menu.sel-result .sel-thumb img').waitFor({ timeout: 20000 });
      const items = await page.evaluate(() => window.__items);
      assert.deepEqual(items.at(-1), { inClick: true, types: ['image/png'], promises: [true] }, `${scheme}: the image's ClipboardItem is made in the click, holding a promise`);
      const png = await page.evaluate(async () => {
        const [item] = await navigator.clipboard.read();
        const blob = await item.getType('image/png');
        const bitmap = await createImageBitmap(blob);
        return { type: blob.type, width: bitmap.width, height: bitmap.height, ok: !!document.querySelector('.sel-menu .sel-ok') };
      });
      assert.equal(png.type, 'image/png', `${scheme}: a PNG is on the clipboard`);
      assert.ok(png.width >= 2 * 380 + 2 * 56 && png.height > 200, `${scheme}: drawn at 2× (${png.width}×${png.height})`);
      assert.ok(png.ok, `${scheme}: ✓ says it was copied`);
      const download = await page.locator('.sel-menu a.sel-btn[download]').evaluate((a) => ({ name: a.download, href: a.href, title: a.title }));
      assert.equal(download.name, 'tavya-1501.png', `${scheme}: Download beside it (the site's name and the task's number)`);
      assert.match(download.href, /^blob:/);
      assert.equal(download.title, 'Download');
      const card = (await page.evaluate(() => window.__cards)).at(-1);
      assert.ok(card, `${scheme}: a card was drawn`);
      assert.match(card.who, /^Agent · /, `${scheme}: the card says who`);
      assert.match(card.brand, /^tavya\.io$/, `${scheme}: and whose: the tavya.io wordmark`);
      assert.match(card.where, /^Research · #1501 Hedge regret notes$/, `${scheme}: and where`);
      for (const secret of [/https?:/, /@/, /token/i, /s3cr3t/, /example\.com/, /x\.example/]) assert.doesNotMatch(card.foot, secret, `${scheme}: no address, e-mail or token in the footer (${secret})`);
      assert.equal(card.links, 0, `${scheme}: a link in the card is just its text`);
      assert.doesNotMatch(card.html, /reports\.example\.com|s3cr3t|token=/, `${scheme}: the link's address appears nowhere in the card`);
      assert.match(card.html, /the report/, `${scheme}: its text does`);
      if (SHOTS) {
        await page.screenshot({ path: path.join(SHOTS, `copied-${scheme}.png`), clip: await page.locator('.sel-menu').evaluate((m) => { const r = m.getBoundingClientRect(); return { x: r.left - 420, y: r.top - 230, width: 700, height: r.height + 260 }; }) });
        fs.writeFileSync(path.join(SHOTS, `card-${scheme}.png`), Buffer.from(await page.evaluate(async () => {
          const blob = await (await navigator.clipboard.read())[0].getType('image/png');
          return [...new Uint8Array(await blob.arrayBuffer())];
        })));
      }
      await page.keyboard.press('Escape');

      // A file in Files: the selected lines, fenced in its language.
      await page.goto('https://tavya.io/org/research/files/src/hedge.ts');
      await page.locator('#files-body .files-source-view .files-line').first().waitFor();
      await drag(page, 'const w', 'return w;', '#files-body');
      await menu(page).waitFor({ state: 'visible' });
      await page.locator('.sel-menu [data-sel="copy"]').click();
      await page.locator('.sel-menu [data-sel="copy"].done').waitFor();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '```ts\n  const w = [1, 1];\n  return w;\n```', `${scheme}: a file's lines come fenced, indented as they are`);
      await drag(page, 'export function', 'return w;', '#files-body');
      await menu(page).waitFor({ state: 'visible' });
      await page.locator('.sel-menu [data-sel="shot"]').click();
      await page.locator('.sel-menu.sel-result .sel-thumb img').waitFor({ timeout: 20000 });
      const fileCard = (await page.evaluate(() => window.__cards ?? [])).at(-1);
      if (SHOTS) fs.writeFileSync(path.join(SHOTS, `card-file-${scheme}.png`), Buffer.from(await page.evaluate(async () => {
        const blob = await (await navigator.clipboard.read())[0].getType('image/png');
        return [...new Uint8Array(await blob.arrayBuffer())];
      })));
      assert.equal(fileCard, undefined, 'the page was reloaded: no spy');
      assert.equal(await page.locator('.sel-menu a[download]').getAttribute('download'), 'hedge.png', `${scheme}: a file's image is named after it`);

      assert.deepEqual(errors, [], `${scheme}: no page errors`);
      await context.close();
    }

    if (PHONE) {
      // A phone: our menu sits under the selection's end, clear of the handle, with 44 px targets; the OS callout is never blocked.
      const { context, page, errors } = await open(browser, 'light', { width: 390, height: 844 }, true);
      const prevented = await page.evaluate(() => {
        let blocked = 0;
        for (const type of ['contextmenu', 'selectstart', 'touchstart', 'touchend']) document.addEventListener(type, (event) => { setTimeout(() => { if (event.defaultPrevented) blocked++; }); });
        window.__blocked = () => blocked;
        const p = [...document.querySelectorAll('#ck-thread .msg.agent li')].find((li) => li.textContent.startsWith('Sample'));
        p.scrollIntoView({ block: 'center' });
        const range = document.createRange();
        range.setStart(p.firstChild, 0);
        range.setEnd(p.firstChild, 16);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        return 0;
      });
      await menu(page).waitFor({ state: 'visible', timeout: 3000 });
      const phone = await page.evaluate(() => {
        const m = document.querySelector('.sel-menu');
        const sel = getSelection().getRangeAt(0).getBoundingClientRect();
        const button = m.querySelector('.sel-btn').getBoundingClientRect();
        return { gap: m.getBoundingClientRect().top - sel.bottom, size: [button.width, button.height], touch: m.classList.contains('touch') };
      });
      assert.ok(phone.touch && phone.size[0] === 44 && phone.size[1] === 44, `a phone gets 44 px targets (${phone.size})`);
      assert.ok(phone.gap >= 24, `below the end handle, not on it (${phone.gap}px)`);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'phone.png') });
      await page.touchscreen.tap(30, 800);
      assert.equal(await page.evaluate(() => window.__blocked()), prevented, 'nothing of the OS’s own selection is prevented');
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`selection menu (${SCHEMES.join(', ')}${PHONE ? ', phone' : ''}): ok`);
})().catch((error) => { console.error(error); process.exit(1); });
