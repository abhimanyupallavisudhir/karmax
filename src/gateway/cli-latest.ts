/**
 * The newest @tavya/cli release, for `GET /api/cli/latest` (wiki
 * features/tavya-cli § Updates): a CLI asks the server it talks to rather than
 * npm, so the server can also say which releases its relays need, and a
 * network that blocks npm still learns of updates. The server asks npm at most
 * once an hour (a failed lookup waits ten minutes) and never makes a request
 * wait on it: a stale answer is given at once while npm is asked again, and
 * with none yet (a fresh process) a request waits at most WAIT_MS, well inside
 * the CLI's own budget, then hears "unknown" (not an error) while the lookup
 * goes on for the next one.
 */
import { CLI_UPDATE_COMMAND, RELAY_RECONNECTS_FROM } from '../domain/browsing-relay.js';

const NPM_LATEST = 'https://registry.npmjs.org/@tavya/cli/latest';
const FRESH_MS = 60 * 60_000;
const RETRY_MS = 10 * 60_000;
const SEMVER = /^\d+\.\d+\.\d+$/;
/** The longest a request waits for npm, when the server knows no answer yet (the CLI gives the whole lookup 1.5 s). */
const WAIT_MS = 700;

export interface CliLatestAnswer {
  /** The newest release, when known. */
  latest?: string;
  /** The first release whose `tavya relay` reconnects by itself after a restart or a dropped network. */
  relayReconnectsFrom: string;
  /** How to update an npm install (the console and the CLI print it). */
  update: string;
}

export class CliLatest {
  private known?: string;
  private checkedAt = 0;
  private failedAt = 0;
  private asking?: Promise<string | undefined>;

  constructor(private options: { fetch?: typeof fetch; now?: () => number; timeoutMs?: number; waitMs?: number; fixed?: string } = {}) {}

  private now() { return this.options.now?.() ?? Date.now(); }

  /** The newest release (KARMAX_CLI_LATEST pins it, e.g. on a self-host without npm). */
  async latest(): Promise<string | undefined> {
    const fixed = this.options.fixed ?? process.env.KARMAX_CLI_LATEST;
    if (fixed && SEMVER.test(fixed)) return fixed;
    const now = this.now();
    if (!this.asking && now - this.checkedAt >= FRESH_MS && now - this.failedAt >= RETRY_MS) this.asking = this.ask().finally(() => { this.asking = undefined; });
    // Known (even if npm is being asked again): answered now. Unknown: wait a little for the first answer.
    if (this.known !== undefined || !this.asking) return this.known;
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), this.options.waitMs ?? WAIT_MS); timer.unref?.(); });
    try { return (await Promise.race([this.asking, waited])) ?? this.known; } finally { clearTimeout(timer); }
  }

  /** The lookup in flight, if any (tests). */
  async idle(): Promise<void> { await this.asking; }

  private async ask(): Promise<string | undefined> {
    try {
      const response = await (this.options.fetch ?? fetch)(NPM_LATEST, { headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 3000) });
      const version = response.ok ? (await response.json() as { version?: unknown }).version : undefined;
      if (typeof version === 'string' && SEMVER.test(version)) { this.known = version; this.checkedAt = this.now(); }
      else this.failedAt = this.now();
    } catch { this.failedAt = this.now(); }
    return this.known;
  }

  async answer(): Promise<CliLatestAnswer> {
    const latest = await this.latest();
    return { ...(latest ? { latest } : {}), relayReconnectsFrom: RELAY_RECONNECTS_FROM, update: CLI_UPDATE_COMMAND };
  }
}
