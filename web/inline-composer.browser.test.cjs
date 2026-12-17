// Real browser regression: the message box is the end of the conversation, not
// a dock under it (task #1301). It scrolls with the thread, so reading back
// gives the thread the whole height; a small ↓ brings the reader back and says
// when something new arrived meanwhile. The box grows with what is typed and
// with its grip, without limit and without a scrollbar of its own: the thread
// scrolls instead, keeping the caret on screen. Read back up the thread, f opens
// the box where the reader is (Reply here: conversation-end-button.browser.test.cjs).
// Phones (iOS Safari, Android Chrome sizes) keep the box and its caret above
// the on-screen keyboard.
// Run: node web/inline-composer.browser.test.cjs   (SCREENSHOT_DIR=<dir> also saves screenshots)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { devices } = require('playwright');
const { fakeConsole, launch, taskView } = require('../tests/helpers/fake-console.cjs');

const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
const task = { id: 't1', projectId: 'p', num: 1, title: 'Tidy the landing page', workflow: 'software-dev', params: {}, tags: [],
  lastView: { stage: 'do', status: 'waiting' } };
const schema = [{ name: 'software-dev', params: [], stages: [{ key: 'do', label: 'Working' }, { key: 'review', label: 'Review' }] }];
const para = 'The hero now leads with what the product does, and the pricing table lines up on phones. ';
const message = (i) => ({ id: `m${i}`, role: i % 2 ? 'agent' : 'user', text: i % 2 ? para.repeat(4) : `Could you look at part ${i} of the page?`, ts: 1_700_000_000_000 + i * 60_000 });
const actions = [{ name: 'followUp', enabled: true, args: ['text'] }, { name: 'openPr', label: 'Open PR', enabled: true }];

