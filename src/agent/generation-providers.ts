/**
 * Providers `generate` can use besides OpenRouter (wiki features/generate §
 * Other providers): model catalogues whose every model takes its own `input`
 * object and runs as a job — fal.ai (music, sound effects, 3D, upscaling,
 * lip-sync, background removal… ~1,500 endpoints) and Unifically (Suno among
 * others). The operator saves each provider's key (installation scope) and
 * switches it on; organizations use it on their compute credit, and agents
 * never see the key: the control plane submits, polls and downloads.
 *
 * Every provider gives a price before the request (fal: its estimate of the
 * input, else its unit price; Unifically: a dry run), so the quote → hold →
 * settle of generation.ts carries over. What a job actually cost is read back
 * after it ends (fal: billing events; Unifically: the task's cost) and booked
 * as managed `agent.cost` under the provider's id; when a provider will not
 * say, what it priced this request at beforehand (`Quote.expectedUsd`) is
 * booked, never the hold or the agent's maxCostUsd.
 *
 * Unifically is off until the operator switches it on: its Suno models show
 * every sign of driving Suno's consumer web app, which Suno's terms forbid
 * (owner's decision, 2026-11-16: available, off by default).
 */
import type { CredentialBroker } from '../autonomy/broker.js';
import { INSTALLATION_SCOPE } from '../autonomy/vault-keys.js';
import type { Store } from '../store/db.js';
import { QUOTE_CEILING_USD, type Quote } from './generation-price.js';
import { classifyLimitError } from './limits.js';

export const TASK_PROVIDERS = ['fal', 'unifically'] as const;
export type TaskProviderId = typeof TASK_PROVIDERS[number];

export interface TaskProviderInfo { id: TaskProviderId; name: string; enabledByDefault: boolean; models: string; tip: string }
export const TASK_PROVIDER_INFO: Readonly<Record<TaskProviderId, TaskProviderInfo>> = {
  fal: { id: 'fal', name: 'fal.ai', enabledByDefault: true, models: 'https://fal.ai/models',
    tip: 'Music, sound effects, 3D, upscaling, lip-sync, background removal and more: about 1,500 models, priced per request.' },
  unifically: { id: 'unifically', name: 'Unifically', enabledByDefault: false, models: 'https://docs.unifically.com/llms.txt',
    tip: 'Suno and other models. Its Suno access appears to use Suno’s consumer app, which Suno’s terms forbid: you answer for that, and commercial rights to the songs are unclear.' },
};

const CONFIG_KEY = 'generation-providers:config';
export const taskProviderKeyHandle = (id: TaskProviderId) => `generation-provider:installation:${id}:key`;

interface ProviderSettings { enabled: boolean }
type Settings = Partial<Record<TaskProviderId, ProviderSettings>>;

async function readSettings(store: Store): Promise<Settings> {
  try { return JSON.parse((await store.kvGet(CONFIG_KEY)) ?? '{}') as Settings; } catch { return {}; }
}

export interface TaskProviderView extends TaskProviderInfo { enabled: boolean; keyConfigured: boolean; costMicros: number; chargedMicros: number }

/** The operator's view: each provider, on or off, with this month's use. */
export async function taskProvidersView(store: Store, broker: CredentialBroker, month: { from: number; to: number }): Promise<TaskProviderView[]> {
  const settings = await readSettings(store);
  const rows = await store.managedComputeCosts(month.from, month.to);
  return Promise.all(TASK_PROVIDERS.map(async (id) => {
    const mine = rows.filter((row) => row.provider === id);
    return { ...TASK_PROVIDER_INFO[id], enabled: settings[id]?.enabled ?? false, keyConfigured: await broker.hasHandle(taskProviderKeyHandle(id)),
      costMicros: mine.reduce((total, row) => total + row.costMicros, 0), chargedMicros: mine.reduce((total, row) => total + row.chargedMicros, 0) };
  }));
}

