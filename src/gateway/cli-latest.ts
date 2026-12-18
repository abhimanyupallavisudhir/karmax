/**
 * The newest @tavya/cli release, for `GET /api/cli/latest` (wiki
 * features/tavya-cli § Updates): a CLI asks the server it talks to rather than
 * npm, so the server can also say which releases its relays need, and a
 * network that blocks npm still learns of updates. The server asks npm at most
 * once an hour (a failed lookup waits ten minutes), and never holds a request
 * longer than its timeout: an answer it cannot get is "unknown", not an error.
 */
import { CLI_UPDATE_COMMAND, RELAY_RECONNECTS_FROM } from '../domain/browsing-relay.js';

const NPM_LATEST = 'https://registry.npmjs.org/@tavya/cli/latest';
const FRESH_MS = 60 * 60_000;
const RETRY_MS = 10 * 60_000;
const SEMVER = /^\d+\.\d+\.\d+$/;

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

  constructor(private options: { fetch?: typeof fetch; now?: () => number; timeoutMs?: number; fixed?: string } = {}) {}

  private now() { return this.options.now?.() ?? Date.now(); }

  /** The newest release (KARMAX_CLI_LATEST pins it, e.g. on a self-host without npm). */
  async latest(): Promise<string | undefined> {
    const fixed = this.options.fixed ?? process.env.KARMAX_CLI_LATEST;
    if (fixed && SEMVER.test(fixed)) return fixed;
    const now = this.now();
    if (now - this.checkedAt < FRESH_MS || now - this.failedAt < RETRY_MS) return this.known;
    this.asking ??= (async () => {
      try {
        const response = await (this.options.fetch ?? fetch)(NPM_LATEST, { headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(this.options.timeoutMs ?? 3000) });
        const version = response.ok ? (await response.json() as { version?: unknown }).version : undefined;
        if (typeof version === 'string' && SEMVER.test(version)) { this.known = version; this.checkedAt = this.now(); }
        else this.failedAt = this.now();
      } catch { this.failedAt = this.now(); }
      finally { this.asking = undefined; }
      return this.known;
    })();
    return this.asking;
  }

  async answer(): Promise<CliLatestAnswer> {
    const latest = await this.latest();
    return { ...(latest ? { latest } : {}), relayReconnectsFrom: RELAY_RECONNECTS_FROM, update: CLI_UPDATE_COMMAND };
  }
}
