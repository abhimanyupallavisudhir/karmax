import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';
import { DECIDE_IN_BROWSER, DECISION_ROUTES, type DecisionRoute } from '../src/platform/authz/presence.js';
import { engineFor } from '../src/platform/authz/index.js';
import { judgePersonal } from '../src/platform/authz/rules/personal.js';
import { tokenDecides } from '../src/platform/tokens.js';
import { personDecides, resolveCallerIdentity } from '../src/platform/identity.js';
import { decideInBrowser } from '../src/cli/main.js';
import { HttpError } from '../src/cli/api.js';
import { CliError } from '../src/cli/util.js';
import type { KarmaxApi } from '../src/platform/api.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';

/**
 * No credential an agent can get decides what only a person decides (#1816;
 * wiki features/permission-engine § Who may decide). A personal token an agent
 * minted for its person (`POST /api/user/tokens`), the CLI's device sign-in and
 * a personal token the person made themself are all tokens: each is refused on
 * every decision route, with the page where the person decides it, while the
 * person's browser still decides and every token keeps the rest of its work.
 */
let f: AppGrantFixture;
let api: KarmaxApi;
/** The bearers that stand for Ada but are not her browser. */
let tokens: Record<'agent-minted' | 'cli' | 'own personal token', string>;
let agentToken: string;
let taskId: string;

beforeAll(async () => {
  f = await appGrantFixture();
  api = (f.g.gateway as any).deps.api;
  const task = await f.g.store.createTask({ projectId: f.site.id, title: 'agent', workflow: 'just-do', workflowVersion: '1.0.0', params: {} as any });
  taskId = task.id;
  await f.g.store.saveView(taskId, { taskId, title: 'agent', stage: 'do', status: 'active', updatedAt: Date.now() } as any);
  // An agent acting for Ada, through her delegation, as a task's agent is.
  const human = await f.g.tokens.mintPrincipal(`user:${f.user.id}`, ['*'], f.site.id, 60_000, f.organization.id);
  const delegation = await f.g.tokens.delegateAuthorizedInteractiveHuman(human.token, { taskId, projectId: f.site.id, organizationId: f.organization.id });
  agentToken = (await f.g.tokens.mint({ taskId, profileId: 'do', role: 'do', principal: `user:${f.user.id}`, projectId: f.site.id, organizationId: f.organization.id,
    ceiling: ['task:read', 'project:read', 'task:create', 'task:signal', 'task:escalate', 'payment:write', 'credential:read'], grantorCaps: ['*'], delegationId: delegation!.id })).token;
  const minted = await f.call('POST', '/api/user/tokens', { bearer: agentToken }, { name: 'from agent', expiresInDays: 7 });
  expect(minted.status).toBe(201);
  const own = await f.call('POST', '/api/user/tokens', { cookie: f.cookie }, { name: 'mine', expiresInDays: 7 });
  expect(own.status).toBe(201);
  tokens = { 'agent-minted': minted.body.token, cli: (await f.deviceLogin()).access_token, 'own personal token': own.body.token };
});
afterAll(async () => { await f.g.close(); });

