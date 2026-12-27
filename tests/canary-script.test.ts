import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without types
import { KNOWN_FLAKES, knownFlake, markdownReport, summarize } from '../scripts/canary/lib.mjs';
// @ts-expect-error plain ESM script without types
import { REDONE_AFTER_RESUME, SCENARIOS, UNPLACED_AVATAR_CALL, chainPrompts, chainReport, chainStall, quotedText, waitsForPerson, findProjectTask, grantTurn2Finding, resizeFinding } from '../scripts/canary/scenarios.mjs';
import redoneEvents from './fixtures/canary-resize-redone.json';
// @ts-expect-error plain ESM script without types
import { readQuarantine, sweep, withFlakeRetry } from '../scripts/canary/canary.mjs';

const sha = (n: number) => String(n).repeat(40).slice(0, 40);

describe('the canary report', () => {
  const step = (name: string, ok = true, error?: string) => ({ name, ok, ms: 1000, ...(error ? { error } : {}) });
  const result = (id: string, status: string, failedStep?: string) => ({ id, title: id, status, ms: 60_000, notes: [],
    steps: status === 'failed' ? [step('create the task'), step(failedStep!, false, 'the task waits for a person instead')] : [step('create the task')],
    tasks: [{ id: `task_${id}`, num: 7, label: id, url: `https://staging.tavya.io/canary/agents/tasks/7` }],
    ...(failedStep ? { failedStep, error: 'the task waits for a person instead' } : {}), cost: { modelUsd: 0.01, computeUsd: 0.02, totalUsd: 0.03 } });

  it('fails on any failed scenario, names its step, and links its task', () => {
    const results = [result('land', 'passed'), result('job-grant', 'failed', 'a later turn uses the granted item')];
    const verdict = summarize(results);
    expect(verdict.state).toBe('failure');
    expect(verdict.description).toBe('1/2 passed; failed: job-grant at "a later turn uses the granted item"');
    const markdown = markdownReport({ url: 'https://staging.tavya.io', revision: sha(1), startedAt: 0, endedAt: 20 * 60_000, results, verdict,
      cost: { modelUsd: 0.5, computeUsd: 1, totalUsd: 1.5 } });
    expect(markdown).toContain('Canary FAILED');
    expect(markdown).toContain('**job-grant** failed at **a later turn uses the granted item**: the task waits for a person instead');
    expect(markdown).toContain('https://staging.tavya.io/canary/agents/tasks/7');
    expect(markdown).toContain('20.0 min, $1.50');
  });

  it('reports a quarantined scenario without letting it decide, and says so in the status', () => {
    const results = [result('land', 'passed'), result('fork-opencode', 'failed', 'fork at the first turn')];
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
    const known = summarize([result('land', 'passed'), stuck], quarantine);
    expect(known.state).toBe('success');
    expect(known.description).toBe('1/1 passed; quarantined: avatar-chain (failed)');

    // The #1188 regression: C runs, but without what was approved. Not what the entry names, so it blocks Promote.
    const regression = { ...result('avatar-chain', 'failed', 'C runs with it'), error: 'C\'s own turn lacks what was approved for it ("SETTINGS=no")' };
    regression.steps[1]!.error = regression.error;
    const verdict = summarize([result('land', 'passed'), regression], quarantine);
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
    for (const id of ['land', 'ask-form', 'fork-claude', 'fork-codex', 'fork-opencode', 'avatar-chain',
      'job-grant', 'chat-history', 'resource-restore', 'resize']) expect(ids).toContain(id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const scenario of SCENARIOS) expect(scenario.covers?.length, scenario.id).toBeGreaterThan(0);
  });

  // #1790: no triage task per flake. A failure of a known shape that tests nothing of tavya runs once more and is
  // recorded; any other failure, or a second one, fails the run (and Promote's run opens the one repair task).
  describe('a failure of a known shape runs once more', () => {
    const failed = (id: string, failedStep: string, error: string, tasks: unknown[] = []) => ({ id, status: 'failed', failedStep, error, notes: [] as string[],
      steps: [{ name: failedStep, ok: false, ms: 1, error }], tasks, ms: 60_000, cost: { modelUsd: 0.01, computeUsd: 0.01, totalUsd: 0.02 } });
    const passed = (id: string) => ({ id, status: 'passed', steps: [], tasks: [], notes: [] as string[], ms: 30_000, cost: { modelUsd: 0.01, computeUsd: 0, totalUsd: 0.01 } });
    const noApi = { get: async () => [] };

    it('names only the shapes it knows, each narrowly', async () => {
      const shape = async (result: unknown, api: unknown = noApi) => (await knownFlake(result, api))?.id;
      expect(await shape(failed('ask-form', 'after more_tools, it shows Needs input with the form', 'Needs input: not within 6 min (stage do, status waiting, waiting for agentSlot)'))).toBe('host-load');
      expect(await shape(failed('land', 'agent opens both pull requests', 'two pull requests: the task stopped on an error (Anthropic API 529: overloaded_error)'))).toBe('provider');
      expect(await shape(failed('job-grant', 'a later turn uses the granted item', 'the agent never called get_credential, so the grant was not tried: "NOTGRANTED"'))).toBe('never-tried');
      expect(await shape(failed('avatar-chain', 'B\'s three requests are decided by an agent, never a person', 'B never reported what it holds (B\'s agent paused itself without reporting (30 min): stage do)'))).toBe('paused-itself');
      expect(await shape(failed('avatar-chain', 'A makes sub-task B', 'A made no sub-task B in Shop 1 (A\'s prompt lacks B\'s prompt: the CEO\'s agent did not pass it on whole): stage review'))).toBe('prompt-copy');
      // Each of the real catches fails in a shape of its own, which runs no second time.
      expect(await shape(failed('land', 'agent Reviewers approve and both land on master', 'A.md landed, CANARY.md did not land (stage pr, status waiting; 2 shipments)'))).toBeUndefined(); // #1380
      expect(await shape(failed('avatar-chain', 'B\'s three requests are decided by an agent, never a person', 'B does not hold PERMISSION after 15 min: "PERMISSION=no"; stage review'))).toBeUndefined(); // #1265
      expect(await shape(failed('avatar-chain', 'C, approved by the Authorizer for more than A holds, runs with it', 'C never reported what it holds (stage setup, status waiting)'))).toBeUndefined(); // #1438
      expect(await shape(failed('resize', 'it resumes on the bigger computer with its files', `${REDONE_AFTER_RESUME}: it was moved and resumed (#1252)`))).toBeUndefined(); // #1252
      expect(await shape(failed('job-grant', 'a later turn uses the granted item', 'turn 2 could not use its granted item: "NOTGRANTED=this task was not granted"'))).toBeUndefined(); // #1195
      // Another scenario's text of the same words is not that shape.
      expect(await shape(failed('land', 'x', 'the agent never called get_credential'))).toBeUndefined();
      expect(await shape(passed('land'))).toBeUndefined();
      expect(KNOWN_FLAKES.every((flake: { why: string }) => flake.why.length > 20)).toBe(true);
    });

    it('calls a fork\'s silence the model\'s only when its session forked and started and no message followed (#1732)', async () => {
      const fork = { id: 'task_fork', label: 'fork of opencode' };
      const result = failed('fork-opencode', 'fork at the first turn', 'the fork\'s answer: not within 8 min (stage do, status active)', [fork]);
      const events = (list: unknown[]) => ({ get: async (route: string) => (expect(route).toBe('/api/tasks/task_fork/events?since=0&limit=1000'), list) });
      const forked = { type: 'session.forked', payload: { native: true } }, started = { type: 'session.started', payload: {} };
      const said = { type: 'agent.activity', payload: { kind: 'message', title: 'ALPHA' } };
      expect((await knownFlake(result, events([forked, started])))?.id).toBe('model-silent');
      expect(await knownFlake(result, events([started])), 'no session.forked: tavya\'s fork').toBeUndefined();
      expect(await knownFlake(result, events([forked])), 'no session.started: tavya\'s fork').toBeUndefined();
      expect(await knownFlake(result, events([forked, started, said])), 'it spoke: the answer was wrong, not missing').toBeUndefined();
    });

    it('retries once, records it, and passes; a second failure fails', async () => {
      const shapes = [failed('ask-form', 'Needs input', 'not within 6 min (waiting for agentSlot)', [{ id: 'task_1', label: 'first' }]), passed('ask-form')];
      const attempts: string[] = [];
      const logged: string[] = [];
      const attempt = async (spec: { id: string }) => { attempts.push(spec.id); return structuredClone(shapes.shift()); };
      const result = await withFlakeRetry({ spec: { id: 'ask-form' }, attempt, api: noApi, env: { GITHUB_ACTIONS: 'true' }, log: (line: string) => logged.push(line) });
      expect(attempts).toEqual(['ask-form', 'ask-form']);
      expect(result).toMatchObject({ status: 'passed', ms: 90_000, retried: { flake: 'host-load', failedStep: 'Needs input', tasks: [{ id: 'task_1' }] } });
      expect(result.cost.totalUsd).toBeCloseTo(0.03, 6);
      expect(result.notes[0]).toContain('known flake');
      expect(logged.some((line) => line.startsWith('::warning title=Canary retried ask-form::'))).toBe(true);
      const verdict = summarize([result, passed('land')]);
      expect(verdict).toMatchObject({ state: 'success', description: '2/2 passed; retried once: ask-form (host-load)' });
      expect(markdownReport({ url: 'u', startedAt: 0, endedAt: 1, results: [result], verdict })).toContain('(retried once: host-load)');

      const twice = [failed('ask-form', 'Needs input', 'waiting for agentSlot'), failed('ask-form', 'Needs input', 'waiting for agentSlot')];
      const again = await withFlakeRetry({ spec: { id: 'ask-form' }, attempt: async () => twice.shift(), api: noApi });
      expect(again).toMatchObject({ status: 'failed', retried: { flake: 'host-load' } });
      expect(summarize([again]).state).toBe('failure');
      expect(twice).toEqual([]);
    });

    it('never retries a failure of another shape, a quarantined one, or once the run\'s time is up', async () => {
      let calls = 0;
      const attempt = async () => { calls++; return failed('land', 'agent Reviewers approve and both land on master', 'A.md landed, CANARY.md did not land'); };
      expect(await withFlakeRetry({ spec: { id: 'land' }, attempt, api: noApi })).not.toHaveProperty('retried');
      expect(calls).toBe(1);
      const load = async () => { calls++; return failed('ask-form', 'Needs input', 'waiting for agentSlot'); };
      calls = 0;
      await withFlakeRetry({ spec: { id: 'ask-form' }, attempt: load, api: noApi, quarantine: { 'ask-form': { reason: 'r' } } });
      await withFlakeRetry({ spec: { id: 'ask-form' }, attempt: load, api: noApi, deadline: 0, now: () => 1 });
      expect(calls).toBe(2);
    });
  });
});
