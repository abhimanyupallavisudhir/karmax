// Real browser regression: the two buttons that float at a conversation's
// bottom while its end is out of view (task #1489, correcting #1469). Read back
// up the thread, Reply here opens the message box right where you are — the
// scroll position does not move — pinned to the thread's bottom, so you keep
// reading and scrolling while you write. Scrolled down to where the box belongs,
// the two are one: the same box, its draft and caret as they were, nothing
// jumping. Sent from there, you stay where you were. While it is open, Reply
// here is ✕ in the same place (task #1530): it closes the box, draft kept and
// nothing moving, and f toggles the same way; an empty box also goes away on
// Esc. ↓ Latest is its own button: it goes down to the end. Desktop (a shared conversation with its recipient
// chip), a phone with its keyboard open, and a conversation with no box.
// Run: node web/conversation-end-button.browser.test.cjs   (SCREENSHOT_DIR=<dir> also saves screenshots)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { devices } = require('playwright');
const { fakeConsole, launch, taskView } = require('../tests/helpers/fake-console.cjs');

const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
const schema = [{ name: 'software-dev', params: [], stages: [{ key: 'do', label: 'Working' }, { key: 'review', label: 'Review' }] }];
const para = 'The hero now leads with what the product does, and the pricing table lines up on phones. ';
const message = (i) => ({ id: `m${i}`, role: i % 2 ? 'agent' : 'user', text: i % 2 ? para.repeat(4) : `Could you look at part ${i} of the page?`, ts: 1_700_000_000_000 + i * 60_000 });
const followUp = { name: 'followUp', enabled: true, args: ['text'] };
const openPr = { name: 'openPr', label: 'Open PR', enabled: true };
const DRAFT = 'Half a thought about the hero\nwhile reading the pricing part';

