// Real browser: ← / → in the artifact viewer go to the previous / next file at
// once, whatever has focus in it, and leave alone what needs the arrows itself
// (a video, a text field). Opening it puts the focus on the file, not on ×.
//
// The regression (owner, 20 Dec): on tavya.io → lit up × and nothing moved;
// only after ~7 presses did the next file show. Each step waited on the
// server (POST /review-action answers which saved copy a file shows, seconds
// on a busy host), a press while it waited replaced that step from the file
// still shown, and × held the focus from opening, so the first key drew its ring.
// Here the server can be held: a step must show the next file without a round
// trip, and presses must add up while one loads.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fakeConsole, launch, taskView } = require('../tests/helpers/fake-console.cjs');

const WEB = __dirname;
const FILES = {
  'one.png': ['image/png', fs.readFileSync(path.join(WEB, 'brand', 'diamond', 'icon-192.png'))],
  'two.md': ['text/markdown', Buffer.from('# Two\n\nThe second file, with [a link](https://example.com/).\n')],
  'three.mp4': ['video/mp4', fs.readFileSync(path.join(WEB, 'media', 'tavya-launch.mp4'))],
  'four.pdf': ['application/pdf', fs.readFileSync(path.join(WEB, '..', 'tests', 'fixtures', 'thesis-sample.pdf'))],
};
const NAMES = Object.keys(FILES);
const actions = NAMES.map((name, i) => ({ kind: 'open', label: name, target: `out/${name}`, artifact: `a${i}` }));