/** Save a provider's key and switch (operator; PUT /api/settings/generation-providers/:id). A
 * first key switches fal on and leaves Unifically off. */
export async function saveTaskProvider(store: Store, broker: CredentialBroker, id: string, input: { apiKey?: string; enabled?: boolean }): Promise<void> {
  if (!(TASK_PROVIDERS as readonly string[]).includes(id)) throw Object.assign(new Error(`no generation provider ${id}`), { status: 404 });
  const provider = id as TaskProviderId;
  const key = input.apiKey?.trim();
  if (key) await broker.registerHandle(taskProviderKeyHandle(provider), key, INSTALLATION_SCOPE);
  const settings = await readSettings(store);
  const enabled = input.enabled ?? settings[provider]?.enabled ?? (key ? TASK_PROVIDER_INFO[provider].enabledByDefault : false);
  if (enabled && !key && !(await broker.hasHandle(taskProviderKeyHandle(provider)))) throw new Error(`${TASK_PROVIDER_INFO[provider].name} needs an API key`);
  await store.kvSet(CONFIG_KEY, JSON.stringify({ ...settings, [provider]: { enabled } }));
}

/** Remove a provider's key and switch it off. */
export async function removeTaskProvider(store: Store, broker: CredentialBroker, id: TaskProviderId): Promise<void> {
  await broker.deleteHandle(taskProviderKeyHandle(id)).catch(() => undefined);
  const settings = await readSettings(store);
  await store.kvSet(CONFIG_KEY, JSON.stringify({ ...settings, [id]: { enabled: false } }));
}

/** Whether the operator has switched the provider on. */
export async function taskProviderEnabled(store: Store, id: TaskProviderId): Promise<boolean> {
  return (await readSettings(store))[id]?.enabled ?? false;
}

/** The provider's key when it is on, else why it cannot be used. */
export async function taskProviderKey(store: Store, broker: CredentialBroker | undefined, id: TaskProviderId): Promise<string> {
  const name = TASK_PROVIDER_INFO[id].name;
  if (!(await readSettings(store))[id]?.enabled) throw new TaskProviderUnavailable(`${name} is not offered on this installation: an operator turns it on in Installation → Managed compute`);
  const key = broker && await broker.resolve(taskProviderKeyHandle(id), { caps: [`use-credential:${taskProviderKeyHandle(id)}`] }).catch(() => undefined);
  if (!key) throw new TaskProviderUnavailable(`${name} has no API key on this installation`);
  return key;
}

export class TaskProviderUnavailable extends Error {
  constructor(message: string) { super(message); this.name = 'TaskProviderUnavailable'; }
}
/** The provider refused the request as given (status 400/404) or for money (402: the operator's balance, however the provider said it). */
export class TaskProviderError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = 'TaskProviderError'; }
}

export type JobStatus = 'pending' | 'in_progress' | 'completed' | 'failed';
export interface Submitted { ref: string; status: JobStatus; urls?: { status: string; response: string } }
export interface Polled { status: JobStatus; output?: unknown; error?: string }

export interface TaskProvider {
  quote(key: string, model: string, input: Record<string, unknown>): Promise<Quote>;
  submit(key: string, model: string, input: Record<string, unknown>): Promise<Submitted>;
  poll(key: string, model: string, job: Submitted): Promise<Polled>;
  /** What the job cost, USD, when the provider says (`since`: when it was submitted). */
  cost(key: string, model: string, job: Submitted, since?: number): Promise<number | undefined>;
}

/** The provider refused because the operator's account has no money left:
 * a 402, or any refusal that says so (fal.ai answers 403 "User is locked.
 * Reason: Exhausted balance"). Not a bad credential, not the request's fault. */
export function balanceExhausted(status: number, message: string): boolean {
  if (status === 402) return true;
  const verdict = classifyLimitError(message, { providerOrigin: true });
  return verdict.limited && verdict.hard === true && verdict.kind === 'quota';
}

