// What an agent showed stays, drawn the same way every time (pramana#231). An
// agent streamed a long Markdown answer; the console drew it as plain text
// with no copy button; its world was lost before the message completing it
// was recorded, the page hid the draft when the turn failed, and the retry
// erased it. Now the draft is drawn as the message it becomes (Markdown, copy),
// and the store keeps it as an interrupted message (src/store/db.ts
// settleLiveOutput), which the conversation shows, marked, after a reload too.
// Its forms ask nothing: they are drawn, never answerable.
// Full console shell, trusted Chromium, deterministic local API/WS fakes.
// Run: node web/interrupted-message.browser.test.cjs
const assert = require('node:assert/strict');
const { fakeConsole, launch } = require('../tests/helpers/fake-console.cjs');

const ANSWER = [
  'That is a **much sharper** critique.',
  '',
  '| Kingdom | c. BCE |',
  '|---|---|',
  '| Kosala | 900 |',
  '',
  '```form',
  '{"label": "Build v11?", "options": ["Yes", "Not yet"]}',
  '```',
].join('\n');

(async () => {
  const browser = await launch();
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const errors = [];
    const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
    const task = { id: 't', projectId: 'p', num: 231, title: 'Chronology', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'active' } };
    const schema = [{ name: 'software-dev', params: [{ name: 'prompt', type: 'text', label: 'Prompt', scopes: ['task'], bind: 'prompt' }], stages: [{ key: 'do', label: 'Working' }] }];
    const turn = { role: 'do', turnId: 'turn-8', attempt: 1 };
    // A person may reply: forms said in the conversation are live.
    const followUp = { name: 'followUp', label: 'Send', enabled: true };
    let view = { taskId: 't', projectId: 'p', title: task.title, workflow: 'software-dev', stage: 'do', status: 'active', actions: [followUp], state: {},
      messages: [{ id: 'm1', role: 'user', text: 'Model each dynasty on its own', ts: 1 }, { id: 'm2', role: 'agent', text: 'An **earlier** answer about Magadha', ts: 2 }],
      agentTurn: { turnId: 'turn-8', role: 'do', state: 'running' } };
    let window = [{ seq: 10, type: 'agent.activity', taskId: 't', ts: 10, payload: { ...turn, id: 'turn', kind: 'turn', phase: 'started', title: 'Agent started working' } }];
    const { sockets } = await fakeConsole(context, { project, tasks: [task], schema, api(p) {
      if (p === '/api/tasks/t') return view;
      if (p.endsWith('/events')) return { events: window, turns: [], from: 0, seq: Math.max(...window.map((e) => e.seq)) };
      return undefined;
    } });
    context.setDefaultTimeout(8000);
    const page = await context.newPage();
    page.on('pageerror', (error) => { errors.push(error.message); console.error('page:', error.message); });
    let seq = 1000;
    const send = (type, payload) => { const event = { seq: seq++, type, taskId: 't', projectId: 'p', ts: Date.now(), payload }; sockets.at(-1).send(JSON.stringify(event)); return event; };

    await page.goto('http://console.test/org/workspace');
    await page.locator('[data-id="t"] .row-link').click();
    await page.getByRole('link', { name: 'Chat' }).click();
    await page.locator('#ck-thread').getByText('Model each dynasty on its own').waitFor();

    // 1. The draft is drawn as the message it becomes: Markdown, with copy; its form is not answerable.
    send('agent.output', { ...turn, text: ANSWER, source: 'assistant' });
    const bubble = page.locator('#live-bubble');
    await bubble.locator('table').waitFor();
    assert.equal(await bubble.locator('strong').textContent(), 'much sharper');
    assert.equal(await bubble.locator('.msg-copy').getAttribute('data-copy-msg'), ANSWER, 'copy takes the source text');
    assert.equal(await bubble.locator('.ask-form button:not([disabled])').count(), 0, "a draft's form cannot be answered");
    assert.ok((await bubble.locator('.ask-form button').count()) > 0, 'but it is drawn');
    // Streaming on patches it in place.
    send('agent.output', { ...turn, text: `${ANSWER}\n\nMore to come`, source: 'assistant' });
    await bubble.getByText('More to come').waitFor();

    // Streaming neither pushes the conversation out of the render cache (each
    // version is drawn once) nor typesets math in text about to be replaced:
    // once the stream pauses, at most.
    await page.evaluate(() => {
      const md = globalThis.KarmaxMarkdown;
      window.rendered = [];
      const render = md.renderMarkdown;
      md.renderMarkdown = (src, opts) => { window.rendered.push(String(src)); return render(src, opts); };
      window.liveTypesets = 0;
      window.MathJax = { typesetPromise: async (nodes) => { if (nodes.some((node) => node.closest('#live-bubble'))) window.liveTypesets++; } };
      md.ensureMathJax = () => Promise.resolve(true);
    });
    const long = 'A sentence about the kingdoms of the Gangetic plain. '.repeat(500);
    for (let i = 1; i <= 170; i++) {
      send('agent.output', { ...turn, text: `${ANSWER}\n\n${long}\n\nMath $x^{${i}}$, version ${i}.`, source: 'assistant' });
      await page.waitForFunction((n) => document.querySelector('#live-bubble .live-text')?.textContent.includes(`version ${n}.`), i);
    }
    assert.equal(await page.evaluate(() => window.liveTypesets), 0, 'no math typeset while text streams');
    await page.waitForFunction(() => window.liveTypesets === 1, null, { timeout: 3000 });
    // A repaint of the page draws the conversation from the cache: what was said is not rendered again.
    await page.evaluate(() => { window.rendered = []; });
    send('agent.activity', { ...turn, id: 'status-1', kind: 'status', phase: 'completed', title: 'Reading the sources' });
    await page.locator('#ck-thread').getByText('Reading the sources').waitFor();
    assert.ok(!(await page.evaluate(() => window.rendered.some((src) => src.includes('answer about Magadha')))), 'the conversation stays cached');
    send('agent.output', { ...turn, text: `${ANSWER}\n\nMore to come`, source: 'assistant' });
    await page.waitForFunction(() => document.querySelector('#live-bubble .live-text')?.textContent.trim().endsWith('More to come'));

    // 2. The world is lost: the store keeps the draft as an interrupted message, then the turn fails.
    const kept = send('agent.activity', { ...turn, id: 'interrupted:1000', kind: 'message', phase: 'completed', interrupted: true, title: `${ANSWER}\n\nMore to come` });
    const failed = send('agent.activity', { ...turn, id: 'turn', kind: 'turn', phase: 'failed', title: 'Agent turn failed', detail: 'lost the connection to the agent' });
    await page.waitForFunction(() => { const b = document.getElementById('live-bubble'); return !b || b.classList.contains('hidden'); });
    const message = page.locator('#ck-thread .msg.agent.interrupted');
    await message.locator('table').waitFor();
    const check = async (when) => {
      assert.equal(await message.count(), 1, `${when}: one interrupted message`);
      assert.equal(await message.locator('.interrupted-mark').textContent(), 'Interrupted', `${when}: marked`);
      assert.match(await message.locator('.interrupted-mark').getAttribute('title'), /stopped before finishing/);
      assert.equal(await message.locator('.msg-copy').getAttribute('data-copy-msg'), `${ANSWER}\n\nMore to come`, `${when}: with copy`);
      assert.equal(await message.locator('strong').textContent(), 'much sharper', `${when}: Markdown`);
      assert.equal(await message.locator('.ask-form button:not([disabled])').count(), 0, `${when}: its form asks nothing`);
    };
    await check('as it happens');

    // 3. A reload draws it the same way, from history alone; the retry's text streams beside it.
    window = [...window, { ...kept, ts: kept.ts }, { ...failed }];
    view = { ...view, agentTurn: { turnId: 'turn-8', role: 'do', state: 'running' } };
    await page.reload();
    await message.locator('table').waitFor();
    await check('after a reload');
    send('agent.activity', { ...turn, attempt: 2, id: 'turn', kind: 'turn', phase: 'started', title: 'Agent started working' });
    send('agent.output', { ...turn, attempt: 2, text: 'That critique is spot-on', source: 'assistant' });
    await bubble.getByText('That critique is spot-on').waitFor();
    await check('beside the retry');

    // 4. The first try completes its message after all (it ran on beside the retry): its kept copy is emptied and goes.
    send('agent.activity', { ...turn, id: 'interrupted:1000', kind: 'message', phase: 'completed', interrupted: true, title: '' });
    await page.waitForFunction(() => !document.querySelector('#ck-thread .msg.agent.interrupted'));

    assert.deepEqual(errors, []);
    console.log('Interrupted message: ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