(async () => {
  const browser = await launch();
  try {
    for (const phone of [false, true]) {
      const context = await browser.newContext({ serviceWorkers: 'block',
        ...(phone ? { viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true } : { viewport: { width: 1280, height: 860 } }) });
      context.setDefaultTimeout(8000);
      const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
      const task = { id: 't', projectId: 'p', num: 1, title: 'Arrows', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'review', status: 'waiting' } };
      const view = taskView(task, {
        num: 1, stage: 'review', status: 'waiting', waitingFor: { kind: 'human' }, reviewInfo: { caption: 'Step through them', actions },
        messages: [{ id: 'm0', role: 'user', text: 'Make it', ts: 1 }, { id: 'm1', role: 'agent', text: 'Done.', ts: 2 }],
        actions: [{ name: 'confirm', label: 'Finish', tip: 'Approve and merge the PR', enabled: true }, { name: 'followUp', enabled: true, args: ['text'] }],
        todos: { items: [{ id: 'evidence', section: 'info', title: 'Evidence', body: 'Attached.', owner: 'agent', createdBy: 'agent', createdAt: 1, updatedAt: 1, changedAt: 1, position: 1, attachments: actions }], reviewsForYou: [], unseen: 0 },
      });
      // Which saved copy a file shows: answered at once, or held until released.
      const asked = [];
      let hold = false, inflight = 0, againAttached = null;
      const held = [];
      const release = () => { hold = false; held.splice(0).forEach((go) => go()); };
      const resolveFile = async (body) => {
        const index = body.target !== undefined ? actions.findIndex((a) => a.target === body.target) : body.index;
        asked.push(index);
        inflight++;
        if (hold) await new Promise((go) => held.push(go));
        inflight--;
        const name = NAMES[index];
        if (againAttached === name) return { kind: 'open', url: `/saved/again/${name}`, external: false, name, artifact: `${actions[index].artifact}b`, mediaType: FILES[name][0], bytes: 30 };
        return { kind: 'open', url: `/saved/${name}`, external: false, name, artifact: actions[index].artifact, mediaType: FILES[name][0], bytes: FILES[name][1].length };
      };
      await fakeConsole(context, { project, tasks: [task], schema: [{ name: 'software-dev', params: [], stages: [] }], async api(p, req) {
        if (p === '/api/tasks/t') return view;
        if (p === '/api/tasks/t/review-action' || p === '/api/tasks/t/status/evidence/attachment') return resolveFile(req.postDataJSON());
      } });
      // The saved copies, and pdf.js beside the console (the gateway serves both).
      await context.route('http://console.test/saved/**', (route) => {
        const url = route.request().url(), name = url.split('/').pop();
        if (url.includes('/again/')) return route.fulfill({ contentType: FILES[name][0], body: '# Two, attached again\n' });
        return route.fulfill({ contentType: FILES[name][0], body: FILES[name][1] });
      });
      await context.route(/^http:\/\/console\.test\/(pdf-view\.js|vendor\/pdfjs\/.*)$/, (route) => {
        const file = path.join(WEB, new URL(route.request().url()).pathname);
        return fs.existsSync(file) ? route.fulfill({ path: file, contentType: file.endsWith('js') ? 'text/javascript' : undefined }) : route.fulfill({ status: 404, body: '' });
      });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto('http://console.test/org/workspace/tasks/1');

      const shown = () => page.evaluate(() => ({ name: document.querySelector('.artifact-reader-name')?.textContent,
        count: document.querySelector('.artifact-reader-count')?.textContent }));
      const showing = (name, count) => page.waitForFunction(([n, c]) => document.querySelector('.artifact-reader-name')?.textContent === n
        && document.querySelector('.artifact-reader-count')?.textContent === c && !document.querySelector('.artifact-reader[aria-busy]'), [name, count]);
      const focused = () => page.evaluate(() => document.activeElement?.className || document.activeElement?.tagName);
      // The server answers everything asked so far (the files either side of the one shown load ahead).
      const settle = async () => {
        release();
        for (let quiet = 0, i = 0; quiet < 4 && i < 160; i++) { await page.waitForTimeout(50); quiet = inflight ? 0 : quiet + 1; }
        assert.equal(inflight, 0, 'nothing left loading');
      };

      // ── From the Review card in the conversation.
      const tile = page.locator('#review-actions .review-action[data-idx="0"]');
      await tile.waitFor();
      await tile.click();
      await page.locator('dialog.artifact-reader').waitFor();
      await showing('one.png', '1 / 4');
      assert.equal(await focused(), 'artifact-reader-content', 'the file has the focus, not ×');
      await settle();
      assert.ok([1, 3].every((index) => asked.includes(index)), `the files either side load ahead (asked ${asked})`);
      // The server stops answering: what is stepped to next must already be here.
      hold = true;
      await page.keyboard.press('ArrowRight');
      await showing('two.md', '2 / 4');
      await page.locator('dialog.artifact-reader .artifact-reader-content h1', { hasText: 'Two' }).waitFor();
      assert.equal(await page.locator('.artifact-reader-close:focus-visible').count(), 0, '× never lights up');
      // What shows is still asked as it opens: attached again meanwhile, the new copy replaces the one loaded ahead.
      againAttached = 'two.md';
      await settle();
      await page.locator('dialog.artifact-reader .artifact-reader-content h1', { hasText: 'Two, attached again' }).waitFor();
      againAttached = null;
      hold = true;
      await page.keyboard.press('ArrowLeft');
      await showing('one.png', '1 / 4');

      // Focus on × steps too (Esc still closes; below).
      await settle();
      hold = true;
      await page.locator('.artifact-reader-close').focus();
      await page.keyboard.press('ArrowLeft');
      await showing('four.pdf', '4 / 4');
      assert.equal(await focused(), 'icon-btn artifact-reader-close', '× keeps the focus it was given');
      await page.keyboard.press('ArrowRight');
      await showing('one.png', '1 / 4');

      // While a file loads, every press counts: three → land on the fourth file, and the count says so at once.
      await settle();
      hold = true;
      for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight');
      assert.equal((await shown()).count, '4 / 4', 'the place moves with each press');
      release();
      await showing('four.pdf', '4 / 4');

      // Focus on another header button (‹ › on a desktop; the name on a phone, whose tools fold into ⋯).
      const header = page.locator(phone ? '.artifact-reader-name' : '.artifact-reader-steps [data-step="1"]');
      await header.focus();
      await page.keyboard.press('ArrowLeft');
      await showing('three.mp4', '3 / 4');

      // A video keeps its arrows (it seeks).
      const video = page.locator('dialog.artifact-reader video');
      await video.waitFor();
      await video.focus();
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowLeft');
      await page.waitForTimeout(300);
      assert.deepEqual(await shown(), { name: 'three.mp4', count: '3 / 4' }, 'arrows on the video are the video’s');

      // A text field keeps its arrows: the PDF's page number moves its caret (a desktop's header; a phone's sheet has none).
      await page.locator('.artifact-reader-content').focus();
      await page.keyboard.press('ArrowRight');
      await showing('four.pdf', '4 / 4');
      if (!phone) {
        const pageBox = page.locator('dialog.artifact-reader .pdf-page input');
        await page.waitForFunction(() => document.querySelector('dialog.artifact-reader .pdf-page input')?.value === '1');
        await pageBox.focus();
        await pageBox.evaluate((input) => input.setSelectionRange(1, 1));
        await page.keyboard.press('ArrowLeft');
        assert.equal(await pageBox.evaluate((input) => input.selectionStart), 0, 'the caret moved');
        await page.waitForTimeout(300);
        assert.deepEqual(await shown(), { name: 'four.pdf', count: '4 / 4' }, 'arrows in a text field are the field’s');
      }

      // A link in the file that had the focus is replaced by the next file: the focus stays in the viewer.
      await page.locator('.artifact-reader-content').focus();
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('ArrowLeft');
      await showing('two.md', '2 / 4');
      await page.locator('.artifact-reader-content a').focus();
      await page.keyboard.press('ArrowRight');
      await showing('three.mp4', '3 / 4');
      assert.equal(await page.evaluate(() => !!document.activeElement?.closest('dialog.artifact-reader')), true, 'focus stays in the viewer');
      await page.keyboard.press('ArrowRight');
      await showing('four.pdf', '4 / 4');

      // Esc closes it, from anywhere in it.
      await page.locator('.artifact-reader-close').focus();
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('dialog.artifact-reader'));
      assert.match(page.url(), /\/tasks\/1$/, 'Esc closed the viewer, not the task');

      // ── The same viewer from the Status tab: its Review files at the bottom, and an item's attachments.
      const stepsOnce = async () => {
        await page.locator('dialog.artifact-reader').waitFor();
        await showing('one.png', '1 / 4');
        assert.equal(await focused(), 'artifact-reader-content');
        await page.keyboard.press('ArrowRight');
        await showing('two.md', '2 / 4');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog.artifact-reader'));
      };
      await page.goto('http://console.test/org/workspace/tasks/1/status');
      await page.locator('#status-foot .review-action[data-idx="0"]').click();
      await stepsOnce();
      await page.locator('#todo-ov-list .todo-ov-item[data-todo-id="evidence"] .status-att-clip').click();
      await stepsOnce();
      if (!phone) {
        // The rail's Status card beside the conversation.
        await page.goto('http://console.test/org/workspace/tasks/1');
        await page.locator('#task-status .todo-item[data-todo-id="evidence"] .status-att-clip').click();
        await stepsOnce();
      }

      assert.deepEqual(errors, []);
      await context.close();
    }
    console.log('Artifact viewer keys browser test: ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
