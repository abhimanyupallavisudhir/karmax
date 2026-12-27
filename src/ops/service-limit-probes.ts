/**
 * One probe per operator account (wiki features/service-limits). Each takes
 * its credential and a `fetch`, reads the provider's usage API, and returns
 * readings keyed by meter id. Tests stub `fetch` with recorded responses.
 */
import type { GitConnection } from '../domain/types.js';
import type { WorkerHeap } from '../temporal/worker-process.js';
import { formatBytes, type StorageReconciliation } from '../store/object-reconciliation.js';
import { balanceExhausted } from '../agent/generation-providers.js';

export interface ProbeReading {
  used: number;
  /** A limit the provider reported (an entered limit still wins). */
  limit?: number;
  label?: string;
  unit?: 'count' | 'bytes' | 'hours';
  source?: 'api' | 'count' | 'host';
  detail?: string;
}
export interface ProbeResult { readings: Record<string, ProbeReading>; plan?: string }

/** The account isn't connected here: shown as such, never an alert. */
export class NotConnected extends Error {
  constructor() { super('not connected'); }
}

/** The limit doesn't apply to how this installation is set up (`reason`
 * says why): shown as such, never an alert. */
export class NotNeeded extends Error {
  constructor(readonly reason: string) { super(reason); }
}

/** The provider was slow, down or unreachable, even when asked again:
 * usually passes by itself. */
export class ProbeUnavailable extends Error {}
/** The provider refused the credential: someone has to replace it. `fix`,
 * when the probe knows better than "replace it", says what to save instead. */
export class ProbeRefused extends Error {
  constructor(message: string, readonly fix?: string) { super(message); }
}

const GIB = 1024 ** 3;

async function json(response: Response, provider: string): Promise<any> {
  if (response.status === 401 || response.status === 403)
    throw new ProbeRefused(`${provider} refused the credential (${response.status})`);
  if (response.status === 429 || response.status >= 500) throw new ProbeUnavailable(`${provider} answered ${response.status}`);
  if (!response.ok) throw new Error(`${provider} answered ${response.status}`);
  try { return await response.json(); } catch { throw new Error(`${provider} sent an unreadable answer`); }
}

const seconds = (ms: number) => `${Math.ceil(ms / 1000)} s`;
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

/**
 * The `fetch` a probe gets: each request has `attemptMs` to answer, and one
 * that times out, can't connect or gets a 429/5xx is asked once more after
 * `retryDelayMs` (a request is a read, so asking again is safe). A request
 * that fails both times is `ProbeUnavailable`, naming the host and what
 * happened. Aborting `deadline` (the probe's own) ends it without a retry.
 */
export function retryingFetch(fetcher: typeof fetch, options: { deadline: AbortSignal; attemptMs: number; retryDelayMs: number }): typeof fetch {
  return async (input, init) => {
    const host = new URL(typeof input === 'string' || input instanceof URL ? input : input.url).host;
    for (let attempt = 1; ; attempt++) {
      const timeout = AbortSignal.timeout(options.attemptMs);
      const signal = AbortSignal.any([options.deadline, timeout, ...(init?.signal ? [init.signal] : [])]);
      let response: Response;
      try {
        response = await fetcher(input, { ...init, signal });
      } catch (error) {
        if (options.deadline.aborted || init?.signal?.aborted) throw error;
        const cause = (error as { cause?: { code?: string } })?.cause?.code ?? (error instanceof Error ? error.message : String(error));
        const reason = timeout.aborted ? `${host} didn't answer within ${seconds(options.attemptMs)}` : `can't reach ${host} (${cause})`;
        if (attempt > 1) throw new ProbeUnavailable(`${reason}, twice`);
        await wait(options.retryDelayMs, options.deadline);
        continue;
      }
      if (attempt > 1 || (response.status !== 429 && response.status < 500)) return response;
      await response.body?.cancel().catch(() => undefined);
      await wait(options.retryDelayMs, options.deadline);
    }
  };
}

// ─── Cloudflare (GraphQL Analytics; the token needs Account Analytics: Read) ───

