import { describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { CapabilityError, NotFoundError } from '../src/platform/errors.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { sessionCapabilities } from '../src/auth/app-grants.js';
import { historyRoute, historyToolAnswer } from '../src/domain/task-history.js';
import { platformToolHandlers } from '../src/agent/tools.js';
import { stubGateway } from './helpers/stub-gateway.js';

/**
 * search_history / read_history over the API (wiki features/history-search):
 * a task, every attempt of it and what a fork inherited, each as far as the
 * caller may read its conversation; secrets redacted; answers bounded.
 */
const SECRET = 'sk-live-HISTORYSECRET-0123456789';

async function fixture() {
  const store = await Store.create(':memory:');
  await store.claimPersonalOrganization('owner');
  await store.setOrganizationMembership('org_personal', 'dev', 'member');
  const origin = await store.createProject('Origin');
  const work = await store.createProject('Work');
  const authorization = await AuthorizationService.create(store);
  for (const project of [origin, work])
    await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'maintainer' });
  await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(work.id), profileId: 'developer' });
  const tokens = new TokenAuthority(store);
  tokens.connectIdentitySessions(async () => true); // every test sign-in is live
  // A person's sign-in (it names its session), as the console mints it.
  const person = async (userId: string, projectId: string) => (await tokens.mintPrincipal(`user:${userId}`,
    await sessionCapabilities(authorization, userId, undefined, { projectId, organizationId: 'org_personal' }), projectId, undefined, 'org_personal', `session-${userId}`)).token;
  const agent = async (taskId: string, projectId: string, caps = ['task:read', 'task:conversation:read']) => (await tokens.mint({
    taskId, projectId, organizationId: 'org_personal', profileId: 'do', role: 'do', principal: `task-agent:${taskId}:do`, ceiling: caps, grantorCaps: caps })).token;
  const client = { workflow: { getHandle: () => ({ query: async () => undefined }), start: async () => ({}) } } as any;
  const broker = { resolve: async (handle: string) => { if (handle === 'h-secret') return SECRET; throw new Error('unknown handle'); } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, broker });
  const T = Date.now() - 60 * 60_000;
  const task = async (projectId: string, title: string, params: Record<string, unknown> = {}, intentId?: string) =>
    store.createTask({ projectId, title, workflow: 'software-dev', workflowVersion: '1.27.0',
      createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: title, ...params }, ...(intentId ? { intentId } : {}) });
  const say = (taskId: string, messages: Array<{ id: string; role: 'user' | 'agent'; text: string; ts: number }>) =>
    store.saveView(taskId, { taskId, title: 'T', workflow: 'software-dev', stage: 'done', status: 'done', messages, state: {} } as any);
  const step = (taskId: string, ts: number, id: string, detail: string) => store.appendEvent({ type: 'agent.activity', taskId, ts,
    payload: { role: 'do', turnId: `turn-${taskId}`, attempt: 1, id, kind: 'command', phase: 'completed', title: id, detail } });
  return { store, api, tokens, person, agent, origin, work, T, task, say, step, client };
}

