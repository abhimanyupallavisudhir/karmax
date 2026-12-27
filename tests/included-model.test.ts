// tavya's included model (wiki features/included-model): an OpenCode model on
// OpenRouter that tavya pays for, charged to the organization's compute
// credit through a key of its own whose limit follows that credit.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { setZeroDataRetention } from '../src/agent/openrouter-routing.js';
import { INCLUDED_MODEL_DEFAULT, includedModel, includedModelName, offeredIncludedModelName, includedModelKey, includedModelRelativeCost, resetIncludedModelPrices, includedModelOutOfCredit, includedModelView, isIncludedModel,
  openRouterCreditRefusal, removeIncludedModelKey, saveIncludedModel, syncIncludedModelUsage } from '../src/agent/included-model.js';
import { openRouterTurnAuth } from '../src/agent/model-gateways.js';
import { resetModelsDevCatalog } from '../src/agent/models.js';
import { ComputeCreditExhausted, computeCredit, computeMonth, startComputeTrial } from '../src/world/managed-compute.js';
import { organizationProfileId } from '../src/agent/profiles.js';
import { defaultAgentProfile, projectReadiness } from '../src/platform/readiness.js';
import { ConfigHomeManager } from '../src/autonomy/config-homes.js';
import { organizationScope } from '../src/autonomy/vault-keys.js';

/** OpenRouter's key-management API, as far as tavya uses it. */
const keys = new Map<string, { key: string; limit: number | null; usage: number; disabled: boolean; name: string }>();
const calls: Array<{ method: string; path: string; body?: any; auth?: string }> = [];
let server: http.Server;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      calls.push({ method: req.method!, path: req.url!, body, auth: req.headers.authorization });
      const send = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
      // models.dev, the catalog the model picker names models from.
      if (req.method === 'GET' && req.url === '/models.dev/api.json') return send(200, { openrouter: { models: {
        'deepseek/deepseek-v4.1-flash-1017': { id: 'deepseek/deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash 1017', tool_call: true, reasoning: true },
        'openai/gpt-6.1-sol': { id: 'openai/gpt-6.1-sol', name: 'GPT-6.1 Sol', tool_call: true, reasoning: true } } } });
      // OpenRouter's public model list (no key), as far as prices go.
      if (req.method === 'GET' && req.url === '/models') return send(200, { data: [
        { id: 'deepseek/deepseek-v4.1-flash-1017', pricing: { prompt: '0.00000015', completion: '0.0000006', input_cache_read: '0.000000003' } },
        { id: 'xiaomi/mimo-v2.6-pro', pricing: { prompt: '0.000000435', completion: '0.00000087', input_cache_read: '0.0000000036' } },
        { id: 'openai/gpt-6.1-sol', pricing: { prompt: '0.000002', completion: '0.00001', input_cache_read: '0.0000001' } },
        { id: 'xiaomi/mimo-v2.6-flash', pricing: { prompt: '0.00000014', completion: '0.00000028', input_cache_read: '0.0000000028' } } ] });
      if (req.headers.authorization !== 'Bearer mgmt-key') return send(401, { error: { message: 'bad key' } });
      const hash = req.url!.match(/^\/keys\/([^/]+)$/)?.[1];
      if (req.method === 'POST' && req.url === '/keys') {
        const id = `hash${keys.size + 1}`;
        keys.set(id, { key: `sk-or-${id}`, limit: body.limit ?? null, usage: 0, disabled: false, name: body.name });
        return send(201, { data: { hash: id, name: body.name, limit: body.limit }, key: `sk-or-${id}` });
      }
      const key = hash ? keys.get(hash) : undefined;
      if (!key) return send(404, { error: { message: 'not found' } });
      if (req.method === 'GET') return send(200, { data: { hash, ...key, key: undefined } });
      if (req.method === 'PATCH') { Object.assign(key, body); return send(200, { data: { hash, ...key, key: undefined } }); }
      if (req.method === 'DELETE') { keys.delete(hash!); return send(200, { deleted: true }); }
      send(405, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  process.env.KARMAX_OPENROUTER_API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.KARMAX_MODELS_DEV_URL = `${process.env.KARMAX_OPENROUTER_API_URL}/models.dev/api.json`;
  resetModelsDevCatalog();
  // Prices are cached per process, and the suite runs its files in one
  // (isolate: false): read this stub's, never those an earlier file left.
  resetIncludedModelPrices();
});
afterAll(async () => { delete process.env.KARMAX_OPENROUTER_API_URL; delete process.env.KARMAX_MODELS_DEV_URL; resetModelsDevCatalog(); resetIncludedModelPrices(); await new Promise((resolve) => server.close(resolve)); });

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); keys.clear(); calls.length = 0; });

