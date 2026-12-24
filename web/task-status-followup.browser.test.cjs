// Real browser regression: the Status tab ends with the task's message box, and
// Reply here opens it wherever you read (task #1743; the owner: "a follow up box
// at the bottom of the status page and a button to pull it up anywhere on the
// page just like there is in the conversation page"). It is the conversation's
// own box, not a copy: one draft (text and attachments) shown on Status and in
// Chat, its recipient chip, and a Send that posts exactly what Chat's would —
// without leaving the Status tab, a toast saying it went. Reply here appears
// once the end is scrolled away, opens the box where you are (the page does not
// move) and is ✕ while it is open, closing it with the draft kept; f does the
// same on the Status tab instead of switching to Chat. Desktop (a shared
// conversation, light and dark) and phones at 360 and 390 px with the
// keyboard open.
// Run: node web/task-status-followup.browser.test.cjs   (SCREENSHOT_DIR=<dir> also saves screenshots)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { devices } = require('playwright');
const { fakeConsole, launch, taskView } = require('../tests/helpers/fake-console.cjs');

const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
const schema = [{ name: 'software-dev', params: [], stages: [{ key: 'do', label: 'Working' }, { key: 'review', label: 'Review' }] }];
const followUp = { name: 'followUp', enabled: true, args: ['text'] };
const openPr = { name: 'openPr', label: 'Open PR', enabled: true };
const item = (over) => ({ section: 'work', status: 'todo', owner: 'agent', done: false, createdBy: 'agent', createdByLabel: 'Agent', createdAt: 1, updatedAt: 1, changedAt: 1, ...over });
const todos = { reviewsForYou: [], unseen: 1, items: [
  item({ id: 'why', section: 'answers', status: undefined, unseen: true, title: 'Why did the CEO card look old?', body: 'Same component; nothing on it looked new.' }),
  ...Array.from({ length: 22 }, (_, i) => item({ id: `w${i}`, position: i, title: `Step ${i + 1} of the plan` })),
] };
const DRAFT = 'Half a thought about step 3\nwhile reading the rest';