const base = (env: string, fallback: string) => (process.env[env] ?? fallback).replace(/\/$/, '');
async function request(url: string, init: RequestInit & { timeoutMs?: number }, provider: string): Promise<any> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 60_000) });
  const text = await response.text();
  let body: any;
  try { body = text ? JSON.parse(text) : {}; } catch { body = { message: text.slice(0, 300) }; }
  if (!response.ok || body?.success === false) {
    const status = response.ok ? Number(body?.code) || 400 : response.status;
    const detail = body?.data?.message ?? body?.error?.message ?? body?.detail ?? body?.message ?? response.statusText;
    const message = `${provider}: ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 300)}`;
    if (status < 500 && balanceExhausted(status, message)) throw new TaskProviderError(message, 402);
    if (status >= 400 && status < 500) throw new TaskProviderError(message, status === 404 ? 404 : 400);
    throw new Error(`${message} (${status})`);
  }
  return body;
}

// ── fal.ai: a queue per model; pricing and billing APIs (fal.ai/docs) ──
const falQueue = () => base('KARMAX_FAL_QUEUE_URL', 'https://queue.fal.run');
const falApi = () => base('KARMAX_FAL_API_URL', 'https://api.fal.ai/v1');
const falHeaders = (key: string) => ({ authorization: `Key ${key}`, 'content-type': 'application/json' });
const falStatus = (value: unknown): JobStatus => value === 'COMPLETED' ? 'completed' : value === 'IN_PROGRESS' ? 'in_progress' : value === 'FAILED' || value === 'ERROR' ? 'failed' : 'pending';
const number = (value: unknown) => { const n = parseFloat(String(value ?? '')); return Number.isFinite(n) && n > 0 ? n : undefined; };

/** fal's image-size presets (its text-to-image models' `image_size`). */
const FAL_IMAGE_SIZES: Record<string, [number, number]> = {
  square_hd: [1024, 1024], square: [512, 512], portrait_4_3: [768, 1024], portrait_16_9: [576, 1024],
  landscape_4_3: [1024, 768], landscape_16_9: [1024, 576],
};
/** fal's megapixel: 1024 × 1024 is one (square_hd bills one). */
const FAL_MEGAPIXEL = 1024 * 1024;
const amount = (value: unknown) => { const n = parseFloat(String(value ?? '')); return Number.isFinite(n) && n >= 0 ? n : undefined; };

/** The image size an input states (a preset, `{width, height}`, or `width`/`height`), if it states one. */
function falImageSize(input: Record<string, unknown>): [number, number] | undefined {
  const size = input.image_size;
  if (typeof size === 'string') return FAL_IMAGE_SIZES[size];
  if (size && typeof size === 'object') {
    const { width, height } = size as Record<string, unknown>;
    if (number(width) && number(height)) return [number(width)!, number(height)!];
  }
  return number(input.width) && number(input.height) ? [number(input.width)!, number(input.height)!] : undefined;
}

/** fal's price per unit × how many units this input asks for. Where the input
 * states the quantity (or the unit is per call) that is what fal will bill
 * (`expectedUsd`); where it is left out the quote takes a generous default (30
 * s of audio, fal's default 1024×768 image), good for a hold but not for a
 * bill; a unit it cannot count from the input (GPU seconds) is quoted at
 * the ceiling. */
