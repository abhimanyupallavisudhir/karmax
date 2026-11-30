import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { ConfigHomeManager } from '../src/autonomy/config-homes.js';
import { Vault } from '../src/autonomy/vault.js';
import { INSTALLATION_SCOPE } from '../src/autonomy/vault-keys.js';
import { makeCoreActivities } from '../src/activities/core.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import { ANTIGRAVITY_TOKEN_FILE } from '../src/agent/provider-registry.js';
import { Store } from '../src/store/db.js';
import { WorldRegistry } from '../src/world/registry.js';
import { setRolloutStage } from '../src/platform/early-access.js';
import { projectReadiness } from '../src/platform/readiness.js';
import { missingCredential } from '../src/coordinators/account.js';
import { enumerateCredentials } from '../src/platform/credentials.js';
import { gatherCredentialSources } from '../src/platform/credential-sources.js';
import { Gateway } from '../src/gateway/server.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { findFreePortFrom } from '../src/util/ports.js';

/**
 * Plans tavya built and keeps off until each vendor allows hosted use (owner
 * decision 2026-11-30): while a plan's switch is off for an organization it
 * appears nowhere there, and a login or key of it that already exists runs
 * nothing — the turn waits, saying the plan is switched off, instead of failing.
 */

/** An organization holding one login or key of every switched plan. */
async function everyPlan(store: Store, dir: string) {
  const organization = await store.createOrganization({ name: 'Plans' });
  const project = await store.createProject('Work', {}, organization.id);
  const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
  const configHomes = new ConfigHomeManager(path.join(dir, 'homes'));
  const kimi = configHomes.ensure('kimi', 'personal', organization.id);
  fs.mkdirSync(path.join(kimi, 'credentials'), { recursive: true });
  fs.writeFileSync(path.join(kimi, 'credentials', 'kimi-code.json'), JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_at: 0 }));
  const antigravity = configHomes.ensure('antigravity', 'personal', organization.id);
  fs.mkdirSync(path.dirname(path.join(antigravity, ANTIGRAVITY_TOKEN_FILE)), { recursive: true });
  fs.writeFileSync(path.join(antigravity, ANTIGRAVITY_TOKEN_FILE), JSON.stringify({ token: { access_token: 'a', refresh_token: 'r' }, auth_method: 'consumer' }));
  const chatgpt = configHomes.ensure('opencode', 'chatgpt', organization.id);
  configHomes.setModelProvider(chatgpt, 'openai');
  fs.mkdirSync(path.join(chatgpt, 'data', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(chatgpt, 'data', 'opencode', 'auth.json'), JSON.stringify({ openai: { type: 'oauth', refresh: 'r', access: 'a', expires: 1 } }));
  await broker.registerHandle(`alibaba-coding-plan:${organization.id}:plan`, 'sk-sp-fixture', INSTALLATION_SCOPE);
  await broker.registerHandle(`kimi:${organization.id}:plan`, 'sk-kimi-fixture', INSTALLATION_SCOPE);
  return { organization, project, broker, configHomes };
}

