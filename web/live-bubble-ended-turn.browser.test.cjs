// An agent's streamed text is live only while its own turn runs (pramana#231,
// task #1332). The main agent ended its turn with a form ask; Agent 1 then
// worked long enough that the page's window of steps no longer held the main
// agent's turn end, and the main agent's last streamed text came back after a
// reload as an "agent · live" bubble under Agent 1's work. Full console shell,
// trusted Chromium, deterministic local API/WS fakes.
// Run: node web/live-bubble-ended-turn.browser.test.cjs
const assert = require('node:assert/strict');
const { fakeConsole, launch } = require('../tests/helpers/fake-console.cjs');

(async () => {
  const browser = await launch();
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const errors = [];
    const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
    const task = { id: 't', projectId: 'p', num: 231, title: 'Choose a fix', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'active' } };
    const schema = [{ name: 'software-dev', params: [{ name: 'prompt', type: 'text', label: 'Prompt', scopes: ['task'], bind: 'prompt' }], stages: [{ key: 'do', label: 'Working' }] }];
    const ask = "I've asked you to choose which fix to test (form above); nothing will run until you answer.";
    const participants = (states) => [
      { key: 'do', label: 'Agent', role: 'do', state: states.do || 'idle', messages: 1 },
      { key: 'agent-1', label: 'Agent 1', role: 'agent', state: states['agent-1'] || 'idle', messages: 0 },
      { key: 'agent-2', label: 'Agent 2', role: 'agent', state: states['agent-2'] || 'idle', messages: 0 },
    ];
    // The main agent is paused on its ask; Agent 1, called meanwhile, runs.
    let view = { taskId: 't', projectId: 'p', title: task.title, workflow: 'software-dev', stage: 'do', status: 'active', actions: [], state: {},
      messages: [
        { id: 'm1', role: 'user', text: 'Find why the build fails', ts: 1 },
        { id: 'm2', role: 'agent', author: 'do', text: ask, ts: 2 },
        { id: 'm3', role: 'user', text: '@agent-1 try fix A meanwhile', ts: 3, to: ['agent-1'] },
      ],
      participants: participants({ do: 'waiting', 'agent-1': 'running' }),
      agentTurn: { turnId: 'turn-a1', role: 'agent', state: 'running' } };
    const main = { role: 'do', participant: 'do', turnId: 'turn-do', attempt: 1 };
    const one = { role: 'agent', participant: 'agent-1', turnId: 'turn-a1', attempt: 1 };
    const two = { role: 'agent', participant: 'agent-2', turnId: 'turn-a2', attempt: 1 };
    // What the gateway's step window gives a page opened now: the newest steps
    // (all Agent 1's: the main agent's turn end is older than the window) and
    // each role's latest streamed text, whatever its age (src/store/db.ts
    // latestAgentOutput). Agent 1 has not said anything yet.
    let window = [
      { seq: 5, type: 'agent.output', taskId: 't', ts: 5, payload: { ...main, text: ask, source: 'assistant' } },
      ...Array.from({ length: 5 }, (_, i) => ({ seq: 400 + i, type: 'agent.activity', taskId: 't', ts: 400 + i,
        payload: { ...one, id: `cmd-${i}`, kind: 'command', phase: 'completed', title: `npm test -- case ${i}` } })),
    ];
    const { sockets } = await fakeConsole(context, { project, tasks: [task], schema, api(p) {
      if (p === '/api/tasks/t') return view;
      if (p.endsWith('/events')) return { events: window, turns: [], from: 399, seq: Math.max(...window.map((e) => e.seq)) };
      return undefined;
    } });
    context.setDefaultTimeout(8000);
    const page = await context.newPage();
    page.on('pageerror', (error) => { errors.push(error.message); console.error('page:', error.message); });
    const bubble = () => page.evaluate(() => {
      const b = document.getElementById('live-bubble');
      return b && !b.classList.contains('hidden') && b.getClientRects().length ? b.textContent : null;
    });
    const settled = async () => { await page.locator('#ck-thread').getByText('npm test -- case 4').first().waitFor(); await page.waitForTimeout(300); };
    let seq = 1000;
    const send = (type, payload) => { const event = { seq: seq++, type, taskId: 't', projectId: 'p', ts: Date.now(), payload }; sockets.at(-1).send(JSON.stringify(event)); return event; };

    // 1. Opened (or reloaded) while Agent 1 works: the main agent's ended turn
    // is not live, though its text is the newest the page holds for it.
    await page.goto('http://console.test/org/workspace');
    await page.locator('[data-id="t"] .row-link').click();
    await page.getByRole('link', { name: 'Chat' }).click();
    await settled();
    assert.equal(await bubble(), null, "the main agent's ended turn shows no live bubble while Agent 1 works");
    await page.reload();
    await settled();
    assert.equal(await bubble(), null, 'nor after a reload');

    // 2. Agent 1's own text streams live in the one conversation, named as its.
    send('agent.output', { ...one, text: 'Testing fix A', source: 'assistant' });
    await page.waitForFunction(() => document.getElementById('live-bubble')?.textContent.endsWith('Testing fix A'));
    assert.equal(await bubble(), 'Agent 1 · liveTesting fix A');
    send('agent.output', { ...one, text: 'Testing fix A: the build passes', source: 'assistant' });
    await page.waitForFunction(() => document.getElementById('live-bubble')?.textContent.endsWith('the build passes'));
    // A reload mid-stream shows it again, from history alone.
    window = [...window, { seq: seq++, type: 'agent.output', taskId: 't', ts: Date.now(), payload: { ...one, text: 'Testing fix A: the build passes', source: 'assistant' } }];
    await page.reload();
    await settled();
    await page.waitForFunction(() => document.getElementById('live-bubble')?.textContent.endsWith('the build passes'));
    assert.equal(await bubble(), 'Agent 1 · liveTesting fix A: the build passes', "Agent 1's live text survives a reload while it streams");

    // 3. Agent 1's turn ends and Agent 2 runs: Agent 1's text is no longer
    // live, though both share a role, and before Agent 2 says anything.
    view = { ...view, participants: participants({ do: 'waiting', 'agent-2': 'running' }), agentTurn: { turnId: 'turn-a2', role: 'agent', state: 'running' } };
    send('view.updated', { stage: 'do', status: 'active', agentTurn: 'running', agentRole: 'agent' });
    await page.waitForFunction(() => { const b = document.getElementById('live-bubble'); return !b || b.classList.contains('hidden'); });
    send('agent.output', { ...two, text: 'Trying fix B', source: 'assistant' });
    await page.waitForFunction(() => document.getElementById('live-bubble')?.textContent.endsWith('Trying fix B'));
    assert.equal(await bubble(), 'Agent 2 · liveTrying fix B');

    // 4. Reloaded while Agent 2 works on, with nothing streamed in its turn
    // yet: neither the main agent's nor Agent 1's ended turn is live.
    window = window.filter((e) => e.type !== 'agent.output' || e.payload.participant !== 'agent-1');
    window.push({ seq: seq++, type: 'agent.output', taskId: 't', ts: Date.now(), payload: { ...one, text: 'Fix A is the one', source: 'assistant' } });
    view = { ...view, agentTurn: { turnId: 'turn-a3', role: 'agent', state: 'running' } };
    await page.reload();
    await settled();
    assert.equal(await bubble(), null, 'no ended turn of any agent is live after a reload');

    // 5. Waiting for a model login (the turn has not started producing) is not live either.
    view = { ...view, agentTurn: { turnId: 'turn-a1', role: 'agent', state: 'waiting-slot' }, status: 'waiting' };
    await page.reload();
    await settled();
    assert.equal(await bubble(), null, 'a turn waiting to start shows no live text');

    assert.deepEqual(errors, []);
    console.log('Live bubble of an ended turn: ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
