import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { modelLoginsFor, type ModelLogins } from '../autonomy/model-logins.js';
import { scrubbedEnv } from '../autonomy/config-homes.js';
import { localProviderCli } from './provider-cli.js';
import { providerFailure } from './limits.js';

/**
 * Kimi Code plan logins on the host (docs/agent-providers.md § Plan sign-ins
 * behind switches).
 *
 * `kimi login` keeps the plan's OAuth token in `credentials/<name>.json`
 * (`access_token`, single-use `refresh_token`, `expires_at` in seconds). A
 * sandbox receives the access token only (acp-harnesses.ts
 * `kimiSandboxCredential`), so the host renews it before each remote turn,
 * under the login's refresh lease, by running Kimi Code itself: `kimi login`
 * on a home that holds a token refreshes it when it is due (Kimi Code's own
 * rule: in the second half of its life, and never later than 5 minutes before
 * it ends) and asks for nothing. Kimi Code sends its own client identity with
 * that refresh; tavya sends none of its making.
 */

interface KimiToken { access_token?: unknown; refresh_token?: unknown; expires_at?: unknown; expires_in?: unknown }

function tokens(home: string): Array<{ file: string; token: KimiToken }> {
  let names: string[] = [];
  try { names = fs.readdirSync(path.join(home, 'credentials')); } catch { return []; }
  return names.filter((name) => name.endsWith('.json')).flatMap((name) => {
    try { return [{ file: name, token: JSON.parse(fs.readFileSync(path.join(home, 'credentials', name), 'utf8')) as KimiToken }]; }
    catch { return []; }
  });
}

/** Kimi Code's own refresh point for a token: max(5 min, half its lifetime) before it ends. */
function refreshThresholdMs(token: KimiToken): number {
  const lifetime = typeof token.expires_in === 'number' && token.expires_in > 0 ? token.expires_in : 0;
  return Math.max(300, lifetime * 0.5) * 1000;
}

/** A turn starts only on an access token with at least this long to live
 * (the same margin OpenCode subscriptions get). */
export const KIMI_REMOTE_ACCESS_TOKEN_SAFETY_MS = 20 * 60_000;

/** The tokens of a login that will lapse within `minValidityMs` (and that
 * Kimi Code can renew: a refresh token is there). */
export function staleKimiTokens(home: string, now = Date.now(), minValidityMs = KIMI_REMOTE_ACCESS_TOKEN_SAFETY_MS): string[] {
  return tokens(home).filter(({ token }) => typeof token.expires_at === 'number' && token.expires_at > 0
    && typeof token.refresh_token === 'string' && token.refresh_token.length > 0
    && token.expires_at * 1000 - now < minValidityMs).map(({ file }) => file);
}

/** Whether the next `kimi login` would refresh a token (it refreshes only inside its threshold). */
function refreshDue(home: string, now: number): boolean {
  return tokens(home).some(({ token }) => typeof token.expires_at === 'number' && token.expires_at > 0
    && token.expires_at * 1000 - now < refreshThresholdMs(token));
}

/** Run `kimi login` on a home that holds a token: it renews it if due and
 * re-provisions the plan's models. A login that answers with a new device
 * code has a token Kimi refused: that is a person's to redo. */
export async function runKimiRenewal(home: string, opts: { timeoutMs?: number; env?: Record<string, string> } = {}): Promise<void> {
  const env = { ...scrubbedEnv({ provider: 'kimi', configHome: home }), KIMI_CODE_NO_AUTO_UPDATE: '1', ...opts.env };
  const child = spawn(process.env.KARMAX_KIMI_CMD ?? localProviderCli('kimi'), ['login'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const append = (chunk: Buffer) => { output = `${output}${chunk}`.slice(-4000); };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  const asked = () => /enter code|device login|verification/i.test(output);
  const result = await new Promise<{ code: number | null; askedForCode: boolean }>((resolve) => {
    const timer = setTimeout(() => { child.kill(); resolve({ code: null, askedForCode: asked() }); }, opts.timeoutMs ?? 60_000);
    child.stdout?.on('data', () => { if (asked()) { clearTimeout(timer); child.kill(); resolve({ code: null, askedForCode: true }); } });
    child.once('error', () => { clearTimeout(timer); resolve({ code: -1, askedForCode: false }); });
    child.once('exit', (code) => { clearTimeout(timer); resolve({ code, askedForCode: asked() }); });
  });
  if (result.askedForCode) {
    const message = 'Kimi Code refused the saved sign-in';
    throw providerFailure(`${message}; sign in again in Settings → Agents`, { kind: 'credential', permanence: 'hard', provider: 'kimi',
      diagnostic: { message, operation: 'kimi login refresh' } });
  }
  if (result.code !== 0) throw new Error(`Kimi Code could not renew its sign-in (${result.code ?? 'timed out'}): ${output.trim().slice(-300)}`);
}

/** Renew a Kimi Code login's lapsing token before a remote turn, under the
 * login's lease (one refresh per single-use token, whichever process asks).
 * Returns whether a renewal ran. */
export async function ensureKimiLoginFresh(opts: { configHome: string; now?: number; minValidityMs?: number; logins?: ModelLogins;
  onRefresh?: () => void; renew?: (home: string) => Promise<void> }): Promise<boolean> {
  const logins = modelLoginsFor(opts.configHome, opts.logins);
  await logins?.sync(opts.configHome);
  const now = opts.now ?? Date.now();
  if (!staleKimiTokens(opts.configHome, now, opts.minValidityMs).length) return false;
  opts.onRefresh?.();
  const renew = opts.renew ?? ((home: string) => runKimiRenewal(home));
  const run = async (home: string) => {
    // Under the lease: what is still due on the newest credential.
    if (!refreshDue(home, now) && !staleKimiTokens(home, now, opts.minValidityMs).length) return false;
    await renew(home);
    return true;
  };
  if (!logins) return await run(opts.configHome);
  const { result } = await logins.refresh(opts.configHome, run, { skipIfChanged: true });
  return result ?? true;
}
