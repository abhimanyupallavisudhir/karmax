// Text boxes that fit their text (KarmaxMarkdown.watchTextBoxes): an agent
// form's paragraph grows as it is written in and shrinks as text goes, and a
// height its grip gave it outlives the conversation's live repaints — as the
// same field while the agent works (text, caret, focus and a phone keyboard's
// word being composed stay), and as the box drawn again in its place (the tab
// left and opened again; an app's question, whose card every repaint redraws).
// Run: node web/text-boxes.browser.test.cjs   (TEXT_BOX_SCREENSHOTS=<dir> also saves light, dark and phone screenshots)
const assert = require('node:assert/strict');
const shots = process.env.TEXT_BOX_SCREENSHOTS;
if (shots) require('node:fs').mkdirSync(shots, { recursive: true });
const { fakeConsole, launch } = require('../tests/helpers/fake-console.cjs');

const FORM = { title: 'Release notes', fields: [
  { name: 'notes', label: 'What changed for people?', type: 'paragraph', placeholder: 'A line or two' },
  { name: 'version', label: 'Version' }] };
const ELICIT = { fields: [{ name: 'reason', type: 'paragraph', label: 'Why archive these?', optional: false }], submit: 'Accept' };

// Drags `box` to ~80% of the window (past the growth limit, half the window),
// then checks that the height outlives `repaint` and that a longer text scrolls inside it.
async function expectTallGrip(page, box, repaint) {
  const height = () => box.evaluate((el) => el.getBoundingClientRect().height);
  const window = await page.evaluate(() => innerHeight);
  await box.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  const rect = await box.boundingBox();
  const target = Math.round(window * 0.8);
  await page.mouse.move(rect.x + rect.width - 3, rect.y + rect.height - 3);
  await page.mouse.down();
  await page.mouse.move(rect.x + rect.width - 3, rect.y + target - 3, { steps: 12 });
  await page.mouse.up();
  const tall = await height();
  assert.ok(Math.abs(tall - target) <= 12 && tall > window / 2 + 100, `dragged past the growth limit (${tall} of ${target})`);
  await repaint(5);
  assert.ok(Math.abs(await height() - tall) <= 1, `the dragged height outlives 5 repaints (${await height()} vs ${tall})`);
  await box.focus();
  await box.fill(Array.from({ length: 80 }, (_, i) => `Line ${i + 1}`).join('\n'));
  assert.ok(Math.abs(await height() - tall) <= 1, 'a longer text keeps the dragged height');
  const inside = await box.evaluate((el) => ({ overflows: el.scrollHeight > el.clientHeight + 1, atCaret: el.scrollTop + el.clientHeight >= el.scrollHeight - parseFloat(getComputedStyle(el).paddingBottom) - 2 }));
  assert.deepEqual(inside, { overflows: true, atCaret: true }, 'and scrolls inside, showing the caret');
}

