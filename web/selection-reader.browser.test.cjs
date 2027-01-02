// Select text → Copy / Screenshot in a previewed document (web/selection-share.js),
// not only in the conversation and Files: the file viewer (a Review file, a
// gallery's), a Memory page and a task's working memory. In the viewer (a modal
// <dialog>: the top layer, everything outside it inert) the menu and the image
// must show inside the dialog and answer clicks; Esc dismisses the menu, not the
// viewer; ← → in the menu do not step to the next file; the menu never covers
// the viewer's toolbar. Copy gives the exact source for the whole file and
// Markdown for part of it (a sublist item of a loose list stays an item, not
// "2. - …"); a text file copies as code; an image gets nothing. The card's
// footer names the file and where it is from.
// Run: node web/selection-reader.browser.test.cjs (SHOTS=dir saves the menu and
// the card in the viewer, light and dark, 1280 px and 390 px).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fakeConsole, launch, taskView } = require('../tests/helpers/fake-console.cjs');

const SHOTS = process.env.SHOTS || '';
const WEB = __dirname;
const REPORT = [
  '# Chronology',
  '',
  '1. **The Kāṇvas.** The patch should go to the Kāṇvas.',
  '2. **The Sātavāhanas begin c. 120–100 BCE** and **Khāravela reigns c. 60–40 BCE**. What decides it:',
  '',
  '   - **(e) The Nanda passage** (l. 6). It reads *naṃdarāja-ti-vasa-sata-oghāṭitaṃ*: the number dates the canal, not Khāravela\'s act. Leans short.',
  '   - **(g) Other evidence.** This is what tips it. Moderate to strong.',
  '3. **The chart** (§3): the same letters side by side.',
  '',
].join('\n');
const CODE = 'export function hedge(losses: number[][]): number[] {\n  const w = losses[0].map(() => 1);\n  return w;\n}\n';
const FILES = {
  'README.md': ['text/markdown', Buffer.from(REPORT)],
  'hedge.ts': ['text/plain', Buffer.from(CODE)],
  'one.png': ['image/png', fs.readFileSync(path.join(WEB, 'brand', 'diamond', 'icon-192.png'))],
};
const NAMES = Object.keys(FILES);
const actions = NAMES.map((name, i) => ({ kind: 'open', label: name, target: `out/${name}`, artifact: `a${i}` }));
const TITLE = 'Early Sātavāhana–Khāravela–Śuṅga chronology: all the evidence, side-by-side epigraphy chart, independent palaeographic judgement (report)';
const NOTES = '## Plan\n\n- Read the **Nānāghāṭ** record\n- Compare the letters\n';
const MEMORY = '# Dating rules\n\nA reign is dated from its **first inscription**, not from a king-list.\n';

async function open(browser, { width, height, phone = false, scheme = 'light' }) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width, height }, colorScheme: scheme, locale: 'en-US', timezoneId: 'UTC',
    deviceScaleFactor: SHOTS ? 2 : 1, ...(phone ? { isMobile: true, hasTouch: true } : {}) });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'https://tavya.io' });
  context.setDefaultTimeout(10000);
  const project = { id: 'p', organizationId: 'o', name: 'xatra', config: {} };
  const task = { id: 't', projectId: 'p', num: 64, title: TITLE, workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'review', status: 'waiting' } };
  const view = taskView(task, { num: 64, stage: 'review', status: 'waiting', waitingFor: { kind: 'human' }, longRunning: true,
    reviewInfo: { caption: 'The report', actions },
    messages: [{ id: 'm0', role: 'user', text: 'Date them', ts: 1 }, { id: 'm1', role: 'agent', text: 'Done.', ts: 2 }],
    actions: [{ name: 'confirm', label: 'Finish', enabled: true }, { name: 'followUp', enabled: true, args: ['text'] }] });
  await fakeConsole(context, { origin: 'https://tavya.io', project, tasks: [task], schema: [{ name: 'software-dev', params: [], stages: [] }], api(p, req, url) {
    if (p === '/api/meta') return { siteName: 'tavya', hosted: true, consoleRevision: 'one', agent: { provider: 'mock' }, worldProviders: [] };
    if (p === '/api/tasks/t') return view;
    if (p === '/api/tasks/t/events') return { events: [], turns: [], from: 0, seq: 0 };
    if (p === '/api/tasks/t/agent-notes') return { exists: true, content: NOTES, revision: 'r1', agent: 'do', path: 'tasks/64/notes', projectId: 'p' };
    if (p === '/api/tasks/t/review-action') {
      const body = req.postDataJSON();
      const index = body.target !== undefined ? actions.findIndex((a) => a.target === body.target) : body.index;
      const name = NAMES[index];
      return { kind: 'open', url: `/saved/${name}`, external: false, name, artifact: actions[index].artifact, mediaType: FILES[name][0], bytes: FILES[name][1].length };
    }
    if (p === '/api/projects/p/wiki') {
      if (url.searchParams.get('path')) return { page: { path: 'rules/dating', name: 'Dating rules', kind: 'memory', content: MEMORY, labels: [] }, view: { writable: true } };
      return { toc: { children: [{ kind: 'memory', name: 'Dating rules', path: 'rules/dating' }] }, unconditional: [], tocText: '', view: { writable: true } };
    }
    if (p.startsWith('/api/projects/p/wiki/')) return {};
    return undefined;
  } });
  await context.route('https://tavya.io/saved/**', (route) => {
    const name = route.request().url().split('/').pop();
    return route.fulfill({ contentType: FILES[name][0], body: FILES[name][1] });
  });
  await context.route('https://cdn.jsdelivr.net/**', (route) => route.abort());
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  // Each card the Screenshot button builds: its footer and head, read as it is drawn.
  await context.addInitScript(() => {
    window.cards = [];
    addEventListener('DOMContentLoaded', () => new MutationObserver((records) => records.forEach((record) => record.addedNodes.forEach((node) => {
      if (node.classList?.contains('shot-frame')) window.cards.push(node);
    }))).observe(document.body, { childList: true }));
    window.lastCard = () => {
      const frame = window.cards.at(-1);
      const text = (selector) => frame?.querySelector(selector)?.textContent.trim() || '';
      return { who: text('.shot-who'), where: text('.shot-where'), head: text('.shot-path'), body: text('.shot-content') };
    };
  });
  await page.goto('https://tavya.io/org/xatra/tasks/64');
  return { context, page, errors };
}