describe('task history API', () => {
  it("searches and reads a task's messages and steps across its attempts, newest-relevant first", async () => {
    const f = await fixture();
    const first = await f.task(f.work.id, 'Speed up the importer');
    const second = await f.task(f.work.id, 'Speed up the importer', {}, first.intentId);
    await f.say(first.id, [{ id: 'm0', role: 'user', text: 'The importer is slow on CSV files.', ts: f.T },
      { id: 'a1', role: 'agent', text: 'Streaming the CSV parser fixed it.', ts: f.T + 2_000 }]);
    await f.step(first.id, f.T + 1_000, 'npm run bench', 'csv import: 41s');
    await f.say(second.id, [{ id: 'm0', role: 'user', text: 'The importer is slow on CSV files.', ts: f.T + 10_000 },
      { id: 'a1', role: 'agent', text: 'Batching inserts made the CSV import 4x faster.', ts: f.T + 12_000 }]);
    const owner = await f.person('owner', f.work.id);

    const found = await f.api.searchTaskHistory(owner, String(first.num), { query: 'csv' });
    expect(found.total).toBe(5);
    expect(found.hits.map((hit) => [hit.taskId === second.id ? 'second' : 'first', hit.ref])).toContainEqual(['second', `${second.id}:m:a1`]);
    expect(found.hits.find((hit) => hit.taskId === first.id)).toMatchObject({ num: first.num, attempt: 1 });
    expect(found.hits.find((hit) => hit.taskId === second.id)).toMatchObject({ attempt: 2 });
    const steps = await f.api.searchTaskHistory(owner, second.id, { query: 'csv', kind: 'step' });
    expect(steps.hits).toMatchObject([{ taskId: first.id, kind: 'step', who: 'command' }]);
    expect(steps.hits[0]!.snippet).toContain('«csv»');

    // Read in context, across attempts, in time order.
    const around = await f.api.readTaskHistory(owner, second.id, { around: steps.hits[0]!.ref, before: 1, after: 1 });
    expect(around.entries.map((entry) => entry.text)).toEqual(['The importer is slow on CSV files.', 'npm run bench\ncsv import: 41s', 'Streaming the CSV parser fixed it.']);
    expect(around.more).toEqual({ before: false, after: true });
    const last = await f.api.readTaskHistory(owner, second.id, { last: 2 });
    expect(last.entries.map((entry) => entry.ref)).toEqual(['m:m0', 'm:a1']);
    const span = await f.api.readTaskHistory(owner, second.id, { from: f.T + 1_500, to: f.T + 11_000 });
    expect(span.entries.map((entry) => entry.text)).toEqual(['Streaming the CSV parser fixed it.', 'The importer is slow on CSV files.']);
    await f.store.close();
  });

  it("includes a fork's sources only up to the fork, and only those the reader may read", async () => {
    const f = await fixture();
    const source = await f.task(f.origin.id, 'Source');
    await f.say(source.id, [{ id: 'm0', role: 'user', text: 'The codeword is heron.', ts: f.T },
      { id: 'u1', role: 'user', text: 'After the fork the codeword is heron too.', ts: f.T + 9_000 }]);
    const fork = await f.task(f.work.id, 'Fork', { 'agent:do': { resumeFrom: { taskId: source.id, role: 'do' } } });
    await f.say(fork.id, [{ id: 'm0', role: 'user', text: 'Continue with heron.', ts: f.T + 3_000 }]);
    await f.store.appendEvent({ type: 'session.forked', taskId: fork.id, ts: f.T + 3_000, payload: { from: { taskId: source.id, role: 'do' }, role: 'do', native: true } });

    const owner = await f.api.searchTaskHistory(await f.person('owner', f.work.id), fork.id, { query: 'heron' });
    expect(owner.hits.map((hit) => hit.ref).sort()).toEqual(['m:m0', `${source.id}:m:m0`].sort());
    await expect(f.api.readTaskHistory(await f.person('owner', f.work.id), fork.id, { around: `${source.id}:m:u1` }))
      .rejects.toBeInstanceOf(NotFoundError);
    // Someone who may read only the fork sees the fork alone.
    const dev = await f.api.searchTaskHistory(await f.person('dev', f.work.id), fork.id, { query: 'heron' });
    expect(dev.hits.map((hit) => hit.ref)).toEqual(['m:m0']);
    await f.store.close();
  });

  it('refuses a reader who may not read the conversation, and answers one who cannot see the task as if it did not exist', async () => {
    const f = await fixture();
    const secretTask = await f.task(f.origin.id, 'Private');
    await f.say(secretTask.id, [{ id: 'm0', role: 'user', text: 'nothing to see', ts: f.T }]);
    await expect(f.api.searchTaskHistory(await f.person('dev', f.work.id), secretTask.id, { query: 'nothing' })).rejects.toBeInstanceOf(NotFoundError);
    const reader = await f.task(f.work.id, 'Reader');
    const blind = await f.agent(reader.id, f.work.id, ['task:read']);
    const mine = await f.task(f.work.id, 'Mine');
    await expect(f.api.readTaskHistory(blind, mine.id, {})).rejects.toMatchObject({ missing: 'task:conversation:read', message: expect.stringMatching(/history needs the right to read its conversation in its project/) });
    await expect(f.api.readTaskHistory(blind, mine.id, {})).rejects.toBeInstanceOf(CapabilityError);
    await f.store.close();
  });

  it('never answers a secret the task received, and bounds an answer, saying how to read on', async () => {
    const f = await fixture();
    const t = await f.task(f.work.id, 'Deploy');
    await f.store.kvSet(`secretref:${t.intentId ?? t.id}:handle:h-secret`, '1');
    await f.say(t.id, [{ id: 'm0', role: 'user', text: `Use ${SECRET} to deploy the walrus.`, ts: f.T },
      ...Array.from({ length: 12 }, (_, i) => ({ id: `a${i}`, role: 'agent' as const, text: `walrus log ${i} ${'x'.repeat(9_000)}`, ts: f.T + 1 + i }))]);
    await f.step(t.id, f.T + 100, 'printenv', `TOKEN=${SECRET}`);
    const token = await f.person('owner', f.work.id);
    expect((await f.api.searchTaskHistory(token, t.id, { query: 'HISTORYSECRET' })).hits).toEqual([]);
    const hit = (await f.api.searchTaskHistory(token, t.id, { query: 'deploy walrus' })).hits[0]!;
    expect(hit.snippet).not.toContain(SECRET);
    const read = await f.api.readTaskHistory(token, t.id, { last: 20 });
    const answer = JSON.stringify(read);
    expect(answer).not.toContain(SECRET);
    expect(answer).toContain('Use [redacted] to deploy');
    expect(answer).toContain('TOKEN=[redacted]');
    expect(answer.length).toBeLessThan(70_000);
    const cut = read.entries.find((entry) => entry.ref === 'm:a5')!;
    const note = cut.text.match(/\[… (\d+) more characters; read on with ref=(m:a5) offset=(\d+)\]$/)!;
    expect(note).not.toBeNull();
    const rest = await f.api.readTaskHistory(token, t.id, { ref: note[2]!, offset: Number(note[3]) });
    expect(rest.entries[0]!.text).toHaveLength(Number(note[1]));
    expect(cut.text.slice(0, Number(note[3])) + rest.entries[0]!.text).toBe(`walrus log 5 ${'x'.repeat(9_000)}`);
    await f.store.close();
  });

  // A real task's event log was over 2 MB (14,000 events): read_history must page
  // it in answers an agent's tool can return, whatever window it asks for.
  it('pages a task whose event log is over 2 MB in answers of about 60,000 characters, whatever the window', async () => {
    const f = await fixture();
    const t = await f.task(f.work.id, 'Big');
    const output = (i: number) => `npm test run ${i}\n${'PASS tests/x.test.ts  ✓ case\n'.repeat(300)}`.slice(0, 9_000);
    await f.say(t.id, Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? 'agent' as const : 'user' as const,
      text: `message ${i} ${'y'.repeat(5_000)}`, ts: f.T + i * 1_000 })));
    for (let i = 0; i < 240; i++) await f.step(t.id, f.T + i * 150 + 7, `cmd-${i}`, output(i));
    const bytes = Number((await f.store.db.prepare('SELECT SUM(LENGTH(payload)) n FROM events WHERE taskId = ?').get(t.id) as any).n);
    expect(bytes).toBeGreaterThan(2 * 1024 * 1024);
    const token = await f.person('owner', f.work.id);
    const answer = async (input: Record<string, unknown>) => {
      const read = await f.api.readTaskHistory(token, t.id, input as any);
      const text = historyToolAnswer('read', read);
      expect(text.length).toBeLessThan(66_000);
      return read;
    };
    for (const input of [{}, { last: 100 }, { last: 1_000 }, { from: String(f.T), limit: 100 }, { kind: 'step', last: 100 }])
      expect((await answer(input)).entries.length).toBeGreaterThan(0);
    const anchor = (await answer({ last: 100 })).entries[10]!.ref;
    const around = await answer({ around: anchor, before: 50, after: 50 });
    expect(around.entries.map((entry) => entry.ref)).toContain(anchor);
    expect(around.more).toEqual({ before: true, after: true });
    // Paging backwards from the newest reaches the first entry, each entry once.
    const seen = new Set<string>();
    let page = await answer({ last: 100 });
    for (let guard = 0; guard < 40; guard++) {
      for (const entry of page.entries) { expect(seen.has(entry.ref)).toBe(false); seen.add(entry.ref); }
      if (!page.more.before) break;
      page = await answer({ around: page.entries[0]!.ref, before: 100, after: 0 });
      page = { ...page, entries: page.entries.slice(0, -1) };
    }
    expect(seen.size).toBe(280);
    await f.store.close();
  });

  it("serves the routes, the caller's own task by default, and the agent's tools", async () => {
    const f = await fixture();
    const t = await f.task(f.work.id, 'Routes');
    await f.say(t.id, [{ id: 'm0', role: 'user', text: 'Find the narwhal.', ts: f.T }, { id: 'a1', role: 'agent', text: 'Narwhal found.', ts: f.T + 1 }]);
    const h = await stubGateway({ store: f.store, tokens: f.tokens, api: f.api, client: f.client });
    try {
      const token = await f.agent(t.id, f.work.id);
      const get = async (url: string) => {
        const res = await fetch(`${h.base}${url}`, { headers: { authorization: `Bearer ${token}` } });
        return { status: res.status, body: await res.json() as any };
      };
      const byNumber = await get(`/api/tasks/${t.num}/history/search?q=narwhal&limit=1`);
      expect(byNumber).toMatchObject({ status: 200, body: { total: 2, hits: [{ taskId: t.id }] } });
      expect(await get('/api/agent/history?last=1')).toMatchObject({ status: 200, body: { entries: [{ ref: 'm:a1', text: 'Narwhal found.' }], more: { before: true } } });
      expect(await get(`/api/tasks/${t.id}/history?around=m:m0&after=1&before=0`)).toMatchObject({ status: 200, body: { entries: [{ ref: 'm:m0' }, { ref: 'm:a1' }] } });
      expect((await get(`/api/tasks/${t.id}/history?from=${new Date(f.T + 1).toISOString()}`)).body.entries).toHaveLength(1);
      expect((await get(`/api/tasks/${t.id}/history/search?q=narwhal&kind=file`)).status).toBe(400);
      expect((await get(`/api/tasks/${t.id}/history?from=yesterday`)).status).toBe(400);
      expect((await get(`/api/tasks/${t.id}/history/search?q=`)).status).toBe(400);
      expect((await get(`/api/tasks/${t.id}/history?around=nonsense`)).status).toBe(400);
      expect((await get('/api/tasks/task_nope/history?last=1')).status).toBe(404);

      // The agent's tools, through the same routes.
      const tools = platformToolHandlers({ handle: { id: t.id } } as any, { taskId: t.id, platformRequest: async (method: string, path: string) => {
        const res = await fetch(`${h.base}${path}`, { method, headers: { authorization: `Bearer ${token}` } });
        return res.json();
      } } as any);
      const searched = await tools.search_history!({ query: 'narwhal' });
      expect(searched).toMatch(/^2 matches; read one in context with read_history\(around: ref\):\nm:a1 · \d{4}-\d\d-\d\d \d\d:\d\d UTC · agent\n {2}«Narwhal» found\./);
      const read = await tools.read_history!({ around: 'm:a1', before: 1 });
      expect(read).toMatch(/^── m:m0 · .* · user:owner\nFind the narwhal\.\n── m:a1 · .* · agent\nNarwhal found\.$/);
    } finally {
      await h.close();
    }
  });
});