const CLOUDFLARE_GRAPHQL = 'https://api.cloudflare.com/client/v4/graphql';
/** R2 operation classes (developers.cloudflare.com/r2/pricing). Deletes are free. */
const R2_CLASS_A = new Set(['ListBuckets', 'PutBucket', 'ListObjects', 'PutObject', 'CopyObject', 'CompleteMultipartUpload',
  'CreateMultipartUpload', 'LifecycleStorageTierTransition', 'ListMultipartUploads', 'UploadPart', 'UploadPartCopy',
  'ListParts', 'PutBucketEncryption', 'PutBucketCors', 'PutBucketLifecycleConfiguration']);
const R2_CLASS_B = new Set(['HeadBucket', 'HeadObject', 'GetObject', 'UsageSummary', 'GetBucketEncryption',
  'GetBucketLocation', 'GetBucketCors', 'GetBucketLifecycleConfiguration']);

async function cloudflareQuery(input: { fetch: typeof fetch; token: string; accountId: string }, query: string,
  variables: Record<string, string>): Promise<any> {
  const body = await json(await input.fetch(CLOUDFLARE_GRAPHQL, {
    method: 'POST',
    headers: { authorization: `Bearer ${input.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables: { account: input.accountId, ...variables } }),
  }), 'Cloudflare');
  const error = body?.errors?.[0]?.message;
  if (error) throw new Error(`Cloudflare: ${String(error).slice(0, 160)}`);
  const account = body?.data?.viewer?.accounts?.[0];
  if (!account) throw new Error('Cloudflare returned no data for the account');
  return account;
}

const utcDay = (now: number) => `${new Date(now).toISOString().slice(0, 10)}T00:00:00Z`;
const utcMonth = (now: number) => `${new Date(now).toISOString().slice(0, 7)}-01T00:00:00Z`;

/** Requests to every Worker on the account since midnight UTC: the Free
 * plan's 100,000 a day is per account. */
export async function cloudflareWorkersUsage(input: { fetch: typeof fetch; token: string; accountId: string; now: number }): Promise<ProbeResult> {
  const account = await cloudflareQuery(input, `query ($account: string!, $start: Time!, $end: Time!) {
  viewer { accounts(filter: { accountTag: $account }) {
    workersInvocationsAdaptive(limit: 1000, filter: { datetime_geq: $start, datetime_leq: $end }) { sum { requests } dimensions { scriptName } }
  } }
}`, { start: utcDay(input.now), end: new Date(input.now).toISOString() });
  const rows: any[] = account.workersInvocationsAdaptive ?? [];
  const byScript = new Map<string, number>();
  for (const row of rows) {
    const name = String(row?.dimensions?.scriptName ?? 'other');
    byScript.set(name, (byScript.get(name) ?? 0) + Number(row?.sum?.requests ?? 0));
  }
  const used = [...byScript.values()].reduce((sum, value) => sum + value, 0);
  const detail = [...byScript].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, n]) => `${name} ${n.toLocaleString('en-US')}`).join(' · ');
  return { readings: { 'cloudflare-workers.requests': { used, ...(detail ? { detail } : {}) } } };
}

/** R2 operations this month by class, and bytes stored now (every bucket). */
export async function cloudflareR2Usage(input: { fetch: typeof fetch; token: string; accountId: string; now: number }): Promise<ProbeResult> {
  const account = await cloudflareQuery(input, `query ($account: string!, $month: Time!, $since: Time!, $end: Time!) {
  viewer { accounts(filter: { accountTag: $account }) {
    operations: r2OperationsAdaptiveGroups(limit: 1000, filter: { datetime_geq: $month, datetime_leq: $end }) { sum { requests } dimensions { actionType } }
    storage: r2StorageAdaptiveGroups(limit: 1000, filter: { datetime_geq: $since, datetime_leq: $end }) { max { payloadSize metadataSize } dimensions { bucketName } }
  } }
}`, { month: utcMonth(input.now), since: new Date(input.now - 86_400_000).toISOString(), end: new Date(input.now).toISOString() });
  let classA = 0, classB = 0;
  for (const row of account.operations ?? []) {
    const action = String(row?.dimensions?.actionType ?? '');
    const requests = Number(row?.sum?.requests ?? 0);
    if (R2_CLASS_A.has(action)) classA += requests;
    else if (R2_CLASS_B.has(action)) classB += requests;
  }
  const buckets = new Map<string, number>();
  for (const row of account.storage ?? []) {
    const name = String(row?.dimensions?.bucketName ?? '');
    const bytes = Number(row?.max?.payloadSize ?? 0) + Number(row?.max?.metadataSize ?? 0);
    buckets.set(name, Math.max(buckets.get(name) ?? 0, bytes));
  }
  return { readings: {
    'cloudflare-r2.class-a': { used: classA },
    'cloudflare-r2.class-b': { used: classB },
    'cloudflare-r2.storage': { used: [...buckets.values()].reduce((sum, value) => sum + value, 0) },
  } };
}

// ─── Composio: the project key lists connected accounts; tool calls are ours ───

export async function composioUsage(input: { fetch: typeof fetch; apiKey: string; toolCalls: number; base?: string }): Promise<ProbeResult> {
  const base = input.base ?? 'https://backend.composio.dev';
  let active = 0;
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const url = new URL('/api/v3.1/connected_accounts', base);
    url.searchParams.set('limit', '100');
    if (cursor) url.searchParams.set('cursor', cursor);
    const body = await json(await input.fetch(url, { headers: { 'x-api-key': input.apiKey } }), 'Composio');
    for (const item of body?.items ?? []) if (item?.status === 'ACTIVE' && !item?.is_disabled) active++;
    cursor = body?.next_cursor || undefined;
    if (!cursor) break;
  }
  return { readings: {
    'composio.tool-calls': { used: input.toolCalls },
    'composio.accounts': { used: active },
  } };
}

// ─── OpenRouter: the prepaid balance tavya's models and generations draw on ───

/** Credits spent of all bought (USD). The management key reads the account's. */
export async function openRouterUsage(input: { fetch: typeof fetch; apiKey: string; base?: string }): Promise<ProbeResult> {
  const base = (input.base ?? 'https://openrouter.ai/api/v1').replace(/\/$/, '');
  const body = await json(await input.fetch(`${base}/credits`, { headers: { authorization: `Bearer ${input.apiKey}` } }), 'OpenRouter');
  const bought = Number(body?.data?.total_credits), spent = Number(body?.data?.total_usage);
  if (!Number.isFinite(bought) || !Number.isFinite(spent)) throw new Error('OpenRouter sent no credit balance');
  return { readings: { 'openrouter.credits': { used: spent, limit: bought, detail: `$${Math.max(0, bought - spent).toFixed(2)} left` } } };
}

// ─── Prepaid generation providers: the balance left against recent spend ──────

/**
 * A prepaid account that reports only what is left (fal.ai, Unifically) is
 * read as what tavya spent there in the last 30 days against that plus the
 * balance: the alerts at 80% and 95% then fire when the balance lasts about a
 * week, and about a day and a half, at that rate. An empty balance is always
 * full, even when tavya spent nothing there (an account never funded).
 */
export function prepaidBalanceReading(balance: number, spent: number): ProbeReading {
  const left = Math.max(0, balance);
  const used = left > 0 ? spent : Math.max(spent, 0.01);
  return { used, limit: used + left, detail: left > 0 ? `$${left.toFixed(2)} left` : 'balance empty' };
}

/** What a provider's refusal says: fal's Platform APIs answer
 * `{error: {type, message}}`, its model APIs `{detail}`. */
function refusalMessage(text: string): string {
  try {
    const body = JSON.parse(text) as { error?: { message?: unknown } | string; detail?: unknown; message?: unknown };
    const said = typeof body.error === 'object' ? body.error?.message : body.error ?? body.detail ?? body.message;
    if (typeof said === 'string' && said.trim()) return said.trim();
  } catch { /* plain text */ }
  return text.trim();
}

/** The answer's body, or `empty` when the provider refused because the
 * account has no money left (fal.ai locks the key with a 403). `scope`, when
 * given, is what a 403 that is not about money means: the key works, but may
 * not read this (fal: a key made for generation, without billing access). */
async function balanceAnswer(response: Response, provider: string, scope?: { message: string; fix: string }): Promise<any> {
  if (!response.ok && response.status < 500 && response.status !== 429) {
    const text = await response.clone().text().catch(() => '');
    if (balanceExhausted(response.status, text)) return { empty: true };
    if (response.status === 403 && scope) {
      const said = refusalMessage(text).slice(0, 120);
      throw new ProbeRefused(`${scope.message} (403${said ? ` ${said}` : ''})`, scope.fix);
    }
  }
  return json(response, provider);
}

/** fal.ai's balance (GET /v1/account/billing?expand=credits) needs a key with
 * the permission `billing:usage:read` (presets BILLING, READONLY, FULL); the
 * key tavya generates with usually has the API preset, which lacks it, and
 * fal answers 403 `{"error":{"type":"authorization_error","message":"Access
 * denied"}}`. A wrong or revoked key is a 401. An empty balance locks the key:
 * 403 "User is locked. Reason: Exhausted balance". */
export const FAL_BILLING_SCOPE = {
  message: 'fal.ai’s key can generate but may not read the balance',
  fix: 'Save a fal.ai key that may also read billing (fal’s FULL preset, or a custom key that adds billing:usage:read) '
    + 'under Installation → Managed compute → Generation.',
};

export async function falUsage(input: { fetch: typeof fetch; apiKey: string; spent: number; base?: string }): Promise<ProbeResult> {
  const base = (input.base ?? 'https://api.fal.ai/v1').replace(/\/$/, '');
  const body = await balanceAnswer(await input.fetch(`${base}/account/billing?expand=credits`,
    { headers: { authorization: `Key ${input.apiKey}` } }), 'fal.ai', FAL_BILLING_SCOPE);
  const balance = body?.empty ? 0 : Number(body?.credits?.current_balance);
  if (!Number.isFinite(balance)) throw new Error('fal.ai sent no balance');
  return { readings: { 'fal.balance': prepaidBalanceReading(balance, input.spent) } };
}

export async function unificallyUsage(input: { fetch: typeof fetch; apiKey: string; spent: number; base?: string }): Promise<ProbeResult> {
  const base = (input.base ?? 'https://api.unifically.com').replace(/\/$/, '');
  const body = await balanceAnswer(await input.fetch(`${base}/v1/account`,
    { headers: { authorization: `Bearer ${input.apiKey}` } }), 'Unifically');
  const balance = body?.empty ? 0 : Number(body?.data?.balance_usd);
  if (!Number.isFinite(balance)) throw new Error('Unifically sent no balance');
  return { readings: { 'unifically.balance': prepaidBalanceReading(balance, input.spent) } };
}

// ─── E2B: running sandboxes on the account; hours are metered by tavya ────────

export async function e2bUsage(input: { fetch: typeof fetch; apiKey: string; hours: number; base?: string }): Promise<ProbeResult> {
  const base = input.base ?? 'https://api.e2b.app';
  let running = 0;
  let next: string | undefined;
  for (let page = 0; page < 20; page++) {
    const url = new URL('/v2/sandboxes', base);
    url.searchParams.set('state', 'running');
    url.searchParams.set('limit', '100');
    if (next) url.searchParams.set('nextToken', next);
    const response = await input.fetch(url, { headers: { 'X-API-Key': input.apiKey } });
    const body = await json(response, 'E2B');
    // E2B counts every running sandbox before paginating.
    const total = Number(response.headers.get('x-total-running') ?? Number.NaN);
    if (Number.isFinite(total)) { running = total; break; }
    running += Array.isArray(body) ? body.length : 0;
    next = response.headers.get('x-next-token') || undefined;
    if (!next) break;
  }
  return { readings: {
    'e2b.sandboxes': { used: running },
    'e2b.hours': { used: Math.round(input.hours * 10) / 10 },
  } };
}

// ─── Daytona: the organization's usage against its tier's quotas ─────────────

const DAYTONA_TIERS: Record<number, string> = { 10: 'Tier 1', 100: 'Tier 2', 250: 'Tier 3', 500: 'Tier 4' };
/** Sandbox states that no longer hold vCPUs and memory, and those that hold no disk either. */
const DAYTONA_IDLE = new Set(['stopped', 'stopping', 'archived', 'archiving', 'destroyed', 'destroying', 'error', 'build_failed']);
const DAYTONA_GONE = new Set(['archived', 'destroyed', 'destroying']);
const DAYTONA_PAGES = 50;

export async function daytonaUsage(input: { fetch: typeof fetch; apiKey: string; apiUrl?: string }): Promise<ProbeResult> {
  const base = (input.apiUrl || 'https://app.daytona.io/api').replace(/\/+$/, '');
  const headers = { authorization: `Bearer ${input.apiKey}` };
  const get = (path: string) => input.fetch(`${base}${path}`, { headers });
  const key = await json(await get('/api-keys/current'), 'Daytona');
  const organizationId = typeof key?.organizationId === 'string' ? key.organizationId : undefined;
  if (!organizationId) throw new Error('Daytona did not say which organization the key belongs to');
  const answer = await get(`/organizations/${encodeURIComponent(organizationId)}/usage`);
  // A key made for sandboxes only (write:sandboxes, delete:sandboxes: what
  // tavya needs) may not read the organization's usage. It still works, so
  // count what its sandboxes hold instead; the tier's limits stay unknown.
  if (answer.status === 403) return daytonaSandboxUsage(get);
  const usage = await json(answer, 'Daytona');
  const total = { cpu: [0, 0], memory: [0, 0], disk: [0, 0] } as Record<'cpu' | 'memory' | 'disk', [number, number]>;
  for (const region of usage?.regionUsage ?? []) {
    total.cpu[0] += Number(region?.currentCpuUsage ?? 0); total.cpu[1] += Number(region?.totalCpuQuota ?? 0);
    total.memory[0] += Number(region?.currentMemoryUsage ?? 0); total.memory[1] += Number(region?.totalMemoryQuota ?? 0);
    total.disk[0] += Number(region?.currentDiskUsage ?? 0); total.disk[1] += Number(region?.totalDiskQuota ?? 0);
  }
  if (!total.cpu[1] && !total.memory[1] && !total.disk[1]) throw new Error('Daytona reported no quotas');
  const ratio = (pair: [number, number]) => pair[1] > 0 ? pair[0] / pair[1] : 0;
  const tightest = (['cpu', 'memory', 'disk'] as const).reduce((a, b) => ratio(total[b]) > ratio(total[a]) ? b : a);
  const [used, limit] = total[tightest];
  // Daytona states memory and disk in GiB.
  const reading: ProbeReading = tightest === 'cpu' ? { used, limit, label: 'vCPUs in use', unit: 'count' }
    : { used: used * GIB, limit: limit * GIB, label: tightest === 'memory' ? 'Memory in use' : 'Disk in use', unit: 'bytes' };
  return {
    readings: { 'daytona.capacity': { ...reading,
      detail: `${total.cpu[0]} of ${total.cpu[1]} vCPUs · ${total.memory[0]} of ${total.memory[1]} GiB memory · ${total.disk[0]} of ${total.disk[1]} GiB disk` } },
    ...(DAYTONA_TIERS[total.cpu[1]] ? { plan: DAYTONA_TIERS[total.cpu[1]] } : {}),
  };
}

/** What the key's sandboxes hold, from the sandbox list a sandbox-scoped key can read. */
async function daytonaSandboxUsage(get: (path: string) => Promise<Response>): Promise<ProbeResult> {
  const total = { cpu: 0, memory: 0, disk: 0 };
  let cursor: string | undefined;
  for (let page = 0; page < DAYTONA_PAGES; page++) {
    const body = await json(await get(`/sandbox?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`), 'Daytona');
    for (const sandbox of Array.isArray(body?.items) ? body.items : []) {
      const state = String(sandbox?.state ?? '');
      if (!DAYTONA_IDLE.has(state)) { total.cpu += Number(sandbox?.cpu ?? 0); total.memory += Number(sandbox?.memory ?? 0); }
      if (!DAYTONA_GONE.has(state)) total.disk += Number(sandbox?.disk ?? 0);
    }
    cursor = typeof body?.nextCursor === 'string' && body.nextCursor ? body.nextCursor : undefined;
    if (!cursor) break;
  }
  return { plan: 'Limited key', readings: { 'daytona.capacity': { used: total.cpu, label: 'vCPUs in use', unit: 'count',
    detail: `${total.cpu} vCPUs · ${total.memory} GiB memory · ${total.disk} GiB disk` } } };
}

// ─── Managed storage: the last reconciliation of the bucket with the database ──

export function managedStorageUsage(report: StorageReconciliation, names: Map<string, string>): ProbeResult {
  const organizations = Object.entries(report.organizations);
  const top = organizations.filter(([, entry]) => entry.untracked > 0).sort(([, a], [, b]) => b.untracked - a.untracked).slice(0, 3)
    .map(([id, entry]) => `${id ? names.get(id) ?? id : 'unattributed'} ${formatBytes(entry.untracked)}`);
  const until = Math.max(0, ...organizations.map(([, entry]) => entry.pendingDeleteUntil ?? 0));
  return { readings: {
    'managed-storage.untracked': { used: report.untracked.bytes, ...(top.length ? { detail: top.join(' · ') } : {}) },
    'managed-storage.pending-delete': { used: report.pendingDelete.bytes,
      ...(until ? { detail: `all purged by ${new Date(until).toISOString().slice(0, 10)}` } : {}) },
  } };
}

// ─── AgentMail: inboxes on the account; emails are counted as they arrive ────

export async function agentMailUsage(input: { fetch: typeof fetch; apiKey: string; received: number; base?: string }): Promise<ProbeResult> {
  const base = (input.base || 'https://api.agentmail.to/v0').replace(/\/+$/, '');
  const body = await json(await input.fetch(`${base}/inboxes?limit=1`,
    { headers: { authorization: `Bearer ${input.apiKey}` } }), 'AgentMail');
  const count = Number(body?.count);
  if (!Number.isFinite(count)) throw new Error('AgentMail did not report its inboxes');
  return { readings: {
    'agentmail.inboxes': { used: count },
    'agentmail.messages': { used: input.received },
  } };
}

// ─── GitHub App: the busiest installation's hourly REST limit ────────────────

export async function githubUsage(input: { connections: GitConnection[];
  rateLimit: (connection: GitConnection) => Promise<{ limit: number; remaining: number; resetAt: number }>;
  /** What an account's REST calls were today, counted by tavya (github-http.ts). */
  callsToday?: (login: string) => Promise<{ saved: number; routes: Record<string, number> }> }): Promise<ProbeResult> {
  if (!input.connections.length) throw new NotConnected();
  const results = await Promise.allSettled(input.connections.map(async (connection) => ({ connection, ...(await input.rateLimit(connection)) })));
  const read = results.flatMap((result) => result.status === 'fulfilled' && result.value.limit > 0 ? [result.value] : []);
  if (!read.length) {
    const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    throw new Error(failure?.reason instanceof Error ? failure.reason.message : 'GitHub returned no rate limit');
  }
  const busiest = read.reduce((a, b) => (b.limit - b.remaining) / b.limit > (a.limit - a.remaining) / a.limit ? b : a);
  const unread = results.length - read.length;
  // GraphQL has a budget of its own, so it is not what spends this one.
  const calls = await input.callsToday?.(busiest.connection.accountLogin).catch(() => undefined);
  const top = Object.entries(calls?.routes ?? {}).filter(([route]) => route !== 'POST /graphql')
    .sort((a, b) => b[1] - a[1]).slice(0, 2).map(([route, n]) => `${route} ×${n.toLocaleString('en-US')}`);
  const spent = [top.length ? `today: ${top.join(', ')}` : '',
    calls?.saved ? `${calls.saved.toLocaleString('en-US')} unchanged (free)` : ''].filter(Boolean).join('; ');
  return { readings: { 'github.api': { used: busiest.limit - busiest.remaining, limit: busiest.limit,
    detail: `${busiest.connection.accountLogin}${read.length > 1 ? `, busiest of ${read.length} installations` : ''}${unread ? ` (${unread} unreadable)` : ''}${spent ? ` · ${spent}` : ''}` } } };
}

// ─── This server ─────────────────────────────────────────────────────────────

export function hostUsage(input: {
  disk?: { used: number; total: number };
  memory: { total: number; available: number };
  heap?: WorkerHeap;
  database?: { used: number; max: number };
}): ProbeResult {
  const readings: Record<string, ProbeReading> = {
    'host.memory': { used: Math.max(0, input.memory.total - input.memory.available), limit: input.memory.total },
  };
  if (input.disk) readings['host.disk'] = { used: input.disk.used, limit: input.disk.total };
  if (input.heap) readings['host.heap'] = { used: input.heap.usedBytes, limit: input.heap.limitBytes };
  // The workflow thread is its own V8 heap with its own limit (RT-35).
  if (input.heap?.workflows) readings['host.workflow-heap'] = { used: input.heap.workflows.usedBytes, limit: input.heap.workflows.limitBytes };
  if (input.database) readings['host.database'] = { used: input.database.used, limit: input.database.max };
  return { readings };
}

// ─── Sign-in apps: does the provider still accept tavya's OAuth client? ──────
//
// A sign-in app has no usage to read; what can go wrong is that the provider
// stops accepting it: its project was shut down (Google's `deleted_client`,
// tavya.io 2026-12, #1752), the client was disabled, the secret rotated, or the
// redirect address dropped. Each check asks the provider the two questions a
// real sign-in asks, without anyone signing in and without starting a sign-in
// here (so it leaves no pending sign-in behind):
//   1. the authorization request a browser would be sent to, answered by
//      where the provider redirects it (Google names its error there);
//   2. the code exchange with a code that is not one: a client and secret it
//      accepts are told the code is bad (`invalid_grant`,
//      `bad_verification_code`); a client or secret it refuses is told so.

/** A sign-in app's OAuth client, as this installation uses it. */
export interface SignInClient { clientId: string; clientSecret?: string; redirectUri?: string }

/** The code sent where a real sign-in sends the provider's code: never valid. */
const PROBE_CODE = 'tavya-sign-in-check';
const GOOGLE_AUTHORIZE = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const GITHUB_TOKEN = 'https://github.com/login/oauth/access_token';

/**
 * Google's sign-in error page carries the error in `authError`: a base64url
 * protocol buffer whose field 1 is the code (`deleted_client`), field 2 the
 * message and field 4 the HTTP status the page shows ("Error 401").
 */
export function googleAuthError(location: string): { code: string; message?: string; status?: number } | undefined {
  let url: URL;
  try { url = new URL(location, GOOGLE_AUTHORIZE); } catch { return undefined; }
  const encoded = url.searchParams.get('authError');
  if (!url.pathname.includes('/error') && !encoded) return undefined;
  if (!encoded) return { code: 'error' };
  const bytes = Buffer.from(encoded, 'base64url');
  const fields: Record<number, string | number> = {};
  for (let at = 0; at < bytes.length;) {
    let key = 0, shift = 0, byte: number;
    do { byte = bytes[at++] ?? 0; key |= (byte & 0x7f) << shift; shift += 7; } while (byte & 0x80 && at < bytes.length);
    const field = key >>> 3, type = key & 7;
    if (type === 0) {
      let value = 0; shift = 0;
      do { byte = bytes[at++] ?? 0; value += (byte & 0x7f) * 2 ** shift; shift += 7; } while (byte & 0x80 && at < bytes.length);
      fields[field] ??= value;
    } else if (type === 2) {
      let length = 0; shift = 0;
      do { byte = bytes[at++] ?? 0; length |= (byte & 0x7f) << shift; shift += 7; } while (byte & 0x80 && at < bytes.length);
      fields[field] ??= bytes.subarray(at, at + length).toString('utf8');
      at += length;
    } else break; // a wire type the page has never used: keep what was read
  }
  const code = typeof fields[1] === 'string' && /^[a-z_]{1,64}$/.test(fields[1]) ? fields[1] : 'error';
  const message = typeof fields[2] === 'string' ? fields[2].split('\n')[0]!.trim().slice(0, 160) : undefined;
  return { code, ...(message ? { message } : {}), ...(typeof fields[4] === 'number' ? { status: fields[4] } : {}) };
}

/** A token endpoint's JSON error, or what it answered instead. */
async function tokenError(response: Response, provider: string): Promise<{ error?: string; description?: string }> {
  if (response.status === 429 || response.status >= 500) throw new ProbeUnavailable(`${provider} answered ${response.status}`);
  const text = await response.text();
  if (response.status === 404) return { error: 'not_found' };
  try {
    const body = JSON.parse(text);
    return { error: typeof body?.error === 'string' ? body.error : undefined,
      description: typeof body?.error_description === 'string' ? body.error_description.slice(0, 160) : undefined };
  } catch { return { error: `HTTP ${response.status}` }; }
}

/** Sign in with Google, or a Google app agents sign in through: is the client
 *  alive, is the redirect address registered, and is the secret right? */
export async function googleSignInCheck(input: { fetch: typeof fetch; client: SignInClient; fix: string }): Promise<ProbeResult> {
  const { client } = input;
  if (client.redirectUri) {
    const url = new URL(GOOGLE_AUTHORIZE);
    url.search = new URLSearchParams({ client_id: client.clientId, redirect_uri: client.redirectUri, response_type: 'code',
      scope: 'openid', state: PROBE_CODE }).toString();
    const response = await input.fetch(url, { redirect: 'manual' });
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 429 || response.status >= 500) throw new ProbeUnavailable(`Google answered ${response.status}`);
    const location = response.headers.get('location');
    if (!location) throw new Error(`Google answered ${response.status} without sending the browser on`);
    const refused = googleAuthError(location);
    if (refused) throw new ProbeRefused(`Google refuses it: Error${refused.status ? ` ${refused.status}` : ''}: ${refused.code}${refused.message ? ` (${refused.message})` : ''}`, input.fix);
  }
  if (client.clientSecret) {
    const answer = await tokenError(await input.fetch(GOOGLE_TOKEN, { method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: PROBE_CODE, client_id: client.clientId,
        client_secret: client.clientSecret, ...(client.redirectUri ? { redirect_uri: client.redirectUri } : {}) }) }), 'Google');
    // Accepted client and secret; only the code is wrong, as it should be.
    if (answer.error !== 'invalid_grant')
      throw new ProbeRefused(`Google refuses its client ID or secret: ${answer.error ?? 'no error named'}${answer.description ? ` (${answer.description})` : ''}`, input.fix);
  }
  return { readings: {} };
}

/** Sign in with GitHub: does GitHub still accept the app's client ID and secret? */
export async function githubSignInCheck(input: { fetch: typeof fetch; client: SignInClient; fix: string }): Promise<ProbeResult> {
  if (!input.client.clientSecret) throw new NotConnected();
  const answer = await tokenError(await input.fetch(GITHUB_TOKEN, { method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ client_id: input.client.clientId, client_secret: input.client.clientSecret, code: PROBE_CODE }) }), 'GitHub');
  if (answer.error === 'bad_verification_code') return { readings: {} };
  if (answer.error === 'not_found') throw new ProbeRefused('GitHub knows no app with its client ID', input.fix);
  throw new ProbeRefused(`GitHub refuses it: ${answer.error ?? 'no error named'}${answer.description ? ` (${answer.description})` : ''}`, input.fix);
}
