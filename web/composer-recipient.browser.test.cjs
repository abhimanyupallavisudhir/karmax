// Real browser regression: with more than one agent in a task's conversation,
// the message box starts with whom it messages as a mention chip,
// [@Agent 0 ▾] — the default recipient: the agent you are in conversation
// with (the last you addressed, or one that spoke to you since), else the main
// agent, following it live until the person changes it. Addressing Agent 1
// keeps the box on Agent 1 — after sending, a reload, other agents talking —
// so a follow-up never slips back to Agent 0 (so-arena#6). An agent's name
// typed at the start takes the chip's place. Clicking the
// chip (or Enter/↓ on it) opens the @ menu's agents and New agent; picking one
// changes who receives the message, which is sent exactly as if the mention had
// been typed in front of it. Backspace removes it, and the placeholder then
// names who gets the text by default; sending resets it to the default. The main agent is
// "Agent 0" once an Agent 1 exists — in every earlier message too — and
// "Agent" otherwise; with one agent there is no chip. A computer and a phone,
// light and dark.
// Run: node web/composer-recipient.browser.test.cjs [screenshot-dir]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fakeConsole, launch } = require('../tests/helpers/fake-console.cjs');

(async () => {
  const shots = process.argv[2];
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const browser = await launch();
  try {
    const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
    const task = { id: 't', projectId: 'p', num: 12, title: 'Streaming parser', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'active' } };
    const schema = [{ name: 'software-dev', params: [], stages: [{ key: 'do', label: 'Working' }] }];
    const followUp = { name: 'followUp', label: 'Send', enabled: true, args: ['text'] };
    const now = Date.now();
    // The main agent's label as a server says it; the console names it by the task's agents.
    const main = { key: 'do', label: 'Agent', role: 'do', state: 'idle', messages: 2 };
    const agent1 = { key: 'agent-1', label: 'Agent 1', role: 'agent', state: 'idle', messages: 1 };
    const agent2 = { key: 'agent-2', label: 'Agent 2', role: 'agent', state: 'idle', messages: 1 };
    const base = [
      { id: 'm0', role: 'user', author: 'user:u', text: 'Make the parser streaming.', ts: now - 90_000 },
      { id: 'm00', role: 'agent', text: 'Started on the parser.', ts: now - 80_000 },
      { id: 'm1', role: 'user', author: 'user:u', to: ['agent:agent-1', 'agent:agent-2'], text: '@Agent 1 write the docs; @Agent 2 add benchmarks.', ts: now - 60_000 },
      { id: 'm2', role: 'agent', author: 'agent-1', to: ['agent:do'], text: 'Docs drafted for the new parser API.', ts: now - 50_000 },
      { id: 'm2b', role: 'agent', author: 'agent-2', to: ['agent:do'], text: 'Benchmarks added.', ts: now - 45_000 },
      { id: 'm3', role: 'agent', text: 'Parser streams now; tests pass.', ts: now - 40_000 },
    ];
    const ask = { id: 'q1', role: 'agent', author: 'agent-1', to: ['user:u'], text: 'Should the docs cover the old sync API too?', ts: now - 30_000 };

    const open = async ({ viewport, colorScheme, phone, participants = [main, agent1, agent2], messages = base, queue = false }) => {
      const view = { taskId: 't', projectId: 'p', num: 12, title: task.title, workflow: 'software-dev', stage: 'do', status: 'waiting', state: {},
        actions: [followUp], participants, messages: [...messages] };
      const context = await browser.newContext({ serviceWorkers: 'block', viewport, colorScheme, deviceScaleFactor: 2,
        ...(phone ? { isMobile: true, hasTouch: true } : {}) });
      const sent = [];
      const { sockets } = await fakeConsole(context, { project, tasks: [task], schema, api(p, request) {
        if (p === '/api/tasks/t') return view;
        if (p === '/api/tasks/t/messages' && request.method() === 'POST') {
          const body = request.postDataJSON();
          sent.push(body);
          const message = { id: `r${sent.length}`, role: 'user', author: 'user:u', to: body.to, text: body.text, ts: Date.now() };
          // While another agent works the message waits for its recipient (#1388).
          // The view lists it as pending, as the server's does, so a refresh keeps it on the page.
          if (queue) {
            view.pendingMessages = [...(view.pendingMessages || []), { message, role: 'do', mine: true }];
            return { message: { ...message, queued: true } };
          }
          view.messages = [...view.messages, message];
          return { message };
        }
        return undefined;
      } });
      context.setDefaultTimeout(8000);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => { errors.push(error.message); console.error('page:', error.message); });
      await page.goto('http://console.test/org/workspace/tasks/12/checkin');
      await page.locator('#ck-thread').getByText(messages.at(-1).text).waitFor();
      let seq = 10;
      const update = (patch) => {
        Object.assign(view, patch);
        sockets.at(-1).send(JSON.stringify({ seq: seq++, type: 'view.updated', taskId: 't', projectId: 'p', ts: Date.now(), payload: view }));
      };
      return { context, page, errors, view, sent, update };
    };
    const field = (page) => page.locator('.followup-box[data-role="do"] .followup-input');
    const chip = (page) => page.locator('.followup-box[data-role="do"] .recipient-chip');
    const menu = (page) => page.locator('.agent-mention-menu');
    const chipIs = (page, text) => page.waitForFunction((want) =>
      document.querySelector('.followup-box[data-role="do"] .recipient-chip')?.textContent === want, text);
    const placeholderIs = (page, text) => page.waitForFunction((want) =>
      document.querySelector('.followup-box[data-role="do"] .followup-input')?.placeholder.split(' · ')[0] === want, text);
    // The speaker labels of the conversation's messages, in order.
    const speakers = (page) => page.locator('#ck-thread .msg:not(.pending) > .msg-meta .role, #ck-thread .msg:not(.pending) > .role').allInnerTexts();
    const send = async (page, text) => {
      await field(page).fill(text);
      await page.locator('.followup-send').click();
      await page.waitForFunction(() => document.querySelector('.followup-input')?.value === '');
    };
    const shot = async (page, name) => {
      if (!shots) return;
      await page.waitForTimeout(250);
      await page.screenshot({ path: path.join(shots, `${name}.png`) });
    };

    // A computer, light.
    {
      const { context, page, errors, view, sent, update } = await open({ viewport: { width: 1100, height: 720 }, colorScheme: 'light' });
      // The chip names the default recipient — the main agent, "Agent 0" beside Agent 1 —
      // on the field's first line, the text starting after it.
      await chipIs(page, '@Agent 0▾');
      assert.equal(await chip(page).getAttribute('aria-haspopup'), 'listbox');
      const box = await field(page).boundingBox(), at = await chip(page).boundingBox();
      assert.ok(at.y > box.y && at.y + at.height < box.y + 40 && at.x < box.x + 20, 'the chip sits at the start of the text, in the box');
      assert.ok(parseFloat(await field(page).evaluate((el) => el.style.textIndent)) > at.width, 'the text starts after it');
      // Every message of the main agent reads "Agent 0", the earlier ones too.
      const said = await speakers(page);
      assert.ok(said.filter((s) => s.startsWith('Agent 0')).length >= 2, `the main agent's messages read Agent 0: ${said}`);
      assert.ok(!said.some((s) => /^Agent(\s*$|\s*·)/.test(s)), `no message says "Agent" alone: ${said}`);
      assert.equal((await field(page).getAttribute('placeholder')).split(' · ')[0], 'Message');
      await field(page).evaluate((el) => { el.marked = true; });
      await shot(page, 'desktop-light-chip');

      // Agent 1 asks you: the untouched chip follows the default, in the same field.
      update({ messages: [...view.messages, ask] });
      await chipIs(page, '@Agent 1▾');
      await placeholderIs(page, 'Reply');
      assert.ok(await field(page).evaluate((el) => el.marked === true), 'the field is kept while the chip changes');

      // You answer: sent as if "@Agent 1" were typed in front; then the chip is the new default.
      await send(page, 'Yes, briefly.');
      assert.deepEqual(sent.at(-1), { text: '@Agent 1 Yes, briefly.', to: ['agent:agent-1'] });
      update({ messages: [...view.messages] });
      // You spoke to Agent 1: the box stays on Agent 1 (it no longer goes back to Agent 0).
      await chipIs(page, '@Agent 1▾');
      await placeholderIs(page, 'Message');
      // So it does after a reload, and while other agents talk among themselves.
      await page.reload();
      await page.locator('#ck-thread').getByText('Yes, briefly.').waitFor();
      await chipIs(page, '@Agent 1▾');
      update({ messages: [...view.messages, { id: 'n1', role: 'agent', author: 'agent-2', to: ['agent:do'], text: 'Numbers are in.', ts: Date.now() }] });
      await page.locator('#ck-thread').getByText('Numbers are in.').waitFor();
      await chipIs(page, '@Agent 1▾');
      // The main agent speaking to everyone (its own words) takes over, as an answer to you would.
      update({ messages: [...view.messages, { id: 'n2', role: 'agent', text: 'Merged both.', ts: Date.now() }] });
      await chipIs(page, '@Agent 0▾');

      // Clicking it opens the @ menu's agents and New agent; picking one replaces it.
      await chip(page).click();
      await menu(page).getByText('New agent…').waitFor();
      assert.deepEqual(await menu(page).locator('.am-opt .wm-ref').allInnerTexts(), ['Agent 0', 'Agent 1', 'Agent 2', 'New agent…']);
      assert.deepEqual(await menu(page).locator('.am-key').allInnerTexts(), ['[0]', '[1]', '[2]', '[+]']);
      assert.equal(await chip(page).getAttribute('aria-expanded'), 'true');
      const opened = await menu(page).boundingBox();
      assert.ok(opened.y >= at.y + at.height - 1 || opened.y + opened.height <= at.y + 1, 'the menu opens at the chip');
      await shot(page, 'desktop-light-chip-menu');
      await menu(page).locator('.am-opt').filter({ hasText: 'Agent 2' }).dispatchEvent('mousedown');
      await chipIs(page, '@Agent 2▾');
      assert.equal(await menu(page).count(), 0);
      // A pick stays when the default changes.
      update({ messages: [...view.messages, { ...ask, id: 'q2', ts: Date.now() }] });
      await placeholderIs(page, 'Message');
      await chipIs(page, '@Agent 2▾');
      await send(page, 'Run the benchmarks again.');
      assert.deepEqual(sent.at(-1), { text: '@Agent 2 Run the benchmarks again.', to: ['agent:agent-2'] });

      // A mention picked at the very start of the text takes the chip's place, so
      // "@Agent 1 …" typed into an empty box still goes to Agent 1 alone.
      update({ messages: [...view.messages] });
      await chipIs(page, '@Agent 2▾');
      await field(page).focus();
      await page.keyboard.type('@1');
      await chipIs(page, '@Agent 1▾');
      assert.equal(await field(page).inputValue(), '', 'the typed @1 became the chip');
      await page.keyboard.type('One more thing.');
      await page.locator('.followup-send').click();
      await page.waitForFunction(() => document.querySelector('.followup-input')?.value === '');
      assert.deepEqual(sent.at(-1), { text: '@Agent 1 One more thing.', to: ['agent:agent-1'] });
      // Further in, it is one more recipient, as typed.
      update({ messages: [...view.messages] });
      await chipIs(page, '@Agent 1▾');
      await field(page).focus();
      await page.keyboard.type('Docs too, @2');
      await page.waitForFunction(() => document.querySelector('.followup-input')?.value === 'Docs too, @Agent 2 ');
      await page.locator('.followup-send').click();
      await page.waitForFunction(() => document.querySelector('.followup-input')?.value === '');
      assert.deepEqual(sent.at(-1), { text: '@Agent 1 Docs too, @Agent 2', to: ['agent:agent-1', 'agent:agent-2'] });

      // An agent's name typed (or pasted) at the start wins over the chip: the chip steps aside,
      // and comes back when the name is deleted. The server reads the text the same way.
      update({ messages: [...view.messages] });
      await chipIs(page, '@Agent 1▾');
      await field(page).fill('@Agent 0 Merge it.');
      await page.waitForFunction(() => !document.querySelector('.recipient-chip'));
      await field(page).fill('Merge it.');
      await chipIs(page, '@Agent 1▾');
      await field(page).fill('@agent 0 Merge it.');
      await page.waitForFunction(() => !document.querySelector('.recipient-chip'));
      await page.locator('.followup-send').click();
      await page.waitForFunction(() => document.querySelector('.followup-input')?.value === '');
      assert.deepEqual(sent.at(-1), { text: '@agent 0 Merge it.', to: ['agent:do'] });
      update({ messages: [...view.messages] });
      await chipIs(page, '@Agent 0▾');
      // Back to Agent 1 for the keyboard below.
      await send(page, '@Agent 1 And the docs.');
      assert.deepEqual(sent.at(-1), { text: '@Agent 1 And the docs.', to: ['agent:agent-1'] });

      // The keyboard: Shift+Tab from the text reaches the chip, ↓ opens the menu, ↓ Enter picks.
      update({ messages: [...view.messages] });
      await chipIs(page, '@Agent 1▾');
      await field(page).focus();
      await page.keyboard.press('Shift+Tab');
      assert.equal(await page.evaluate(() => document.activeElement?.className), 'recipient-chip');
      await page.keyboard.press('ArrowDown');
      await menu(page).getByText('New agent…').waitFor();
      assert.equal(await menu(page).locator('.am-opt.active .wm-ref').innerText(), 'Agent 1', 'it opens on whom the chip names');
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      await chipIs(page, '@Agent 2▾');
      assert.equal(await menu(page).count(), 0);

      // Backspace at the start removes it, like a typed mention: the placeholder then
      // names who gets the text by default, and it goes there unprefixed.
      await field(page).focus();
      await page.keyboard.press('Backspace');
      await page.waitForFunction(() => !document.querySelector('.recipient-chip'));
      await placeholderIs(page, 'Message Agent 1');
      assert.equal(await field(page).evaluate((el) => el.style.textIndent), '');
      await send(page, 'No chip.');
      assert.deepEqual(sent.at(-1), { text: 'No chip.', to: ['agent:agent-1'] });
      update({ messages: [...view.messages] });
      // Sent: the chip is back, naming the new default.
      await chipIs(page, '@Agent 1▾');
      assert.deepEqual(errors, []);
      await context.close();
    }

    // New agent from the chip, while an agent works: the message calls it, and waits queued for it.
    {
      const { context, page, errors, sent } = await open({ viewport: { width: 1100, height: 720 }, colorScheme: 'light', queue: true,
        participants: [{ ...main, state: 'running' }, agent1, agent2] });
      await chipIs(page, '@Agent 0▾');
      await chip(page).click();
      await menu(page).locator('.am-opt').filter({ hasText: 'New agent…' }).dispatchEvent('mousedown');
      await chipIs(page, '@Agent 3▾');
      await page.locator('.followup-new-agent[data-agent-key="agent-3"]').waitFor();
      await send(page, 'Profile the parser.');
      const body = sent.at(-1);
      assert.equal(body.text, '@Agent 3 Profile the parser.');
      assert.deepEqual(body.to, ['agent:agent-3']);
      assert.ok(body.agents?.['agent-3'], 'the new agent travels with the message');
      // Queued for it: the waiting message names its recipient.
      const pending = page.locator('#ck-thread .msg.pending');
      await pending.waitFor();
      assert.equal((await pending.locator('.msg-to').innerText()).trim(), '→ Agent 3');
      // Your message waiting for Agent 3 is the last thing you said: the box stays on it.
      await chipIs(page, '@Agent 3▾');
      // Picked from the chip while queued: the queued message names Agent 1.
      await chip(page).click();
      await menu(page).locator('.am-opt').filter({ hasText: 'Agent 1' }).dispatchEvent('mousedown');
      await chipIs(page, '@Agent 1▾');
      await send(page, 'And update the docs.');
      assert.deepEqual(sent.at(-1).to, ['agent:agent-1']);
      await page.locator('#ck-thread .msg.pending').nth(1).waitFor();
      assert.equal((await page.locator('#ck-thread .msg.pending').nth(1).locator('.msg-to').innerText()).trim(), '→ Agent 1');
      assert.deepEqual(errors, []);
      await context.close();
    }

    // A computer, dark: the chip and its menu.
    {
      const { context, page, errors } = await open({ viewport: { width: 1100, height: 720 }, colorScheme: 'dark' });
      await chipIs(page, '@Agent 0▾');
      await shot(page, 'desktop-dark-chip');
      await chip(page).click();
      await menu(page).getByText('New agent…').waitFor();
      await shot(page, 'desktop-dark-chip-menu');
      assert.deepEqual(errors, []);
      await context.close();
    }

    // A phone (and the phone apps' web view), dark and light: the chip on the one-line box.
    for (const colorScheme of ['dark', 'light']) {
      const { context, page, errors, view, update } = await open({ viewport: { width: 390, height: 664 }, colorScheme, phone: true });
      await chipIs(page, '@Agent 0▾');
      assert.equal(await field(page).getAttribute('placeholder'), 'Message', 'a phone\'s box keeps to one line');
      const box = await field(page).boundingBox(), at = await chip(page).boundingBox();
      assert.ok(at.y >= box.y && at.y + at.height <= box.y + box.height, 'the chip fits the one-line box');
      await shot(page, `phone-${colorScheme}-chip`);
      update({ messages: [...view.messages, ask] });
      await chipIs(page, '@Agent 1▾');
      await chip(page).tap();
      await menu(page).getByText('New agent…').waitFor();
      const opened = await menu(page).boundingBox();
      assert.ok(opened.x >= 0 && opened.x + opened.width <= 390, 'the menu stays on screen');
      await shot(page, `phone-${colorScheme}-chip-menu`);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // "Agent 0" arrives with Agent 1, retroactively; a Responder alone leaves it "Agent".
    {
      const responder = { key: 'responder', label: 'Responder', role: 'responder', state: 'idle', messages: 1 };
      const said = [base[0], base[1], { id: 'r1', role: 'agent', author: 'responder', to: ['agent:do'], text: 'Use the v2 API.', ts: now - 70_000 }];
      const { context, page, errors, view, update } = await open({ viewport: { width: 1100, height: 720 }, colorScheme: 'light',
        participants: [main, responder], messages: said });
      // Two agents in the conversation: the chip, but the main agent is still "Agent".
      await chipIs(page, '@Agent▾');
      assert.ok((await speakers(page)).some((s) => /^Agent\b(?! 0)/.test(s)), 'the main agent is "Agent" beside a Responder');
      // Agent 1 is called in: every message of the main agent now reads "Agent 0".
      update({ participants: [main, responder, agent1], messages: [...view.messages, base[2], base[3], base[5]] });
      await chipIs(page, '@Agent 0▾');
      await page.waitForFunction(() => [...document.querySelectorAll('#ck-thread .msg .role')].some((el) => el.textContent.startsWith('Agent 0')));
      const after = await speakers(page);
      assert.ok(!after.some((s) => /^Agent(\s*$|\s*·)/.test(s)), `no message says "Agent" alone once Agent 1 exists: ${after}`);
      await chip(page).click();
      assert.deepEqual(await menu(page).locator('.am-opt .wm-ref').allInnerTexts(), ['Agent 0', 'Responder', 'Agent 1', 'New agent…']);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // One agent only: no chip, today's words.
    {
      const { context, page, errors } = await open({ viewport: { width: 1100, height: 720 }, colorScheme: 'light',
        participants: [main, { key: 'confirm', label: 'Reviewer', role: 'confirm', state: 'idle', messages: 0 }], messages: [base[0], base[1]] });
      await placeholderIs(page, 'Message the agent');
      assert.equal(await chip(page).count(), 0);
      assert.ok((await speakers(page)).some((s) => /^Agent\b(?! 0)/.test(s)), 'a lone agent is "Agent"');
      assert.deepEqual(errors, []);
      await context.close();
    }
    console.log('composer-recipient: ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