export function falQuote(prices: Array<{ unit_price?: unknown; unit?: unknown }> | undefined, input: Record<string, unknown>): Quote {
  const price = prices?.find((entry) => amount(entry.unit_price) !== undefined);
  if (!price) return { usd: QUOTE_CEILING_USD.video, basis: 'ceiling' };
  const unit = String(price.unit ?? '').toLowerCase().replace(/s$/, '');
  const ms = number(input.music_length_ms);
  const seconds = number(input.duration) ?? number(input.duration_seconds) ?? number(input.seconds) ?? number(input.seconds_total)
    ?? (ms !== undefined ? ms / 1000 : undefined);
  const images = number(input.num_images) ?? number(input.n);
  const size = falImageSize(input);
  const counted: { quantity: number; stated: boolean } | undefined = /^(image|output_image)$/.test(unit) ? { quantity: images ?? 1, stated: true }
    // fal rounds each image up to whole megapixels (512² bills one).
    : /^(megapixel|mp)$/.test(unit) ? { quantity: Math.max(1, Math.ceil((size ?? FAL_IMAGE_SIZES.landscape_4_3!).reduce((w, h) => w * h) / FAL_MEGAPIXEL)) * (images ?? 1),
      stated: size !== undefined }
      : /^(second|video_second|audio_second)$/.test(unit) ? { quantity: seconds ?? 30, stated: seconds !== undefined }
        : /^minute$/.test(unit) ? { quantity: (seconds ?? 300) / 60, stated: seconds !== undefined }
          : /^(video|request|call|generation|unit|clip|song|model)$/.test(unit) ? { quantity: 1, stated: true }
            : undefined;
  if (!counted) return { usd: QUOTE_CEILING_USD.video, basis: 'ceiling' };
  const usd = amount(price.unit_price)! * counted.quantity;
  return { usd, basis: 'price-list', ...(counted.stated ? { expectedUsd: usd } : {}) };
}

/** fal's own estimate of one request (POST /v1/models/pricing/estimate at
 * tavya's account prices): the endpoint reads the input as it will bill it
 * (megapixels rounded up, characters, seconds…). `exact`: the input decides
 * the price, so it is both the hold and the expected bill; `approximate`: the
 * run may bill differently, so the hold is fal's stated maximum, else twice
 * the estimate. Undefined when fal cannot estimate this endpoint or input. */
export function falEstimate(body: any): Quote | undefined {
  const item = body?.items?.[0];
  if (!item || item.status !== 'complete') return undefined;
  const total = amount(item.cost_total) ?? amount(item.cost_subtotal);
  if (total === undefined) return undefined;
  const exact = (item.per_request?.confidence ?? body.confidence) === 'exact';
  const maximum = amount(item.per_request?.maximum);
  return { usd: exact ? total : Math.max(total, maximum ?? total * 2), basis: 'price-list', expectedUsd: total };
}

/** fal's unit prices change rarely: read once per endpoint every six hours. */
const FAL_PRICE_TTL_MS = 6 * 60 * 60_000;
const falPrices = new Map<string, { at: number; prices: Array<{ unit_price?: unknown; unit?: unknown }> }>();
/** Tests: forget cached fal prices. */
export function resetFalPriceCache(): void { falPrices.clear(); }
const keepBalance = (error: unknown) => { if (error instanceof TaskProviderError && error.status === 402) throw error; return undefined; };
let billingRefusalWarned = false;

