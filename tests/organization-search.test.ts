import { describe, it, expect, vi } from 'vitest';
import { Gateway, routeCapability } from '../src/gateway/server.js';
import { Store } from '../src/store/db.js';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxApi } from '../src/platform/api.js';
import { apiOps } from '../src/platform/mcp.js';
import { CEO_KEY } from '../src/domain/coordinator.js';

/**
 * The organization home is one task list over every project of the organization
 * the caller can read — the same per-project authorization as global search, for
 * people and agents alike — with `for:me` and `project:` like any project list.
 */
async function fixture() {
  const store = await Store.create(':memory:');
  const authorization = await AuthorizationService.create(store);
  const tokens = new TokenAuthority(store);
  const api = new KarmaxApi({ store, tokens, authorization, client: {} as any, taskQueue: 'test' });
  const org = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
  const other = await store.createOrganization({ name: 'Other', ownerUserId: 'owner' });
  await authorization.bootstrapOrganizationOwner('system:test', 'owner', org.id);
  await authorization.bootstrapOrganizationOwner('system:test', 'owner', other.id);
  const web = await store.createProject('Website Redesign', {}, org.id);
  const app = await store.createProject('App', {}, org.id);
  const secret = await store.createProject('Secret', {}, org.id);
  const elsewhere = await store.createProject('Elsewhere', {}, other.id);
  // Ana reads two of Acme's three projects.
  await store.setOrganizationMembership(org.id, 'ana', 'member');
  for (const project of [web, app])
    await authorization.grant('system:test', { principalId: 'user:ana', scopeKey: projectScope(project.id), profileId: 'viewer' });
  store.connectUserNames(() => [{ id: 'owner', name: 'Olu', email: 'olu@example.com' }, { id: 'ana', name: 'Ana Lima', email: 'ana@example.com' }]);
  const make = async (projectId: string, title: string, params: Record<string, unknown> = {}, createdBy = 'owner') =>
    store.createTask({ projectId, title, workflow: 'software-dev', workflowVersion: '1', params: { prompt: title, ...params },
      createdBy: { kind: 'user', userId: createdBy } });
  const t1 = await make(web.id, 'redesign header');
  const t2 = await make(app.id, 'review the app');
  const t3 = await make(secret.id, 'secret work');
  const t4 = await make(app.id, 'ana draft', { draft: true }, 'ana');
  const t5 = await make(elsewhere.id, 'other org');
  // The app task waits on Ana's review.
  await store.saveView(t2.id, { taskId: t2.id, title: t2.title, workflow: 'software-dev', stage: 'review', status: 'waiting',
    waitingFor: { kind: 'human' }, messages: [], actions: [], state: {}, updatedAt: Date.now() } as any, undefined, undefined, undefined, { lifecycleEvent: false });
  await store.appendEvent({ taskId: t2.id, type: 'task.mentioned', ts: Date.now(), payload: { principal: { kind: 'user', userId: 'ana' } } });
  const gateway = Object.create(Gateway.prototype) as any;
  gateway.deps = { store, tokens, authorization, api, identity: { providersForUserAsync: async () => [] } };
  const call = async (session: any, orgId: string, query = '') => {
    let status = 0, body = '';
    const res = { destroyed: false, writeHead: (code: number) => { status = code; }, end: (text: string) => { body = text; } };
    await gateway.searchOrganization(res, session, orgId, new URL(`http://gateway.invalid/api/organizations/${orgId}/search?${query}`));
    return { status, body: JSON.parse(body) };
  };
  const everywhere = async (session: any, query = '') => {
    let status = 0, body = '';
    const res = { destroyed: false, writeHead: (code: number) => { status = code; }, end: (text: string) => { body = text; } };
    await gateway.searchEverywhere(res, session, new URL(`http://gateway.invalid/api/search?${query}`));
    return { status, body: JSON.parse(body) };
  };
  const ana = { user: 'Ana', userId: 'ana', email: 'ana@example.com', apiToken: 'session' };
  return { store, tokens, authorization, api, org, other, web, app, secret, elsewhere, t1, t2, t3, t4, t5, call, everywhere, ana };
}