/** Selects in `root` (a selector, inside the open dialog if any) from the start of `from` to the end of `to`. */
const select = (page, root, from, to) => page.evaluate(([root, from, to]) => {
  const el = document.querySelector(root);
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let start, end;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!start && node.data.includes(from)) start = [node, node.data.indexOf(from)];
    if (start && node.data.includes(to)) { end = [node, node.data.indexOf(to) + to.length]; break; }
  }
  if (!start || !end) throw new Error(`no ${from} … ${to} in ${root}`);
  el.closest('.artifact-reader-content, #wiki-pane, #agent-notes')?.scrollTo?.(0, 0);
  start[0].parentElement.scrollIntoView({ block: 'center' });
  const range = document.createRange();
  range.setStart(...start);
  range.setEnd(...end);
  getSelection().removeAllRanges();
  getSelection().addRange(range);
}, [root, from, to]);
const selectAll = (page, root) => page.evaluate((root) => {
  const range = document.createRange();
  range.selectNodeContents(document.querySelector(root));
  getSelection().removeAllRanges();
  getSelection().addRange(range);
}, root);
const menu = (page) => page.locator('.sel-menu:not([hidden])');
const copied = (page) => page.evaluate(() => globalThis.TavyaSelection.markdown());
const overlay = (page) => page.locator('.shot-overlay');
/** Where the menu is, whether a click on it reaches it, and whether it sits in the dialog and clear of the toolbar. */
const menuPlace = (page) => page.evaluate(() => {
  const el = document.querySelector('.sel-menu:not([hidden])');
  const box = el.getBoundingClientRect();
  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  const dialog = document.querySelector('dialog.artifact-reader[open]');
  const header = dialog?.querySelector('.artifact-reader-header').getBoundingClientRect();
  return { inDialog: !!dialog?.contains(el), reachable: !!hit?.closest('.sel-menu'), clearOfToolbar: !header || box.top >= header.bottom || box.bottom <= header.top,
    inView: box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth };
});
const count = (page) => page.locator('.artifact-reader-count').innerText();

async function openReader(page) {
  const tile = page.locator('#review-actions .review-action[data-idx="0"]');
  await tile.waitFor();
  await tile.click();
  await page.locator('dialog.artifact-reader .artifact-reader-content h1').waitFor();
}

