// One open copy of a question (task #1203, wiki features/task-todos § One copy
// of a question): #1190's agent asked the same form three times as each timed
// ask ran out. In the console only the latest is live; the earlier copies fold
// as "Replaced" in the conversation and on the to-do card. An answer submitted
// on a copy this page still shows as live, but that the agent has since
// replaced, goes to the current one if it asks the same, and otherwise says
// the question was replaced instead of sending.
// Run: node web/ask-replaced.browser.test.cjs   (ASK_SCREENSHOTS=<dir> also saves screenshots)
const assert = require('node:assert/strict');
const shots = process.env.ASK_SCREENSHOTS;
if (shots) require('node:fs').mkdirSync(shots, { recursive: true });
const { fakeConsole, launch } = require('../tests/helpers/fake-console.cjs');

const T0 = Date.now() - 3600_000;
const fence = (spec) => `\`\`\`form\n${JSON.stringify(spec)}\n\`\`\``;
const IOS = { title: 'Fix the iOS profiles', fields: [
  { name: 'portal', label: 'Who does the portal step?', options: ['I do it now', 'Give the agent an App Store Connect key'] },
  { name: 'rebuild', label: 'Then may the agent rebuild the profiles and re-run Mobile?', type: 'toggle' }] };
const REWORDED = { title: 'iOS signing', fields: [{ name: 'who', label: 'Who signs in to the Apple portal?' }] };
const ask = (id, ts, prose, form = IOS) => ({ id, role: 'agent', text: `${prose}\n\n${fence(form)}`, ts, asks: true });
const note = (id, ts) => ({ id, role: 'user', text: '(Resumed: nobody answered within your 45-minute limit.)', ts });
const MESSAGES = () => [
  { id: 'm0', role: 'user', text: 'Ship the mobile apps', ts: T0, author: 'user:u' },
  ask('ask-9', T0 + 1000, 'The iOS signing profiles are stale.'), note('wait-10', T0 + 2000),
  ask('ask-12', T0 + 3000, 'Still need this to finish iOS.'), note('wait-13', T0 + 4000),
  ask('ask-15', T0 + 5000, 'Reminder: iOS is blocked on this.'),
];
const item = (id, over = {}) => ({ id, kind: 'question', owner: 'you', title: 'Fix the iOS profiles', done: false, createdBy: 'system:asks',
  createdAt: T0, updatedAt: T0, form: JSON.stringify(IOS), messageId: id.split(':')[1], mayDecide: true, ...over });

(async () => {
  const browser = await launch();
  try {
    const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
    const task = { id: 't', projectId: 'p', num: 1, title: 'Mobile', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'active' } };
    const open = async (messages, todos, fresh = todos) => {
      const view = { taskId: 't', stage: 'do', status: 'active', workflow: 'software-dev', messages, todos: { items: todos, reviewsForYou: [] },
        actions: [{ name: 'followUp', label: 'Send', enabled: true }] };
      const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } });
      const sent = [];
      await fakeConsole(context, { project, tasks: [task], async api(p, request) {
        if (request.method() !== 'GET') {
          const body = request.postDataJSON();
          sent.push({ path: p, body });
          const message = { id: `u${sent.length}`, role: 'user', author: 'user:u', text: body.text, ts: Date.now() };
          messages.push(message);
          return { message, role: 'do' };
        }
        if (p === '/api/tasks/t') return view;
        // What the server has now: the page may be older (an old tab).
        if (p === '/api/tasks/t/todos') return { items: fresh, reviewsForYou: [] };
        if (p.endsWith('/events')) return [];
        return undefined;
      } });
      context.setDefaultTimeout(8000);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto('http://console.test/org/workspace/tasks/1');
      await page.locator('#ck-thread .msg.agent').first().waitFor();
      return { context, page, errors, sent };
    };
    const signals = (sent) => sent.filter((s) => s.path === '/api/tasks/t/signal').map((s) => s.body.text);

    // ── #1190: three copies, one live; the earlier two fold as Replaced, here and on the card ──
    {
      const todos = [item('form:ask-15:0'), item('form:ask-9:0', { replaced: { by: 'form:ask-15:0', at: T0 + 5000 } }),
        item('form:ask-12:0', { replaced: { by: 'form:ask-15:0', at: T0 + 5000 } })];
      const { context, page, errors, sent } = await open(MESSAGES(), todos);
      const thread = page.locator('#ck-thread');
      assert.equal(await thread.locator('form.ask-form.live').count(), 1, 'one live copy');
      assert.deepEqual(await thread.locator('details.ask-form-closed > summary').allInnerTexts(), ['Replaced', 'Replaced']);
      assert.equal(await thread.locator('details.ask-form-closed form.ask-form.live').count(), 0, 'a replaced copy is not answerable');
      // The card: one open question, the copies folded with the done ones as Replaced.
      const card = page.locator('#task-status');
      assert.equal(await card.locator('.todo-item:not(.done)').count(), 1);
      if (shots) { await thread.locator('details.ask-form-closed').first().scrollIntoViewIfNeeded(); await page.screenshot({ path: `${shots}/ask-replaced-conversation.png` }); }
      // Answering the live copy sends the answer, once.
      const live = thread.locator('form.ask-form.live');
      await live.locator('input[value="I do it now"]').check();
      await live.locator('.ask-submit').click();
      await page.waitForFunction(() => !document.querySelector('#ck-thread form.ask-form.live'));
      assert.equal(signals(sent).length, 1);
      assert.match(signals(sent)[0], /^- Who does the portal step\?: I do it now/m);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── An old tab answers a copy the agent has since replaced by the same question: it goes to the current one ──
    {
      const messages = MESSAGES().slice(0, 2);
      const fresh = [item('form:ask-9:0', { replaced: { by: 'form:ask-15:0', at: T0 + 5000 } }), item('form:ask-15:0')];
      const { context, page, errors, sent } = await open(messages, [item('form:ask-9:0')], fresh);
      const live = page.locator('#ck-thread form.ask-form.live');
      await live.locator('input[value="I do it now"]').check();
      await live.locator('.ask-submit').click();
      await page.waitForFunction(() => !document.querySelector('#ck-thread form.ask-form.live'));
      assert.equal(signals(sent).length, 1, 'sent: the current copy asks the same');
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── …replaced by another question, or withdrawn: it says so, and sends nothing ──
    for (const [closed, said] of [
      [{ replaced: { by: 'form:ask-15:0', at: T0 + 5000 } }, 'This question was replaced: answer the current one.'],
      [{ withdrawn: { by: 'agent', byLabel: 'Agent', at: T0 + 5000, reason: 'Found the key' } }, 'This question was withdrawn: it no longer needs an answer.'],
    ]) {
      const messages = MESSAGES().slice(0, 2);
      const fresh = [item('form:ask-9:0', closed), item('form:ask-15:0', { title: 'iOS signing', form: JSON.stringify(REWORDED) })];
      const { context, page, errors, sent } = await open(messages, [item('form:ask-9:0')], fresh);
      const live = page.locator('#ck-thread form.ask-form.live');
      await live.locator('input[value="I do it now"]').check();
      await live.locator('.ask-submit').click();
      await page.locator('#ck-thread .ask-error').waitFor();
      assert.equal(await page.locator('#ck-thread .ask-error').innerText(), said);
      assert.deepEqual(signals(sent), [], 'nothing sent');
      if (shots && closed.replaced) await page.screenshot({ path: `${shots}/ask-replaced-stale-answer.png` });
      assert.deepEqual(errors, []);
      await context.close();
    }
    console.log('ask-replaced browser: ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
