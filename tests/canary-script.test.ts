import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without types
import { canaryDue } from '../scripts/canary/due.mjs';
// @ts-expect-error plain ESM script without types
import { markdownReport, summarize } from '../scripts/canary/lib.mjs';
// @ts-expect-error plain ESM script without types
import { LONG_STEP, REDONE_AFTER_RESUME, SCENARIOS, UNPLACED_AVATAR_CALL, chainPrompts, chainReport, chainStall, quotedText, waitsForPerson, findProjectTask, grantTurn2Finding, longStepLine, longStepShortfall, longStepText, resizeFinding } from '../scripts/canary/scenarios.mjs';
import redoneEvents from './fixtures/canary-resize-redone.json';
import { CLAUDE_NON_STREAMING_MAX_TOKENS } from '../src/agent/effort.js';
// @ts-expect-error plain ESM script without types
import { readQuarantine, sweep } from '../scripts/canary/canary.mjs';

const NOW = Date.parse('2026-12-03T12:00:00Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const sha = (n: number) => String(n).repeat(40).slice(0, 40);
const commit = (n: number, state?: string, minutes = 0) => ({ sha: sha(n), ...(state ? { canary: { state, createdAt: ago(minutes) } } : {}) });

describe('is a canary due on this staging deploy?', () => {
  it('runs when none ran, every two hours after a pass, every half hour after a failure', () => {
    expect(canaryDue({ commits: [commit(3), commit(2)], now: NOW })).toMatchObject({ due: true, reason: 'no canary has run on recent master' });
    expect(canaryDue({ commits: [commit(3), commit(2, 'success', 60)], now: NOW })).toMatchObject({ due: false });
    expect(canaryDue({ commits: [commit(3), commit(2, 'success', 121)], now: NOW })).toMatchObject({ due: true });
    expect(canaryDue({ commits: [commit(3), commit(2, 'failure', 10)], now: NOW }).reason).toContain('runs again after 30 min');
    expect(canaryDue({ commits: [commit(3), commit(2, 'failure', 31)], now: NOW })).toMatchObject({ due: true });
    expect(canaryDue({ commits: [commit(3), commit(2, 'error', 40)], now: NOW }).reason).toContain('could not judge');
    expect(canaryDue({ commits: [commit(3), commit(2, 'success', 60)], now: NOW, intervalMinutes: 30 })).toMatchObject({ due: true });
  });

  it('never starts a second run beside one in progress, but forgets one abandoned an hour ago', () => {
    expect(canaryDue({ commits: [commit(3, 'pending', 10), commit(2, 'success', 300)], now: NOW })).toMatchObject({ due: false });
    expect(canaryDue({ commits: [commit(3, 'pending', 90), commit(2, 'success', 300)], now: NOW })).toMatchObject({ due: true });
    expect(canaryDue({ commits: [commit(3, 'pending', 90), commit(2, 'success', 30)], now: NOW })).toMatchObject({ due: false });
  });

  it('obeys a dispatch that says always or never', () => {
    expect(canaryDue({ commits: [commit(2, 'success', 1)], now: NOW, mode: 'always' })).toMatchObject({ due: true });
    expect(canaryDue({ commits: [], now: NOW, mode: 'never' })).toMatchObject({ due: false });
  });
});

describe('the canary report', () => {
  const step = (name: string, ok = true, error?: string) => ({ name, ok, ms: 1000, ...(error ? { error } : {}) });
  const result = (id: string, status: string, failedStep?: string) => ({ id, title: id, status, ms: 60_000, notes: [],
    steps: status === 'failed' ? [step('create the task'), step(failedStep!, false, 'the task waits for a person instead')] : [step('create the task')],
    tasks: [{ id: `task_${id}`, num: 7, label: id, url: `https://staging.tavya.io/canary/agents/tasks/7` }],
    ...(failedStep ? { failedStep, error: 'the task waits for a person instead' } : {}), cost: { modelUsd: 0.01, computeUsd: 0.02, totalUsd: 0.03 } });

  it('fails on any failed scenario, names its step, and links its task', () => {
    const results = [result('land-single', 'passed'), result('grant-turn2', 'failed', 'turn 2 uses the granted item')];
    const verdict = summarize(results);
    expect(verdict.state).toBe('failure');
    expect(verdict.description).toBe('1/2 passed; failed: grant-turn2 at "turn 2 uses the granted item"');
    const markdown = markdownReport({ url: 'https://staging.tavya.io', revision: sha(1), startedAt: 0, endedAt: 20 * 60_000, results, verdict,
      cost: { modelUsd: 0.5, computeUsd: 1, totalUsd: 1.5 } });
    expect(markdown).toContain('Canary FAILED');
    expect(markdown).toContain('**grant-turn2** failed at **turn 2 uses the granted item**: the task waits for a person instead');
    expect(markdown).toContain('https://staging.tavya.io/canary/agents/tasks/7');
    expect(markdown).toContain('20.0 min, $1.50');
  });

  it('reports a quarantined scenario without letting it decide, and says so in the status', () => {
    const results = [result('land-single', 'passed'), result('fork-opencode', 'failed', 'fork at the first turn')];
    const quarantine = { 'fork-opencode': { reason: 'OpenCode fork flakes (#1300)', owner: 'canary' } };
    const verdict = summarize(results, quarantine);
    expect(verdict.state).toBe('success');
    expect(verdict.description).toBe('1/1 passed; quarantined: fork-opencode (failed)');
    expect(markdownReport({ url: 'u', startedAt: 0, endedAt: 1, results, quarantine, verdict })).toContain('quarantined: OpenCode fork flakes (#1300)');
  });

  it('quarantines only the failure an entry names (`when`): any other failure of that scenario still fails the run', () => {
    const quarantine = { 'avatar-chain': { reason: 'decide fork fails on a full E2B (#1229)', when: UNPLACED_AVATAR_CALL } };
    const stuck = { ...result('avatar-chain', 'failed', 'C runs with it'), error: `${UNPLACED_AVATAR_CALL} (Organization Authorizer: decide authorization request); C never reported what it holds (stage setup, status waiting)` };
    stuck.steps[1]!.error = stuck.error;
    const known = summarize([result('land-single', 'passed'), stuck], quarantine);
    expect(known.state).toBe('success');
    expect(known.description).toBe('1/1 passed; quarantined: avatar-chain (failed)');

    // The #1188 regression: C runs, but without what was approved. Not what the entry names, so it blocks Promote.
    const regression = { ...result('avatar-chain', 'failed', 'C runs with it'), error: 'C\'s own turn lacks what was approved for it ("SETTINGS=no")' };
    regression.steps[1]!.error = regression.error;
    const verdict = summarize([result('land-single', 'passed'), regression], quarantine);
    expect(verdict.state).toBe('failure');
    expect(verdict.description).toBe('1/2 passed; failed: avatar-chain at "C runs with it"');
    expect(markdownReport({ url: 'u', startedAt: 0, endedAt: 1, results: [regression], quarantine, verdict })).not.toContain('(quarantined');

    // Passing, it gates like any scenario, and the status says the entry can come out.
    const passing = summarize([result('avatar-chain', 'passed')], quarantine);
    expect(passing.description).toBe('1/1 passed; quarantined: avatar-chain (passed: can come out)');
  });

  it('keeps every quarantine entry owned and narrow: a task fixing it, and avatar-chain\'s `when` is the scenario\'s own message', () => {
    const entries = readQuarantine();
    for (const [id, entry] of Object.entries(entries) as Array<[string, { task?: string; reason?: string; since?: string; when?: string }]>) {
      expect(SCENARIOS.map((scenario: { id: string }) => scenario.id)).toContain(id);
      expect(entry.task).toMatch(/^https:\/\/tavya\.io\/.+\/tasks\/\d+$/);
      expect(entry.reason && entry.since).toBeTruthy();
    }
    if (entries['avatar-chain']) expect(entries['avatar-chain'].when).toBe(UNPLACED_AVATAR_CALL);
    if (entries.resize) expect(entries.resize.when).toBe(REDONE_AFTER_RESUME);
  });

  // Run 47285570106: B replied APP=no while its app request was still open; the Authorizer approved it seconds later,
  // and B, woken by that, would have reported again. The step judged B's first line and failed.
  it('judges what B holds by its latest report, not its first', () => {
    const said = (...texts: string[]) => texts.map((text) => ({ role: 'agent', text }));
    expect(chainReport(said('Waiting on the Authorizer\'s decision.'))).toBeUndefined();
    const early = chainReport(said('PERMISSION=yes CREDENTIAL=yes APP=no\n\nThe DeepWiki connection request is still open'));
    expect(early).toMatchObject({ missing: ['APP'] });
    expect(early.line).toContain('APP=no');
    const later = chainReport([...said('PERMISSION=yes CREDENTIAL=yes APP=no'), { role: 'user', text: 'mcp.deepwiki.com is connected.' },
      ...said('PERMISSION=yes CREDENTIAL=yes APP=yes')]);
    expect(later).toMatchObject({ missing: [] });
  });

  // Deploy run 48942574801 (0af264cd, 2026-12-12): B was at Review for 5 s at 06:42:23 while A passed its request on,
  // then went on; a stale comment from A made B's agent pause itself for 30 min. The report said only "B waits for a
  // person: stage review", what it had seen 15 min before, and hid the pause that was the cause.
  it('names why B has not reported as it stands now, and a person it waited for earlier as earlier', () => {
    const atReview = { stage: 'review', status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'] } };
    const forAgent = { stage: 'do', status: 'waiting', waitingFor: { kind: 'human', audience: ['avatar:task_a'] } };
    const paused = { stage: 'do', status: 'waiting', waitingFor: { kind: 'timer', detail: 'Waiting 30 min' } };
    expect(waitsForPerson(atReview)).toBe(true);
    expect(waitsForPerson(forAgent)).toBe(false);
    expect(waitsForPerson(paused)).toBe(false);
    const earlier = 'at 06:42:23 B waited for a person (stage review, status waiting, waiting for human)';
    const stall = chainStall(paused, earlier);
    expect(stall).toMatch(/^B's agent paused itself without reporting \(Waiting 30 min\)/);
    expect(stall).toContain(`; earlier, ${earlier}`);
    expect(chainStall(atReview, earlier)).toMatch(/^B waits for a person: stage review/);
    expect(chainStall(atReview, earlier)).not.toContain('earlier');
    expect(chainStall(forAgent)).toBe('stage do, status waiting, waiting for human');
  });

  // Deploy run 49029336230 (99773365, 2026-12-12): A's prompt, quoted between `-----` lines, held C's and B's prompts
  // between `-----` lines of their own. The CEO's agent took "the text between the lines below" literally, passed on
  // only A's first lines, and A, with no prompt for B, asked a person for it.
  it('quotes each prompt of the chain once, between markers that name it, so passing it on has one reading', () => {
    const item = { id: 'vi_item', label: 'Canary shop key r1' };
    const { ceoMessage, aPrompt, bPrompt, cPrompt }: { ceoMessage: string; aPrompt: string; bPrompt: string; cPrompt: string } = chainPrompts({ runId: 'r1', shopId: 'proj_shop', item, avatar: 'avatar:task_auth', mcp: 'https://mcp.example/mcp' });
    expect(quotedText(ceoMessage, 'A PROMPT')).toBe(aPrompt);
    expect(quotedText(aPrompt, 'B PROMPT')).toBe(bPrompt);
    expect(quotedText(aPrompt, 'C PROMPT')).toBe(cPrompt);
    expect(quotedText(quotedText(ceoMessage, 'A PROMPT'), 'B PROMPT')).toBe(bPrompt);
    // Every line that delimits something occurs once in the whole message, and none is a bare rule.
    const markers = ceoMessage.split('\n').filter((line) => /^=+ (BEGIN|END) /.test(line));
    expect(markers).toHaveLength(6);
    expect(new Set(markers).size).toBe(markers.length);
    expect(ceoMessage.split('\n')).not.toContain('-----');
    // Each instruction names the markers it means.
    expect(ceoMessage).toContain('"===== BEGIN A PROMPT =====" and "===== END A PROMPT ====="');
    expect(aPrompt).toContain('"===== BEGIN B PROMPT =====" and "===== END B PROMPT ====="');
    expect(bPrompt).toContain('request_credential with item_id "vi_item"');
    expect(cPrompt).toContain('"Canary shop key r1"');
  });

  // Deploy run 47408565074 (staging task task_mx9duube9f3abb80b0, its events trimmed): tavya hibernated the world for
  // 10→14 GB and restored it, and the resumed agent's shell showed 22 GB; the agent, its earlier tool calls missing from
  // its Messages API history (#1252), said "I never ran those calls", redid them and paused four more times.
  it('resize names an agent that pauses again after a real move, and blames tavya for anything less', () => {
    const word = 'lfejbtabifny';
    const finding = resizeFinding({ events: redoneEvents, word });
    expect(finding).toContain(REDONE_AFTER_RESUME);
    expect(finding).toContain('22 GB');
    // Turn 2 rewrote marker.txt before any read, so nothing proves it survived the move.
    expect(finding).toContain('rewritten before it was read');
    const quarantine = { resize: { reason: '#1252', when: REDONE_AFTER_RESUME } };
    const failed = { ...result('resize', 'failed', 'it resumes on the bigger computer with its files'), error: finding };
    failed.steps[1]!.error = finding;
    expect(summarize([failed], quarantine).state).toBe('success');

    type Event = { type: string; payload: Record<string, unknown> };
    const events = redoneEvents as Event[];
    // A read of the file before anything rewrote it proves it survived.
    const read = events.map((event) => event.payload.id === 'toolu_01Q6DYBZJ3AfPYvhioyEB3YJ' && event.payload.phase === 'started'
      ? { ...event, payload: { ...event.payload, detail: JSON.stringify({ command: 'df -BG --output=size / | tail -1; cat marker.txt' }) } } : event);
    expect(resizeFinding({ events: read, word })).toContain('and its file intact');
    // tavya's failures stay failures: never moved, never restored, a disk that did not grow, no resumed turn.
    expect(resizeFinding({ events: events.filter((event) => event.type !== 'world.hibernated'), word })).toBeUndefined();
    expect(resizeFinding({ events: events.filter((event) => event.type !== 'world.recovered'), word })).toBeUndefined();
    const small = events.map((event) => ({ ...event, payload: { ...event.payload,
      ...(typeof event.payload.detail === 'string' ? { detail: event.payload.detail.replace(/22G/g, '10G') } : {}) } }));
    expect(resizeFinding({ events: small, word })).toBeUndefined();
    const restored = events.findIndex((event) => event.type === 'world.recovered');
    expect(resizeFinding({ events: events.slice(0, restored + 1), word })).toBeUndefined();
    // Any other way resize fails still blocks Promote.
    const timedOut = { ...result('resize', 'failed', 'it resumes on the bigger computer with its files'), error: 'SIZE and MARKER: not within 15 min (stage do, status waiting, waiting for timer)' };
    timedOut.steps[1]!.error = timedOut.error;
    expect(summarize([timedOut], quarantine).state).toBe('failure');
  });

  // Run 47291551492: the agent answered NOTGRANTED= without calling get_credential ("that would reveal the plaintext
  // secret into my context"). The step blamed tavya's grant; the grant was never tried.
  it('grant-turn2 blames the grant only when get_credential was called and refused', () => {
    const tool = (title: string, phase = 'completed') => ({ type: 'agent.activity', payload: { kind: 'tool', phase, title } });
    const called = [tool('Bash'), tool('get_credential')];
    const expected = 'abcdef0123456789';
    expect(grantTurn2Finding({ text: `HASH=${expected}`, events: called, expected })).toBeUndefined();
    expect(grantTurn2Finding({ text: 'hash=ABCDEF0123456789', events: [tool('mcp__karmax_control__get_credential')], expected })).toBeUndefined();
    expect(grantTurn2Finding({ text: 'HASH=0000000000000000', events: called, expected })).toContain('read a different value');
    expect(grantTurn2Finding({ text: 'NOTGRANTED=this task was not granted credential vi_x', events: called, expected }))
      .toContain('turn 2 could not use its granted item');
    const declined = grantTurn2Finding({ text: 'NOTGRANTED=not attempted. I did not call get_credential', events: [tool('Bash')], expected });
    expect(declined).toContain('never called get_credential');
    expect(declined).not.toContain('could not use its granted item');
    // A HASH without a get_credential call came from somewhere else.
    expect(grantTurn2Finding({ text: `HASH=${expected}`, events: [tool('Bash')], expected })).toContain('never called get_credential');
  });

  // Deploy run 50258955665 (abe77d45, 2026-12-18): Haiku revealed the item and hashed it right, but replied with the
  // first 12 hex characters, not 16 ("HASH=857f6ec6e9d9" for 857f6ec6e9d9413d). Any correct prefix long enough not to be
  // guessed proves turn 2 read the granted value, which is all the scenario tests; a wrong or too short one still fails.
  it('grant-turn2 accepts a correct hash prefix of any unguessable length', () => {
    const called = [{ type: 'agent.activity', payload: { kind: 'tool', phase: 'completed', title: 'get_credential' } }];
    const expected = '857f6ec6e9d9413d1c2b3a4f5e6d7c8b9a0f1e2d3c4b5a69788796a5b4c3d2e1';
    expect(grantTurn2Finding({ text: 'HASH=857f6ec6e9d9', events: called, expected })).toBeUndefined();
    expect(grantTurn2Finding({ text: 'HASH=857f6ec6e9d9413d', events: called, expected })).toBeUndefined();
    expect(grantTurn2Finding({ text: `HASH=${expected}`, events: called, expected })).toBeUndefined();
    expect(grantTurn2Finding({ text: 'HASH=`857F6EC6E9D9413D`', events: called, expected })).toBeUndefined();
    expect(grantTurn2Finding({ text: 'HASH=857f6ec', events: called, expected }), 'too short to prove anything').toContain('read a different value');
    expect(grantTurn2Finding({ text: 'HASH=857f6ec6e9d9413e', events: called, expected })).toContain('read a different value');
    expect(grantTurn2Finding({ text: 'HASH=', events: called, expected })).toContain('read a different value');
  });

  // Run 47305117946 (1300 lines) and Deploy run 47791635456 (1000 lines) asked for more than one response holds: on
  // Haiku a line costs ~49 output tokens (16,000 tokens held 0001–0333), so the reply was cut and "Continue."d, and
  // passed only when the model carried on cleanly. It restarted at 0001 instead, and long-step failed.
  it('long-step asks for one message comfortably inside a response\'s token cap', () => {
    const text = longStepText('m123456');
    expect(text.split('\n')).toHaveLength(LONG_STEP.lines);
    expect(LONG_STEP.tokensPerLine, 'at least the ~49 output tokens a line measured on staging').toBeGreaterThanOrEqual(49);
    expect(LONG_STEP.lines * LONG_STEP.tokensPerLine, 'output tokens of the whole reply').toBeLessThan(0.75 * CLAUDE_NON_STREAMING_MAX_TOKENS);
    expect(Buffer.byteLength(text), 'still a long message, far beyond any bounded step field').toBeGreaterThan(15_000);
  });

  // Deploy run 47363804432: Haiku wrote 0001–0100 and ended its turn; tavya kept all of it. The model stopping is
  // asked once more; a reply tavya cut, split or garbled still fails.
  it('long-step tells a model that stopped after a clean run of lines from a message tavya cut', () => {
    const marker = 'm919103';
    const first = (n: number) => longStepText(marker).split('\n').slice(0, n).join('\n');
    expect(longStepShortfall(first(100), marker)).toBe(100);
    expect(longStepShortfall(`${first(100)}\n`, marker)).toBe(100);
    expect(longStepShortfall(longStepText(marker), marker), 'the whole reply is no shortfall').toBeUndefined();
    expect(longStepShortfall(first(100).slice(0, -7), marker), 'cut inside a line').toBeUndefined();
    expect(longStepShortfall(first(100).slice(0, -1), marker), 'half an emoji at the end').toBeUndefined();
    expect(longStepShortfall([longStepLine(marker, 1), longStepLine(marker, 3)].join('\n'), marker), 'a line lost').toBeUndefined();
    expect(longStepShortfall(first(150).split('\n').slice(100).join('\n'), marker), 'the second part of a split message').toBeUndefined();
    expect(longStepShortfall(`Here are the lines:\n${first(10)}`, marker), 'words besides the lines').toBeUndefined();
    expect(longStepShortfall('', marker)).toBeUndefined();
  });

  // Deploy run 47363804432: C replied and was approved within 9 s; done, it archived itself, and the default
  // list (which hides archived tasks) no longer had it, so the step said "A made no task C" after 12 min.
  it('avatar-chain finds its tasks after they finished and archived themselves', async () => {
    const tasks = [{ id: 'task_a', title: 'A run1', params: {} }, { id: 'task_c', title: 'C run1', params: { archived: true } }];
    const routes: string[] = [];
    const api = { get: async (route: string) => {
      routes.push(route);
      return new URL(route, 'https://staging.tavya.io').searchParams.get('includeArchived') === '1' ? tasks : tasks.filter((t) => !t.params.archived);
    } };
    expect(await findProjectTask(api, 'proj_shop', 'C run1')).toMatchObject({ id: 'task_c' });
    expect(await findProjectTask(api, 'proj_shop', 'B run1')).toBeUndefined();
    expect(routes[0]).toBe('/api/projects/proj_shop/tasks?includeArchived=1');
    const scenario = SCENARIOS.find((candidate: { id: string }) => candidate.id === 'avatar-chain');
    expect(String(scenario.run), 'every lookup of the chain\'s tasks goes through findProjectTask/projectTasks').not.toMatch(/\/tasks`\)/);
  });

  // Deploy run 47800878487: every run's "Canary shop key" stayed behind, as its delete named no organization and was
  // refused (403) in silence. With 24 of them, B's list_credentials {query: "Canary shop key"} (20 matches, by label)
  // left out its own, and B reported CREDENTIAL=no although the Authorizer had approved it.
  it('avatar-chain deletes its vault item within the organization, and B checks it without a search', async () => {
    const cleanups: { what: string; undo: () => Promise<unknown>; keep: boolean }[] = [];
    const deleted: { route: string; options: unknown }[] = [];
    const api = {
      post: async (route: string, body: Record<string, unknown>) => ( route.startsWith('/api/vault/items') ? { id: 'vi_key' } : { id: 'proj_shop', name: body.name }),
      put: async () => ({}),
      del: async (route: string, _body: unknown, options: unknown) => { deleted.push({ route, options }); return { deleted: true }; },
    };
    const s = {
      api, step: async (_name: string, run: () => unknown) => run(),
      cleanup: (what: string, undo: () => Promise<unknown>, { keep = false } = {}) => cleanups.push({ what, undo, keep }),
      track: () => { throw new Error('stop'); },
    };
    const ctx = { runId: 'run1', org: { id: 'org_canary' }, ceo: { id: 'task_ceo' }, ceoProject: { id: 'proj_ceo' }, avatarTaskId: 'task_avatar', deleteProject: async () => undefined };
    const scenario = SCENARIOS.find((candidate: { id: string }) => candidate.id === 'avatar-chain');
    await expect(scenario.run(s, ctx)).rejects.toThrow('stop');
    const item = cleanups.find((entry) => entry.what === 'vault item vi_key')!;
    expect(item.keep, 'kept with its project after a failure, for the evidence').toBe(true);
    await item.undo();
    expect(deleted).toEqual([{ route: '/api/vault/items/vi_key?organizationId=org_canary', options: { expect: [200, 204, 404] } }]);
    const { bPrompt }: { bPrompt: string } = chainPrompts({ runId: 'run1', shopId: 'proj_shop', item: { id: 'vi_key', label: 'k' }, avatar: 'avatar:task_avatar', mcp: 'https://mcp.example/mcp' });
    expect(bPrompt).toContain('list_credentials with no query lists vi_key');
  });

  it('sweeps earlier runs\' shop keys a day old, in their organization', async () => {
    const now = Date.UTC(2026, 11, 7, 12);
    const hour = 60 * 60_000;
    const items = [
      { id: 'vi_old', label: 'Canary shop key 12032346', provenance: { at: now - 4 * 24 * hour } },
      { id: 'vi_fresh', label: 'Canary shop key 12071035-961fd72', provenance: { at: now - 2 * hour } },
      { id: 'vi_other', label: 'Canary grant 12032346', provenance: { at: now - 4 * 24 * hour } },
    ];
    const deleted: string[] = [];
    const api = {
      get: async (route: string) => route.startsWith('/api/vault/items') ? (expect(route).toBe('/api/vault/items?organizationId=org_canary'), items) : [],
      request: async (method: string, route: string) => { if (method === 'DELETE') deleted.push(route); return { status: 200 }; },
    };
    const logged: string[] = [];
    await sweep(api, { id: 'org_canary' }, (line: string) => logged.push(line), now);
    expect(deleted).toEqual(['/api/vault/items/vi_old?organizationId=org_canary']);
    expect(logged).toEqual(['Swept Canary shop key 12032346 from an earlier run (200)']);
  });

  it('has a scenario for every class the owner asked for, each naming what it would have caught', () => {
    const ids = SCENARIOS.map((scenario: { id: string }) => scenario.id);
    for (const id of ['land-single', 'land-several', 'ask-form', 'fork-claude', 'fork-codex', 'fork-opencode', 'avatar-chain',
      'grant-turn2', 'long-step', 'chat-history', 'resource-restore']) expect(ids).toContain(id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const scenario of SCENARIOS) expect(scenario.covers?.length, scenario.id).toBeGreaterThan(0);
  });
});
