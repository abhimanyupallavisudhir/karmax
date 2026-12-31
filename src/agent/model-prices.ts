/**
 * Models' API list prices, from OpenRouter's public model catalogue (no key):
 * OpenRouter charges what each lab lists, so its catalogue is a maintained
 * mirror of Anthropic's and OpenAI's prices, cache reads and writes included.
 * The included model's relative cost (wiki features/included-model) and what a
 * turn through a model gateway costs (wiki features/model-gateways) both read
 * it; it is fetched at most every six hours.
 */

/** USD per token. `cacheRead`/`cacheWrite` absent: the model lists none. */
export interface ModelPrice { prompt: number; completion: number; cache?: number; cacheWrite?: number }

import { familyWindowTokens } from '../domain/context-budget.js';

export const openRouterApiBase = () => (process.env.KARMAX_OPENROUTER_API_URL ?? 'https://openrouter.ai/api/v1').replace(/\/$/, '');

const PRICES_TTL_MS = 6 * 60 * 60_000;
let prices: { at: number; byId: Map<string, ModelPrice>; windows: Map<string, number> } | undefined;

/** Every model OpenRouter lists, by id, with its price. */
export async function openRouterPrices(now = Date.now()): Promise<Map<string, ModelPrice>> {
  if (prices && now - prices.at < PRICES_TTL_MS) return prices.byId;
  const response = await fetch(`${openRouterApiBase()}/models`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`OpenRouter models: ${response.status}`);
  const byId = new Map<string, ModelPrice>();
  const windows = new Map<string, number>();
  for (const model of ((await response.json()) as { data?: any[] }).data ?? []) {
    const window = Number(model?.context_length ?? model?.top_provider?.context_length);
    if (typeof model?.id === 'string' && Number.isFinite(window) && window > 0) windows.set(model.id, window);
    const p = model?.pricing ?? {};
    const prompt = Number(p.prompt), completion = Number(p.completion), cache = Number(p.input_cache_read), write = Number(p.input_cache_write);
    if (typeof model?.id === 'string' && Number.isFinite(prompt) && Number.isFinite(completion))
      byId.set(model.id, { prompt, completion,
        ...(p.input_cache_read != null && Number.isFinite(cache) ? { cache } : {}),
        ...(p.input_cache_write != null && Number.isFinite(write) ? { cacheWrite: write } : {}) });
  }
  prices = { at: now, byId, windows };
  return byId;
}

/** The catalogue's id candidates for a model as a harness names it: OpenCode's
 *  `openrouter/anthropic/claude-sonnet-5` is OpenRouter's `anthropic/claude-sonnet-5`;
 *  `github-copilot/gpt-6` may be `openai/gpt-6`. */
function windowIds(model: string): string[] {
  const id = catalogueModelId(model);
  const bare = model.replace(/\[[^\]]*\]$/, '').trim();
  const parts = bare.split('/');
  const last = parts.at(-1) ?? bare;
  return [...new Set([id, parts.length > 2 ? parts.slice(-2).join('/') : undefined, catalogueModelId(last)]
    .filter((candidate): candidate is string => !!candidate))];
}

let windowsAsked = 0;

/**
 * A model's context window in tokens: the catalogue's as last read (OpenRouter
 * lists every lab's), else its family's (src/domain/context-budget.ts), else
 * tavya's default. A context suffix (`[1m]`) is the window it asks for. Never
 * waits on the network: a turn about to start must not, so an unread or stale
 * catalogue is read in the background (at most every ten minutes) for later turns.
 */
export function modelWindowTokens(model: string | undefined, now = Date.now()): number {
  if (!model) return familyWindowTokens(model);
  if (/\[1m\]$/i.test(model)) return 1_000_000;
  if ((!prices || now - prices.at >= PRICES_TTL_MS) && now - windowsAsked >= 10 * 60_000) {
    windowsAsked = now;
    void openRouterPrices(now).catch(() => undefined);
  }
  for (const id of windowIds(model)) {
    const window = prices?.windows.get(id);
    if (window) return window;
  }
  return familyWindowTokens(model);
}

/** Tests: forget cached prices. */
export function resetModelPrices(): void { prices = undefined; windowsAsked = 0; }

/** OpenRouter's id for a model as a harness names it: Claude Code's
 * `claude-opus-5-5` (or `claude-sonnet-4-5-20250929`) is
 * `anthropic/claude-opus-5.5`; its aliases (`opus`, `sonnet`, `haiku`, `fable`,
 * `default`) are OpenRouter's `~anthropic/claude-<family>-latest`; Codex's
 * `gpt-6.1-sol` is `openai/gpt-6.1-sol`. An id that already names its lab is
 * kept. A context suffix (`[1m]`) is not part of the id. Undefined for a model
 * of neither lab. */
export function catalogueModelId(model: string | undefined): string | undefined {
  const id = (model ?? '').replace(/\[[^\]]*\]$/, '').trim();
  if (!id) return undefined;
  if (id.includes('/')) return id;
  const alias = id === 'default' ? 'opus' : id;
  if (/^(opus|sonnet|haiku|fable)$/.test(alias)) return `~anthropic/claude-${alias}-latest`;
  if (id.startsWith('claude-')) return `anthropic/${id.replace(/-\d{8}$/, '').replace(/-(\d+)-(\d+)$/, '-$1.$2')}`;
  if (/^(gpt-|o\d|codex-)/.test(id)) return `openai/${id}`;
  return undefined;
}

/** A model's list price from the catalogue as last read, without reading it:
 * undefined when it has not been read (modelListPrice reads it) or does not
 * list the model. For callers that cannot wait (scheduling/costs.ts). */
export function cachedListPrice(model: string | undefined): ModelPrice | undefined {
  const id = catalogueModelId(model);
  return id ? prices?.byId.get(id) : undefined;
}

/** A model's list price, or undefined when the catalogue does not list it
 * (or cannot be read). */
export async function modelListPrice(model: string | undefined): Promise<ModelPrice | undefined> {
  const id = catalogueModelId(model);
  if (!id) return undefined;
  return (await openRouterPrices().catch(() => undefined))?.get(id);
}