const T = Date.UTC(2026, 10, 6, 12);

async function fixture(options: { hosted?: boolean; configure?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-included-model-'));
  const store = await Store.create(':memory:', { hosted: options.hosted ?? true });
  cleanups.push(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const broker = new CredentialBroker(new Vault(dir));
  const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
  if (options.configure !== false) await saveIncludedModel(store, broker, { managementKey: 'mgmt-key' });
  /** What the key spent at OpenRouter, in USD, as if a turn had run on it. */
  const spend = (usd: number) => { for (const key of keys.values()) key.usage += usd; };
  return { store, broker, organization, spend };
}

describe('included model settings', () => {
  it('needs an OpenRouter management key, defaults to DeepSeek V4.1 Flash at max effort and is hosted only', async () => {
    const f = await fixture({ configure: false });
    expect(await includedModel(f.store, f.broker)).toBeUndefined();
    await expect(saveIncludedModel(f.store, f.broker, {})).rejects.toThrow(/management key is required/);
    await expect(saveIncludedModel(f.store, f.broker, { managementKey: 'k', model: 'not a model' })).rejects.toThrow(/OpenRouter model id/);
    await expect(saveIncludedModel(f.store, f.broker, { managementKey: 'k', effort: 'extreme' })).rejects.toThrow(/effort must be one of/);
    const settings = { model: 'deepseek/deepseek-v4.1-flash-1017', effort: 'max', enabled: true };
    expect(await saveIncludedModel(f.store, f.broker, { managementKey: 'mgmt-key' })).toEqual(settings);
    expect(INCLUDED_MODEL_DEFAULT).toBe(settings.model);
    expect(await includedModel(f.store, f.broker)).toEqual(settings);
    expect(await includedModelView(f.store, f.broker, computeMonth(T))).toMatchObject({ agentModel: 'openrouter/deepseek/deepseek-v4.1-flash-1017',
      effort: 'max', keyConfigured: true, organizations: 0 });
    expect(JSON.stringify(await includedModelView(f.store, f.broker, computeMonth(T)))).not.toContain('mgmt-key');
    expect(isIncludedModel({ provider: 'opencode', model: 'openrouter/deepseek/deepseek-v4.1-flash-1017' }, await includedModel(f.store))).toBe(true);
    expect(isIncludedModel({ provider: 'claude', model: 'openrouter/deepseek/deepseek-v4.1-flash-1017' }, await includedModel(f.store))).toBe(false);
    // Any OpenRouter model runs on the credit; other vendors need their own key.
    expect(isIncludedModel({ provider: 'opencode', model: 'openrouter/openai/gpt-6.1-sol' }, await includedModel(f.store))).toBe(true);
    expect(isIncludedModel({ provider: 'opencode', model: 'openai/gpt-6.1-sol' }, await includedModel(f.store))).toBe(false);
    // Another model starts at its own effort unless one is given; '' is the model's own.
    expect(await saveIncludedModel(f.store, f.broker, { model: 'z-ai/glm-5.3-flash' })).toEqual({ model: 'z-ai/glm-5.3-flash', enabled: true });
    expect(await saveIncludedModel(f.store, f.broker, { effort: 'high' })).toMatchObject({ model: 'z-ai/glm-5.3-flash', effort: 'high' });
    expect(await saveIncludedModel(f.store, f.broker, { model: 'z-ai/glm-5.3-flash' })).toMatchObject({ effort: 'high' });
    expect(await saveIncludedModel(f.store, f.broker, { effort: '' })).toEqual({ model: 'z-ai/glm-5.3-flash', enabled: true });
    // Switched off, nothing offers it.
    await saveIncludedModel(f.store, f.broker, { enabled: false });
    expect(await includedModel(f.store, f.broker)).toBeUndefined();

    const self = await fixture({ hosted: false });
    expect(await includedModel(self.store, self.broker)).toBeUndefined();
  });

  it('moves Task defaults on it along when the model or effort changes', async () => {
    const f = await fixture();
    // An organization that chose it for every role.
    for (const role of ['do', 'confirm', 'responder'])
      await f.store.upsertProfile({ id: organizationProfileId(f.organization.id, role), name: role, role: role as any, provider: 'opencode',
        model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', effort: 'max' });
    const doAgent = await f.store.getProfile(organizationProfileId(f.organization.id, 'do'));
    expect(doAgent).toMatchObject({ provider: 'opencode', model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', effort: 'max', role: 'do' });
    // A default the organization changed is its own.
    await f.store.upsertProfile({ ...doAgent!, provider: 'claude', model: 'claude-opus-5-5' });
    const reviewer = await f.store.getProfile(organizationProfileId(f.organization.id, 'confirm'));
    await f.store.upsertProfile({ ...reviewer!, effort: 'low' });
    await saveIncludedModel(f.store, f.broker, { effort: 'high' });
    expect(await f.store.getProfile(organizationProfileId(f.organization.id, 'responder')))
      .toMatchObject({ model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', effort: 'high' });
    expect(await f.store.getProfile(organizationProfileId(f.organization.id, 'confirm'))).toMatchObject({ effort: 'low' });
    await saveIncludedModel(f.store, f.broker, { model: 'z-ai/glm-5.3-flash' });
    expect(await f.store.getProfile(organizationProfileId(f.organization.id, 'do'))).toMatchObject({ provider: 'claude' });
    const responder = await f.store.getProfile(organizationProfileId(f.organization.id, 'responder'));
    expect(responder).toMatchObject({ provider: 'opencode', model: 'openrouter/z-ai/glm-5.3-flash' });
    expect(responder?.effort).toBeUndefined();
  });
});

describe('the organization\'s OpenRouter key', () => {
  it('is made on its first turn with a limit of what its credit has left at OpenRouter\'s prices, and follows the credit', async () => {
    const f = await fixture();
    await startComputeTrial(f.store, f.organization.id, 'owner', T); // $5 at tavya's prices: $2.50 at OpenRouter's
    const key = await includedModelKey(f.store, f.broker, f.organization.id, T + 1000);
    expect(key).toBe('sk-or-hash1');
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/keys', body: { name: `tavya ${f.organization.id}`, limit: 2.5 }, auth: 'Bearer mgmt-key' });

    // A turn spends $0.40 at OpenRouter: $0.80 of credit, booked to the task.
    f.spend(0.4);
    expect(await syncIncludedModelUsage(f.store, f.broker, f.organization.id, { taskId: 'task_1' }, T + 2000)).toBe(400_000);
    expect(await syncIncludedModelUsage(f.store, f.broker, f.organization.id, undefined, T + 3000)).toBe(0);
    const credit = await computeCredit(f.store, f.organization.id, T + 3000);
    expect(credit).toMatchObject({ usedMicros: 800_000, availableMicros: 4_200_000 });
    expect(credit.byProvider).toEqual([{ provider: 'openrouter', usedMicros: 800_000, seconds: 0 }]);
    const booked = (await f.store.usageSummary(f.organization.id, T, T + 10_000));
    expect(booked.byFundingSource.managed).toBe(400_000);

    // The next turn's limit: what it spent plus what the credit has left.
    expect(await includedModelKey(f.store, f.broker, f.organization.id, T + 4000)).toBe('sk-or-hash1');
    expect(keys.get('hash1')!.limit).toBe(2.5);
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
  });

  it('refuses a turn without credit as Out of compute, naming the agent settings, and closes the key once spent', async () => {
    const f = await fixture();
    const refused = await includedModelKey(f.store, f.broker, f.organization.id, T).catch((error) => error);
    expect(refused).toBeInstanceOf(ComputeCreditExhausted);
    expect(refused.message).toMatch(/connect your own agent login or API key in Settings → Agents/);
    expect(keys.size).toBe(0);

    await startComputeTrial(f.store, f.organization.id, 'owner', T);
    await includedModelKey(f.store, f.broker, f.organization.id, T + 1000);
    f.spend(2.5); // the whole trial
    const spent = await includedModelOutOfCredit(f.store, f.broker, f.organization.id, { taskId: 'task_1' }, T + 2000);
    expect(spent).toBeInstanceOf(ComputeCreditExhausted);
    expect(spent!.message).toMatch(/^Out of credits: your \$5\.00 free trial is used up/);
    expect(keys.get('hash1')!.limit).toBe(2.5);
    await expect(includedModelKey(f.store, f.broker, f.organization.id, T + 3000)).rejects.toBeInstanceOf(ComputeCreditExhausted);
  });

  it('#1170: a request OpenRouter refuses for credit, with some left, waits for more instead of failing', async () => {
    // Production: Claude Code on the credit asked for 128,000 output tokens with
    // $1.97 left on the key; OpenRouter refused every request (402), the turn
    // was retried three times as an ordinary failure and the sub-task cancelled.
    const f = await fixture();
    await startComputeTrial(f.store, f.organization.id, 'owner', T); // $5 of credit: $2.50 at OpenRouter's prices
    await includedModelKey(f.store, f.broker, f.organization.id, T + 1000);
    f.spend(1.5); // $3 of credit used, $2 left
    const refusal = new Error('Claude provider unknown: API Error: 402 This request requires more credits, or fewer max_tokens. '
      + 'You requested up to 128000 tokens, but can only afford 100000. To increase, visit https://openrouter.ai/settings/keys');
    // An ordinary failure with credit left is not a wait.
    expect(await includedModelOutOfCredit(f.store, f.broker, f.organization.id, { taskId: 'task_1' }, T + 2000, new Error('boom'))).toBeUndefined();
    const spent = await includedModelOutOfCredit(f.store, f.broker, f.organization.id, { taskId: 'task_1' }, T + 2000, refusal);
    expect(spent).toBeInstanceOf(ComputeCreditExhausted);
    // It needed 1.28× what was left: $2.56 of credit.
    expect(spent!.message).toMatch(/^Out of credits: the model's next request may cost up to \$2\.56 of tavya credits; \$2\.00 is left\. /);
    expect(spent!.message).toMatch(/connect your own agent login or API key in Settings → Agents/);
    // Auto top-up is asked for what it needed.
    expect(JSON.parse((await f.store.kvGet(`compute-short:${f.organization.id}`))!)).toMatchObject({ neededMicros: 2_560_000 });
    // No turn starts on the key, to be refused again, until the credit covers it.
    await expect(includedModelKey(f.store, f.broker, f.organization.id, T + 3000)).rejects.toBeInstanceOf(ComputeCreditExhausted);
    await f.store.createComputeTopUp({ id: 'topup_1', organizationId: f.organization.id, creditMicros: 10_000_000, amountCents: 1_000,
      subscriptionId: 'sub_1', requestedAt: T + 4000 });
    await f.store.updateComputeTopUp('topup_1', { state: 'paid', settledAt: T + 5000 });
    expect(await includedModelKey(f.store, f.broker, f.organization.id, T + 6000)).toBe('sk-or-hash1');
    expect(await f.store.kvGet(`included-model:short:${f.organization.id}`)).toBeUndefined();
  });

  it('#1170: Claude Code on the credit asks OpenRouter for at most 32,000 output tokens a request', () => {
    expect(openRouterTurnAuth('claude', 'anthropic/claude-sonnet-5', 'sk-or-x').env).toMatchObject({ CLAUDE_CODE_MAX_OUTPUT_TOKENS: '32000' });
    expect(openRouterCreditRefusal(new Error('Key limit exceeded'))).toEqual({});
    expect(openRouterCreditRefusal(new Error('You requested up to 128000 tokens, but can only afford 127143.'))).toEqual({ requested: 128000, affordable: 127143 });
    expect(openRouterCreditRefusal(new Error('rate limited'))).toBeUndefined();
  });

  it('counts its spend against the same credit as tavya\'s computers', async () => {
    const f = await fixture();
    await startComputeTrial(f.store, f.organization.id, 'owner', T);
    await f.store.recordUsage({ id: 'usage:e2b:1', organizationId: f.organization.id, provider: 'e2b', kind: 'world.active',
      quantity: 3600, unit: 'second', costMicros: 1_000_000, startedAt: T, endedAt: T + 1000, fundingSource: 'managed' }); // $2 of compute
    await includedModelKey(f.store, f.broker, f.organization.id, T + 2000);
    expect(keys.get('hash1')!.limit).toBe(1.5); // $3 left at tavya's prices
  });

  it('at cost (#1484): its limit is the credit left ÷ 1.1722, and each sweep lowers it as the credit falls', async () => {
    const f = await fixture();
    await f.store.startPassThroughPricing(T - 1000);
    await startComputeTrial(f.store, f.organization.id, 'owner', T); // $5 of credit: $4.2654 at OpenRouter's prices
    await includedModelKey(f.store, f.broker, f.organization.id, T + 1000);
    expect(keys.get('hash1')!.limit).toBe(4.2654);
    // $1 at OpenRouter is $1.172222 of credit; the next turn's limit is unchanged.
    f.spend(1);
    expect(await syncIncludedModelUsage(f.store, f.broker, f.organization.id, { taskId: 'task_1' }, T + 2000)).toBe(1_000_000);
    expect((await computeCredit(f.store, f.organization.id, T + 2000)).usedMicros).toBe(1_172_222);
    expect(keys.get('hash1')!.limit).toBe(4.2654);
    // A computer on the same credit spends $1 at list ($2 of credit): the next sweep lowers the key to what is left,
    // $1 + ($5 − $1.17 − $2) ÷ 1.1722 = $2.5592, with no turn starting.
    await f.store.recordUsage({ id: 'usage:aws:1', organizationId: f.organization.id, provider: 'aws', kind: 'world.active',
      quantity: 3600, unit: 'second', costMicros: 1_000_000, startedAt: T + 2000, endedAt: T + 3000, fundingSource: 'managed' });
    await syncIncludedModelUsage(f.store, f.broker, f.organization.id, undefined, T + 4000);
    expect(keys.get('hash1')!.limit).toBe(2.5592);
    // Credit going up does not raise it between turns; the next turn does.
    await f.store.createComputeTopUp({ id: 'topup_1', organizationId: f.organization.id, creditMicros: 10_000_000, amountCents: 1_000,
      subscriptionId: 'sub_1', requestedAt: T + 4000 });
    await f.store.updateComputeTopUp('topup_1', { state: 'paid', settledAt: T + 5000 });
    await syncIncludedModelUsage(f.store, f.broker, f.organization.id, undefined, T + 6000);
    expect(keys.get('hash1')!.limit).toBe(2.5592);
    await includedModelKey(f.store, f.broker, f.organization.id, T + 7000);
    expect(keys.get('hash1')!.limit).toBe(11.09); // $1 + ($15 − $1.17 − $2) ÷ 1.1722
  });

  it('is deleted at OpenRouter with its organization', async () => {
    const f = await fixture();
    await startComputeTrial(f.store, f.organization.id, 'owner', T);
    await includedModelKey(f.store, f.broker, f.organization.id, T);
    await removeIncludedModelKey(f.store, f.broker, f.organization.id);
    expect(keys.size).toBe(0);
    expect(await f.store.kvGet(`included-model:key:${f.organization.id}`)).toBeUndefined();
  });
});

describe('its name', () => {
  it('is the model catalog\'s name, as the model picker shows it; the operator\'s view and the offered name say the same', async () => {
    expect(await includedModelName({ model: 'deepseek/deepseek-v4.1-flash-1017' })).toBe('DeepSeek V4.1 Flash 1017');
    expect(await includedModelName({ model: 'openai/gpt-6.1-sol' })).toBe('GPT-6.1 Sol');
    const f = await fixture();
    expect(await offeredIncludedModelName(f.store, f.broker)).toBe('DeepSeek V4.1 Flash 1017');
    expect((await includedModelView(f.store, f.broker, computeMonth(T)))?.name).toBe('DeepSeek V4.1 Flash 1017');
    // The operator picks another model: every text names it from then on.
    await saveIncludedModel(f.store, f.broker, { model: 'openai/gpt-6.1-sol' });
    expect(await offeredIncludedModelName(f.store, f.broker)).toBe('GPT-6.1 Sol');
  });

  it('is the id without its vendor where the catalog does not list the model or cannot be read', async () => {
    expect(await includedModelName({ model: 'acme/brand-new-model' })).toBe('brand-new-model');
    const down = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    expect(await includedModelName({ model: 'deepseek/deepseek-v4.1-flash-1017' }, { fetch: down })).toBe('deepseek-v4.1-flash-1017');
    // A catalog that does not answer in time is not waited for.
    const slow = (() => new Promise(() => {})) as unknown as typeof fetch;
    const started = Date.now();
    expect(await includedModelName({ model: 'deepseek/deepseek-v4.1-flash-1017' }, { fetch: slow, timeoutMs: 50 })).toBe('deepseek-v4.1-flash-1017');
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('readiness', () => {
  it('counts the included model as able to run an agent with no login of the organization\'s own', async () => {
    const f = await fixture();
    const project = await f.store.createProject('Cloud', { worldProvider: 'e2b' }, f.organization.id);
    const readiness = await projectReadiness({ store: f.store, hosted: true, broker: f.broker }, { organizationId: f.organization.id, projectId: project.id },
      [{ provider: 'opencode', model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', effort: 'max' }, { provider: 'claude', model: 'claude-opus-5-5' }]);
    expect(readiness.agents.map((agent) => agent.ready)).toEqual([true, false]);
    expect(readiness.agents[0]).toMatchObject({ cost: 1 });
    // What `cost` is relative to, by the name the model picker gives it.
    expect(readiness.includedModel).toBe('DeepSeek V4.1 Flash 1017');
  });

  it('names no included model where none is offered (switched off, not configured, self-hosted)', async () => {
    const agents = [{ provider: 'opencode' as const, model: 'openrouter/openai/gpt-6.1-sol' }];
    for (const options of [{ configure: false }, { hosted: false }]) {
      const f = await fixture(options);
      const project = await f.store.createProject('Cloud', { worldProvider: 'e2b' }, f.organization.id);
      const readiness = await projectReadiness({ store: f.store, hosted: options.hosted ?? true, broker: f.broker }, { organizationId: f.organization.id, projectId: project.id }, agents);
      expect(readiness.includedModel).toBeUndefined();
      expect(readiness.agents[0]!.cost).toBeUndefined();
      expect(await offeredIncludedModelName(f.store, f.broker)).toBeUndefined();
    }
    const off = await fixture();
    await saveIncludedModel(off.store, off.broker, { enabled: false });
    expect(await offeredIncludedModelName(off.store, off.broker)).toBeUndefined();
    // A task without a computer then says only what it does take.
    const project = await off.store.createProject('Ask', { worldProvider: 'e2b' }, off.organization.id);
    const ask = await projectReadiness({ store: off.store, hosted: true, broker: off.broker }, { organizationId: off.organization.id, projectId: project.id },
      [{ provider: 'opencode', model: 'google/gemini-3-pro' }], { computerless: true });
    expect(ask.agents[0]!.need?.computerless).toMatch(/takes an API key\. Pick a model you have a key for/);
  });

  it('tells a task without a computer it can run on the included model, by name', async () => {
    const f = await fixture();
    const project = await f.store.createProject('Ask', { worldProvider: 'e2b' }, f.organization.id);
    const ask = await projectReadiness({ store: f.store, hosted: true, broker: f.broker }, { organizationId: f.organization.id, projectId: project.id },
      [{ provider: 'opencode', model: 'google/gemini-3-pro' }], { computerless: true });
    expect(ask.agents[0]!.need?.computerless).toMatch(/takes an API key or DeepSeek V4\.1 Flash 1017\./);
  });

  it('says how many times the included model\'s cost a task on another OpenRouter model costs: measured where it was, else from prices', async () => {
    resetIncludedModelPrices();
    const f = await fixture();
    const project = await f.store.createProject('Cloud', { worldProvider: 'e2b' }, f.organization.id);
    const ask = () => projectReadiness({ store: f.store, hosted: true, broker: f.broker }, { organizationId: f.organization.id, projectId: project.id },
      [{ provider: 'opencode', model: 'openrouter/openai/gpt-6.1-sol', effort: 'medium' }, { provider: 'opencode', model: 'openrouter/openai/gpt-6.1-sol' },
        { provider: 'opencode', model: 'openrouter/xiaomi/mimo-v2.6-flash' }]);
    // Measured: GPT-6.1 Sol (medium) spends fewer tokens than its price says.
    // Unmeasured (Sol at its own effort, MiMo Flash): from prices and the evaluation's token mix.
    expect((await ask()).agents.map((agent) => [agent.ready, agent.cost])).toEqual([[true, 5.1], [true, 16.7], [true, 0.7]]);
    const settings = { model: INCLUDED_MODEL_DEFAULT, effort: 'max', enabled: true };
    expect(await includedModelRelativeCost(settings, 'openrouter/deepseek/deepseek-v4.1-flash-1017', 'max')).toBe(1);
    expect(await includedModelRelativeCost(settings, 'openrouter/openai/gpt-6.1-terra', 'medium')).toBeCloseTo(2.78, 2);
    expect(await includedModelRelativeCost(settings, 'openrouter/unknown/model')).toBeUndefined();
  });
});

describe('the default agent', () => {
  const included = { provider: 'opencode' as const, model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', effort: 'max' as const };
  async function scope(options: { hosted?: boolean; configure?: boolean } = {}) {
    const f = await fixture(options);
    const homes = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-included-homes-'));
    cleanups.push(() => fs.rmSync(homes, { recursive: true, force: true }));
    const project = await f.store.createProject('Cloud', { worldProvider: 'e2b' }, f.organization.id);
    const deps = { store: f.store, hosted: options.hosted ?? true, broker: f.broker, configHomes: new ConfigHomeManager(homes) };
    const ask = (role = 'do') => defaultAgentProfile(deps, role, { organizationId: f.organization.id, projectId: project.id }, 'claude');
    return { ...f, project, ask };
  }

  it('is the included model while nothing of the organization\'s own runs its Task default, and that default once something does', async () => {
    const f = await scope();
    // A new organization: the installation's default (Claude) and no login.
    expect(await f.ask()).toMatchObject({ included: true, profile: { ...included, role: 'do', mcpConnections: ['browser:chrome-devtools'] } });
    expect((await f.ask('merge')).profile).toMatchObject(included);
    // Its own Task default on Codex, with an OpenAI key of its own: that is what runs.
    await f.store.upsertProfile({ id: organizationProfileId(f.organization.id, 'do'), name: 'Do', role: 'do', provider: 'codex', model: 'gpt-6.1-sol', mcpConnections: [] });
    expect(await f.ask()).toMatchObject({ included: true, profile: { ...included, mcpConnections: [] } });
    await f.broker.registerHandle(`openai:${f.organization.id}:main`, 'sk-test', organizationScope(f.organization.id));
    const own = await f.ask();
    expect(own.included).toBeUndefined();
    expect(own.profile).toMatchObject({ provider: 'codex', model: 'gpt-6.1-sol' });
  });

  it('keeps a default that already runs on the credit, and changes nothing where there is no included model', async () => {
    const f = await scope();
    await f.store.upsertProfile({ id: organizationProfileId(f.organization.id, 'do'), name: 'Do', role: 'do', provider: 'opencode', model: 'openrouter/openai/gpt-6.1-sol' });
    expect(await f.ask()).toEqual({ profile: expect.objectContaining({ model: 'openrouter/openai/gpt-6.1-sol' }) });
    // Switched off, or never configured, or self-hosted: the Task default as it is.
    await saveIncludedModel(f.store, f.broker, { enabled: false });
    expect((await f.ask('merge')).included).toBeUndefined();
    expect((await (await scope({ configure: false })).ask()).included).toBeUndefined();
    expect((await (await scope({ hosted: false })).ask()).included).toBeUndefined();
  });

  it('says in readiness which agent is the included model itself', async () => {
    const f = await scope();
    const readiness = await projectReadiness({ store: f.store, hosted: true, broker: f.broker }, { organizationId: f.organization.id, projectId: f.project.id },
      [included, { provider: 'opencode', model: 'openrouter/openai/gpt-6.1-sol' }]);
    expect(readiness.agents.map((agent) => agent.included)).toEqual([true, undefined]);
    expect(readiness.agentLogin).toBe(false);
  });
});

describe('admission', () => {
  it('admits a managed turn on the included model without an owner\'s spend cap', async () => {
    const f = await fixture();
    const project = await f.store.createProject('Cloud', { worldProvider: 'e2b' }, f.organization.id);
    const task = await f.store.createTask({ projectId: project.id, title: 'Run', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'Run' } as any });
    const base = { organizationId: f.organization.id, projectId: project.id, taskId: task.id, provider: 'openrouter',
      model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', fundingSource: 'managed' as const };
    expect(await f.store.admitAgentUsage({ ...base, id: 'adm_1' })).toEqual({ reused: false });
  });
});

describe('a turn on the included model', () => {
  async function turnFixture(adapter: (input: any) => Promise<any>) {
    const f = await fixture();
    await startComputeTrial(f.store, f.organization.id, 'owner', Date.now() - 60_000);
    const project = await f.store.createProject('Cloud', {}, f.organization.id);
    const task = await f.store.createTask({ projectId: project.id, title: 'Work', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'work' } as any });
    const { WorldRegistry } = await import('../src/world/registry.js');
    const { ProfileResolver } = await import('../src/agent/profiles.js');
    const { makeCoreActivities } = await import('../src/activities/core.js');
    const worlds = new WorldRegistry();
    const world = await worlds.create('memory', { taskId: task.id, base: 'main' });
    cleanups.push(() => world.destroy());
    const adapters = new Map([['opencode', { provider: 'opencode', runTurn: adapter }]]) as any;
    const core = makeCoreActivities({ store: f.store, worlds, adapters, broker: f.broker, profiles: new ProfileResolver(f.store, 'claude') } as any);
    const agents = { do: { provider: 'opencode', model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', effort: 'max' } };
    const input = { taskId: task.id, projectId: project.id, title: task.title, prompt: 'work', project: {}, workflow: 'just-do', agents };
    const run = () => core.runAgentTurn({ taskId: task.id, role: 'do', agentTurnId: `${task.id}#0`, agentSlotGranted: true,
      agentAdmissionManaged: true, worldHandle: world.handle, messages: [{ id: 'm0', role: 'user', text: 'work', ts: 0 }], task: input } as any);
    return { ...f, core, task, project, input, run };
  }

  it('needs no credential of the organization\'s own, runs on its OpenRouter key and charges the credit', async () => {
    let seen: any;
    const f = await turnFixture(async (input) => {
      seen = input.resolvedAuth;
      for (const key of keys.values()) key.usage += 0.25; // the turn's tokens at OpenRouter
      return { termination: { kind: 'success', status: 'end_turn' }, output: 'done',
        usage: { inputTokens: 10_000, outputTokens: 500, totalTokens: 10_500 } };
    });
    expect(await f.core.resolveCredentialOrder({ taskId: f.task.id, projectId: f.project.id, provider: 'opencode', role: 'do', task: f.input as any }))
      .toEqual([]);
    await f.run();
    // No provider that trains on prompts, and no 4-bit builds; zero data
    // retention only where the organization asked for it.
    expect(seen).toEqual({ apiKey: 'sk-or-hash1', modelOptions: { provider: { data_collection: 'deny',
      quantizations: ['fp8', 'bf16', 'fp16', 'fp32', 'unknown'] } } });
    const credit = await computeCredit(f.store, f.organization.id);
    expect(credit.usedMicros).toBe(500_000);
    const costs = await f.store.db.prepare("SELECT taskId, costMicros, fundingSource, metadata FROM usage_events WHERE kind='agent.cost'").all() as any[];
    expect(costs).toHaveLength(1);
    expect(costs[0]).toMatchObject({ taskId: f.task.id, costMicros: 250_000, fundingSource: 'managed' });
    expect(JSON.parse(costs[0].metadata)).toMatchObject({ costBasis: 'included-model-key-usage' });
  });

  it('asks for zero data retention on every turn once the organization requires it', async () => {
    let seen: any;
    const f = await turnFixture(async (input) => { seen = input.resolvedAuth; return { termination: { kind: 'success', status: 'end_turn' }, output: 'done' }; });
    await setZeroDataRetention(f.store, f.organization.id, true);
    await f.run();
    expect(seen.modelOptions).toEqual({ provider: { data_collection: 'deny', zdr: true, quantizations: ['fp8', 'bf16', 'fp16', 'fp32', 'unknown'] } });
  });

  it('waits for more credit, Out of compute, when the credit ran out during the turn', async () => {
    const f = await turnFixture(async () => {
      for (const key of keys.values()) key.usage += 2.5; // all of the trial
      throw new Error('OpenRouter: 402 Key limit exceeded');
    });
    await expect(f.run()).rejects.toMatchObject({ type: 'world-capacity', message: expect.stringMatching(/^Out of credits: your \$5\.00 free trial is used up/) });
    // And the next turn does not start.
    await expect(f.run()).rejects.toMatchObject({ type: 'world-capacity' });
  });
});