(async () => {
  const browser = await launch();
  try {
    // ── Desktop: the file viewer over a Review file.
    {
      const { context, page, errors } = await open(browser, { width: 1280, height: 800 });
      await openReader(page);
      assert.equal(await count(page), '1 / 3');
      const content = 'dialog.artifact-reader .artifact-reader-content';

      // Part of a sublist item of a loose list: that item, not "2. - …".
      await select(page, content, '(e) The Nanda', 'Leans short.');
      await menu(page).waitFor();
      assert.equal(await copied(page), '- **(e) The Nanda passage** (l. 6). It reads *naṃdarāja-ti-vasa-sata-oghāṭitaṃ*: the number dates the canal, not Khāravela\'s act. Leans short.',
        'a sublist item copies as an item of its own');
      const place = await menuPlace(page);
      assert.deepEqual(place, { inDialog: true, reachable: true, clearOfToolbar: true, inView: true }, `the menu shows in the viewer and answers clicks (${JSON.stringify(place)})`);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'reader-menu-1280-light.png') });

      // ← → move between the menu's buttons; the viewer stays on its file.
      await page.keyboard.press('Tab');
      await page.keyboard.press('ArrowRight');
      assert.equal(await page.evaluate(() => document.activeElement?.dataset.sel), 'shot', '→ moves to Screenshot');
      assert.equal(await count(page), '1 / 3', '…and does not step to the next file');

      // Screenshot: the image shows inside the viewer, in front of it, and says Copied.
      await page.keyboard.press('Enter');
      await overlay(page).locator('.shot-status').waitFor({ timeout: 20000 });
      assert.equal(await overlay(page).locator('.shot-status').innerText(), 'Copied');
      const layers = await page.evaluate(() => {
        const root = document.querySelector('.shot-overlay');
        const close = root.querySelector('.shot-close').getBoundingClientRect();
        return { inDialog: !!root.closest('dialog.artifact-reader'), hit: !!document.elementFromPoint(close.left + close.width / 2, close.top + close.height / 2)?.closest('.shot-close') };
      });
      assert.deepEqual(layers, { inDialog: true, hit: true }, 'the image shows in front of the viewer and answers clicks');
      assert.deepEqual(await page.evaluate(() => lastCard()), { who: 'README.md', where: 'xatra · #64 Early Sātavāhana–Khāravela–Śuṅga chronology', head: '',
        body: '(e) The Nanda passage (l. 6). It reads naṃdarāja-ti-vasa-sata-oghāṭitaṃ: the number dates the canal, not Khāravela\'s act. Leans short.' },
      'the card names the file and its task; a long title ends at its colon');
      assert.equal(await overlay(page).locator('a[download]').getAttribute('download'), 'README.png', 'Download is named after the file');
      if (SHOTS) { await page.waitForTimeout(250); await page.screenshot({ path: path.join(SHOTS, 'reader-card-1280-light.png') }); }
      // Tab stays in the image; ← → do not step the viewer behind it; Esc closes the image, not the viewer.
      await page.keyboard.press('Tab');
      await page.keyboard.press('ArrowRight');
      assert.equal(await count(page), '1 / 3', '→ over the image does not step the viewer');
      await page.keyboard.press('Escape');
      assert.equal(await overlay(page).count(), 0, 'Esc closes the image');
      assert.equal(await page.locator('dialog.artifact-reader[open]').count(), 1, '…and leaves the viewer open');

      // Esc with the menu showing: the menu goes, the viewer stays; a second Esc closes the viewer.
      await select(page, content, 'Other evidence', 'what tips it');
      await menu(page).waitFor();
      await page.keyboard.press('Escape');
      assert.equal(await menu(page).count(), 0, 'Esc dismisses the menu');
      assert.equal(await page.locator('dialog.artifact-reader[open]').count(), 1, '…not the viewer');

      // The whole file: its exact source.
      await selectAll(page, content);
      await menu(page).waitFor();
      assert.equal(await copied(page), REPORT.trim(), 'the whole file copies its exact source');

      // A selection near the top, scrolled: the menu stays below the toolbar, inside the file.
      await page.evaluate((c) => { const el = document.querySelector(c); el.style.maxHeight = '180px'; el.scrollTop = 0; }, content);
      await page.evaluate((c) => {
        const el = document.querySelector(c);
        const h1 = el.querySelector('h1');
        const range = document.createRange();
        range.selectNodeContents(h1);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        // Made upward: the menu would go above the first line, over the toolbar.
        getSelection().setBaseAndExtent(h1.firstChild, h1.firstChild.length, h1.firstChild, 0);
      }, content);
      await menu(page).waitFor();
      assert.equal((await menuPlace(page)).clearOfToolbar, true, 'the menu never covers the viewer’s toolbar');

      // A text file: code, with its language and lines; its card is headed by its path and lines.
      await page.evaluate(() => getSelection().removeAllRanges());
      await page.locator(content).focus();
      await page.keyboard.press('ArrowRight');
      await page.locator('dialog.artifact-reader .reader-code').waitFor();
      assert.equal(await count(page), '2 / 3');
      await select(page, 'dialog.artifact-reader .reader-code', 'const w', 'return w;');
      await menu(page).waitFor();
      assert.equal(await copied(page), '```ts\n  const w = losses[0].map(() => 1);\n  return w;\n```', 'a text file copies as code, indentation kept');
      await selectAll(page, 'dialog.artifact-reader .reader-code');
      assert.equal(await copied(page), `\`\`\`ts\n${CODE.trimEnd()}\n\`\`\``, 'the whole file, exactly');
      await select(page, 'dialog.artifact-reader .reader-code', 'const w', 'return w;');
      await menu(page).locator('[data-sel="shot"]').click();
      await overlay(page).locator('.shot-status').waitFor({ timeout: 20000 });
      const code = await page.evaluate(() => lastCard());
      assert.equal(code.head, 'out/hedge.tslines 2–3', 'the card is headed by its path and lines');
      assert.equal(code.where, 'xatra · #64 Early Sātavāhana–Khāravela–Śuṅga chronology');
      await overlay(page).locator('.shot-close').click();

      // An image: nothing new.
      await page.evaluate(() => getSelection().removeAllRanges());
      await page.locator(content).focus();
      await page.keyboard.press('ArrowRight');
      await page.locator('dialog.artifact-reader .artifact-reader-content img').waitFor();
      await selectAll(page, content);
      await page.waitForTimeout(400);
      assert.equal(await menu(page).count(), 0, 'no menu over an image');
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('dialog.artifact-reader[open]').count(), 0, 'Esc still closes the viewer');

      // The task's working memory, in its rail.
      await page.locator('#agent-notes .notes-body').waitFor();
      await select(page, '#agent-notes .notes-body', 'Read the', 'record');
      await menu(page).waitFor();
      assert.equal(await copied(page), '- Read the **Nānāghāṭ** record');
      await selectAll(page, '#agent-notes .notes-body');
      assert.equal(await copied(page), NOTES.trim(), 'all of it: its exact source');
      await menu(page).locator('[data-sel="shot"]').click();
      await overlay(page).locator('.shot-status').waitFor({ timeout: 20000 });
      const notes = await page.evaluate(() => lastCard());
      assert.deepEqual([notes.who, notes.where], ['Working memory', 'xatra · #64 Early Sātavāhana–Khāravela–Śuṅga chronology']);
      await page.keyboard.press('Escape');

      // A Memory page.
      await page.goto('https://tavya.io/org/xatra/memory#rules/dating');
      await page.locator('#wiki-pane .wiki-md p').waitFor();
      await select(page, '#wiki-pane .wiki-md', 'dated from', 'inscription');
      await menu(page).waitFor();
      assert.equal(await copied(page), 'dated from its **first inscription**');
      await selectAll(page, '#wiki-pane .wiki-md');
      assert.equal(await copied(page), MEMORY.trim(), 'the whole page: its exact text');
      await menu(page).locator('[data-sel="shot"]').click();
      await overlay(page).locator('.shot-status').waitFor({ timeout: 20000 });
      const memory = await page.evaluate(() => lastCard());
      assert.deepEqual([memory.who, memory.where], ['Dating rules', 'xatra · Memory']);
      await page.keyboard.press('Escape');
      // Editing it: its textarea and its draft's Preview get no menu.
      await page.locator('#wiki-page-edit').click();
      await page.locator('#wiki-tab-preview').click();
      await page.locator('#wiki-preview p').waitFor();
      await selectAll(page, '#wiki-preview');
      await page.waitForTimeout(400);
      assert.equal(await menu(page).count(), 0, 'no menu on a draft being edited');
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── Dark and a phone: the menu and the card in the viewer (the screenshots for the PR).
    for (const [width, height, phone] of [[1280, 800, false], [390, 844, true]]) {
      for (const scheme of ['light', 'dark']) {
        if (!SHOTS && (scheme === 'light' || !phone) && !(phone && scheme === 'light')) continue;
        const { context, page, errors } = await open(browser, { width, height, phone, scheme });
        await openReader(page);
        await select(page, 'dialog.artifact-reader .artifact-reader-content', '(e) The Nanda', 'Leans short.');
        await menu(page).waitFor();
        const place = await menuPlace(page);
        assert.deepEqual(place, { inDialog: true, reachable: true, clearOfToolbar: true, inView: true }, `${width} ${scheme}: the menu shows in the viewer (${JSON.stringify(place)})`);
        if (phone) assert.deepEqual(await menu(page).locator('.sel-btn').first().evaluate((b) => [b.offsetWidth, b.offsetHeight]), [44, 44], 'touch-sized');
        const tag = `${width}-${scheme}`;
        if (SHOTS && (phone || scheme === 'dark')) await page.screenshot({ path: path.join(SHOTS, `reader-menu-${tag}.png`) });
        await menu(page).locator('[data-sel="shot"]')[phone ? 'tap' : 'click']();
        await overlay(page).locator('.shot-status').waitFor({ timeout: 20000 });
        assert.ok(await overlay(page).evaluate((el) => !!el.closest('dialog.artifact-reader')), 'the image shows in the viewer');
        if (SHOTS && (phone || scheme === 'dark')) { await page.waitForTimeout(250); await page.screenshot({ path: path.join(SHOTS, `reader-card-${tag}.png`) }); }
        assert.deepEqual(errors, []);
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log('selection in previewed documents: ok');
})().catch((error) => { console.error(error); process.exit(1); });
