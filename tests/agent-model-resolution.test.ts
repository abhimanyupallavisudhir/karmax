import { afterEach, describe, expect, it } from 'vitest';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { AuthorizationService } from '../src/platform/authorization.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { Store } from '../src/store/db.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { defaultModel, projectProfileId } from '../src/agent/profiles.js';
import { forkSourceRan } from '../src/agent/fork-at.js';
import { inheritForkAgent } from '../src/domain/forks.js';

// "Claude · Default model" (task #1423): an agent's label named no model. What
// an agent runs is resolved one way everywhere: the model it names; a fork
// naming none, its source's (inheritForkAgent); else its role's Task default on
// that harness, else the harness's own default (defaultModel), else its
// sign-in's. These pin the server's half: the rule, the role defaults the
// console resolves against, and the harness defaults it is told.

describe('a fork naming no model runs on its source’s (inheritForkAgent)', () => {
  const source = { provider: 'claude' as const, model: 'claude-opus-5-5', effort: 'high' as const };
  const from = { resumeFrom: { taskId: 'ceo', role: 'do' } };

  it('takes the source’s model and effort for a fork naming only its harness, or none', () => {
    expect(inheritForkAgent({ provider: 'claude', ...from }, source)).toEqual({ provider: 'claude', model: 'claude-opus-5-5', effort: 'high', ...from });
    expect(inheritForkAgent({ ...from }, source)).toEqual({ provider: 'claude', model: 'claude-opus-5-5', effort: 'high', ...from });
  });
  it('keeps what the fork names', () => {
    expect(inheritForkAgent({ provider: 'claude', effort: 'low', ...from }, source)).toMatchObject({ model: 'claude-opus-5-5', effort: 'low' });
    expect(inheritForkAgent({ provider: 'claude', model: 'claude-sonnet-5-5', ...from }, source)).toEqual({ provider: 'claude', model: 'claude-sonnet-5-5', ...from });
  });
  it('takes nothing across harnesses, or from a source that never ran', () => {
    expect(inheritForkAgent({ provider: 'codex', ...from }, source)).toEqual({ provider: 'codex', ...from });
    expect(inheritForkAgent({ provider: 'claude', ...from }, undefined)).toEqual({ provider: 'claude', ...from });
  });
});

describe('the agent a fork’s source ran on (forkSourceRan)', () => {
  it('reads the session the fork reads: the role it names, else its own role’s; a Reviewer’s on its first attempt', async () => {
    const kv = new Map<string, string>([
      ['sessionmeta:ceo:do', JSON.stringify({ provider: 'claude', model: 'claude-opus-5-5', effort: 'high' })],
      ['sessionmeta:ceo-1:confirm', JSON.stringify({ provider: 'codex', model: 'gpt-6-sol' })],
    ]);
    const store = { kvGet: async (key: string) => kv.get(key), getTask: async (id: string) => (id === 'ceo' ? { intentId: 'ceo-1' } : undefined) } as any;
    expect(await forkSourceRan(store, { taskId: 'ceo', role: 'do' }, 'responder')).toEqual({ provider: 'claude', model: 'claude-opus-5-5', effort: 'high' });
    expect(await forkSourceRan(store, { taskId: 'ceo' }, 'agent')).toMatchObject({ model: 'claude-opus-5-5' });
    expect(await forkSourceRan(store, { taskId: 'ceo' }, 'responder')).toBeUndefined();
    expect(await forkSourceRan(store, { taskId: 'ceo' }, 'confirm')).toEqual({ provider: 'codex', model: 'gpt-6-sol' });
    expect(await forkSourceRan(store, undefined, 'do')).toBeUndefined();
  });
});

let nextPort = 50_400;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function setup() {
  const store = (await Store.create(':memory:', { hosted: true }));
  const tokens = new TokenAuthority();
  const authorization = (await AuthorizationService.create(store));
  const org = (await store.createOrganization({ name: 'Workspace', ownerUserId: 'owner' }));
  const project = (await store.createProject('Models', {}, org.id));
  const client = { workflow: { start: async () => ({}) } } as any;
  const worlds = new WorldRegistry();
  const api = new KarmaxApi({ store, tokens, client, worlds, taskQueue: 'test' });
  const gateway = (await Gateway.create({ store, tokens, authorization, api, client, worlds,
    taskQueue: 'test', staticDir: 'web', bus: new KarmaxBus(), contributions: new ContributionRegistry(),
    overlays: new Overlays(), agentInfo: { provider: 'mock', reason: 'agent model resolution test' },
    paidLaunchSettings: { publicLaunchInfo: () => ({ paidLaunch: false }) },
    identity: {
      sessionActive: async (id: string, userId: string) => id === 'editor-session' && userId === 'editor',
      connectOrganizationNames: () => {}, listUsers: () => [],
      session: async (headers: Headers) => headers.get('cookie') === 'test-session=editor'
        ? { user: { id: 'editor', name: 'Editor', email: 'editor@example.com' }, session: { id: 'editor-session' } }
        : undefined,
    },
  } as any));
  const server = await gateway.listen(nextPort += 10);
  cleanups.push(async () => { await server.close(); (await store.close()); });
  (await authorization.grant('system:test', { principalId: 'user:editor', scopeKey: `organization:${org.id}`, profileId: 'administrator' }));
  const call = async (method: string, path: string) => {
    const res = await fetch(`${server.url}${path}`, { method, headers: { cookie: 'test-session=editor' } });
    return res.json() as Promise<any>;
  };
  return { store, project, call };
}

describe('what a Task default gives an agent naming no model (the console resolves against it)', () => {
  it('is the Task default’s model on its own harness only; another harness’s own default otherwise', async () => {
    const { store, project, call } = await setup();
    (await store.upsertProfile({ id: projectProfileId(project.id, 'responder'), name: 'Responder', role: 'responder', provider: 'claude', model: 'claude-sonnet-5-5' }));
    const inherited = async () => (await call('GET', `/api/defaults/${project.id}/software-dev`)).task.inherited;
    (await store.setSettings(project.id, 'software-dev', { responder: { kind: 'agent', provider: 'claude' } }));
    expect((await inherited()).responder).toMatchObject({ provider: 'claude', model: 'claude-sonnet-5-5', agentDefault: { provider: 'claude', model: 'claude-sonnet-5-5' } });
    // Before #1423 a Codex responder was shown the Claude default's model.
    (await store.setSettings(project.id, 'software-dev', { responder: { kind: 'agent', provider: 'opencode' } }));
    expect((await inherited()).responder).toMatchObject({ provider: 'opencode', model: defaultModel('opencode') });
    (await store.setSettings(project.id, 'software-dev', { responder: { kind: 'agent', provider: 'codex' } }));
    expect((await inherited()).responder.model).toBe(defaultModel('codex'));
  });

  it('tells the console each harness’s own default, and none for one whose sign-in picks', async () => {
    const { call } = await setup();
    const meta = await call('GET', '/api/meta');
    expect(meta.defaultModels.claude).toBe(defaultModel('claude'));
    expect(meta.defaultModels).not.toHaveProperty('codex', expect.anything());
    if (!process.env.KARMAX_OPENAI_MODEL) expect(meta.defaultModels.codex).toBeUndefined();
  });
});