const titles = (body: any) => body.tasks.map((task: any) => task.title).sort();

describe('organization task list', () => {
  it('is a read route authorized per project, for agents too', () => {
    expect(routeCapability('GET', '/api/organizations/org_x/search')).toBe('none');
  });

  it('lists every readable project of the organization, labelled with its project', async () => {
    const f = await fixture();
    try {
      const { status, body } = await f.call(f.ana, f.org.id, 'q=');
      expect(status).toBe(200);
      expect(titles(body)).toEqual(['ana draft', 'redesign header', 'review the app']);
      expect(body.tasks.every((task: any) => [f.web.id, f.app.id].includes(task.projectId))).toBe(true);
      expect(body.projects.map((project: any) => project.slug).sort()).toEqual(['app', 'website-redesign']);
    } finally { await f.store.close(); }
  });

  it('answers for:me from the inbox, says why, and lists her drafts after what asks her (#1520)', async () => {
    const f = await fixture();
    try {
      const { body } = await f.call(f.ana, f.org.id, 'q=for:me');
      expect(body.tasks.map((task: any) => task.title)).toEqual(['review the app', 'ana draft']);
      expect(body.reasons).toEqual({ [f.t2.id]: ['mentioned'], [f.t4.id]: ['draft'] });
      expect(body.drafts).toBeUndefined();
      // `is:my-draft` still lists only her drafts.
      expect(titles((await f.call(f.ana, f.org.id, `q=${encodeURIComponent('is:my-draft -is:archived')}`)).body)).toEqual(['ana draft']);
      // When each row came to her: what the list shows beside it.
      expect(Object.keys(body.updated).sort()).toEqual([f.t2.id, f.t4.id].sort());
      expect(Object.values(body.updated).every((at) => typeof at === 'number' && at > 0)).toBe(true);
      // A draft asks nothing: no urgency of its own.
      expect(body.urgency).toEqual({ [f.t2.id]: 'normal' });
      // A person by name or email; an unknown name matches nobody.
      expect(titles((await f.call(f.ana, f.org.id, 'q=for:"ana lima"')).body)).toEqual(['ana draft', 'review the app']);
      expect(titles((await f.call(f.ana, f.org.id, 'q=for:ANA@example.com')).body)).toEqual(['ana draft', 'review the app']);
      expect(titles((await f.call(f.ana, f.org.id, 'q=for:nobody')).body)).toEqual([]);
      expect(titles((await f.call(f.ana, f.org.id, 'q=-for:me')).body)).toEqual(['redesign header']);
    } finally { await f.store.close(); }
  });

  /** so-arena#2: "Needs a Claude account" was in nobody's For me. */
  it('lists a task stuck on a model login in For me and its count, for its creator and the organization\'s owners', async () => {
    const f = await fixture();
    try {
      const stuck = await f.store.createTask({ projectId: f.web.id, title: 'needs a login', workflow: 'software-dev', workflowVersion: '1',
        params: { prompt: 'p' }, createdBy: { kind: 'user', userId: 'ana' } });
      const waitingFor = { kind: 'account', provider: 'claude', detail: 'Every allowed credential needs attention — sign in again or add one' };
      await f.store.saveView(stuck.id, { taskId: stuck.id, title: stuck.title, workflow: 'software-dev', stage: 'do', status: 'waiting',
        waitingFor, messages: [], actions: [], state: {}, updatedAt: Date.now() } as any, undefined, undefined, undefined, { lifecycleEvent: false });
      await f.store.appendEvent({ taskId: stuck.id, type: 'view.updated', ts: Date.now(), payload: { stage: 'do', status: 'waiting',
        waitingFor: 'account', waitingDetail: waitingFor.detail, waitingProvider: 'claude', waitingResetAt: null } });
      const mine = (await f.call(f.ana, f.org.id, 'q=for:me')).body;
      expect(titles(mine)).toEqual(['ana draft', 'needs a login', 'review the app']);
      expect(mine.reasons[stuck.id]).toEqual(['escalated']);
      const owner = { user: 'Olu', userId: 'owner', email: 'olu@example.com', apiToken: 'session' };
      expect(titles((await f.call(owner, f.org.id, 'q=for:me')).body)).toContain('needs a login');
      expect((await f.call(f.ana, f.org.id, `q=${encodeURIComponent('for:me -is:archived')}&countBy=project`)).body.counts[f.web.id]).toBe(1);
    } finally { await f.store.close(); }
  });

  it('says what each row asks of the caller on every list, so any row can be answered', async () => {
    const f = await fixture();
    try {
      const { body } = await f.call(f.ana, f.org.id, `q=${encodeURIComponent('-is:archived')}`);
      expect(body.reasons).toBeUndefined();
      expect(body.mine).toEqual({ [f.t2.id]: ['mentioned'] });
    } finally { await f.store.close(); }
  });

  it('counts a query per project without the rows, for the sidebar\'s For me numbers', async () => {
    const f = await fixture();
    try {
      // Ana's one For me task waiting on her is in App: her draft there is listed, never counted; the rest is never sent.
      const { status, body } = await f.call(f.ana, f.org.id, `q=${encodeURIComponent('for:me -is:archived')}&countBy=project`);
      expect(status).toBe(200);
      expect(body).toEqual({ total: 1, counts: { [f.app.id]: 1 }, organizations: { [f.org.id]: 1 } });
      // Every row counts, beyond one page of them.
      expect((await f.call(f.ana, f.org.id, 'q=&countBy=project&limit=1')).body.counts).toEqual({ [f.web.id]: 1, [f.app.id]: 2 });
    } finally { await f.store.close(); }
  });

  /** CC-4: the bell, the sidebar and the app badge count For me by one rule. */
  it('counts For me in every organization by the sidebar\'s rule, so the bell is the sidebar totals added up', async () => {
    const f = await fixture();
    try {
      const owner = { user: 'Olu', userId: 'owner', email: 'olu@example.com', apiToken: 'session' };
      // Olu is mentioned in the other organization too.
      await f.store.appendEvent({ taskId: f.t5.id, type: 'task.mentioned', ts: Date.now(), payload: { principal: { kind: 'user', userId: 'owner' } } });
      const query = `q=${encodeURIComponent('for:me -is:archived')}&countBy=project`;
      const everywhere = await f.everywhere(owner, query);
      expect(everywhere.status).toBe(200);
      expect(everywhere.body.tasks).toBeUndefined();
      const acme = (await f.call(owner, f.org.id, query)).body;
      const other = (await f.call(owner, f.other.id, query)).body;
      expect(other.total).toBe(1);
      expect(everywhere.body.total).toBe(acme.total + other.total);
      expect(everywhere.body.organizations).toEqual({ ...acme.organizations, ...other.organizations });
      // Ana reaches only Acme: her bell is her Acme sidebar total.
      expect((await f.everywhere(f.ana, query)).body.total).toBe((await f.call(f.ana, f.org.id, query)).body.total);
    } finally { await f.store.close(); }
  });

  it('folds sub-tasks into their parent except the ones waiting on you, so For me narrows Active (pramana#149)', async () => {
    const f = await fixture();
    try {
      const child = async (title: string, mention?: string) => {
        const task = await f.store.createTask({ projectId: f.web.id, title, workflow: 'software-dev', workflowVersion: '1',
          params: { prompt: title }, parentTaskId: f.t1.id, createdBy: { kind: 'task-agent', taskId: f.t1.id, role: 'do' } } as any);
        if (mention) await f.store.appendEvent({ taskId: task.id, type: 'task.mentioned', ts: Date.now(),
          payload: { principal: { kind: 'user', userId: mention } } });
        return task;
      };
      await child('child asks ana', 'ana');
      await child('child asks olu', 'owner');
      await child('quiet child');
      const active = titles((await f.call(f.ana, f.org.id, 'q=-is:archived -is:folded')).body);
      const forMe = titles((await f.call(f.ana, f.org.id, 'q=for:me -is:archived')).body);
      expect(active).toEqual(['ana draft', 'child asks ana', 'redesign header', 'review the app']);
      expect(forMe).toEqual(['ana draft', 'child asks ana', 'review the app']);
      expect(forMe.filter((title: string) => !active.includes(title))).toEqual([]);
      // Asking for sub-tasks shows them all.
      expect(titles((await f.call(f.ana, f.org.id, 'q=is:subtask')).body)).toEqual(['child asks ana', 'child asks olu', 'quiet child']);
    } finally { await f.store.close(); }
  });

  it('leads with the task that last changed status, and For you with the task that last came to you', async () => {
    const f = await fixture();
    const olu = { user: 'Olu', userId: 'owner', email: 'olu@example.com', apiToken: 'session' };
    const at = (ms: number) => vi.spyOn(Date, 'now').mockReturnValue(ms);
    const view = (task: { id: string; title: string }, stage: string, status: string, waitingFor?: object) =>
      f.store.saveView(task.id, { taskId: task.id, title: task.title, workflow: 'software-dev', stage, status, waitingFor,
        messages: [], actions: [], state: {}, updatedAt: 3 } as any);
    const order = async (query: string) => (await f.call(olu, f.org.id, `q=${encodeURIComponent(query)}`)).body.tasks.map((t: any) => t.title);
    try {
      const base = Date.now() + 60_000;
      at(base); await view(f.t3, 'do', 'active');
      // The oldest task reaches Review: it rises above everything created since.
      at(base + 1_000); await view(f.t1, 'review', 'waiting', { kind: 'human' });
      expect((await order('')).slice(0, 2)).toEqual(['redesign header', 'secret work']);
      expect(await order('for:me')).toEqual(['redesign header']);
      // Someone mentions Olu on a task whose status has not moved: on For you it
      // arrives on top, while the status-ordered list keeps it where it was.
      at(base + 2_000);
      await f.store.appendEvent({ taskId: f.t3.id, type: 'task.mentioned', ts: base + 2_000, payload: { principal: { kind: 'user', userId: 'owner' } } });
      expect(await order('for:me')).toEqual(['secret work', 'redesign header']);
      expect((await order('')).slice(0, 2)).toEqual(['redesign header', 'secret work']);
      // Creation order is still a sort away.
      expect((await order('sort:created-desc'))[0]).toBe('ana draft');
    } finally { vi.restoreAllMocks(); await f.store.close(); }
  });

  it('filters by project id, slug or name and pages across projects', async () => {
    const f = await fixture();
    try {
      expect(titles((await f.call(f.ana, f.org.id, 'q=project:website-redesign')).body)).toEqual(['redesign header']);
      expect(titles((await f.call(f.ana, f.org.id, `q=project:${f.app.id}`)).body)).toEqual(['ana draft', 'review the app']);
      const first = (await f.call(f.ana, f.org.id, 'q=sort:title-asc&limit=2')).body;
      expect(first.tasks.map((task: any) => task.title)).toEqual(['ana draft', 'redesign header']);
      expect(first.total).toBe(3);
      const second = (await f.call(f.ana, f.org.id, 'q=sort:title-asc&limit=2&offset=2')).body;
      expect(second.tasks.map((task: any) => task.title)).toEqual(['review the app']);
    } finally { await f.store.close(); }
  });

  it('gives an agent token the same list through its own scope (and MCP search_tasks)', async () => {
    const f = await fixture();
    try {
      const { token } = await f.tokens.mintPrincipal('user:owner', ['project:read', 'task:read'], f.app.id, undefined, f.org.id);
      const agent = { user: 'agent', apiToken: token };
      expect(titles((await f.call(agent, f.org.id, 'q=')).body)).toEqual(['ana draft', 'review the app']);
      const ops = apiOps(f.api, () => token);
      const compact = await ops.searchOrganizationTasks(f.org.id, '');
      expect(compact.tasks.map((task) => task.projectId)).toEqual([f.app.id, f.app.id]);
      // A token of another organization reads nothing here.
      const { token: foreign } = await f.tokens.mintPrincipal('user:owner', ['project:read', 'task:read'], f.elsewhere.id, undefined, f.other.id);
      await expect(f.call({ user: 'agent', apiToken: foreign }, f.org.id, 'q=')).rejects.toMatchObject({ missing: 'task:read' });
    } finally { await f.store.close(); }
  });

  it('refuses an outsider and is not found for an unknown organization', async () => {
    const f = await fixture();
    try {
      expect((await f.call({ user: 'Sam', userId: 'sam', email: 'sam@example.com', apiToken: 'session' }, f.org.id, 'q=')).status).toBe(403);
      expect((await f.call(f.ana, 'org_missing', 'q=')).status).toBe(404);
    } finally { await f.store.close(); }
  });

  it('answers an installation administrator with an empty list for an organization without projects', async () => {
    const f = await fixture();
    try {
      // Someone else's new personal organization: no projects, and the
      // administrator is not a member — but sees it in the organization list.
      const empty = await f.store.createOrganization({ name: 'Newcomer', ownerUserId: 'newcomer' });
      await f.authorization.bootstrapOrganizationOwner('system:test', 'newcomer', empty.id);
      await f.authorization.grant('system:test', { principalId: 'user:admin', scopeKey: 'global', profileId: 'god' });
      const admin = { user: 'Admin', userId: 'admin', email: 'admin@example.com', apiToken: 'session' };
      const { status, body } = await f.call(admin, empty.id, 'q=');
      expect(status).toBe(200);
      expect(body.tasks).toEqual([]);
      // So does an installation-wide token; anyone else is still refused.
      const { token } = await f.tokens.mintPrincipal('user:admin', ['project:read', 'task:read']);
      expect((await f.call({ user: 'agent', apiToken: token }, empty.id, 'q=')).body.tasks).toEqual([]);
      expect((await f.call(f.ana, empty.id, 'q=')).status).toBe(403);
    } finally { await f.store.close(); }
  });
});

