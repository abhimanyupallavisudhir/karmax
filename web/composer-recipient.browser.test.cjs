// Real browser regression: with more than one agent in a task's conversation,
// the message box says whom text without an @mention goes to, by the name the
// thread shows, and follows it live: a helper asks you something ("Reply to
// Agent 1"), you answer, and it is the main agent again ("Message Agent"). How
// to address someone else is also a tooltip (hover on the box, tap on its ⓘ):
// a phone's one-line box has no room to say it. On a computer and a phone,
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
    const participants = [
      { key: 'do', label: 'Agent', role: 'do', state: 'idle', messages: 1 },
      { key: 'agent-1', label: 'Agent 1', role: 'agent', state: 'idle', messages: 1 },
    ];
    const base = [
      { id: 'm1', role: 'user', author: 'user:u', to: ['agent:do', 'agent:agent-1'], text: 'Make the parser streaming; @Agent 1 write the docs.', ts: now - 60_000 },
      { id: 'm2', role: 'agent', author: 'agent-1', to: ['agent:do'], text: 'Docs drafted for the new parser API.', ts: now - 50_000 },
      { id: 'm3', role: 'agent', text: 'Parser streams now; tests pass.', ts: now - 40_000 },
    ];
    const ask = { id: 'q1', role: 'agent', author: 'agent-1', to: ['user:u'], text: 'Should the docs cover the old sync API too?', ts: now - 30_000 };

    const open = async ({ viewport, colorScheme, phone }) => {
      const view = { taskId: 't', projectId: 'p', num: 12, title: task.title, workflow: 'software-dev', stage: 'do', status: 'waiting', state: {},
        actions: [followUp], participants, messages: [...base] };
      const context = await browser.newContext({ serviceWorkers: 'block', viewport, colorScheme, deviceScaleFactor: 2,
        ...(phone ? { isMobile: true, hasTouch: true } : {}) });
      const sent = [];
      const { sockets } = await fakeConsole(context, { project, tasks: [task], schema, api(p, request) {
        if (p === '/api/tasks/t') return view;
        if (p === '/api/tasks/t/messages' && request.method() === 'POST') {
          const body = request.postDataJSON();
          sent.push(body);
          const message = { id: `r${sent.length}`, role: 'user', author: 'user:u', to: body.to, text: body.text, ts: Date.now() };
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
      await page.locator('#ck-thread').getByText('Parser streams now').waitFor();
      let seq = 10;
      const update = (messages) => {
        view.messages = messages;
        sockets.at(-1).send(JSON.stringify({ seq: seq++, type: 'view.updated', taskId: 't', projectId: 'p', ts: Date.now(), payload: view }));
      };
      return { context, page, errors, view, sent, update };
    };
    const field = (page) => page.locator('.followup-box[data-role="do"] .followup-input');
    // Whom the box messages: its placeholder up to the hints a computer adds.
    const placeholderIs = (page, text) => page.waitForFunction((want) =>
      document.querySelector('.followup-box[data-role="do"] .followup-input')?.placeholder.split(' · ')[0] === want, text);
    const shot = async (page, name) => {
      if (!shots) return;
      await page.waitForTimeout(250);
      await page.screenshot({ path: path.join(shots, `${name}.png`) });
    };

    // A computer, light: the main agent by name, and the tooltips.
    {
      const { context, page, errors, view, sent, update } = await open({ viewport: { width: 1100, height: 720 }, colorScheme: 'light' });
      await placeholderIs(page, 'Message Agent');
      assert.equal(await field(page).getAttribute('placeholder'), 'Message Agent · @ to call an agent or person · [[ for wiki', 'a computer keeps the hints');
      assert.equal(await field(page).getAttribute('title'), '@ to message someone else · [[ to add a wiki page', 'the hint is a tooltip on the box');
      assert.match(await page.locator('.followup-box .prompt-attach-row .info-dot').getAttribute('title'), /^@ to message someone else/, 'and on its ⓘ, for a tap');
      await page.locator('.followup-input').evaluate((el) => { el.marked = true; });
      await shot(page, 'desktop-light-message-agent');

      // Agent 1 asks you: the box replies to it, the same field (not replaced).
      update([...view.messages, ask]);
      await placeholderIs(page, 'Reply to Agent 1');
      assert.ok(await page.locator('.followup-input').evaluate((el) => el.marked === true), 'the field is kept while it changes');
      await shot(page, 'desktop-light-reply-agent-1');

      // You answer (no @): it goes to Agent 1, and the box is the main agent's again.
      await field(page).fill('Yes, briefly.');
      await page.locator('.followup-send').click();
      await page.waitForFunction(() => document.querySelector('.followup-input')?.value === '');
      assert.deepEqual(sent.at(-1)?.to, ['agent:agent-1']);
      update([...view.messages]);
      await placeholderIs(page, 'Message Agent');

      // Asked again, then the main agent speaks to you: back to it.
      update([...view.messages, { ...ask, id: 'q2', ts: Date.now() }]);
      await placeholderIs(page, 'Reply to Agent 1');
      update([...view.messages, { id: 'm9', role: 'agent', text: 'Ready for review.', ts: Date.now() + 1 }]);
      await placeholderIs(page, 'Message Agent');
      assert.deepEqual(errors, []);
      await context.close();
    }

    // A computer, dark: the same words.
    {
      const { context, page, errors, view, update } = await open({ viewport: { width: 1100, height: 720 }, colorScheme: 'dark' });
      await placeholderIs(page, 'Message Agent');
      await shot(page, 'desktop-dark-message-agent');
      update([...view.messages, ask]);
      await placeholderIs(page, 'Reply to Agent 1');
      await shot(page, 'desktop-dark-reply-agent-1');
      assert.deepEqual(errors, []);
      await context.close();
    }

    // A phone (and the phone apps' web view), dark and light: the same short words; tapping ⓘ says how to address someone else.
    for (const colorScheme of ['dark', 'light']) {
      const { context, page, errors, view, update } = await open({ viewport: { width: 390, height: 664 }, colorScheme, phone: true });
      await placeholderIs(page, 'Message Agent');
      assert.equal(await field(page).getAttribute('placeholder'), 'Message Agent', 'a phone\'s box keeps to one line');
      await shot(page, `phone-${colorScheme}-message-agent`);
      update([...view.messages, ask]);
      await placeholderIs(page, 'Reply to Agent 1');
      await shot(page, `phone-${colorScheme}-reply-agent-1`);
      if (colorScheme === 'light') {
        await page.locator('.followup-box .prompt-attach-row .info-dot').tap();
        await page.locator('.toast').filter({ hasText: '@ to message someone else' }).waitFor();
        await shot(page, 'phone-light-tip');
      }
      assert.deepEqual(errors, []);
      await context.close();
    }

    // One agent only: today's words.
    {
      const solo = participants.slice(0, 1);
      const view = { taskId: 't', projectId: 'p', num: 12, title: task.title, workflow: 'software-dev', stage: 'do', status: 'waiting', state: {},
        actions: [followUp], participants: [...solo, { key: 'confirm', label: 'Reviewer', role: 'confirm', state: 'idle', messages: 0 }],
        messages: [base[0], base[2]] };
      const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1100, height: 720 } });
      await fakeConsole(context, { project, tasks: [task], schema, api(p) { if (p === '/api/tasks/t') return view; return undefined; } });
      const page = await context.newPage();
      await page.goto('http://console.test/org/workspace/tasks/12/checkin');
      await placeholderIs(page, 'Message the agent');
      await context.close();
    }
    console.log('composer-recipient: ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