(async () => {
  const browser = await launch();
  const shots = process.env.SCREENSHOT_DIR;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const shot = async (page, name) => { if (shots) await page.screenshot({ path: path.join(shots, name) }); };
  // `keyboard` stands in for iOS Safari: the layout keeps its size and only
  // the visual viewport shrinks above the keyboard.
  const open = async (options, { keyboard } = {}) => {
    const messages = Array.from({ length: 24 }, (_, i) => message(i));
    const view = taskView(task, { messages, actions });
    const context = await browser.newContext({ serviceWorkers: 'block', ...options });
    const { sockets } = await fakeConsole(context, { project, tasks: [task], schema, api(p) {
      if (p === '/api/tasks/t1') return view;
      // f composes (src/contrib/manifests.ts).
      if (p === '/api/contributions') return { slots: [], events: [], commands: [{ id: 'task.followUp', workflow: 'software-dev', title: 'Send follow-up', keybinding: 'f' }] };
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
    await page.locator('.followup-input').waitFor();
    await page.waitForTimeout(300);
    let seq = 10;
    // Another message arrives, as the agent says something.
    const arrive = async () => {
      messages.push(message(messages.length));
      sockets.at(-1).send(JSON.stringify({ seq: seq++, type: 'view.updated', taskId: 't1', projectId: 'p', ts: Date.now(), payload: { ...view, messages: [...messages] } }));
      await page.locator(`[data-conversation-key*="m${messages.length - 1}"], #ck-thread :text("part ${messages.length - 1} of")`).first().waitFor({ state: 'attached' }).catch(() => {});
      await page.waitForTimeout(250);
    };
    return { context, page, errors, arrive };
  };
  // Where things are, against the thread's visible part.
  const geometry = (page) => page.evaluate(() => {
    const thread = document.getElementById('ck-thread');
    const ta = document.querySelector('.followup-input');
    const view = thread.getBoundingClientRect();
    const box = ta.getBoundingClientRect();
    const send = document.querySelector('.followup-send').getBoundingClientRect();
    const latest = document.querySelector('.ck-latest');
    return { top: view.top, bottom: view.bottom, scrollTop: thread.scrollTop, gap: thread.scrollHeight - thread.scrollTop - thread.clientHeight,
      boxTop: box.top, boxBottom: box.bottom, boxHeight: box.height, sendTop: send.top, sendBottom: send.bottom,
      inner: ta.scrollHeight - ta.clientHeight, innerTop: ta.scrollTop, overflow: getComputedStyle(ta).overflowY,
      inThread: thread.contains(ta), focused: document.activeElement === ta,
      latest: !!latest && getComputedStyle(latest).visibility !== 'hidden' && latest.getClientRects().length > 0 && !latest.hidden,
      unread: !!latest?.classList.contains('unread') };
  });
  // The caret's line, measured by the browser itself: where the next character lands.
  const caretVisible = (page) => page.evaluate(() => {
    const thread = document.getElementById('ck-thread');
    const ta = document.querySelector('.followup-input');
    const style = getComputedStyle(ta);
    const mirror = document.createElement('div');
    for (const prop of ['boxSizing', 'width', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'tabSize', 'wordSpacing'])
      mirror.style[prop] = style[prop];
    Object.assign(mirror.style, { position: 'absolute', visibility: 'hidden', whiteSpace: 'pre-wrap', overflowWrap: 'break-word', top: '0', left: '0', borderStyle: 'solid' });
    mirror.textContent = ta.value.slice(0, ta.selectionEnd);
    const mark = document.createElement('span'); mark.textContent = '​'; mirror.append(mark);
    document.body.append(mirror);
    const y = mark.offsetTop; mirror.remove();
    const line = parseFloat(style.lineHeight);
    const top = ta.getBoundingClientRect().top + y - ta.scrollTop;
    const view = thread.getBoundingClientRect();
    const visibleBottom = Math.min(view.bottom, window.visualViewport ? window.visualViewport.height : innerHeight);
    return { ok: top >= view.top - 1 && top + line <= visibleBottom + 1, top, bottom: top + line, view: [view.top, visibleBottom] };
  });

  // Desktop and each phone are their own browser context, run side by side:
  // the file stays inside the suite's 20 s per file (tests/helpers/run-web-regression.ts).
  // ── Desktop ─────────────────────────────────────────────────────────────
  const desktop = async () => {
    {
      const { context, page, errors, arrive } = await open({ viewport: { width: 1280, height: 800 } });
      let g = await geometry(page);
      assert.ok(g.inThread, 'the message box is part of the conversation thread, not a dock under it');
      assert.ok(g.boxBottom <= g.bottom + 1 && g.sendBottom <= g.bottom + 1, `opening the task shows the latest and the message box (${JSON.stringify(g)})`);
      assert.equal(g.latest, false, 'at the end, no ↓');
      await shot(page, 'desktop-opened.png');

      // Reading back: the box goes away with the thread; ↓ appears.
      await page.locator('#ck-thread').hover();
      await page.mouse.wheel(0, -1500);
      await page.waitForTimeout(300);
      g = await geometry(page);
      assert.ok(g.boxTop > g.bottom, 'scrolled up, the message box is out of view');
      assert.equal(g.latest, true, 'scrolled up, ↓ is offered');
      assert.equal(g.unread, false, 'nothing new yet');
      await shot(page, 'desktop-scrolled-up.png');

      // Something new while reading back: no yank; ↓ says so.
      const before = g.scrollTop;
      await arrive();
      g = await geometry(page);
      assert.ok(Math.abs(g.scrollTop - before) < 2, `a new message does not move a reader who scrolled up (${before} → ${g.scrollTop})`);
      assert.equal(g.unread, true, '↓ marks what arrived meanwhile');
      await shot(page, 'desktop-new-message.png');

      // ↓ goes back to the end: the latest and the message box.
      await page.locator('.ck-latest').click();
      await page.waitForFunction(() => { const t = document.getElementById('ck-thread'); return t.scrollHeight - t.scrollTop - t.clientHeight < 2; });
      await page.waitForTimeout(150);
      g = await geometry(page);
      assert.ok(g.boxBottom <= g.bottom + 1, '↓ brings the message box back');
      assert.equal(g.latest, false, 'and goes away');
      assert.equal(g.unread, false, 'its mark is read');

      // At the end, new output keeps the reader at the end.
      await arrive();
      g = await geometry(page);
      assert.ok(g.gap < 2, `a reader at the end stays at the end (${g.gap})`);

      // f from far up opens the box where the reader is (Reply here, task #1489): the thread stays put.
      await page.locator('#ck-thread').evaluate((el) => { el.scrollTop = 0; el.focus(); });
      await page.waitForTimeout(100);
      await page.keyboard.press('f');
      await page.waitForTimeout(250);
      g = await geometry(page);
      assert.ok(g.focused, 'f focuses the message box');
      assert.equal(g.scrollTop, 0, 'where the reader is');
      assert.ok(g.boxTop >= g.top - 1 && g.boxBottom <= g.bottom + 1, `on screen (${JSON.stringify(g)})`);
      assert.ok((await caretVisible(page)).ok, 'with its caret on screen');
      // Down at the end, it is the box in its place again.
      await page.locator('#ck-thread').evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await page.waitForFunction(() => !document.getElementById('ck-thread').classList.contains('pinned'));

      // Typing 200 lines: the box grows, never scrolls inside, and the caret stays on screen.
      const input = page.locator('.followup-input');
      await input.click();
      for (let i = 1; i <= 200; i++) {
        await page.keyboard.type(`Line ${i}`);
        if (i < 200) await page.keyboard.press('Shift+Enter');
        if (i % 50 === 0) {
          const c = await caretVisible(page);
          assert.ok(c.ok, `typing line ${i}: the caret is on screen (${JSON.stringify(c)})`);
          const now = await geometry(page);
          assert.ok(now.inner <= 1 && now.innerTop === 0, `typing line ${i}: the box has no scroll of its own (${now.inner})`);
        }
      }
      g = await geometry(page);
      assert.equal(g.overflow, 'hidden', 'the box never shows a scrollbar of its own');
      assert.ok(g.boxHeight > 200 * 20, `the box holds all 200 lines (${g.boxHeight}px)`);
      assert.ok(g.sendBottom <= g.bottom + 1, 'typing at the end keeps Send in view');
      await shot(page, 'desktop-200-lines.png');

      // Typing in the middle of the draft keeps that caret on screen too.
      await page.evaluate(() => { const ta = document.querySelector('.followup-input'); const at = ta.value.indexOf('Line 100'); ta.setSelectionRange(at, at); });
      await page.locator('#ck-thread').evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await page.keyboard.type('X');
      await page.waitForTimeout(100);
      assert.ok((await caretVisible(page)).ok, 'typing mid-draft scrolls the thread to the caret');
      assert.ok((await input.inputValue()).includes('XLine 100'));

      // The grip: drag the box much taller; it stays that tall while typing.
      await input.fill('Short');
      await page.waitForTimeout(100);
      await page.locator('#ck-thread').evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await page.waitForTimeout(100);
      // Drag the grip down by 300px, three times, scrolling to the end between
      // drags as a person would to go past the window's bottom.
      const drag = async () => {
        await page.locator('#ck-thread').evaluate((el) => { el.scrollTop = el.scrollHeight; });
        await page.waitForTimeout(100);
        const box = await input.boundingBox();
        const x = box.x + box.width - 3, y = box.y + box.height - 3;
        await page.mouse.move(x, y);
        await page.mouse.down();
        for (let step = 1; step <= 10; step++) await page.mouse.move(x, y + step * 30);
        await page.mouse.up();
        return [box.height, (await input.boundingBox()).height];
      };
      let twice = 0;
      for (let i = 0; i < 3; i++) {
        const [from, to] = await drag();
        assert.ok(to >= from + 290, `drag ${i + 1}: the grip makes the box taller by what it moved (${from} → ${to})`);
        twice = to;
      }
      assert.ok(twice > 800, `taller than the window: no maximum (${twice})`);
      assert.ok(await input.evaluate((ta) => ta.scrollHeight <= ta.clientHeight + 1), 'still no scroll of its own');
      await input.click();
      await page.keyboard.type(' and more');
      await page.waitForTimeout(100);
      assert.ok(Math.abs((await input.boundingBox()).height - twice) < 2, 'the dragged size stays while typing');
      await arrive();
      assert.ok(Math.abs((await input.boundingBox()).height - twice) < 2, 'and across repaints');
      await shot(page, 'desktop-dragged.png');

      // The draft is kept per task: a reload brings it back.
      await page.reload();
      await page.locator('.followup-input').waitFor();
      assert.equal(await page.locator('.followup-input').inputValue(), 'Short and more', 'the draft survives a reload');
      assert.deepEqual(errors, []);
      await context.close();
    }

  };
  // ── Phones: Android Chrome resizes the page above the keyboard ───────────
  const phone = async ([name, device]) => {
    {
      const { userAgent, viewport, deviceScaleFactor, isMobile, hasTouch } = device;
      const keyboard = name === 'iphone';
      const { context, page, errors } = await open({ userAgent, viewport, deviceScaleFactor, isMobile, hasTouch }, { keyboard });
      const input = page.locator('.followup-input');
      let g = await geometry(page);
      assert.ok(g.inThread, `${name}: the message box is in the thread`);
      await page.locator('#ck-thread').evaluate((el) => { el.scrollTop = 0; });
      await page.waitForTimeout(250);
      g = await geometry(page);
      assert.ok(g.boxTop > g.bottom && g.latest, `${name}: scrolled up, the box is gone and ↓ is offered`);
      await shot(page, `${name}-scrolled-up.png`);
      await page.locator('.ck-latest').tap();
      await page.waitForFunction(() => { const t = document.getElementById('ck-thread'); return t.scrollHeight - t.scrollTop - t.clientHeight < 2; });
      await input.tap();
      // The keyboard opens: Android resizes the page, iOS only the visual viewport.
      const keyboardHeight = Math.round(viewport.height * 0.45);
      if (keyboard) await page.evaluate((h) => window.showKeyboard(h), viewport.height - keyboardHeight);
      else await page.setViewportSize({ width: viewport.width, height: viewport.height - keyboardHeight });
      await page.waitForTimeout(250);
      let c = await caretVisible(page);
      assert.ok(c.ok, `${name}: the keyboard does not cover the caret (${JSON.stringify(c)})`);
      for (let i = 1; i <= 30; i++) { await page.keyboard.type(`Line ${i} from a phone`); if (i < 30) await page.keyboard.press('Enter'); }
      await page.waitForTimeout(150);
      c = await caretVisible(page);
      assert.ok(c.ok, `${name}: after 30 lines the caret is above the keyboard (${JSON.stringify(c)})`);
      g = await geometry(page);
      assert.ok(g.inner <= 1, `${name}: the box has no scroll of its own`);
      const visible = keyboard ? viewport.height - keyboardHeight : viewport.height - keyboardHeight;
      assert.ok(g.sendBottom <= visible + 1, `${name}: Send is above the keyboard (${g.sendBottom} ≤ ${visible})`);
      assert.ok(await page.locator('.followup-send').evaluate((button) => {
        const box = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      }), `${name}: nothing covers Send`);
      await shot(page, `${name}-keyboard.png`);
      assert.deepEqual(errors, []);
      await context.close();
    }
  };

  try {
    await Promise.all([desktop(), ...[['android', devices['Pixel 7']], ['iphone', devices['iPhone 13']]].map(phone)]);
    console.log('inline composer browser regression passed');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