(async () => {
  const browser = await launch();
  const shots = process.env.SCREENSHOT_DIR;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const shot = async (page, name) => { if (shots) await page.screenshot({ path: path.join(shots, name) }); };

  // `keyboard` stands in for iOS Safari: the layout keeps its size and only the
  // visual viewport shrinks above the keyboard (the console fits itself to it).
  const open = async (options, fields, { keyboard = false } = {}) => {
    const task = { id: 't1', projectId: 'p', num: 1, title: 'Tidy the landing page', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'waiting' } };
    const messages = Array.from({ length: 24 }, (_, i) => message(i));
    const view = taskView(task, { stage: 'do', status: 'waiting', messages, ...fields });
    const context = await browser.newContext({ serviceWorkers: 'block', ...options });
    const sent = [];
    const { sockets } = await fakeConsole(context, { project, tasks: [task], schema, api(p, request) {
      if (p === '/api/tasks/t1') return view;
      if (p === '/api/contributions') return { slots: [], events: [], commands: [{ id: 'task.followUp', workflow: 'software-dev', title: 'Send follow-up', keybinding: 'f' }] };
      if ((p === '/api/tasks/t1/messages' || p === '/api/tasks/t1/signal') && request.method() === 'POST') {
        const body = request.postDataJSON();
        sent.push(body);
        const reply = { id: `r${sent.length}`, role: 'user', author: 'user:u', to: body.to, text: body.text, ts: Date.now() };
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
    await page.goto('http://console.test/org/workspace/tasks/1');
    await page.locator('#ck-thread .ck-end').waitFor();
    await page.waitForTimeout(300);
    return { context, page, errors, sent, sockets, view };
  };

  // Everything the assertions look at, against the thread's visible part.
  const state = (page) => page.evaluate(() => {
    const thread = document.getElementById('ck-thread');
    const shown = (el) => !!el && !el.hidden && getComputedStyle(el).visibility === 'visible' && el.getClientRects().length > 0;
    const rect = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
    const reply = thread.querySelector('.ck-reply'), latest = thread.querySelector('.ck-latest');
    const ta = thread.querySelector('.followup-input');
    const box = ta?.closest('.prompt-field');
    const t = thread.getBoundingClientRect();
    const vv = window.visualViewport ? window.visualViewport.height : innerHeight;
    return {
      scrollTop: thread.scrollTop, gap: thread.scrollHeight - thread.scrollTop - thread.clientHeight, threadHeight: thread.clientHeight,
      thread: { top: t.top, bottom: Math.min(t.bottom, vv) },
      pinned: thread.classList.contains('pinned'),
      boxes: document.querySelectorAll('.followup-input').length,
      reply: { shown: shown(reply), label: reply?.getAttribute('aria-label'), title: reply?.title, rect: reply && rect(reply), icon: reply?.innerHTML },
      latest: { shown: shown(latest), label: latest?.getAttribute('aria-label'), title: latest?.title, unread: !!latest?.classList.contains('unread'), rect: rect(latest) },
      box: box && rect(box), field: ta && rect(ta), focused: !!ta && document.activeElement === ta,
      value: ta?.value, caret: ta && [ta.selectionStart, ta.selectionEnd], inner: ta && ta.scrollHeight - ta.clientHeight,
      chip: thread.querySelector('.recipient-chip, .composer-recipient, [data-recipient-chip]')?.textContent?.trim() ?? null,
      foot: (() => { const f = thread.querySelector('.ck-end > .tp-foot'); return f ? getComputedStyle(f).visibility : null; })(),
    };
  });
  const onScreen = (s) => s.box.top >= s.thread.top - 1 && s.box.bottom <= s.thread.bottom + 1;
  const scrollTo = async (page, top) => {
    await page.locator('#ck-thread').evaluate((el, y) => { el.scrollTop = y; }, top);
    await page.waitForTimeout(120);
  };
  const scrollUp = async (page, top) => {
    await scrollTo(page, top);
    await page.waitForFunction(() => { const b = document.querySelector('#ck-thread .ck-latest'); return !b.hidden && getComputedStyle(b).opacity === '1'; });
  };
  // Down to the very end in small steps, as a wheel goes: the box never jumps on the way.
  const scrollHome = async (page, step = 23) => {
    const tops = await page.evaluate(async (dy) => {
      const thread = document.getElementById('ck-thread');
      const box = thread.querySelector('.followup-input').closest('.prompt-field');
      const out = [];
      const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      for (let i = 0; i < 400; i++) {
        const before = thread.scrollTop;
        thread.scrollTop = before + dy;
        await frame();
        out.push({ top: box.getBoundingClientRect().top, moved: thread.scrollTop - before, pinned: thread.classList.contains('pinned') });
        if (thread.scrollTop === before) break;
      }
      return out;
    }, step);
    for (let i = 1; i < tops.length; i++) {
      const shift = tops[i - 1].top - tops[i].top;
      assert.ok(shift >= -1 && shift <= tops[i].moved + 1, `the box moves only as the thread scrolls, never jumps (step ${i}: ${JSON.stringify(tops.slice(Math.max(0, i - 2), i + 2))})`);
    }
    await page.waitForTimeout(150);
    return tops;
  };
  // Clicked where it shows, as a person does: Playwright's click() and tap() first
  // scroll an element's place into view, which for a sticky one is somewhere else.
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

  // Each scenario is its own browser context, run side by side: the whole file
  // stays well inside the suite's 20 s per file (tests/helpers/run-web-regression.ts).
  // ── Desktop: a shared conversation (the recipient chip) with a task action ──
  const desktop = async (scheme) => {
    const participants = [{ key: 'do', label: 'Agent', role: 'do', state: 'idle', messages: 12 }, { key: 'agent-1', label: 'Agent 1', role: 'do', state: 'idle', messages: 1 }];
    const { context, page, errors, sent } = await open({ viewport: { width: 1280, height: 800 }, colorScheme: scheme }, { actions: [followUp, openPr], participants });
    let s = await state(page);
    assert.equal(s.reply.shown || s.latest.shown, false, `${scheme}: at the end, no buttons (${JSON.stringify(s)})`);
    const chip = s.chip;
    await shot(page, `desktop-${scheme}-1-at-end.png`);

    // Read back up: both buttons, each named in its tooltip.
    await scrollUp(page, 900);
    s = await state(page);
    assert.ok(s.reply.shown && s.latest.shown, `${scheme}: scrolled up, Reply here and ↓ Latest`);
    assert.equal(s.reply.label, 'Reply here (f)');
    assert.equal(s.reply.title, s.reply.label);
    assert.equal(s.latest.label, 'Jump to latest');
    assert.ok(s.reply.rect.bottom <= s.latest.rect.top, 'Reply here above ↓ Latest');
    const column = await page.locator('#ck-thread > .thread').evaluate((el) => el.getBoundingClientRect().right);
    assert.ok(s.reply.rect.left > column && s.reply.rect.left - column < 32, `right of the reading column (${s.reply.rect.left} vs ${column})`);
    await shot(page, `desktop-${scheme}-2-read-back.png`);

    // Reply here: the box opens where the reader is; the thread does not move.
    const top = s.scrollTop;
    const readBack = s;
    await clickAt(page, '.ck-reply');
    s = await state(page);
    assert.equal(s.scrollTop, top, `${scheme}: Reply here leaves the scroll position exactly where it is`);
    await page.waitForTimeout(250); // ↓ Latest rises above the box
    s = await state(page);
    assert.equal(s.scrollTop, top);
    assert.ok(s.pinned && s.focused, `${scheme}: the box is open and focused`);
    assert.ok(onScreen(s), `${scheme}: the box is on screen (${JSON.stringify(s.box)} in ${JSON.stringify(s.thread)})`);
    assert.ok(s.thread.bottom - s.box.bottom < 24, `${scheme}: at the bottom of the thread (${s.thread.bottom - s.box.bottom}px above it)`);
    assert.equal(s.boxes, 1, 'one box, not a copy');
    assert.equal(s.chip, chip, 'with its recipient chip');
    assert.equal(s.foot, 'hidden', 'the actions under it stay out of sight');
    // Reply here is now ✕, where it was: the same button, only its icon and name change.
    assert.ok(s.reply.shown, `${scheme}: the button stays while the box is open`);
    assert.equal(s.reply.label, 'Close message box (f)');
    assert.equal(s.reply.title, s.reply.label);
    assert.notEqual(s.reply.icon, readBack.reply.icon, 'its icon is ✕');
    assert.deepEqual(s.reply.rect, readBack.reply.rect, `${scheme}: in the same place, the same size`);
    assert.ok(s.reply.rect.left >= s.box.right && s.latest.rect.left >= s.box.right, 'beside the box, covering none of it');
    assert.ok(s.latest.shown, '↓ Latest stays');
    assert.equal(await page.locator('.ck-unpin').count(), 0, 'one ✕, not a second on the box');
    await shot(page, `desktop-${scheme}-3-reply-here.png`);

    // Writing there keeps the reader where they are.
    await typeDraft(page);
    s = await state(page);
    assert.equal(s.scrollTop, top, `${scheme}: typing does not scroll the thread`);
    assert.equal(s.value, DRAFT);
    assert.equal(s.reply.label, 'Close message box (f)', 'a box being written can be closed too');
    // …and reading on: the thread scrolls under the box, which stays put and keeps focus.
    const boxTop = s.box.top;
    await page.locator('#ck-thread .thread').hover();
    await page.mouse.wheel(0, -300);
    await page.waitForTimeout(250);
    s = await state(page);
    assert.ok(s.scrollTop < top - 100, `${scheme}: the thread still scrolls (${top} → ${s.scrollTop})`);
    assert.ok(Math.abs(s.box.top - boxTop) < 1 && s.focused && s.pinned, `${scheme}: the box stays pinned and focused`);
    await shot(page, `desktop-${scheme}-3-pinned-writing.png`);

    // Esc with a draft only leaves the box (the page's keys come back); it stays pinned.
    await page.locator('.followup-input').evaluate((ta) => ta.setSelectionRange(4, 4));
    await page.keyboard.press('Escape');
    s = await state(page);
    assert.ok(s.pinned && !s.focused, `${scheme}: Esc with a draft keeps it pinned`);

    // ✕ closes it, draft and all kept, and nothing moves; Reply here brings it back as it was.
    const before = s.scrollTop;
    await clickAt(page, '.ck-reply');
    await page.waitForTimeout(250);
    s = await state(page);
    assert.ok(!s.pinned && !s.focused, `${scheme}: ✕ closes the box`);
    assert.equal(s.scrollTop, before, `${scheme}: ✕ leaves the scroll position exactly where it is`);
    assert.equal(s.value, DRAFT, `${scheme}: ✕ keeps the draft`);
    assert.equal(s.chip, chip, 'and its recipient chip');
    assert.ok(s.reply.shown && s.reply.label === 'Reply here (f)' && s.reply.icon === readBack.reply.icon, `${scheme}: Reply here again (${s.reply.label})`);
    assert.deepEqual(s.reply.rect, readBack.reply.rect, 'in the same place');
    await shot(page, `desktop-${scheme}-3-closed-with-draft.png`);
    await clickAt(page, '.ck-reply');
    s = await state(page);
    assert.ok(s.pinned && s.focused && s.value === DRAFT && s.scrollTop === before, `${scheme}: Reply here reopens it with the draft`);
    assert.deepEqual(s.caret, [4, 4], 'its caret where it was left');

    // The keyboard toggles the same way: Esc leaves the box, f closes it, f opens it again.
    await page.keyboard.press('Escape');
    await page.keyboard.press('f');
    s = await state(page);
    assert.ok(!s.pinned && s.value === DRAFT && s.scrollTop === before, `${scheme}: f closes the open box, draft kept`);
    assert.equal(s.reply.label, 'Reply here (f)');
    await page.keyboard.press('f');
    s = await state(page);
    assert.ok(s.pinned && s.focused && s.value === DRAFT && s.scrollTop === before, `${scheme}: f opens it again`);
    assert.equal(s.reply.label, 'Close message box (f)');
    await clickAt(page, '.followup-input');
    await page.locator('.followup-input').evaluate((ta) => ta.setSelectionRange(4, 4));

    // Scrolled home, the two are one: the same box in its place, draft and caret intact.
    const tops = await scrollHome(page);
    assert.ok(tops.some((t) => t.pinned) && !tops.at(-1).pinned, 'it was pinned on the way down and is home at the end');
    s = await state(page);
    assert.ok(!s.pinned && s.gap < 2, `${scheme}: home at the end`);
    assert.equal(s.boxes, 1);
    assert.equal(s.value, DRAFT, 'the draft as it was');
    assert.deepEqual(s.caret, [4, 4], 'its caret where it was left');
    assert.ok(s.focused, 'still being written in');
    assert.equal(s.chip, chip, 'the recipient chip as it was');
    assert.equal(s.foot, 'visible', 'the actions under it again');
    assert.equal(s.reply.shown || s.latest.shown, false, 'no buttons at the end');
    await shot(page, `desktop-${scheme}-4-home.png`);

    // Sent from the pinned box: the reader stays where they are; ↓ Latest marks what was sent.
    await scrollUp(page, 700);
    s = await state(page);
    assert.ok(s.reply.shown, 'scrolled up again with a draft: Reply here');
    await clickAt(page, '.ck-reply');
    const at = (await state(page)).scrollTop;
    await clickAt(page, '.followup-send');
    await page.waitForFunction(() => !document.querySelector('.followup-input').value);
    await page.waitForTimeout(500);
    s = await state(page);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].text.endsWith(DRAFT), `the draft is what was sent (${sent[0].text})`);
    assert.ok(Math.abs(s.scrollTop - at) < 2, `${scheme}: sending keeps the scroll position (${at} → ${s.scrollTop})`);
    assert.ok(!s.pinned && !s.focused, `${scheme}: sent, the box is back in its place`);
    assert.ok(s.latest.shown && s.latest.unread, `${scheme}: ↓ Latest marks the sent message (${JSON.stringify(s.latest)})`);
    assert.ok(s.reply.shown, 'Reply here again');
    assert.match(s.latest.label, /New messages/);
    await shot(page, `desktop-${scheme}-5-sent.png`);

    // An empty pinned box goes away on Esc, and on ✕; nothing moves.
    const still = s.scrollTop;
    await clickAt(page, '.ck-reply');
    assert.ok((await state(page)).pinned);
    await page.keyboard.press('Escape');
    s = await state(page);
    assert.ok(!s.pinned && !s.focused && s.scrollTop === still, `${scheme}: Esc closes an empty pinned box (${JSON.stringify({ pinned: s.pinned, focused: s.focused, scrollTop: s.scrollTop, still })})`);
    assert.ok(s.reply.shown, 'Reply here is back');
    assert.equal(page.url(), 'http://console.test/org/workspace/tasks/1', 'Esc did not also leave the page');
    await clickAt(page, '.ck-reply');
    await clickAt(page, '.ck-reply');
    s = await state(page);
    assert.ok(!s.pinned && s.scrollTop === still, `${scheme}: ✕ closes it`);

    // f opens it in place too.
    await page.locator('#ck-thread').focus();
    await page.keyboard.press('f');
    s = await state(page);
    assert.ok(s.pinned && s.focused && s.scrollTop === still, `${scheme}: f opens the box where the reader is`);
    await page.keyboard.press('Escape');

    // ↓ Latest is its own action: down to the end, the box not focused.
    await clickAt(page, '.ck-latest');
    await page.waitForFunction(() => { const t = document.getElementById('ck-thread'); return t.scrollHeight - t.scrollTop - t.clientHeight < 2; });
    await page.waitForFunction(() => document.querySelector('#ck-thread .ck-latest').hidden);
    s = await state(page);
    assert.ok(!s.focused && !s.pinned && !s.latest.unread, `${scheme}: ↓ Latest only scrolls`);
    assert.deepEqual(errors, []);
    await context.close();
  };

  // ── A long draft: the pinned box grows to 40% of the thread, then scrolls inside ──
  const long = async () => {
    const { context, page, errors } = await open({ viewport: { width: 1100, height: 760 } }, { actions: [followUp] });
    await scrollUp(page, 600);
    await clickAt(page, '.ck-reply');
    const top = (await state(page)).scrollTop;
    await page.keyboard.type('line\n'.repeat(30).trim());
    let s = await state(page);
    assert.equal(s.scrollTop, top, 'a long draft does not move the thread');
    assert.ok(s.box.height <= s.threadHeight * 0.4 + 8, `the box stops at about 40% of the thread (${s.box.height} of ${s.threadHeight})`);
    assert.ok(s.inner > 0, 'and scrolls inside');
    const caret = await page.locator('.followup-input').evaluate((ta) => ta.scrollTop + ta.clientHeight >= ta.scrollHeight - 2);
    assert.ok(caret, 'its caret, at the end, in view');
    assert.ok(onScreen(s), 'the box on screen');
    await shot(page, 'desktop-long-draft.png');
    // Home, it is the box it always is: as tall as its draft.
    await scrollHome(page);
    s = await state(page);
    assert.ok(!s.pinned && s.inner <= 1, `home, the whole draft shows (${s.inner})`);
    assert.deepEqual(errors, []);
    await context.close();
  };

  // ── Phone: thumb-sized buttons; the pinned box sits above the keyboard ──
  const phone = async (scheme) => {
    const { context, page, errors } = await open({ ...devices['iPhone 13'], colorScheme: scheme }, { actions: [followUp] }, { keyboard: true });
    await scrollUp(page, 1500);
    let s = await state(page);
    assert.ok(s.reply.shown && s.latest.shown, `phone ${scheme}: scrolled up, both buttons`);
    assert.equal(s.reply.rect.width, 44, 'a thumb-sized target');
    const peek = await page.locator('.status-peek').evaluate((el) => el.getBoundingClientRect().top).catch(() => Infinity);
    assert.ok(s.latest.rect.bottom < peek, `above the Status bar (${s.latest.rect.bottom} < ${peek})`);
    await shot(page, `phone-${scheme}-1-read-back.png`);
    const top = s.scrollTop;
    const at = await page.locator('.ck-reply').evaluate((el) => { const b = el.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; });
    await page.touchscreen.tap(at.x, at.y);
    // The keyboard opens: only the visual viewport shrinks; the console fits above it.
    await page.evaluate(() => window.showKeyboard(Math.round(innerHeight * 0.55)));
    await page.waitForTimeout(300);
    s = await state(page);
    assert.ok(s.pinned && s.focused, `phone ${scheme}: open and focused`);
    assert.ok(Math.abs(s.scrollTop - top) < 2, `phone ${scheme}: the thread did not move (${top} → ${s.scrollTop})`);
    assert.ok(onScreen(s), `phone ${scheme}: the box is above the keyboard (${JSON.stringify(s.box)} in ${JSON.stringify(s.thread)})`);
    await page.keyboard.type('Reading on while I write');
    s = await state(page);
    assert.ok(Math.abs(s.scrollTop - top) < 2 && onScreen(s), `phone ${scheme}: typing keeps both where they are`);
    assert.ok(s.reply.shown && s.reply.label.startsWith('Close message box'), `phone ${scheme}: Reply here is ✕ (${s.reply.label})`);
    assert.equal(s.reply.rect.width, 44, 'the same size');
    assert.ok(s.reply.rect.bottom <= s.box.top, `phone ${scheme}: above the box, covering none of it (${s.reply.rect.bottom} ≤ ${s.box.top})`);
    await shot(page, `phone-${scheme}-2-pinned.png`);
    // ✕ closes it, draft kept, the thread where it was; Reply here brings it back.
    const pinnedTop = s.scrollTop;
    const x = await page.locator('.ck-reply').evaluate((el) => { const b = el.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; });
    await page.touchscreen.tap(x.x, x.y);
    await page.evaluate(() => window.showKeyboard());
    await page.waitForTimeout(300);
    s = await state(page);
    assert.ok(!s.pinned && s.value === 'Reading on while I write', `phone ${scheme}: ✕ closes the box, draft kept`);
    assert.ok(Math.abs(s.scrollTop - pinnedTop) < 2, `phone ${scheme}: the thread did not move (${pinnedTop} → ${s.scrollTop})`);
    assert.ok(s.reply.shown && s.reply.label.startsWith('Reply here'), `phone ${scheme}: Reply here again`);
    await shot(page, `phone-${scheme}-3-closed.png`);
    const again = await page.locator('.ck-reply').evaluate((el) => { const b = el.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; });
    await page.touchscreen.tap(again.x, again.y);
    await page.evaluate(() => window.showKeyboard(Math.round(innerHeight * 0.55)));
    await page.waitForTimeout(300);
    s = await state(page);
    assert.ok(s.pinned && s.focused && s.value === 'Reading on while I write', `phone ${scheme}: open again with the draft`);
    await scrollHome(page);
    s = await state(page);
    assert.ok(!s.pinned && s.value === 'Reading on while I write' && s.focused && onScreen(s), `phone ${scheme}: home, one box, draft intact (${JSON.stringify(s)})`);
    await shot(page, `phone-${scheme}-4-home.png`);
    assert.deepEqual(errors, []);
    await context.close();
  };

  // ── Nothing to write (the box is not offered): only ↓ Latest ──
  const latestOnly = async () => {
    const { context, page, errors } = await open({ viewport: { width: 1100, height: 760 } }, { actions: [openPr] });
    assert.equal(await page.locator('.followup-input').count(), 0);
    await scrollUp(page, 0);
    const s = await state(page);
    assert.ok(s.latest.shown && !s.reply.shown, 'no box, no Reply here');
    await clickAt(page, '.ck-latest');
    await page.waitForFunction(() => { const t = document.getElementById('ck-thread'); return t.scrollHeight - t.scrollTop - t.clientHeight < 2; });
    await page.waitForFunction(() => document.querySelector('#ck-thread .ck-latest').hidden);
    assert.deepEqual(errors, []);
    await context.close();
  };

  try {
    // Dark differs only in colour: it is drawn when screenshots are asked for.
    const schemes = shots ? ['light', 'dark'] : ['light'];
    await Promise.all([...schemes.flatMap((scheme) => [desktop(scheme), phone(scheme)]), long(), latestOnly()]);
    console.log('conversation end button browser regression passed');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