describe('find in a task\'s steps (the console\'s find bar)', () => {
  it('finds tool calls or reasoning as text, for a reader of the conversation only, never a secret', async () => {
    const f = await fixture();
    const t = await f.task(f.work.id, 'Find');
    await f.store.kvSet(`secretref:${t.intentId ?? t.id}:handle:h-secret`, '1');
    const step = (ts: number, id: string, kind: string, title: string, detail?: string) => f.store.appendEvent({ type: 'agent.activity', taskId: t.id, ts,
      payload: { role: 'do', turnId: 'turn-a', attempt: 1, id, kind, phase: 'completed', title, ...(detail ? { detail } : {}) } });
    await step(f.T, 'cmd-1', 'command', 'npm test', 'Narwhal passed; narwhal again');
    await step(f.T + 1, 'think-1', 'reasoning', 'The narwhal tusk is a tooth');
    await step(f.T + 2, 'note-1', 'message', 'Checking the narwhal next.');
    await step(f.T + 3, 'leak-1', 'command', 'echo', `token ${SECRET}`);
    const h = await stubGateway({ store: f.store, tokens: f.tokens, api: f.api, client: f.client });
    try {
      const get = async (url: string, token: string) => {
        const res = await fetch(`${h.base}${url}`, { headers: { authorization: `Bearer ${token}` } });
        return { status: res.status, body: await res.json() as any };
      };
      const owner = await f.person('owner', f.work.id);
      const tools = await get(`/api/tasks/${t.id}/history/find?q=NARWHAL&in=tools`, owner);
      expect(tools).toMatchObject({ status: 200, body: { more: false, hits: [{ kind: 'command', count: 2, turn: 'turn-a/1', step: 'cmd-1', role: 'do' }] } });
      const words = await get(`/api/tasks/${t.num}/history/find?q=narwhal&in=reasoning`, owner);
      expect(words.body.hits.map((hit: any) => [hit.kind, hit.step])).toEqual([['reasoning', 'think-1'], ['message', 'note-1']]);
      expect((await get(`/api/tasks/${t.id}/history/find?q=narwhal&in=tools,reasoning`, owner)).body.hits).toHaveLength(3);
      // Text, not words: a part of one is found.
      expect((await get(`/api/tasks/${t.id}/history/find?q=arwh&in=tools`, owner)).body.hits).toHaveLength(1);
      // Secrets are redacted in the index, so a secret is never found (no oracle for it).
      expect((await get(`/api/tasks/${t.id}/history/find?q=${encodeURIComponent(SECRET)}&in=tools`, owner)).body.hits).toEqual([]);
      expect((await get(`/api/tasks/${t.id}/history/find?q=narwhal`, owner)).status).toBe(400);
      expect((await get(`/api/tasks/${t.id}/history/find?q=narwhal&in=files`, owner)).status).toBe(400);
      expect((await get(`/api/tasks/${t.id}/history/find?q=&in=tools`, owner)).status).toBe(400);
      // A reader who may not read the conversation is refused; one who cannot see the task finds it does not exist.
      const reader = await f.task(f.work.id, 'Reader');
      expect((await get(`/api/tasks/${t.id}/history/find?q=narwhal&in=tools`, await f.agent(reader.id, f.work.id, ['task:read']))).status).toBe(403);
      const hidden = await f.task(f.origin.id, 'Private');
      expect((await get(`/api/tasks/${hidden.id}/history/find?q=narwhal&in=tools`, await f.person('dev', f.work.id))).status).toBe(404);
      // search_history keeps to the conversation and the work: the agent's words as steps are find's.
      expect((await f.api.searchTaskHistory(owner, t.id, { query: 'checking' })).hits).toEqual([]);
    } finally {
      await h.close();
    }
  });
});

describe('history tool answers', () => {
  it('routes to the named task, or the caller\'s own', () => {
    expect(historyRoute('#5', '/search', { q: 'a b', kind: undefined })).toBe('/api/tasks/%235/history/search?q=a+b');
    expect(historyRoute(undefined, '', { last: 3 })).toBe('/api/agent/history?last=3');
  });
  it('says there is nothing, or more', () => {
    expect(historyToolAnswer('search', { hits: [], total: 0 })).toBe('No matches in this history.');
    expect(historyToolAnswer('read', { entries: [{ ref: 'e:5', taskId: 't', ts: 1, kind: 'step', who: 'command', text: 'ls' }], more: { before: true, after: true } }))
      .toBe('[earlier entries: read_history(around: "e:5", after: 0)]\n── e:5 · #1 · step command\nls\n[later entries: read_history(around: "e:5", before: 0)]');
  });
});
