// Concurrent agents in the whole console (wiki planned/concurrent-agents § 6):
// two turns stream at once into two live bubbles, each with its own Stop; the
// agents' chips over the conversation; the composer's Stop follows the @-agent;
// a turn that ends takes its bubble away. Trusted Chromium, local API/WS fakes.
// Run: node web/concurrent-agents.browser.test.cjs [screenshot-dir]
const assert = require('node:assert/strict');
const { fakeConsole, launch } = require('../tests/helpers/fake-console.cjs');

(async () => {
  const shots = process.argv[2];
  const browser = await launch();
  try {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1100, height: 760 } });
    const errors = [];
    const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
    const task = { id: 't', projectId: 'p', num: 7, title: 'Streaming parser', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'active' } };
    const schema = [{ name: 'software-dev', params: [{ name: 'prompt', type: 'text', label: 'Prompt', scopes: ['task'], bind: 'prompt' }], stages: [{ key: 'do', label: 'Working' }] }];
    const participants = [
      { key: 'do', label: 'Agent', role: 'do', state: 'running', messages: 1, turn: { turnId: 'turn-a', state: 'running' } },
      { key: 'agent-1', label: 'Agent 1', role: 'do', state: 'running', messages: 1, turn: { turnId: 'turn-b', state: 'running' } },
      { key: 'agent-2', label: 'Agent 2', role: 'do', state: 'waiting', messages: 0, turn: { turnId: 'turn-c', state: 'waiting-memory' } },
      { key: 'agent-3', label: 'Agent 3', role: 'do', state: 'idle', messages: 2, landing: { state: 'ready', files: 3, after: 'Agent' } },
      { key: 'agent-4', label: 'Agent 4', role: 'do', state: 'queued', messages: 1, turn: { turnId: 'turn-d', state: 'waiting-slot' }, landing: { state: 'conflict', files: 1 } },
    ];
    let view = { taskId: 't', projectId: 'p', num: 7, title: task.title, workflow: 'software-dev', stage: 'do', status: 'active', state: {},
      actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true, args: [{ name: 'text', type: 'text', label: 'Message', required: true }] }],
      agentTurn: { turnId: 'turn-a', role: 'do', state: 'running' }, participants,
      messages: [
        { id: 'm1', role: 'user', author: 'user:u', to: ['agent:agent-1', 'agent:do'], text: '@Agent 1 make the parser streaming; Agent, keep the UI in step', ts: Date.now() - 60_000 },
        { id: 'm2', role: 'agent', author: 'agent-3', text: 'Docs updated for the new parser API.', ts: Date.now() - 50_000 },
        { id: 'm3', role: 'system', text: "Agent 3's work landed · 3 files", ts: Date.now() - 40_000 },
      ] };
    const events = [
      { seq: 1, type: 'agent.activity', taskId: 't', ts: 2, payload: { role: 'do', participant: 'do', turnId: 'turn-a', attempt: 1, id: 'c1', kind: 'command', phase: 'completed', title: 'rg render web/app.js' } },
      { seq: 2, type: 'agent.activity', taskId: 't', ts: 3, payload: { role: 'do', participant: 'agent-1', turnId: 'turn-b', attempt: 1, id: 'c2', kind: 'command', phase: 'completed', title: 'cat src/parser.ts' } },
    ];
    const stops = [];
    const { sockets } = await fakeConsole(context, { project, tasks: [task], schema, api(p, request) {
      if (p === '/api/tasks/t') return view;
      if (p.endsWith('/events')) return events;
      const stop = /^\/api\/tasks\/t\/agents\/([^/]+)\/stop$/.exec(p);
      if (stop && request.method() === 'POST') { stops.push(stop[1]); return { ok: true }; }
      return undefined;
    }, replay: (after) => events.filter((event) => event.seq > after) });
    context.setDefaultTimeout(8000);
    const page = await context.newPage();
    page.on('pageerror', (error) => { errors.push(error.message); console.error('page:', error.message); });
    await page.goto('http://console.test/org/workspace');
    await page.locator('[data-id="t"] .row-link').click();
    await page.getByRole('link', { name: 'Chat' }).click();
    await page.locator('#ck-thread').getByText('Docs updated').waitFor();

    let seq = 10;
    const send = (type, payload) => sockets.at(-1).send(JSON.stringify({ seq: seq++, type, taskId: 't', projectId: 'p', ts: Date.now(), payload }));
    send('agent.output', { role: 'do', participant: 'do', turnId: 'turn-a', attempt: 1, source: 'assistant', text: 'Updating the render loop in web/app.js so each chunk paints once…' });
    send('agent.output', { role: 'do', participant: 'agent-1', turnId: 'turn-b', attempt: 1, source: 'assistant', text: 'parser.ts: switching to a stream reader…' });
    const bubbles = page.locator('#ck-thread .live-bubble');
    await page.waitForFunction(() => document.querySelectorAll('#ck-thread .live-bubble').length === 2);
    // Agent's turn started first (seq 1), so its bubble is first.
    assert.deepEqual(await bubbles.locator('.role').allTextContents(), ['Agent 0 · live', 'Agent 1 · live']);
    assert.equal(await page.locator('#live-bubble').count(), 0);
    // Text grows in place.
    send('agent.output', { role: 'do', participant: 'agent-1', turnId: 'turn-b', attempt: 1, source: 'assistant', text: 'parser.ts: switching to a stream reader; parse() now takes a ReadableStream.' });
    await page.waitForFunction(() => document.querySelectorAll('#ck-thread .live-bubble')[1]?.textContent.includes('ReadableStream'));

    // The chips: two working, one waiting for memory (Bigger computer), one ready to land.
    const chips = page.locator('.ck-agent');
    assert.equal(await chips.count(), 5);
    assert.match(await chips.nth(4).textContent(), /Agent 4Waiting for a free slot!/);
    assert.equal(await chips.nth(4).locator('.landing-mark.conflict').getAttribute('title'), 'Conflict handed back to it');
    assert.match(await chips.nth(2).textContent(), /Agent 2Waiting for memory\s*Bigger computer/);
    assert.equal(await chips.nth(2).locator('a.setup-fix').getAttribute('href'), '/org/workspace/tasks/7/parameters');
    assert.equal(await chips.nth(3).getAttribute('title'), "3 files · lands when Agent's turn ends");
    assert.match(await page.locator('.ck-agent.landing').textContent(), /↧\s*Agent 3\s*lands after Agent/);
    if (shots) {
      await page.waitForTimeout(300);
      await page.locator('#tp-body').screenshot({ path: `${shots}/concurrent-agents-conversation.png` });
      await page.locator('.tp-bar').screenshot({ path: `${shots}/concurrent-agents-chips.png` });
      await page.screenshot({ path: `${shots}/concurrent-agents-page.png` });
    }

    // The composer's Stop stops the agent the box addresses: Agent 1, whom you last
    // addressed first, then the main agent named at the start of the text.
    const composerStop = page.locator('.followup-box .followup-stop');
    assert.equal(await composerStop.getAttribute('data-stop-agent'), 'agent-1');
    await page.locator('.followup-input').fill('@Agent 0 hold on');
    await page.waitForFunction(() => document.querySelector('.followup-box .followup-stop')?.title === 'Stop Agent 0');
    await page.locator('.followup-input').fill('');

    // Agent 1's own Stop stops Agent 1 only.
    await bubbles.nth(1).locator('[data-stop-agent]').click();
    await page.waitForFunction(() => true);
    await assert.doesNotReject(async () => { for (let i = 0; i < 40 && !stops.length; i++) await page.waitForTimeout(50); });
    assert.deepEqual(stops, ['agent-1']);

    // Agent 1's turn ends: its bubble goes, Agent's stays as the one bubble.
    view = { ...view, participants: [participants[0], { ...participants[1], state: 'idle', turn: undefined, landing: { state: 'ready', files: 2, after: 'Agent' } }, ...participants.slice(2)] };
    send('agent.activity', { role: 'do', participant: 'agent-1', turnId: 'turn-b', attempt: 1, id: 'turn-b', kind: 'turn', phase: 'completed', title: 'Turn' });
    send('view.updated', { stage: 'do', status: 'active', agentTurn: 'running', agentRole: 'do' });
    await page.waitForFunction(() => document.querySelectorAll('#ck-thread .live-bubble').length === 0
      && document.getElementById('live-bubble')?.textContent.startsWith('Agent 0 · live'));
    assert.ok(!(await page.locator('#ck-thread').textContent()).includes('ReadableStream'), 'a turn that ended shows no live text');
    assert.equal(errors.length, 0, errors.join('\n'));
    console.log('concurrent-agents.browser: ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
