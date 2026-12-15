/**
 * Whether saves go through the resource repositories' Cloudflare edge
 * (src/edge/resource-repository-worker.ts) or straight to tavya.
 *
 * Only saves use the edge: it carries their upload bytes past tavya's server.
 * Reads never do (RepositoryEndpoints.world). When the edge stops serving
 * (Workers Free refuses every request past 100,000 a day with Cloudflare's
 * error 1027; or it is down), a save goes to tavya instead, through the relay
 * a store that does not verify checksums already uses: the same grant,
 * append-only, name-is-content and quota checks, only slower. Saves then keep
 * going straight to tavya for a while (a hold, kv {@link EDGE_HOLD_KEY}, seen
 * by the worker and the gateway alike): until 00:00 UTC when Cloudflare said
 * the daily limit was reached, else {@link SHORT_HOLD_MS}.
 */

import { EDGE_MARKER } from '../edge/markers.js';

export const EDGE_HOLD_KEY = 'resource-edge:hold';
/** service_usage_counts: saves sent straight to tavya because the edge refused them (Service limits shows it). */
export const DIRECT_SAVES_METER = 'resource-edge.direct-saves';
/** How long saves skip an edge that failed for any reason but the daily limit. */
export const SHORT_HOLD_MS = 5 * 60_000;
const CHECK_TIMEOUT_MS = 10_000;

export interface EdgeHold {
  /** What the edge answered (or why it could not be asked). */
  reason: string;
  /** Cloudflare refused it for the account's daily request limit (error 1027). */
  dailyLimit: boolean;
  since: number;
  until: number;
}

interface EdgeStore {
  kvGet(key: string): Promise<string | undefined>;
  kvSet(key: string, value: string): Promise<void>;
  countServiceUsage(meter: string, at?: number, n?: number): Promise<void>;
}

/** The next 00:00 UTC after `now`, when Workers Free's daily count starts again. */
export function nextUtcMidnight(now: number): number {
  const day = new Date(now);
  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1);
}

/** Cloudflare's own refusal of a Worker over its plan's daily requests: "error code: 1027". */
export function dailyLimitRefusal(text: string): boolean {
  return /\berror code:?\s*1027\b|\b1027\b.*daily request limit|daily request limit.*\b1027\b/i.test(text);
}

export class ResourceEdge {
  private checking?: Promise<EdgeHold | undefined>;

  constructor(private deps: { store: EdgeStore; url: () => string | undefined; fetch?: typeof fetch; now?: () => number;
    log?: (line: string) => void }) {}

  /** The edge's base URL, when one is deployed. */
  url(): string | undefined { return this.deps.url()?.replace(/\/+$/, '') || undefined; }

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  /** The hold saves are under now, if any. */
  async held(): Promise<EdgeHold | undefined> {
    try {
      const hold = JSON.parse((await this.deps.store.kvGet(EDGE_HOLD_KEY)) ?? 'null') as EdgeHold | null;
      return hold && hold.until > this.now() ? hold : undefined;
    } catch { return undefined; }
  }

  /** The edge's URL for a save: undefined when none is deployed or saves are held to tavya. */
  async forSaves(): Promise<string | undefined> {
    const url = this.url();
    return url && !(await this.held()) ? url : undefined;
  }

  /**
   * Ask the edge whether it still serves (its `/` answers the marker). When it
   * does not, saves are held to tavya and the hold is logged and returned.
   * Callers ask only once something already went wrong, so it costs the edge
   * at most one request per failure; concurrent callers share one question.
   */
  check(): Promise<EdgeHold | undefined> {
    return this.checking ??= this.ask().finally(() => { this.checking = undefined; });
  }

  private async ask(): Promise<EdgeHold | undefined> {
    const url = this.url();
    if (!url) return undefined;
    let reason: string;
    let dailyLimit = false;
    try {
      const answer = await (this.deps.fetch ?? fetch)(`${url}/`, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS), redirect: 'manual' });
      const text = (await answer.text()).slice(0, 2000);
      if (answer.ok && text.includes(EDGE_MARKER)) return undefined;
      dailyLimit = dailyLimitRefusal(text);
      reason = `${answer.status}: ${text.replace(/\s+/g, ' ').trim().slice(0, 160) || 'no answer'}`;
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
    const since = this.now();
    const hold: EdgeHold = { reason, dailyLimit, since, until: dailyLimit ? nextUtcMidnight(since) : since + SHORT_HOLD_MS };
    await this.deps.store.kvSet(EDGE_HOLD_KEY, JSON.stringify(hold));
    (this.deps.log ?? console.warn)(`resource edge: saves go straight to tavya until ${new Date(hold.until).toISOString()}`
      + ` (${dailyLimit ? 'Cloudflare Workers daily request limit, error 1027' : 'the edge did not answer'}: ${reason})`);
    return hold;
  }

  /** One save (or a laptop's append grant) sent straight to tavya because of a hold. */
  async countDirect(): Promise<void> {
    await this.deps.store.countServiceUsage(DIRECT_SAVES_METER, this.now()).catch(() => undefined);
  }
}