/**
 * The bell's page: one list over every organization the person belongs to —
 * `for:me` across all of them by default — sorted together, each row naming its
 * organization and project.
 */
describe('search across every organization', () => {
  it('is a read route authorized per project', () => {
    expect(routeCapability('GET', '/api/search')).toBe('none');
  });

  it('answers for:me over every organization, rows carrying their organization', async () => {
    const f = await fixture();
    try {
      // Ana also belongs to Other, where a task waits on her.
      await f.store.setOrganizationMembership(f.other.id, 'ana', 'member');
      await f.authorization.grant('system:test', { principalId: 'user:ana', scopeKey: projectScope(f.elsewhere.id), profileId: 'viewer' });
      await f.store.appendEvent({ taskId: f.t5.id, type: 'task.mentioned', ts: Date.now(), payload: { principal: { kind: 'user', userId: 'ana' } } });
      const { status, body } = await f.everywhere(f.ana, 'q=for:me');
      expect(status).toBe(200);
      expect(titles(body)).toEqual(['ana draft', 'other org', 'review the app']);
      expect(body.reasons[f.t5.id]).toEqual(['mentioned']);
      expect(body.reasons[f.t4.id]).toEqual(['draft']);
      expect(body.projects.find((project: any) => project.id === f.elsewhere.id)).toMatchObject({ slug: 'elsewhere', organizationId: f.other.id });
      expect(body.projects.find((project: any) => project.id === f.app.id)).toMatchObject({ organizationId: f.org.id });
      // Every query works, an empty one included; still nothing she cannot read.
      expect(titles((await f.everywhere(f.ana, 'q=')).body)).toEqual(['ana draft', 'other org', 'redesign header', 'review the app']);
      expect(titles((await f.everywhere(f.ana, 'q=sort:title-asc&limit=1')).body)).toEqual(['ana draft']);
    } finally { await f.store.close(); }
  });

  // #1495: the owner, who holds a global grant, saw all 36 organizations' CEOs
  // (30 of them never-started drafts) heading his Inbox, his own asks below them.
  it('shows someone who can reach every organization only what asks them, loudest first, then his own drafts: no CEO', async () => {
    const f = await fixture();
    try {
      // A member of Acme only; every other organization he reaches through his grant.
      await f.authorization.grant('system:test', { principalId: 'user:god', scopeKey: 'global', profileId: 'god' });
      await f.store.setOrganizationMembership(f.org.id, 'god', 'member');
      const god = { user: 'God', userId: 'god', email: 'god@example.com', apiToken: 'session' };
      // Each organization's CEO, a draft the platform made in its CEO project, as production has them.
      for (const organization of [f.org, f.other]) {
        const { project } = await f.store.ensureOrganizationCoordinatorProject(organization.id);
        const ceo = await f.store.createTask({ projectId: project.id, title: 'CEO (Organization Co-ordinator)', workflow: 'software-dev', workflowVersion: '1',
          params: { prompt: '', draft: true, coordinator: { wakeHours: 24 }, _authorization: { principal: 'system:ceo' } },
          createdBy: { kind: 'user', userId: 'owner' } });
        await f.store.kvSet(CEO_KEY(project.id), ceo.id);
      }
      const ownDraft = await f.store.createTask({ projectId: f.web.id, title: 'god draft', workflow: 'software-dev', workflowVersion: '1',
        params: { prompt: 'later', draft: true }, createdBy: { kind: 'user', userId: 'god' } });
      // A normal ask for him in Acme, arriving last…
      // …and, in an organization he only reaches through his grant, an older high
      // one: a task his own task's agent created asks its @creator, as #1456 did.
      const his = await f.store.createTask({ projectId: f.web.id, title: 'his task', workflow: 'software-dev', workflowVersion: '1',
        params: { prompt: 'run' }, createdBy: { kind: 'user', userId: 'god' } });
      const asking = await f.store.createTask({ projectId: f.elsewhere.id, title: 'agent-made asks its creator', workflow: 'software-dev', workflowVersion: '1',
        params: { prompt: 'ask' }, createdBy: { kind: 'task-agent', taskId: his.id, role: 'do' } } as any);
      const now = Date.now();
      await f.store.appendEvent({ taskId: asking.id, type: 'task.escalated', ts: now - 60_000,
        payload: { audience: ['@creator'], detail: 'Google texted a code: reply with it now', urgency: 'high' } });
      await f.store.appendEvent({ taskId: f.t1.id, type: 'task.mentioned', ts: now, payload: { principal: { kind: 'user', userId: 'god' } } });
      // Ana's ask on another task is hers, not his.
      const { status, body } = await f.everywhere(god, `q=${encodeURIComponent('for:me -is:archived')}`);
      expect(status).toBe(200);
      // The CEO drafts the platform made for the organizations are nobody's own draft.
      expect(body.tasks.map((task: any) => task.title)).toEqual(['agent-made asks its creator', 'redesign header', 'god draft']);
      expect(body.tasks[0].projectId).toBe(f.elsewhere.id);
      expect(body.urgency).toEqual({ [asking.id]: 'high', [f.t1.id]: 'normal' });
      expect(body.reasons[asking.id]).toEqual(['escalated']);
      expect(body.reasons[ownDraft.id]).toEqual(['draft']);
      // His own drafts across every organization: his, not the CEOs the platform made.
      expect(titles((await f.everywhere(god, `q=${encodeURIComponent('is:my-draft -is:archived')}`)).body)).toEqual(['god draft']);
      // Nor are they the owner's, for whom the platform made them: his Inbox lists none.
      const owner = { user: 'Olu', userId: 'owner', email: 'olu@example.com', apiToken: 'session' };
      expect((await f.everywhere(owner, `q=${encodeURIComponent('for:me -is:archived')}`)).body.tasks.map((task: any) => task.title))
        .not.toContain('CEO (Organization Co-ordinator)');
      // An organization's own list still leads with its CEO.
      const home = (await f.call(god, f.org.id, `q=${encodeURIComponent('for:me -is:archived')}`)).body;
      expect(home.tasks[0].title).toBe('CEO (Organization Co-ordinator)');
      expect(home.tasks.map((task: any) => task.title)).toContain('redesign header');
    } finally { await f.store.close(); }
  });

  it('gives an agent token the projects of its own scope', async () => {
    const f = await fixture();
    try {
      const { token } = await f.tokens.mintPrincipal('user:owner', ['project:read', 'task:read'], f.app.id, undefined, f.org.id);
      expect(titles((await f.everywhere({ user: 'agent', apiToken: token }, 'q=')).body)).toEqual(['ana draft', 'review the app']);
    } finally { await f.store.close(); }
  });
});