describe('plan switches decide what may run', () => {
  let dir: string;
  let store: Store;
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-plan-switches-'));
    store = await Store.create(':memory:');
  });
  afterEach(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  it('leases a switched-off plan’s login or key to no turn, and says it is switched off; switched on, it runs', async () => {
    const { organization, project, broker, configHomes } = await everyPlan(store, dir);
    const core = makeCoreActivities({ store, worlds: new WorldRegistry(), adapters: new Map(),
      profiles: new ProfileResolver(store, 'claude'), broker, configHomes });
    const order = (provider: string, model?: string) => core.resolveCredentialOrder({ taskId: 'task', projectId: project.id, provider, role: 'do',
      task: { projectId: project.id, agents: { do: { provider, ...(model ? { model } : {}) } } } as any });
    const org = organization.id;
    expect(await order('kimi')).toEqual([`missing:${org}:kimi:operator`]);
    expect(await order('antigravity', 'gemini-4-hydrogen')).toEqual([`missing:${org}:antigravity:operator`]);
    expect(await order('opencode', 'kimi/kimi-for-coding')).toEqual([`missing:${org}:kimi:operator`]);
    expect(await order('opencode', 'alibaba-coding-plan/qwen3-coder-next')).toEqual([`missing:${org}:alibaba-coding-plan:operator`]);
    // `openai/…` is also an OpenAI API key's: only the ChatGPT login is a plan.
    expect(await order('opencode', 'openai/gpt-5.5')).toEqual([`missing:${org}:openai:operator`]);
    await broker.registerHandle(`openai:${org}:metered`, 'sk-openai-fixture', INSTALLATION_SCOPE);
    expect(await order('opencode', 'openai/gpt-5.5')).toEqual([`key:handle:openai:${org}:metered`]);

    for (const flag of ['kimi-code-login', 'antigravity-login', 'qwen-coding-plan', 'chatgpt-opencode-login']) await setRolloutStage(store, flag, 'on');
    // (Beside a login of the same harness a key starts switched off, as for Claude and Codex.)
    expect(await order('kimi')).toEqual([`login:${org}:kimi:personal`]);
    expect(await order('antigravity', 'gemini-4-hydrogen')).toEqual([`login:${org}:antigravity:personal`]);
    // The key is still off by that default: now the organization's switch, not the operator's.
    expect(await order('opencode', 'kimi/kimi-for-coding')).toEqual([`missing:${org}:kimi:off`]);
    expect(await order('opencode', 'alibaba-coding-plan/qwen3-coder-next')).toEqual([`key:handle:alibaba-coding-plan:${org}:plan`]);
    expect(await order('opencode', 'openai/gpt-5.5')).toEqual(expect.arrayContaining([`login:${org}:opencode:chatgpt`, `key:handle:openai:${org}:metered`]));
  });

  it('readiness names a switched-off plan as switched off, with nothing to add', async () => {
    const { organization, project, broker, configHomes } = await everyPlan(store, dir);
    const deps = { store, hosted: false, broker, configHomes };
    const scope = { organizationId: organization.id, projectId: project.id };
    const off = await projectReadiness(deps, scope, [{ provider: 'antigravity' }, { provider: 'kimi' },
      { provider: 'opencode', model: 'alibaba-coding-plan/qwen3-coder-next' }, { provider: 'opencode', model: 'openai/gpt-5.5' }]);
    expect(off.agents.map((agent) => [agent.ready, agent.need])).toEqual([
      [false, { provider: 'antigravity', off: 'installation' }],
      [false, { provider: 'kimi', off: 'installation' }],
      [false, { provider: 'alibaba-coding-plan', off: 'installation' }],
      [false, { provider: 'openai', off: 'installation' }],
    ]);
    await setRolloutStage(store, 'antigravity-login', 'early');
    expect((await projectReadiness(deps, scope, [{ provider: 'antigravity' }])).agents[0]!.ready).toBe(false);
    await setRolloutStage(store, 'antigravity-login', 'on');
    expect((await projectReadiness(deps, scope, [{ provider: 'antigravity' }])).agents[0]).toMatchObject({ ready: true });
  });

  it('a waiting turn says the plan is switched off on this installation', () => {
    expect(missingCredential(['missing:org_1:antigravity:operator'])).toEqual({ provider: 'antigravity', operator: true });
    expect(missingCredential(['missing:org_1:kimi:off'])).toEqual({ provider: 'kimi', off: true });
    expect(missingCredential(['missing:org_1:claude'])).toEqual({ provider: 'claude' });
  });

  it('names a ChatGPT login signed in through OpenCode for what the person added', async () => {
    const { organization, broker, configHomes } = await everyPlan(store, dir);
    const credentials = enumerateCredentials(await gatherCredentialSources({ configHomes, broker, organizationId: organization.id }));
    expect(credentials.find((credential) => credential.provider === 'opencode')?.label).toBe('chatgpt:chatgpt');
  });
});