(async () => {
  const browser = await launch();
  try {
    const run = async ({ theme = 'light', phone = false } = {}) => {
      const viewport = phone ? { width: 390, height: 844 } : { width: 1280, height: 900 };
      const context = await browser.newContext({ serviceWorkers: 'block', viewport, ...(phone ? { isMobile: true, hasTouch: true } : {}) });
      await context.addInitScript((value) => localStorage.setItem('karmax-theme', value), theme);
      const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
      const task = { id: 't', projectId: 'p', num: 1, title: 'Ship 2.4', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'active' } };
      const schema = [{ name: 'software-dev', params: [], stages: [{ key: 'do', label: 'Working' }] }];
      const view = { taskId: 't', projectId: 'p', title: task.title, workflow: 'software-dev', stage: 'do', status: 'active', state: {}, approvalRequests: 1,
        actions: [{ name: 'followUp', label: 'Send', enabled: true, args: ['text'] }], agentTurn: { turnId: 'turn-1', role: 'do', state: 'running' },
        messages: [{ id: 'm1', role: 'user', text: 'Ship 2.4', ts: 1, author: 'user:u' },
          { id: 'm2', role: 'agent', text: `Before I tag it:\n\n\`\`\`form\n${JSON.stringify(FORM)}\n\`\`\``, ts: 2, asks: true }] };
      const elicitation = { id: 'el1', taskId: 't', status: 'open', mode: 'form', mayDecide: true, tool: 'archive', message: 'Archive **12** threads?',
        source: { kind: 'account', label: 'Gmail', server: 'gmailmcp.googleapis.com' }, form: JSON.stringify(ELICIT) };
      const { sockets } = await fakeConsole(context, { project, tasks: [task], schema, api(p) {
        if (p === '/api/tasks/t') return view;
        if (p === '/api/tasks/t/elicitations') return [elicitation];
        return undefined;
      } });
      context.setDefaultTimeout(8000);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto('http://console.test/org/workspace/tasks/1/checkin');
      const box = page.locator('#ck-thread form.ask-form.live textarea[name="notes"]');
      const card = page.locator('[data-elicitation="el1"] textarea[name="reason"]');
      await box.waitFor();
      await card.waitFor();
      await page.waitForTimeout(300);
      let seq = 10, steps = 0;
      const send = (type, payload) => sockets.at(-1).send(JSON.stringify({ seq: seq++, type, taskId: 't', projectId: 'p', ts: Date.now(), payload }));
      // Each step of the working agent adds a row: a repaint of the conversation.
      const agentWorks = async (count = 2) => {
        for (let i = 0; i < count; i++) {
          const title = `Step ${++steps} of the release.`;
          send('agent.activity', { role: 'do', turnId: 'turn-1', attempt: 1, id: `step-${steps}`, kind: 'message', phase: 'completed', title });
          await page.locator('#ck-thread').getByText(title).waitFor();
        }
        await page.waitForTimeout(150);
      };
      const height = (locator) => locator.evaluate((el) => el.getBoundingClientRect().height);
      const fits = (locator) => locator.evaluate((el) => el.scrollHeight <= el.clientHeight + 1);
      const drag = async (locator, by) => {
        const rect = await locator.boundingBox();
        await page.mouse.move(rect.x + rect.width - 3, rect.y + rect.height - 3);
        await page.mouse.down();
        await page.mouse.move(rect.x + rect.width - 3, rect.y + rect.height + by, { steps: 8 });
        await page.mouse.up();
      };
      return { context, page, errors, box, card, agentWorks, height, fits, drag };
    };

    // ── Desktop, light: grows and shrinks; the grip's height outlives repaints ──
    {
      const { context, page, errors, box, card, agentWorks, height, fits, drag } = await run();
      const initial = await height(box);
      const lines = Array.from({ length: 8 }, (_, i) => `Change ${i + 1}`).join('\n');
      await box.fill(lines);
      assert.ok(await height(box) > initial + 60, 'typing grows the box');
      assert.ok(await fits(box), 'the whole text shows');
      await box.fill('One line');
      assert.ok(Math.abs(await height(box) - initial) <= 1, 'deleting shrinks it back');
      // Very long text stops at the box's limit and scrolls inside.
      await box.fill('Long\n'.repeat(200));
      const limit = await page.evaluate(() => innerHeight / 2);
      assert.ok(Math.abs(await height(box) - limit) <= 2, `capped at half the window (${await height(box)} vs ${limit})`);
      assert.ok(!(await fits(box)), 'and scrolls inside');
      await box.fill('Fixes the export button.');

      // The grip makes it taller; the agent's events repaint the conversation around the same field.
      await drag(box, 160);
      const manual = await height(box);
      assert.ok(manual > initial + 120, 'the grip made it taller');
      await box.click();
      await page.keyboard.press('End');
      await page.evaluate(() => { document.querySelector('#ck-thread form.ask-form.live textarea[name="notes"]').marked = true; });
      await agentWorks(3);
      const kept = await box.evaluate((el) => ({ marked: el.marked === true, focused: document.activeElement === el, caret: el.selectionStart, value: el.value }));
      assert.deepEqual(kept, { marked: true, focused: true, caret: 24, value: 'Fixes the export button.' }, 'the same field, focused, its caret where it was');
      assert.ok(Math.abs(await height(box) - manual) <= 1, 'its height outlives the repaints');
      // A word the keyboard is still composing survives them too.
      const cdp = await context.newCDPSession(page);
      await cdp.send('Input.imeSetComposition', { text: ' Al', selectionStart: 3, selectionEnd: 3 });
      await agentWorks(2);
      await cdp.send('Input.insertText', { text: ' Also' });
      assert.equal(await box.inputValue(), 'Fixes the export button. Also');
      // Typing still grows it past the grip's height, and deleting stops there.
      await box.fill(Array.from({ length: 16 }, (_, i) => `Line ${i}`).join('\n'));
      assert.ok(await height(box) > manual + 40, 'grows past the grip height');
      await box.fill('Short again');
      assert.ok(Math.abs(await height(box) - manual) <= 1, 'the grip height is its least');

      // Drawn anew (the tab left and opened again): its draft and height come back.
      await page.locator('[data-tasktab="parameters"]').first().click();
      await box.waitFor({ state: 'detached' });
      await page.locator('[data-tasktab="checkin"]').first().click();
      await box.waitFor();
      assert.equal(await box.evaluate((el) => el.marked), undefined, 'a new field');
      assert.equal(await box.inputValue(), 'Short again', 'its draft');
      assert.ok(Math.abs(await height(box) - manual) <= 1, `its grip height (${await height(box)} vs ${manual})`);

      // An app's question: every repaint redraws its card; its height and text stay.
      const cardInitial = await height(card);
      await card.fill('They are newsletters\nfrom 2019\nand 2020\nthat nobody\nreads');
      assert.ok(await height(card) > cardInitial, 'its paragraph grows too');
      await drag(card, 120);
      const cardManual = await height(card);
      assert.ok(cardManual > cardInitial + 80);
      await card.click();
      await agentWorks(2);
      assert.ok(Math.abs(await height(card) - cardManual) <= 1, `the card's box keeps its grip height (${await height(card)} vs ${cardManual})`);
      assert.equal(await card.inputValue(), 'They are newsletters\nfrom 2019\nand 2020\nthat nobody\nreads');
      assert.ok(await card.evaluate((el) => document.activeElement === el), 'and focus');

      // The limit holds back only the growth, never the grip: dragged to ~80% of the window, the
      // box stays that tall across the agent's repaints, and text past it scrolls inside.
      await expectTallGrip(page, box, agentWorks);

      // Any other multi-line box on the page fits its text as well.
      const other = await page.evaluate(() => {
        const ta = Object.assign(document.createElement('textarea'), { rows: 2 });
        ta.id = 'any-box';
        document.querySelector('#ck-thread').append(ta);
        return true;
      });
      assert.ok(other);
      const any = page.locator('#any-box');
      const anyInitial = await height(any);
      await any.fill('a\nb\nc\nd\ne\nf');
      assert.ok(await height(any) > anyInitial + 40, 'a plain textarea grows');
      await any.fill('');
      assert.ok(Math.abs(await height(any) - anyInitial) <= 1, 'and shrinks');
      await any.evaluate((el) => el.remove());

      if (shots) {
        await box.evaluate((el) => el.closest('form').scrollIntoView({ block: 'start' }));
        await page.screenshot({ path: `${shots}/text-boxes-dragged.png` });
      }
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── The Memory editor: dragged past the limit, it stays as tall while the page's events come ──
    {
      const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } });
      const { sockets } = await fakeConsole(context, { project: { id: 'p', organizationId: 'o', name: 'Workspace', config: {} } });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto('http://console.test/org/workspace/memory');
      await page.locator('#wiki-new').click();
      const editor = page.locator('#wiki-body');
      await editor.waitFor();
      let seq = 10;
      const events = async (count) => {
        for (let i = 0; i < count; i++) sockets.at(-1).send(JSON.stringify({ seq: seq++, type: 'view.updated', taskId: 'x', projectId: 'p', ts: Date.now(), payload: { stage: 'do', status: 'active' } }));
        await page.waitForTimeout(300);
      };
      await expectTallGrip(page, editor, events);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── Light, dark and phone: the boxes as they grow, for the record ──
    for (const options of [{ theme: 'light' }, { theme: 'dark' }, { theme: 'light', phone: true }]) {
      const { context, page, errors, box, card, height } = await run(options);
      const initial = await height(box);
      await box.fill('Fixes the export button.\nAdds dark mode to the report.\nThe CSV now keeps leading zeros.\nFaster start.');
      assert.ok(await height(box) > initial, `grows (${JSON.stringify(options)})`);
      await card.fill('They are newsletters from 2019\nand nobody reads them');
      if (shots) {
        await box.evaluate((el) => el.closest('form').scrollIntoView({ block: 'start' }));
        await page.screenshot({ path: `${shots}/text-boxes-${options.phone ? 'phone' : options.theme}.png` });
      }
      assert.deepEqual(errors, []);
      await context.close();
    }
    console.log('text-boxes browser: ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