/** Every concrete path a route's pattern matches, its ids filled in: `(?:a|b)` both ways, `(…)?` with and without. */
function examples(route: DecisionRoute): string[] {
  let paths = [route.path.source.replace(/^\^/, '').replace(/\$$/, '').replace(/\\\//g, '/')];
  const group = /\(\?:([^()]*)\)(\?)?/;
  for (let guard = 0; paths.some((path) => group.test(path)) && guard < 20; guard++)
    paths = paths.flatMap((path) => {
      const match = path.match(group);
      if (!match) return [path];
      const options = [...match[1]!.split('|'), ...(match[2] ? [''] : [])];
      return options.map((option) => path.replace(match[0], option));
    });
  return paths.map((path) => path.replaceAll('[^/]+', `id_${Math.random().toString(36).slice(2, 8)}`)
    .replace(/\/api\/tasks\/id_\w+/, `/api/tasks/${taskId}`).replace(/\/api\/organizations\/id_\w+/, `/api/organizations/${f.organization.id}`));
}

describe('every decision route refuses a token standing for the person', () => {
  it('covers each family of the inventory with at least one route', () => {
    expect(new Set(DECISION_ROUTES.map((route) => route.family))).toEqual(new Set(['spend', 'payment release', 'credential', 'connection',
      'permission', 'authorization', 'repository access', 'app question', 'computer', 'own secret', 'personal Authorizer', 'password manager',
      'Always', 'brake release', 'chat link', 'approval budget', 'card', 'card limit']));
  });

  it('answers each token 403 decide_in_browser with where to decide it, on every route and verb', async () => {
    let checked = 0;
    for (const route of DECISION_ROUTES) for (const path of examples(route)) {
      expect(path, `${route.method} ${path} is the route's own`).toMatch(route.path);
      for (const [kind, bearer] of Object.entries(tokens)) {
        const answer = await f.call(route.method, `${path}?organizationId=${f.organization.id}`, { bearer }, route.method === 'DELETE' ? undefined : { action: 'approve' });
        expect({ route: `${route.method} ${path}`, kind, status: answer.status, code: answer.body?.code }).toEqual(
          { route: `${route.method} ${path}`, kind, status: 403, code: DECIDE_IN_BROWSER });
        expect(answer.body.url).toMatch(new RegExp(`^${f.g.url}/`));
        checked++;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(DECISION_ROUTES.length * 3);
  });

  it('never stops the browser at that gate, nor a task agent with its own token where its own rule may let it decide', async () => {
    // (A person's own items and settings are the person's alone: their handlers refuse an agent acting for them too.)
    const personOnly = new Set(['own secret', 'personal Authorizer', 'password manager', 'Always', 'brake release', 'chat link']);
    for (const route of DECISION_ROUTES) for (const path of examples(route))
      for (const auth of [{ cookie: f.cookie }, ...(personOnly.has(route.family) ? [] : [{ bearer: agentToken }])]) {
      const answer = await f.call(route.method, `${path}?organizationId=${f.organization.id}`, auth, route.method === 'DELETE' ? undefined : { action: 'approve' });
      // Whatever its own handler answers (not found, refused by its rule …), never the token's refusal.
      expect({ route: `${route.method} ${path}`, code: answer.body?.code }).not.toEqual({ route: `${route.method} ${path}`, code: DECIDE_IN_BROWSER });
    }
  });

  it('audits each refusal with the sign-in it came through', async () => {
    await f.call('POST', `/api/permission-requests/nope/resolve?organizationId=${f.organization.id}`, { bearer: tokens['agent-minted'] }, { action: 'approve' });
    const rows = (await f.g.store.auditSince(0, 5000)).filter((row: any) => row.action === 'http.denied.decide-in-browser');
    expect(rows.at(-1)).toMatchObject({ detail: { decision: 'permission', via: { kind: 'token' } } });
  });
});

describe('a real request', () => {
  it('is decided by the person in their browser, never by any of their tokens; the agent was refused its token’s way and its own', async () => {
    const asked = { requestId: (await new PermissionRequests(f.g.store, f.organization.id).request({ taskId, projectId: f.site.id, role: 'do',
      capabilities: ['github:actions:write'], audience: [`user:${f.user.id}`], recipients: [f.user.id], reason: 'Build on CI.', requestedBy: `task-agent:${taskId}:do` })).id };
    const path = `/api/permission-requests/${asked.requestId}/resolve?organizationId=${f.organization.id}`;
    for (const [kind, bearer] of Object.entries(tokens)) {
      const refused = await f.call('POST', path, { bearer }, { action: 'approve' });
      expect({ kind, status: refused.status, code: refused.body.code }).toEqual({ kind, status: 403, code: DECIDE_IN_BROWSER });
      // Where Ada decides it: the asking task's Status card.
      expect(refused.body.url).toBe(`${f.g.url}/acme/site/tasks/${(await f.g.store.getTask(taskId))!.num}/status`);
    }
    // Through the API (an MCP client's path), the engine refuses it the same way.
    const viaApi = await (f.g.gateway as any).appGrantAuth(tokens.cli, f.site.id, f.organization.id);
    await expect(api.resolvePermissionRequest(viaApi.apiToken, { organizationId: f.organization.id, requestId: asked.requestId!, action: 'approve' }))
      .rejects.toMatchObject({ code: DECIDE_IN_BROWSER });
    const approved = await f.call('POST', path, { cookie: f.cookie }, { action: 'approve' });
    expect(approved.status).toBe(200);
    expect(approved.body.resolution).toMatchObject({ action: 'approve', by: `user:${f.user.id}` });
  });

  it('reveals the person’s own secret to their browser only', async () => {
    const saved = await f.call('POST', '/api/user/vault/items', { cookie: f.cookie }, { type: 'api-key', label: 'Mine', secrets: { secret: 's3cret' } });
    expect(saved.status).toBe(200);
    for (const bearer of Object.values(tokens))
      expect((await f.call('POST', `/api/user/vault/items/${saved.body.id}/reveal`, { bearer }, {})).body.code).toBe(DECIDE_IN_BROWSER);
    expect((await f.call('POST', `/api/user/vault/items/${saved.body.id}/reveal`, { cookie: f.cookie }, {})).body.value).toBe('s3cret');
    // A token still adds a private item (an agent may; nothing widens).
    expect((await f.call('POST', '/api/user/vault/items', { bearer: tokens.cli }, { type: 'api-key', label: 'Private', secrets: { secret: 'x' } })).status).toBe(200);
    // Sharing one is a decision.
    const shared = await f.call('POST', '/api/user/vault/items', { bearer: tokens.cli }, { type: 'api-key', label: 'Shared', secrets: { secret: 'x' }, sharing: { visibility: 'organization' } });
    expect({ status: shared.status, code: shared.body.code }).toEqual({ status: 403, code: DECIDE_IN_BROWSER });
  });
});

describe('what agents may do without asking: a token tightens, only the browser loosens', () => {
  it('the Autonomy table', async () => {
    const preset = async (auth: { cookie?: string; bearer?: string }, value: string) => f.call('PATCH', '/api/user/autonomy', auth, { preset: value });
    expect((await preset({ cookie: f.cookie }, 'balanced')).status).toBe(200);
    for (const bearer of Object.values(tokens)) {
      const looser = await preset({ bearer }, 'delegated');
      expect({ status: looser.status, code: looser.body.code }).toEqual({ status: 403, code: DECIDE_IN_BROWSER });
      expect(looser.body.url).toBe(`${f.g.url}/profile`);
    }
    expect((await preset({ bearer: tokens.cli }, 'careful')).status).toBe(200);
    expect((await preset({ cookie: f.cookie }, 'delegated')).status).toBe(200);
  });

  it('"Approve all I hold": a token may turn it off, never on', async () => {
    const set = (auth: { cookie?: string; bearer?: string }, enabled: boolean) =>
      f.call('PUT', '/api/user/auto-approve', auth, { organizationId: f.organization.id, enabled });
    for (const bearer of Object.values(tokens)) expect((await set({ bearer }, true)).body.code).toBe(DECIDE_IN_BROWSER);
    expect((await set({ cookie: f.cookie }, true)).status).toBe(200);
    expect((await set({ bearer: tokens.cli }, false)).status).toBe(200);
  });

  it('the chat link and the personal Authorizer are the browser’s', async () => {
    for (const bearer of Object.values(tokens)) {
      expect((await f.call('POST', '/api/chat-links', { bearer }, { t: 'x' })).body.code).toBe(DECIDE_IN_BROWSER);
      expect((await f.call('PUT', '/api/user/personal-avatars', { bearer }, { organizationId: f.organization.id, avatarId: null })).body.code).toBe(DECIDE_IN_BROWSER);
    }
    expect((await f.call('PUT', '/api/user/personal-avatars', { cookie: f.cookie }, { organizationId: f.organization.id, avatarId: null })).status).toBe(200);
  });

  it('a task’s budget: a token lowers it, only the browser raises it (a raise is spend approved ahead)', async () => {
    const work = await f.g.store.createTask({ projectId: f.site.id, title: 'Buy', workflow: 'just-do', workflowVersion: '1',
      createdBy: { kind: 'user', userId: f.user.id }, params: { prompt: '', paymentPolicy: { cardIds: [], budget: 5_000, currency: 'usd' } } as any });
    const budget = async () => ((await f.g.store.getTask(work.id))!.params as any).paymentPolicy.budget;
    for (const bearer of Object.values(tokens)) {
      for (const raise of [9_000, null]) {
        const refused = await f.call('PUT', `/api/tasks/${work.id}/payments`, { bearer }, { cardIds: [], budget: raise, currency: 'usd' });
        expect({ status: refused.status, code: refused.body.code, error: refused.body.error }).toMatchObject({ status: 403, code: DECIDE_IN_BROWSER });
        expect(refused.body.url).toBe(`${f.g.url}/acme/site/tasks/${work.num}/status`);
        expect(await budget()).toBe(5_000);
      }
      // Creating a task with a budget above the project's is the same raise.
      const created = await f.call('POST', `/api/projects/${f.site.id}/tasks`, { bearer }, { title: 'More', prompt: 'x', draft: true,
        params: { paymentPolicy: { cardIds: [], budget: 1_000_000, currency: 'usd' } } });
      expect({ status: created.status, code: created.body.code }, JSON.stringify(created.body)).toEqual({ status: 403, code: DECIDE_IN_BROWSER });
    }
    const lowered = await f.call('PUT', `/api/tasks/${work.id}/payments`, { bearer: tokens.cli }, { cardIds: [], budget: 4_000, currency: 'usd' });
    expect(lowered.status, JSON.stringify(lowered.body)).toBe(200);
    expect(await budget()).toBe(4_000);
    expect((await f.call('PUT', `/api/tasks/${work.id}/payments`, { cookie: f.cookie }, { cardIds: [], budget: 9_000, currency: 'usd' })).status).toBe(200);
    expect(await budget()).toBe(9_000);
  });

  it('tokens keep everything else they did', async () => {
    for (const bearer of Object.values(tokens)) {
      expect((await f.call('GET', `/api/projects/${f.site.id}`, { bearer })).status).toBe(200);
      expect((await f.call('GET', '/api/user/autonomy', { bearer })).status).toBe(200);
      expect((await f.call('GET', '/api/user/vault/items', { bearer })).status).toBe(200);
    }
  });
});

describe('a Review its own credential asked for (#1816: whoever created a task confirms its work)', () => {
  const review = async (id: string, audience: string[]) => f.g.store.saveView(id, { taskId: id, title: 'nightly', stage: 'review', status: 'active',
    waitingFor: { kind: 'human', audience }, messages: [], actions: [], updatedAt: Date.now() } as any);
  const asks = (id: string, signal: 'confirm' | 'openPr' | 'answer') =>
    ({ kind: 'decide-request', type: 'confirmation', organizationId: f.organization.id, request: { taskId: id }, signal }) as never;
  const apiToken = async (bearer: string) => (await (f.g.gateway as any).appGrantAuth(bearer, f.site.id)).apiToken as string;

  it('is confirmed through the credential that created the task, and only that one; never its questions, nor a Review waiting on someone else', async () => {
    const engine = engineFor({ store: f.g.store, tokens: f.g.tokens, authorization: f.g.authorization });
    const created = await f.call('POST', `/api/projects/${f.site.id}/tasks`, { bearer: tokens['agent-minted'] }, { title: 'Nightly contract test', prompt: 'x', draft: true });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const id = created.body.id as string;
    expect(await f.g.store.getTask(id)).toMatchObject({ createdBy: { kind: 'user', userId: f.user.id }, createdVia: { kind: 'token', grantId: expect.stringMatching(/^grant_/) } });
    await review(id, ['@creator']);
    const creator = await apiToken(tokens['agent-minted']);
    for (const signal of ['confirm', 'openPr'] as const) {
      const decision = await engine.authorize(creator, asks(id, signal));
      expect({ signal, allow: decision.allow, rule: decision.reasons[0]?.rule }).toEqual({ signal, allow: true, rule: 'confirmation.creator' });
    }
    // Its agent's question is the person's to answer; another of their tokens did not ask for this work.
    expect((await engine.authorize(creator, asks(id, 'answer'))).reasons[0]?.rule).toBe('person.decides');
    for (const other of [tokens.cli, tokens['own personal token']])
      expect((await engine.authorize(await apiToken(other), asks(id, 'confirm'))).reasons[0]?.rule).toBe('person.decides');
    // A Review that waits on someone else is theirs: no rank through a token.
    await review(id, ['@maintainers']);
    expect((await engine.authorize(creator, asks(id, 'confirm'))).allow).toBe(false);
    // A task the person created in their browser is never a token's to confirm.
    const mine = await f.g.store.createTask({ projectId: f.site.id, title: 'mine', workflow: 'just-do', workflowVersion: '1.0.0',
      createdBy: { kind: 'user', userId: f.user.id }, params: {} as any });
    await review(mine.id, ['@creator']);
    expect((await engine.authorize(creator, asks(mine.id, 'confirm'))).reasons[0]?.rule).toBe('person.decides');
    expect((await engine.authorize(await apiToken(tokens.cli), asks(mine.id, 'confirm'))).reasons[0]?.rule).toBe('person.decides');
  });

  it('tells an agent holding a person’s token what it can do instead; the person is sent to their browser', async () => {
    const mine = await f.g.store.createTask({ projectId: f.site.id, title: 'mine', workflow: 'just-do', workflowVersion: '1.0.0',
      createdBy: { kind: 'user', userId: f.user.id }, params: {} as any });
    await review(mine.id, ['@creator']);
    const byAgent = await f.call('POST', `/api/tasks/${mine.id}/signal`, { bearer: tokens['agent-minted'] }, { signal: 'confirm' });
    expect(byAgent.status).toBe(403);
    expect(byAgent.body).toMatchObject({ code: DECIDE_IN_BROWSER, agent: true, url: `${f.g.url}/acme/site/tasks/${mine.num}/status` });
    expect(byAgent.body.error).toMatch(/an agent made it \(task-agent:.+\)/);
    expect(byAgent.body.error).toMatch(/token that created that task.*review:approve.*request_permission.*escalate_to_human/);
    const byPerson = await f.call('POST', `/api/tasks/${mine.id}/signal`, { bearer: tokens.cli }, { signal: 'confirm' });
    expect(byPerson.status).toBe(403);
    expect(byPerson.body.agent).toBeUndefined();
    expect(byPerson.body.error).toMatch(/from tavya in your browser/);
    // The gate says the same to the agent on every decision route.
    const gated = await f.call('POST', `/api/permission-requests/nope/resolve?organizationId=${f.organization.id}`, { bearer: tokens['agent-minted'] }, { action: 'approve' });
    expect(gated.body).toMatchObject({ code: DECIDE_IN_BROWSER, agent: true });
    expect(gated.body.error).toMatch(/request_permission/);
  });
});

describe('the engine', () => {
  it('refuses every kind of request to a principal whose token does not decide, before any rule, and lets the browser’s reach the rule', async () => {
    const engine = engineFor({ store: f.g.store, tokens: f.g.tokens, authorization: f.g.authorization });
    const token = async (sessionId?: string) => {
      const minted = await f.g.tokens.mintPrincipal(`user:${f.user.id}`, ['*'], f.site.id, 60_000, f.organization.id, sessionId);
      return engine.principalOf(minted.record, minted.token);
    };
    const viaGrant = await token('grant_0123');
    const browser = await token();
    expect([viaGrant.decides, browser.decides]).toEqual([false, true]);
    for (const type of ['credential', 'spend', 'connection', 'elicitation', 'confirmation', 'repository-access', 'permission', 'authorization'])
      for (const verb of ['approve', 'deny', 'dismiss']) {
        const action = { kind: 'decide-request', type, verb, organizationId: f.organization.id, request: { id: 'r', taskId, approvers: [], status: 'pending' } } as never;
        const refused = await engine.authorize(viaGrant, action).catch((error) => ({ allow: false, reasons: [{ rule: `threw ${error}`, ok: false }] }));
        expect({ type, verb, allow: refused.allow, rule: refused.reasons[0]?.rule }).toEqual({ type, verb, allow: false, rule: 'person.decides' });
        const judged = await engine.authorize(browser, action).catch(() => undefined);
        expect(judged?.reasons.some((reason) => reason.rule === 'person.decides') ?? false).toBe(false);
      }
    const personal = await engine.authorize(viaGrant, { kind: 'decide-personal', owner: f.user.id, organizationId: f.organization.id } as never);
    expect(personal.reasons[0]?.rule).toBe('person.decides');
  });

  it('judgePersonal (the relay’s path past the engine) refuses the owner’s token and lets their browser', async () => {
    const owner = { owner: f.user.id, organizationId: f.organization.id };
    const none = async () => undefined;
    expect((await judgePersonal(f.g.store, { id: `user:${f.user.id}`, decides: false }, owner, none)).allow).toBe(false);
    expect((await judgePersonal(f.g.store, { id: `user:${f.user.id}`, decides: true }, owner, none))).toMatchObject({ allow: true, decider: 'owner' });
  });
});

describe('which tokens decide', () => {
  it('a token bound to an app grant never does, whatever its minter asks; a browser sign-in and tavya’s own standing choice do; an agent’s never', async () => {
    const user = `user:${f.user.id}`;
    const grant = await f.g.tokens.mintPrincipal(user, ['*'], undefined, 60_000, undefined, 'grant_abc', { decides: true });
    const session = await f.g.tokens.mintPrincipal(user, ['*'], undefined, 60_000, undefined, 'session_abc');
    const standing = await f.g.tokens.mintPrincipal(user, ['*'], undefined, 60_000);
    const continued = await f.g.tokens.mintPrincipal(user, ['*'], undefined, 60_000, undefined, undefined, { decides: false });
    const agent = await f.g.tokens.verify(agentToken);
    expect([grant, session, standing, continued].map(({ record }) => tokenDecides(record))).toEqual([false, true, true, false]);
    expect(tokenDecides(agent!)).toBe(false);
    // Forged on a stored record, a grant's token still does not.
    expect(tokenDecides({ ...grant.record, decides: true })).toBe(false);
    expect(personDecides(resolveCallerIdentity(session.record, f.user.id))).toBe(true);
    expect(personDecides(resolveCallerIdentity(grant.record, f.user.id))).toBe(false);
  });
});

describe('the CLI', () => {
  const refusal = new HttpError(403, 'Only you decide this', { code: DECIDE_IN_BROWSER, url: 'https://tavya.example/acme/site/tasks/3/status' });

  it('opens where the person decides it, on a terminal of theirs', () => {
    const opened: string[] = [];
    const written = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const tty = [process.stdin.isTTY, process.stderr.isTTY];
    vi.stubEnv('KARMAX_TOKEN', ''); vi.stubEnv('TAVYA_TOKEN', ''); vi.stubEnv('CI', '');
    try {
      Object.assign(process.stdin, { isTTY: true }); Object.assign(process.stderr, { isTTY: true });
      expect(decideInBrowser(refusal, (url) => opened.push(url))).toBe(true);
      expect(opened).toEqual(['https://tavya.example/acme/site/tasks/3/status']);
      // Inside a task's world nobody watches the terminal: the link only.
      vi.stubEnv('KARMAX_TOKEN', 'kt_x');
      expect(decideInBrowser(refusal, (url) => opened.push(url))).toBe(true);
      expect(opened).toHaveLength(1);
      expect(written.mock.calls.map(([text]) => String(text))).toEqual(['Opening https://tavya.example/acme/site/tasks/3/status\n',
        'Decide it at https://tavya.example/acme/site/tasks/3/status\n']);
      // Any other refusal is just a refusal.
      expect(decideInBrowser(new HttpError(403, 'no', { code: 'capability_denied' }), (url) => opened.push(url))).toBe(false);
      expect(decideInBrowser(new CliError('x'), (url) => opened.push(url))).toBe(false);
    } finally {
      Object.assign(process.stdin, { isTTY: tty[0] }); Object.assign(process.stderr, { isTTY: tty[1] });
      written.mockRestore(); vi.unstubAllEnvs();
    }
  });
});