export const fal: TaskProvider = {
  // fal's own estimate of this input first; else its unit price (cached) × the input's quantity; else the ceiling.
  async quote(key, model, input) {
    const estimate = await request(`${falApi()}/models/pricing/estimate?expand=account_pricing`, { method: 'POST', headers: falHeaders(key),
      body: JSON.stringify({ items: [{ endpoint_id: model, input }] }), timeoutMs: 15_000 }, 'fal.ai').catch(keepBalance);
    const estimated = falEstimate(estimate);
    if (estimated) return estimated;
    let cached = falPrices.get(model);
    if (!cached || Date.now() - cached.at > FAL_PRICE_TTL_MS) {
      const body = await request(`${falApi()}/models/pricing?endpoint_id=${encodeURIComponent(model)}`, { headers: falHeaders(key), timeoutMs: 15_000 }, 'fal.ai')
        .catch(keepBalance);
      cached = Array.isArray(body?.prices) ? { at: Date.now(), prices: body.prices } : undefined;
      if (cached) falPrices.set(model, cached);
    }
    return falQuote(cached?.prices, input);
  },
  async submit(key, model, input) {
    const body = await request(`${falQueue()}/${model}`, { method: 'POST', headers: { ...falHeaders(key), 'x-fal-store-io': '0' }, body: JSON.stringify(input) }, 'fal.ai');
    if (!body?.request_id) throw new Error('fal.ai did not return a request');
    return { ref: String(body.request_id), status: falStatus(body.status),
      urls: { status: String(body.status_url ?? `${falQueue()}/${model}/requests/${body.request_id}/status`),
        response: String(body.response_url ?? `${falQueue()}/${model}/requests/${body.request_id}`) } };
  },
  async poll(key, _model, job) {
    const state = await request(job.urls!.status, { headers: falHeaders(key) }, 'fal.ai');
    const status = falStatus(state?.status);
    if (status !== 'completed') return { status };
    try { return { status, output: await request(job.urls!.response, { headers: falHeaders(key) }, 'fal.ai') }; }
    catch (error) { return { status: 'failed', error: error instanceof Error ? error.message : String(error) }; }
  },
  // What fal billed (its billing events, by request id). The key needs fal's
  // billing:usage:read, auth:keys:read and account:users:read; without them fal
  // answers 403 and the job is booked at fal's estimate instead.
  async cost(key, _model, job, since) {
    const start = new Date((since ?? Date.now()) - 60 * 60_000).toISOString();
    const body = await request(`${falApi()}/models/billing-events?request_id=${encodeURIComponent(job.ref)}&start=${encodeURIComponent(start)}`,
      { headers: falHeaders(key), timeoutMs: 15_000 }, 'fal.ai').catch((error) => {
      if (error instanceof TaskProviderError && error.status !== 404 && !billingRefusalWarned) {
        billingRefusalWarned = true;
        console.warn(`[karmax] fal.ai billing events refused (${error.message}): jobs are booked at fal's estimate. Give tavya's fal key `
          + 'billing:usage:read, auth:keys:read and account:users:read (fal\'s BILLING permissions) to book what fal billed.');
      }
      return undefined;
    });
    const events: any[] = (body?.billing_events ?? body?.events ?? body?.items ?? (Array.isArray(body) ? body : []))
      .filter((event: any) => !event?.request_id || event.request_id === job.ref);
    if (!events.length) return undefined;
    const eventCost = (event: any) => {
      const nano = amount(event.cost_estimate_nano_usd);
      return amount(event.cost_total) ?? (nano !== undefined ? nano / 1e9 : (amount(event.quantity) ?? 0) * (amount(event.unit_price) ?? 0));
    };
    return events.reduce((sum, event) => sum + eventCost(event), 0);
  },
};

// ── Unifically: one task API for every model (docs.unifically.com) ──
const unificallyApi = () => base('KARMAX_UNIFICALLY_API_URL', 'https://api.unifically.com');
const unificallyHeaders = (key: string) => ({ authorization: `Bearer ${key}`, 'content-type': 'application/json' });
const unificallyStatus = (value: unknown): JobStatus => value === 'completed' ? 'completed' : value === 'failed' ? 'failed' : 'in_progress';