describe('plan switches over HTTP', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-plan-switches-http-'));
  const store = await Store.create(':memory:');
  const tokens = new TokenAuthority();
  const operator = (await tokens.mintPrincipal('system:test', ['*'])).token;
  const { organization, broker, configHomes } = await everyPlan(store, dir);
  const connects: Array<{ provider: string; modelProvider?: string }> = [];
  let base = '';
  let close: () => Promise<void>;
  const request = (url: string, method = 'GET', body?: unknown) => fetch(`${base}${url}`, {
    method, headers: { authorization: `Bearer ${operator}`, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  beforeAll(async () => {
    const login = { onStateChange: () => () => {}, async connect(provider: string, account: string, opts: { modelProvider?: string }) {
      connects.push({ provider, ...(opts.modelProvider ? { modelProvider: opts.modelProvider } : {}) });
      return { provider, account, configHome: path.join(dir, 'pending'), status: 'awaiting_oauth', loginUrl: 'https://example.test/device' };
    } };
    const gateway = await Gateway.create({ store, tokens, bus: new KarmaxBus(), contributions: new ContributionRegistry(),
      overlays: new Overlays(), client: {} as any, taskQueue: 'test', staticDir: 'web', api: {} as any, broker, configHomes, login,
      worlds: new WorldRegistry(), agentInfo: { provider: 'mock', reason: 'test' }, password: 'test-password' } as any);
    const running = await gateway.listen(await findFreePortFrom(48_820));
    base = running.url; close = running.close;
  });
  afterAll(async () => { await close?.(); await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  it('shows each plan’s terms on its switch, offers no switched-off sign-in, key or model, and offers them once on', async () => {
    const flags = ((await (await request('/api/settings/feature-flags')).json()) as any).flags as any[];
    expect(flags.find((flag) => flag.name === 'antigravity-login')).toMatchObject({ stage: 'off',
      terms: expect.stringMatching(/^Antigravity’s terms forbid “.+” Turning it on is the operator's decision\.$/), termsUrl: 'https://antigravity.google/terms' });
    const org = `?organizationId=${organization.id}`;

    const connect = (body: Record<string, unknown>) => request(`/api/accounts/connect${org}`, 'POST', { account: 'mine', ...body });
    const refused = await connect({ provider: 'antigravity' });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as any).error).toBe('Antigravity is switched off on this installation');
    expect((await connect({ provider: 'kimi' })).status).toBe(400);
    const chatgpt = await (await connect({ provider: 'opencode', modelProvider: 'openai' })).json() as any;
    // The refusal lists only the subscriptions that are offered here.
    expect(chatgpt.error).toBe('Sign-in through OpenCode is offered for GitHub Copilot; add other model vendors as an API key in Settings → Agents');
    expect((await request(`/api/accounts${org}`, 'POST', { provider: 'alibaba-coding-plan', account: 'plan2', apiKey: 'sk-sp-x' })).status).toBe(400);
    expect(connects).toEqual([]);
    const models = ((await (await request(`/api/models${org}`)).json()) as any).providers;
    expect(models.kimi).toEqual([]);
    expect(models.antigravity).toEqual([]);
    expect(models.opencode.some((model: any) => /^(?:kimi|alibaba-coding-plan)\//.test(model.id))).toBe(false);

    for (const flag of ['kimi-code-login', 'antigravity-login', 'qwen-coding-plan', 'chatgpt-opencode-login'])
      expect((await request('/api/settings/feature-flags', 'PUT', { name: flag, stage: 'on' })).status).toBe(200);
    expect((await connect({ provider: 'antigravity' })).status).toBe(200);
    expect((await connect({ provider: 'opencode', modelProvider: 'openai' })).status).toBe(200);
    expect(connects).toEqual([{ provider: 'antigravity' }, { provider: 'opencode', modelProvider: 'openai' }]);
    expect((await request(`/api/accounts${org}`, 'POST', { provider: 'alibaba-coding-plan', account: 'plan2', apiKey: 'sk-sp-x' })).status).toBe(200);
    const on = ((await (await request(`/api/models${org}&refresh=1`)).json()) as any).providers;
    expect(on.antigravity.map((model: any) => model.id)).toContain('gemini-4-hydrogen');
    expect(on.kimi.map((model: any) => model.id)).toContain('kimi-for-coding');
  });
});
