// Real browser regression: the one floating button back to the end of a
// conversation (task #1469, merged into #1301's ↓ Latest). While the message
// box is out of view — the reader is somewhere up the thread — a small round
// button floats at the thread's bottom right; where the box takes a message it
// is "Write a message": a click glides down to the box (instantly for a reader
// who asked for less motion) and focuses it with its draft as it was. In view,
// the button is gone. Something arriving meanwhile marks it. Where nothing can
// be written it is ↓ Latest and only scrolls. It works in every conversation
// (the shared one with called-in agents, the Review stage) and on a phone,
// above the Status bar. Light and dark screenshots for each.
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
const DRAFT = 'Half a thought I was writing\nbefore I scrolled up';

(async () => {
  const browser = await launch();
  const shots = process.env.SCREENSHOT_DIR;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const shot = async (page, name) => { if (shots) await page.screenshot({ path: path.join(shots, name) }); };

  const open = async (options, fields, stage = 'do') => {
    const task = { id: 't1', projectId: 'p', num: 1, title: 'Tidy the landing page', workflow: 'software-dev', params: {}, tags: [], lastView: { stage, status: 'waiting' } };
    const messages = Array.from({ length: 24 }, (_, i) => message(i));
    const view = taskView(task, { stage, status: 'waiting', messages, ...fields });
    const context = await browser.newContext({ serviceWorkers: 'block', ...options });
    const { sockets } = await fakeConsole(context, { project, tasks: [task], schema, api(p) {
      if (p === '/api/tasks/t1') return view;
      if (p === '/api/contributions') return { slots: [], events: [], commands: [{ id: 'task.followUp', workflow: 'software-dev', title: 'Send follow-up', keybinding: 'f' }] };
    } });
    context.setDefaultTimeout(8000);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto('http://console.test/org/workspace/tasks/1');
    await page.locator('#ck-thread .ck-end').waitFor();
    await page.waitForTimeout(300);
    let seq = 10;
    const arrive = async () => {
      messages.push(message(messages.length));
      sockets.at(-1).send(JSON.stringify({ seq: seq++, type: 'view.updated', taskId: 't1', projectId: 'p', ts: Date.now(), payload: { ...view, messages: [...messages] } }));
      await page.waitForFunction((n) => document.getElementById('ck-thread').textContent.includes(`part ${n} of`) || document.querySelectorAll('#ck-thread .msg').length > n, messages.length - 1).catch(() => {});
      await page.waitForTimeout(250);
    };
    return { context, page, errors, arrive };
  };
  // Shown: on screen and opaque (it fades), with what it says and does.
  const button = (page) => page.evaluate(() => {
    const thread = document.getElementById('ck-thread');
    const b = thread.querySelector('.ck-latest');
    const r = b.getBoundingClientRect(), t = thread.getBoundingClientRect();
    const ta = thread.querySelector('.followup-input');
    const box = ta?.getBoundingClientRect();
    const style = getComputedStyle(b);
    return { shown: !b.hidden && style.visibility === 'visible', opacity: Number(style.opacity), label: b.getAttribute('aria-label'), title: b.title,
      kind: b.dataset.kind, unread: b.classList.contains('unread'), text: b.textContent.trim(), rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width },
      thread: { left: t.left, right: t.right, top: t.top, bottom: t.bottom }, box: box && { top: box.top, bottom: box.bottom, right: box.right },
      gap: thread.scrollHeight - thread.scrollTop - thread.clientHeight, focused: !!ta && document.activeElement === ta,
      value: ta?.value, caret: ta && [ta.selectionStart, ta.selectionEnd], focusedTag: document.activeElement?.tagName };
  });
  const scrollUp = async (page) => {
    await page.locator('#ck-thread').evaluate((el) => { el.scrollTop = 0; });
    await page.waitForFunction(() => { const b = document.querySelector('#ck-thread .ck-latest'); return !b.hidden && getComputedStyle(b).opacity === '1'; });
  };
  const toEnd = async (page) => {
    await page.locator('#ck-thread').evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await page.waitForFunction(() => document.querySelector('#ck-thread .ck-latest').hidden);
  };
  const typeDraft = async (page) => {
    await page.locator('.followup-input').click();
    await page.keyboard.type(DRAFT.split('\n')[0]);
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type(DRAFT.split('\n')[1]);
    // Leave the caret mid-draft: the button must not move it.
    await page.locator('.followup-input').evaluate((ta) => ta.setSelectionRange(4, 4));
    await page.locator('#ck-thread').evaluate((el) => el.focus());
  };

  // Each scenario is its own browser context, run side by side: the whole file
  // stays well inside the suite's 20 s per file (tests/helpers/run-web-regression.ts).
  // ── Desktop, a shared conversation with a called-in agent (the @Agent chip) ──
  const desktop = async (scheme) => {
      {
        const participants = [{ key: 'do', label: 'Agent', role: 'do', state: 'idle', messages: 12 }, { key: 'agent-1', label: 'Agent 1', role: 'do', state: 'idle', messages: 1 }];
        const { context, page, errors, arrive } = await open({ viewport: { width: 1280, height: 800 }, colorScheme: scheme }, { actions: [followUp], participants });
        let b = await button(page);
        assert.equal(b.shown, false, `${scheme}: the box in view, no button (${JSON.stringify(b)})`);
        await typeDraft(page);
        await scrollUp(page);
        b = await button(page);
        assert.ok(b.shown && b.opacity === 1, `${scheme}: the box scrolled away, the button floats in`);
        assert.equal(b.kind, 'write');
        assert.equal(b.label, 'Write a message (f)', 'named in its tooltip, with the existing f shortcut');
        assert.equal(b.title, b.label);
        assert.equal(b.text, '', 'an icon, no text');
        assert.equal(b.rect.width, 40);
        assert.ok(b.rect.bottom <= b.thread.bottom - 16 && b.rect.bottom >= b.thread.bottom - 32, `bottom of the thread (${JSON.stringify(b)})`);
        // Beside the reading column's right edge, not over its text.
        const column = await page.locator('#ck-thread > .thread').evaluate((el) => el.getBoundingClientRect().right);
        assert.ok(b.rect.left > column && b.rect.left - column < 32, `right of the reading column (${b.rect.left} vs ${column})`);
        await shot(page, `desktop-${scheme}-write.png`);

        // Something new arrives below: a dot, and the tooltip says so.
        await arrive();
        b = await button(page);
        assert.ok(b.shown && b.unread, `${scheme}: new messages mark it`);
        assert.equal(b.label, 'New messages · Write a message (f)');
        await shot(page, `desktop-${scheme}-new-messages.png`);

        // Click: it glides (not a jump) to the end and focuses the box, its draft and caret intact.
        const before = (await button(page)).gap;
        await page.locator('.ck-latest').click();
        const right = await button(page);
        assert.ok(right.focused, `${scheme}: the box has focus at once`);
        // A glide passes through the middle of the thread on its way down; a jump would not.
        await page.waitForFunction((from) => { const t = document.getElementById('ck-thread'); const gap = t.scrollHeight - t.scrollTop - t.clientHeight; return gap > 50 && gap < from - 50; },
          before, { polling: 'raf', timeout: 2000 });
        await page.waitForFunction(() => { const t = document.getElementById('ck-thread'); return t.scrollHeight - t.scrollTop - t.clientHeight < 2; });
        await page.waitForTimeout(250);
        b = await button(page);
        assert.ok(b.box.bottom <= b.thread.bottom && b.box.top >= b.thread.top, `${scheme}: the box in view`);
        assert.ok(b.focused, `${scheme}: and focused`);
        assert.equal(b.value, DRAFT, 'the draft as it was');
        assert.deepEqual(b.caret, [4, 4], 'its caret where it was left');
        assert.equal(b.shown, false, 'the button gone');
        assert.equal(b.unread, false, 'its mark read');
        await shot(page, `desktop-${scheme}-arrived.png`);

        // Scrolling back by hand hides it as well.
        await scrollUp(page);
        await toEnd(page);
        assert.deepEqual(errors, []);
        await context.close();
      }
  };
  // ── Phone: above the Status bar, clear of the home indicator; a tap opens the box ──
  const phone = async (scheme) => {
      {
        const participants = [{ key: 'do', label: 'Agent', role: 'do', state: 'idle', messages: 12 }];
        const { context, page, errors } = await open({ ...devices['iPhone 13'], colorScheme: scheme }, { actions: [followUp], participants });
        let b = await button(page);
        assert.equal(b.shown, false, `phone ${scheme}: the box in view, no button`);
        await scrollUp(page);
        b = await button(page);
        assert.ok(b.shown, `phone ${scheme}: scrolled up, the button`);
        assert.equal(b.rect.width, 44, 'phone: a thumb-sized target');
        assert.ok(b.rect.right <= b.thread.right - 8 && b.rect.bottom <= b.thread.bottom - 8, `phone: inside the thread, bottom right (${JSON.stringify(b)})`);
        const peek = await page.locator('.status-peek').evaluate((el) => el.getBoundingClientRect().top).catch(() => Infinity);
        assert.ok(b.rect.bottom < peek, `phone: above the Status bar (${b.rect.bottom} < ${peek})`);
        await shot(page, `phone-${scheme}-write.png`);
        await page.locator('.ck-latest').tap();
        await page.waitForFunction(() => document.activeElement?.classList.contains('followup-input'));
        await page.waitForFunction(() => { const t = document.getElementById('ck-thread'); return t.scrollHeight - t.scrollTop - t.clientHeight < 2; });
        await page.waitForTimeout(250);
        b = await button(page);
        assert.ok(b.focused && !b.shown, `phone ${scheme}: tapped, the box focused and the button gone`);
        await shot(page, `phone-${scheme}-focused.png`);
        assert.deepEqual(errors, []);
        await context.close();
      }
  };
  // ── Review stage, with less motion asked for: the jump is instant ──
  const review = async () => {
    {
      const { context, page, errors } = await open({ viewport: { width: 1100, height: 760 }, reducedMotion: 'reduce' },
        { actions: [followUp, { name: 'approve', label: 'Confirm', enabled: true }] }, 'review');
      await scrollUp(page);
      const b = await button(page);
      assert.equal(b.kind, 'write', 'review: the same button');
      await page.locator('.ck-latest').click();
      const after = await button(page);
      assert.ok(after.gap < 2, `review, reduced motion: at the end at once (${after.gap})`);
      assert.ok(after.focused, 'review: focused');
      await page.waitForFunction(() => document.querySelector('#ck-thread .ck-latest').hidden);
      assert.deepEqual(errors, []);
      await context.close();
    }
  };
  // ── Nothing to write (the box is not offered): ↓ Latest, which only scrolls ──
  const latest = async () => {
    {
      const { context, page, errors } = await open({ viewport: { width: 1100, height: 760 } }, { actions: [{ name: 'openPr', label: 'Open PR', enabled: true }] });
      assert.equal(await page.locator('.followup-input').count(), 0);
      await scrollUp(page);
      const b = await button(page);
      assert.equal(b.kind, 'latest');
      assert.equal(b.label, 'Latest');
      await page.locator('.ck-latest').click();
      await page.waitForFunction(() => { const t = document.getElementById('ck-thread'); return t.scrollHeight - t.scrollTop - t.clientHeight < 2; });
      await page.waitForFunction(() => document.querySelector('#ck-thread .ck-latest').hidden);
      assert.notEqual((await button(page)).focusedTag, 'TEXTAREA');
      assert.deepEqual(errors, []);
      await context.close();
    }
  };

  try {
    // Dark differs only in colour: it is drawn when screenshots are asked for.
    const schemes = shots ? ['light', 'dark'] : ['light'];
    await Promise.all([...schemes.flatMap((scheme) => [desktop(scheme), phone(scheme)]), review(), latest()]);
    console.log('conversation end button browser regression passed');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