export const unifically: TaskProvider = {
  async quote(key, model, input) {
    const body = await request(`${unificallyApi()}/v1/tasks`, { method: 'POST', headers: unificallyHeaders(key),
      body: JSON.stringify({ model, input, dry_run: true }) }, 'Unifically');
    const cost = Number(body?.data?.cost);
    if (!Number.isFinite(cost)) return { usd: QUOTE_CEILING_USD.video, basis: 'ceiling' };
    // A usage-priced model's dry run is an estimate: hold twice it, expect it.
    return { usd: body?.data?.estimated ? cost * 2 : cost, basis: 'price-list', expectedUsd: cost };
  },
  async submit(key, model, input) {
    const body = await request(`${unificallyApi()}/v1/tasks`, { method: 'POST', headers: unificallyHeaders(key), body: JSON.stringify({ model, input }) }, 'Unifically');
    if (!body?.data?.task_id) throw new Error('Unifically did not return a task');
    return { ref: String(body.data.task_id), status: unificallyStatus(body.data.status) };
  },
  async poll(key, _model, job) {
    const data = (await request(`${unificallyApi()}/v1/tasks/${encodeURIComponent(job.ref)}`, { headers: unificallyHeaders(key) }, 'Unifically')
      .catch((error) => { if (error instanceof TaskProviderError && error.status === 400) return { data: { status: 'failed', error_message: error.message } }; throw error; }))?.data ?? {};
    const status = unificallyStatus(data.status);
    if (status === 'failed') return { status, error: String(data.error_message ?? 'the task failed') };
    if (status !== 'completed') return { status };
    const { input: _input, debug_response: _debug, callback_result: _callbacks, ...output } = data;
    return { status, output };
  },
  async cost(key, model, job) {
    const single = (await request(`${unificallyApi()}/v1/tasks/${encodeURIComponent(job.ref)}`, { headers: unificallyHeaders(key) }, 'Unifically').catch(() => undefined))?.data;
    if (Number.isFinite(Number(single?.cost)) && single?.cost !== null && single?.cost !== undefined) return Number(single.cost);
    const list = await request(`${unificallyApi()}/v1/tasks?model=${encodeURIComponent(model)}&page_size=100`, { headers: unificallyHeaders(key) }, 'Unifically').catch(() => undefined);
    const task = (list?.data ?? []).find((entry: any) => entry?.task_id === job.ref);
    return task && Number.isFinite(Number(task.cost)) ? Number(task.cost) : undefined;
  },
};

export const TASK_PROVIDER_IMPLS: Readonly<Record<TaskProviderId, TaskProvider>> = { fal, unifically };

const FILE_KEY = /(url|uri|file|audio|video|image|mesh|model_glb|glb|wav|mp3|mp4|png|jpg)$/i;
const FILE_EXT = /\.(png|jpe?g|webp|gif|svg|mp3|wav|flac|ogg|m4a|aac|mp4|webm|mov|glb|gltf|obj|fbx|usdz|ply|stl|zip|json|txt|srt|vtt|pdf)(\?|$)/i;

/** The https files a job's output names, in order, without repeats: values
 * under URL-like keys, or with a file extension (at most `max`). */
export function outputFiles(output: unknown, max = 8): string[] {
  const found: string[] = [];
  const walk = (value: unknown, key: string, depth: number) => {
    if (found.length >= max || depth > 6) return;
    if (typeof value === 'string') {
      if (/^https:\/\//i.test(value) && (FILE_KEY.test(key) || FILE_EXT.test(value)) && !found.includes(value)) found.push(value);
      return;
    }
    if (Array.isArray(value)) { for (const item of value) walk(item, key, depth + 1); return; }
    if (value && typeof value === 'object') for (const [name, item] of Object.entries(value)) walk(item, name, depth + 1);
  };
  walk(output, '', 0);
  return found;
}

/** Download a job's files (at most 300 MB together). */
export async function downloadOutputs(urls: string[], maxBytes = 300_000_000): Promise<Array<{ mediaType: string; base64: string; url: string }>> {
  const files: Array<{ mediaType: string; base64: string; url: string }> = [];
  let total = 0;
  for (const url of urls) {
    const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
    if (!response.ok) throw new Error(`could not download ${new URL(url).hostname}${new URL(url).pathname} (${response.status})`);
    const bytes = Buffer.from(await response.arrayBuffer());
    total += bytes.length;
    if (total > maxBytes) throw new Error(`the outputs are larger than ${maxBytes / 1e6} MB`);
    files.push({ url, mediaType: response.headers.get('content-type')?.split(';')[0] || 'application/octet-stream', base64: bytes.toString('base64') });
  }
  return files;
}
