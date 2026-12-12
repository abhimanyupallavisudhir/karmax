/**
 * Which models a Codex login can run. A leaf module (no adapter imports), so
 * the Codex adapter, the model picker and profile defaults share it.
 */
import type { CodexAppServerClient } from './codex-app-server-client.js';
import type { AvailableModel } from './models.js';
import { withTimeout } from '../util/timeout.js';

/** Codex's picker when no login could be asked (offline, an old CLI, an
 * expired login): what the pinned Codex lists for a ChatGPT login. Only a
 * fallback. A turn on a login asks that login (`resolveCodexModel`), and a
 * Codex profile with no model runs on the login's own default. */
export const CODEX_FALLBACK_MODELS: readonly AvailableModel[] = [
  { id: 'gpt-6.3-astra', isDefault: true },
  { id: 'gpt-6.2-sol' },
  { id: 'gpt-6.2-astra' },
  { id: 'gpt-6.1-sol' },
  { id: 'gpt-6.1-terra' },
  { id: 'gpt-6-astra' },
  { id: 'gpt-6-sol' },
  { id: 'gpt-6-luna' },
  { id: 'gpt-5.6-sol' },
  { id: 'gpt-5.6-terra' },
  { id: 'gpt-5.6-luna' },
];

/** The model a Codex turn names only where there is no login to ask: the
 * metered Responses API and a model gateway. */
export const CODEX_FALLBACK_DEFAULT_MODEL = CODEX_FALLBACK_MODELS.find((model) => model.isDefault)!.id;

/** An OpenAI model id read as `<family>-<version>[-<tier>]`: gpt-6.2-sol is
 * family gpt, version [6, 2], tier sol; gpt-5.5 has no tier. */
function modelParts(id: string): { family: string; version: number[]; tier: string } | undefined {
  const match = /^(.+?)-(\d+(?:\.\d+)*)(?:-(.+))?$/.exec(id);
  return match ? { family: match[1]!, version: match[2]!.split('.').map(Number), tier: match[3] ?? '' } : undefined;
}

const newer = (a: number[], b: number[]) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
};

/** The current model closest to one the login no longer lists: the newest of
 * the same family and tier (gpt-5.6-luna → gpt-6-luna, gpt-6.3-sol → gpt-6.2-sol),
 * else the login's default (gpt-5.5, which had no tier → gpt-6.3-astra). */
function nearestModel(requested: string, usable: readonly AvailableModel[]): AvailableModel | undefined {
  const asked = modelParts(requested);
  const fallback = usable.find((model) => model.isDefault) ?? usable[0];
  if (!asked?.tier) return fallback;
  let best: { model: AvailableModel; version: number[] } | undefined;
  for (const model of usable) {
    const parts = modelParts(model.id);
    if (parts?.family !== asked.family || parts.tier !== asked.tier) continue;
    if (!best || newer(parts.version, best.version)) best = { model, version: parts.version };
  }
  return best?.model ?? fallback;
}

/** The model a Codex turn runs, given what its login lists (`model/list`).
 * OpenAI refuses a ChatGPT login any model the login's catalog does not list
 * ("The `gpt-5.5` model is not supported when using Codex with a ChatGPT
 * account"): one retired since it was chosen, a default tavya once wrote down,
 * one newer than the pinned Codex. Such a model gives way to the nearest one
 * the login lists (`nearestModel`), and `replaced` names it so the turn can say
 * so; no model at all is the login's default. Named explicitly rather than
 * left out, because a resumed thread would otherwise keep the model it was
 * started on. A model tavya picks is one the organization allows (`allowed`,
 * empty: any). An empty catalog (the login could not be asked) changes nothing. */
export function resolveCodexModel(requested: string | undefined, catalog: readonly AvailableModel[],
  allowed: readonly string[] = []): { model?: string; replaced?: string } {
  if (!catalog.length || (requested && catalog.some((model) => model.id === requested))) return requested ? { model: requested } : {};
  const usable = allowed.length ? catalog.filter((model) => allowed.includes(model.id)) : catalog;
  const chosen = requested ? nearestModel(requested, usable) : usable.find((model) => model.isDefault) ?? usable[0];
  if (!chosen) {
    throw new Error(`${requested ? `${requested} is not offered for this Codex login, and none` : 'None'} of the models it offers `
      + `(${catalog.map((model) => model.id).join(', ')}) is allowed by the organization. Choose an allowed model in Parameters.`);
  }
  return requested ? { model: chosen.id, replaced: requested } : { model: chosen.id };
}

/** Every model a running Codex app-server lists for its login, page by page.
 * `includeHidden` adds models the picker leaves out but the login can run. */
export async function listCodexModels(client: Pick<CodexAppServerClient, 'request'>,
  { timeoutMs = 10_000, includeHidden = false }: { timeoutMs?: number; includeHidden?: boolean } = {}): Promise<AvailableModel[]> {
  const out: AvailableModel[] = [];
  let cursor: string | null = null;
  do {
    const page: { data?: any[]; nextCursor?: string | null } = await withTimeout(client.request('model/list', {
      cursor,
      limit: 100,
      includeHidden,
    }), timeoutMs);
    for (const m of page?.data ?? []) {
      out.push({
        id: String(m.model ?? m.id),
        displayName: m.displayName,
        description: m.description,
        ...(Array.isArray(m.supportedReasoningEfforts)
          ? { effort: m.supportedReasoningEfforts.map((e: any) => String(e.reasoningEffort)) }
          : {}),
        ...(m.isDefault ? { isDefault: true } : {}),
      });
    }
    cursor = page?.nextCursor ?? null;
  } while (cursor);
  return out;
}
