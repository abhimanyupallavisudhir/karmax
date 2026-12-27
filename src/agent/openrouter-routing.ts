/**
 * Which OpenRouter providers may serve an organization's model calls (wiki
 * features/included-model § Routing). The one place that decides it: the
 * included model's turns (OpenCode, with or without a computer), `generate`
 * (text, images, speech, music, video), dictation and the attention judge.
 *
 * On tavya's key (the organization's key on tavya's OpenRouter account, paid
 * from its credit): only providers that do not train on prompts
 * (`data_collection: deny`). An organization that turns on Zero data
 * retention (Settings → Agents) also gets `zdr: true`: only providers that
 * keep no prompts or outputs, so models with none (Lyria, most video and some
 * image models) are refused, saying so.
 *
 * On the organization's own OpenRouter key its account's own settings apply:
 * tavya adds only `zdr` when the organization asked for it.
 */
import type { Store } from '../store/db.js';

/** The organization's setting (the settings table, scope `organization:<id>`). */
export const ZERO_DATA_RETENTION_SETTINGS = 'zero-data-retention';

/** Where the setting is, as a refusal names it. */
export const ZERO_DATA_RETENTION_WHERE = 'Settings → Agents → Zero data retention';

/** No 4-bit build of an open model (closed models' providers report no
 * quantization, "unknown"): quality, not privacy, so on any key. */
export const NO_FOUR_BIT = { quantizations: ['fp8', 'bf16', 'fp16', 'fp32', 'unknown'] } as const;

export interface OpenRouterProvider { data_collection?: 'deny'; zdr?: true }

/** Whether the organization keeps its model calls to providers that retain nothing (default off). */
export async function zeroDataRetention(store: Store, organizationId: string): Promise<boolean> {
  return (await store.getSettings(`organization:${organizationId}`, ZERO_DATA_RETENTION_SETTINGS))?.enabled === true;
}

export async function setZeroDataRetention(store: Store, organizationId: string, enabled: boolean): Promise<void> {
  await store.setSettings(`organization:${organizationId}`, ZERO_DATA_RETENTION_SETTINGS, { enabled });
}

/** OpenRouter's `provider` routing for one call of the organization's:
 * `funding` credit is tavya's key, own the organization's own key. */
export async function openRouterProvider(store: Store, organizationId: string, funding: 'credit' | 'own'): Promise<OpenRouterProvider> {
  const zdr = await zeroDataRetention(store, organizationId);
  return { ...(funding === 'credit' ? { data_collection: 'deny' as const } : {}), ...(zdr ? { zdr: true as const } : {}) };
}

/** OpenRouter's refusal when no provider of the model meets the routing
 * (`404 No endpoints found matching your data policy …`). */
export const isDataPolicyRefusal = (status: number, message: string) => status === 404 && /data policy/i.test(message);

/** The refusal in words: which rule no provider of `model` meets, and where it is set. */
export function dataPolicyRefusalMessage(model: string, provider: OpenRouterProvider): string {
  return provider.zdr
    ? `No provider of ${model} offers zero data retention, which this organization requires (${ZERO_DATA_RETENTION_WHERE}): choose another model, or turn the setting off`
    : `No provider of ${model} serves it without training on prompts: choose another model`;
}