(async () => {
  const browser = await launch();
  const shots = process.env.SCREENSHOT_DIR;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const shot = async (page, name) => { if (shots) await page.screenshot({ path: path.join(shots, name) }); };

  // `keyboard` stands in for iOS Safari: the layout keeps its size and only the
  // visual viewport shrinks above the keyboard (the console fits itself to it).
  const open = async (options, fields = {}, { keyboard = false } = {}) => {
    const task = { id: 't1', projectId: 'p', num: 1, title: 'Tidy the landing page', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'waiting' } };
    const messages = [{ id: 'm0', role: 'user', text: 'Tidy the landing page.', ts: 1 }, { id: 'm1', role: 'agent', text: 'On it.', ts: 2 }];
    const view = taskView(task, { stage: 'do', status: 'waiting', messages, todos, actions: [followUp, openPr], ...fields });
    const context = await browser.newContext({ serviceWorkers: 'block', ...options });
    const sent = [];
    await fakeConsole(context, { project, tasks: [task], schema, api(p, request) {
      if (p === '/api/tasks/t1') return view;
      if (p === '/api/contributions') return { slots: [], events: [], commands: [{ id: 'task.followUp', workflow: 'software-dev', title: 'Send follow-up', keybinding: 'f' }] };
      if (p === '/api/files' && request.method() === 'POST') {
        const bytes = request.postDataBuffer()?.length ?? 0;
        return { id: `file-${bytes}`, name: decodeURIComponent(request.headers()['x-file-name']), mediaType: request.headers()['content-type'], bytes };
      }
      if ((p === '/api/tasks/t1/messages' || p === '/api/tasks/t1/signal') && request.method() === 'POST') {
        const body = request.postDataJSON();
        sent.push(body);
        const reply = { id: `r${sent.length}`, role: 'user', author: 'user:u', to: body.to, text: body.text, files: body.files, ts: Date.now() };
        view.messages = [...view.messages, reply];
        return { message: reply };
      }
    } });
    if (keyboard) await context.addInitScript(() => {
      const viewport = new EventTarget();
      Object.assign(viewport, { width: innerWidth, height: innerHeight, scale: 1, offsetTop: 0, offsetLeft: 0, pageTop: 0, pageLeft: 0 });
      Object.defineProperty(window, 'visualViewport', { value: viewport });
      window.showKeyboard = (height) => { viewport.height = height ?? innerHeight; viewport.dispatchEvent(new Event('resize')); };
    });
    context.setDefaultTimeout(8000);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto('http://console.test/org/workspace/tasks/1/status');
    await page.locator('#status-tab .todo-ov-item').first().waitFor();
    await page.locator('#status-tab > .ck-end .followup-input').waitFor();
    await page.waitForTimeout(300);
    return { context, page, errors, sent, view };
  };

  // Everything the assertions look at, against the page body's visible part.
  const state = (page) => page.evaluate(() => {
    const tab = document.getElementById('status-tab');
    const body = document.getElementById('tp-body');
    const shown = (el) => !!el && !el.hidden && getComputedStyle(el).visibility === 'visible' && el.getClientRects().length > 0;
    const rect = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
    const reply = tab?.querySelector(':scope > .ck-latest-dock > .ck-reply');
    const ta = tab?.querySelector(':scope > .ck-end .followup-input');
    const box = ta?.closest('.prompt-field');
    const b = body.getBoundingClientRect();
    const vv = window.visualViewport ? window.visualViewport.height : innerHeight;
    return {
      tab: document.querySelector('.tp-views .tab.active')?.dataset.tasktab,
      url: location.pathname,
      scrollTop: body.scrollTop, gap: body.scrollHeight - body.scrollTop - body.clientHeight,
      body: { top: b.top, bottom: Math.min(b.bottom, vv), right: b.right },
      vv, pinned: !!tab?.classList.contains('pinned'),
      boxes: document.querySelectorAll('.followup-input').length,
      reply: { shown: shown(reply), label: reply?.getAttribute('aria-label'), title: reply?.title, rect: reply && rect(reply), icon: reply?.innerHTML },
      box: box && rect(box), focused: !!ta && document.activeElement === ta,
      value: ta?.value, caret: ta && [ta.selectionStart, ta.selectionEnd],
      chip: tab?.querySelector('.recipient-chip, .composer-recipient, [data-recipient-chip]')?.textContent?.trim() ?? null,
      last: (() => { const kids = [...tab.children].filter((el) => el.getClientRects().length && !el.matches('.ck-latest-dock')); return kids.at(-1)?.className; })(),
      listBottom: rect(document.getElementById('todo-ov-list')).bottom,
      toast: [...document.querySelectorAll('.toast')].map((el) => el.textContent.trim()).filter(Boolean),
    };
  });
  const onScreen = (s) => s.box.top >= s.body.top - 1 && s.box.bottom <= s.body.bottom + 1;
  const scrollTo = async (page, top) => {
    await page.locator('#tp-body').evaluate((el, y) => { el.scrollTop = y; }, top);
    await page.waitForTimeout(150);
  };
  const scrollAway = async (page) => {
    await scrollTo(page, 0);
    await page.waitForFunction(() => { const b = document.querySelector('#status-tab .ck-reply'); return !b.hidden && getComputedStyle(b).opacity === '1'; });
  };
  // Clicked where it shows, as a person does (Playwright's click scrolls a sticky element's place into view first).
  const clickAt = async (page, selector) => {
    const r = await page.locator(selector).evaluate((el) => { const b = el.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; });
    await page.mouse.click(r.x, r.y);
  };
  const typeDraft = async (page) => {
    const [first, second] = DRAFT.split('\n');
    await page.keyboard.type(first);
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type(second);
  };
  const goTab = async (page, name) => {
    await page.locator(`.tp-views [data-tasktab="${name}"]`).click();
    await page.waitForTimeout(200);
  };
  const drop = (target, name, text) => target.evaluate((el, [name, text]) => {
    const drag = new DataTransfer();
    drag.items.add(new File([text], name, { type: 'text/plain' }));
    el.dispatchEvent(new DragEvent('drop', { dataTransfer: drag, bubbles: true, cancelable: true }));
  }, [name, text]);

  // ── Desktop: a shared conversation (the recipient chip) ──
  const desktop = async (scheme) => {
    const participants = [{ key: 'do', label: 'Agent', role: 'do', state: 'idle', messages: 1 }, { key: 'agent-1', label: 'Agent 1', role: 'do', state: 'idle', messages: 1 }];
    const { context, page, errors, sent } = await open({ viewport: { width: 1280, height: 800 }, colorScheme: scheme }, { participants });

    // The box is the Status tab's end: under its rows, its foot, nothing after it.
    await scrollTo(page, 1e6);
    let s = await state(page);
    assert.equal(s.boxes, 1, `${scheme}: one message box on the Status tab`);
    assert.match(s.last, /ck-end/, `${scheme}: the box ends the tab (${s.last})`);
    assert.ok(s.box.top >= s.listBottom, 'under the rows');
    assert.ok(onScreen(s), `${scheme}: scrolled to the end, the box shows`);
    assert.equal(s.reply.shown, false, `${scheme}: at the end, no Reply here`);
    assert.ok(s.chip, 'with the conversation\'s recipient chip');
    const chip = s.chip;
    await shot(page, `desktop-${scheme}-1-end.png`);

    // Read back up: Reply here, named with its key, beside the column's bottom-right.
    await scrollAway(page);
    s = await state(page);
    assert.ok(s.reply.shown, `${scheme}: scrolled away from the end, Reply here`);
    assert.equal(s.reply.label, 'Reply here (f)');
    assert.equal(s.reply.title, s.reply.label);
    assert.ok(s.reply.rect.bottom <= s.body.bottom && s.reply.rect.bottom > s.body.bottom - 40, `near the body's bottom (${JSON.stringify(s.reply.rect)} in ${JSON.stringify(s.body)})`);
    assert.ok(s.reply.rect.right <= s.body.right - 15, 'not against the edge');
    await shot(page, `desktop-${scheme}-2-read-back.png`);

    // Reply here: the box opens where the reader is; the page does not move.
    const top = s.scrollTop;
    const readBack = s;
    await clickAt(page, '#status-tab .ck-reply');
    await page.waitForTimeout(250);
    s = await state(page);
    assert.equal(s.scrollTop, top, `${scheme}: Reply here leaves the scroll position where it is`);
    assert.ok(s.pinned && s.focused, `${scheme}: the box is open and focused`);
    assert.ok(onScreen(s) && s.body.bottom - s.box.bottom < 24, `${scheme}: at the bottom of what shows (${JSON.stringify(s.box)} in ${JSON.stringify(s.body)})`);
    assert.equal(s.boxes, 1, 'the same box, not a copy');
    assert.equal(s.chip, chip, 'its recipient chip with it');
    assert.equal(s.reply.label, 'Close message box (f)', 'Reply here is ✕ now');
    assert.notEqual(s.reply.icon, readBack.reply.icon);
    assert.ok(s.reply.rect.bottom <= s.box.top || s.reply.rect.left >= s.box.right, 'covering none of the box');
    assert.equal(s.tab, 'status');

    // Writing there keeps the reader where they are; ✕ closes the box, the draft kept.
    await typeDraft(page);
    s = await state(page);
    assert.equal(s.scrollTop, top, `${scheme}: typing does not scroll`);
    assert.equal(s.value, DRAFT);
    await shot(page, `desktop-${scheme}-3-reply-here.png`);
    await clickAt(page, '#status-tab .ck-reply');
    await page.waitForTimeout(250);
    s = await state(page);
    assert.ok(!s.pinned && !s.focused && s.scrollTop === top, `${scheme}: ✕ closes it where it was (${JSON.stringify({ pinned: s.pinned, focused: s.focused, top: s.scrollTop })})`);
    assert.equal(s.value, DRAFT, 'the draft kept');
    assert.ok(s.reply.shown && s.reply.label === 'Reply here (f)', 'Reply here again');

    // f on the Status tab: opens this box (no jump to Chat), and closes it again.
    await page.locator('#tp-body').focus();
    await page.keyboard.press('f');
    s = await state(page);
    assert.ok(s.pinned && s.focused && s.scrollTop === top, `${scheme}: f opens the Status tab's box where you are`);
    assert.equal(s.tab, 'status');
    assert.match(s.url, /\/status$/);
    await page.keyboard.press('Escape');
    s = await state(page);
    assert.ok(s.pinned && !s.focused, 'Esc with a draft only leaves the box');
    assert.match(s.url, /\/status$/, 'and stays on the page');
    await page.keyboard.press('f');
    s = await state(page);
    assert.ok(!s.pinned && s.value === DRAFT && s.tab === 'status', `${scheme}: f closes it, draft kept`);
    // At the end, f goes into the box in its place.
    await scrollTo(page, 1e6);
    await page.waitForFunction(() => document.querySelector('#status-tab .ck-reply').hidden);
    await page.locator('#tp-body').focus();
    await page.keyboard.press('f');
    s = await state(page);
    assert.ok(s.focused && !s.pinned && s.tab === 'status', `${scheme}: at the end, f focuses the box in its place (${JSON.stringify(s)})`);
    await page.keyboard.press('Escape');

    // One draft: Status → Chat → Status, both ways, attachments too.
    await drop(page.locator('#status-tab .followup-input'), 'notes.txt', 'notes for the agent\n');
    await page.locator('#status-tab .file-chip', { hasText: 'notes.txt' }).waitFor();
    await page.waitForFunction(() => !document.querySelector('#status-tab [data-upload]'));
    await goTab(page, 'checkin');
    const chat = page.locator('#ck-thread .followup-input');
    assert.equal(await chat.inputValue(), DRAFT, `${scheme}: written on Status, the draft is in Chat's box`);
    assert.equal(await page.locator('#ck-thread .file-chip', { hasText: 'notes.txt' }).count(), 1, 'its attachment too');
    await chat.focus();
    await chat.press('Control+End');
    await page.keyboard.type(' — and step 4');
    await page.keyboard.press('Escape');
    await goTab(page, 'status');
    await page.locator('#status-tab > .ck-end .followup-input').waitFor();
    s = await state(page);
    assert.equal(s.value, `${DRAFT} — and step 4`, `${scheme}: written in Chat, it is on Status`);
    assert.equal(s.chip, chip);

    // Sent from Status: exactly what Chat's box sends, the page stays, a toast says so, both boxes empty.
    await scrollAway(page);
    await clickAt(page, '#status-tab .ck-reply');
    const at = (await state(page)).scrollTop;
    await page.keyboard.press('Control+Enter');
    await page.waitForFunction(() => !document.querySelector('#status-tab .followup-input').value);
    await page.waitForTimeout(400);
    s = await state(page);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].text.endsWith(`${DRAFT} — and step 4`), `the draft is what was sent (${sent[0].text})`);
    assert.deepEqual(sent[0].files?.map((file) => file.name), ['notes.txt'], 'with its attachment');
    assert.equal(s.tab, 'status', `${scheme}: sending does not leave the Status tab`);
    assert.match(s.url, /\/status$/);
    assert.ok(s.toast.some((text) => /sent/i.test(text)), `${scheme}: a toast says it went (${JSON.stringify(s.toast)})`);
    assert.ok(!s.pinned, 'the box is back in its place');
    assert.ok(Math.abs(s.scrollTop - at) < 2, `${scheme}: the page stays where it was (${at} → ${s.scrollTop})`);
    await shot(page, `desktop-${scheme}-4-sent.png`);
    await goTab(page, 'checkin');
    assert.equal(await page.locator('#ck-thread .followup-input').inputValue(), '', 'Chat\'s box is empty too');
    assert.equal(await page.locator('#ck-thread .file-chip').count(), 0);
    await page.locator('#ck-thread .msg.user', { hasText: 'and step 4' }).waitFor();

    // The same words from Chat's box post the same message.
    await page.locator('#ck-thread .followup-input').fill(`${DRAFT} — and step 4`);
    await page.locator('#ck-thread .followup-send').click();
    await page.waitForFunction(() => document.querySelector('#ck-thread .followup-input').value === '');
    await page.waitForTimeout(300);
    assert.equal(sent.length, 2);
    const { files: _files, ...fromStatus } = sent[0];
    assert.deepEqual(sent[1], fromStatus, `${scheme}: Status sends what Chat's box sends (${JSON.stringify(sent)})`);
    assert.deepEqual(errors, []);
    await context.close();
  };

  // ── Phones: Reply here reachable, the box above the keyboard ──
  const phone = async (width) => {
    const { context, page, errors, sent } = await open({ ...devices['iPhone 13'], viewport: { width, height: 700 } }, {}, { keyboard: true });
    await scrollTo(page, 1e6);
    let s = await state(page);
    assert.ok(onScreen(s), `${width}px: the box at the end`);
    assert.ok(s.box.right <= width && s.box.left >= 0, `${width}px: the box fits the width`);
    await shot(page, `phone-${width}-1-end.png`);
    await scrollAway(page);
    s = await state(page);
    assert.ok(s.reply.shown, `${width}px: Reply here`);
    assert.ok(s.reply.rect.right <= width - 8 && s.reply.rect.bottom <= s.body.bottom && s.reply.rect.width >= 44, `${width}px: reachable, a thumb's size (${JSON.stringify(s.reply.rect)})`);
    await shot(page, `phone-${width}-2-read-back.png`);
    const top = s.scrollTop;
    await page.tap('#status-tab .ck-reply', { position: { x: 22, y: 22 }, force: true }).catch(() => clickAt(page, '#status-tab .ck-reply'));
    await page.waitForTimeout(200);
    s = await state(page);
    if (!s.pinned) { await clickAt(page, '#status-tab .ck-reply'); await page.waitForTimeout(200); s = await state(page); }
    assert.ok(s.pinned && s.focused, `${width}px: the box opens`);
    // The keyboard rises: the box stays above it.
    await page.evaluate(() => window.showKeyboard(360));
    await page.waitForTimeout(300);
    await page.keyboard.type('From the phone');
    s = await state(page);
    assert.ok(s.box.bottom <= s.vv + 1 && s.box.top >= 0, `${width}px: above the keyboard (${JSON.stringify(s.box)}, visible ${s.vv})`);
    assert.ok(s.reply.rect.bottom <= s.vv && s.reply.rect.top >= 0, `${width}px: ✕ reachable above the keyboard`);
    await shot(page, `phone-${width}-3-keyboard.png`);
    await clickAt(page, '#status-tab .followup-send');
    await page.waitForFunction(() => !document.querySelector('#status-tab .followup-input').value);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].text, 'From the phone');
    assert.ok(top >= 0);
    assert.deepEqual(errors, []);
    await context.close();
  };

  // ── No box where the conversation has none: no Reply here, f goes to Chat as before ──
  const noBox = async () => {
    const task = { id: 't1', projectId: 'p', num: 1, title: 'Tidy', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'active' } };
    const view = taskView(task, { stage: 'do', status: 'active', todos, actions: [openPr], messages: [{ id: 'm0', role: 'user', text: 'Hi', ts: 1 }] });
    const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
    await fakeConsole(ctx, { project, tasks: [task], schema, api(p) {
      if (p === '/api/tasks/t1') return view;
      if (p === '/api/contributions') return { slots: [], events: [], commands: [{ id: 'task.followUp', workflow: 'software-dev', title: 'Send follow-up', keybinding: 'f' }] };
    } });
    const pg = await ctx.newPage();
    const errs = [];
    pg.on('pageerror', (error) => errs.push(error.message));
    await pg.goto('http://console.test/org/workspace/tasks/1/status');
    await pg.locator('#status-tab .todo-ov-item').first().waitFor();
    await pg.waitForTimeout(300);
    assert.equal(await pg.locator('.followup-input').count(), 0, 'no box without a followUp action');
    await scrollTo(pg, 0);
    assert.equal(await pg.locator('#status-tab .ck-reply').evaluate((el) => el.hidden), true, 'no Reply here');
    assert.deepEqual(errs, []);
    await ctx.close();
  };

  try {
    await Promise.all([desktop('light'), desktop('dark'), phone(360), phone(390), noBox()]);
  } finally {
    await browser.close();
  }
  console.log('task-status-followup: ok');
})().catch((error) => { console.error(error); process.exit(1); });
