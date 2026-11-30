import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { modelLoginsFor, type ModelLogins } from '../autonomy/model-logins.js';
import { scrubbedEnv } from '../autonomy/config-homes.js';
import { acpHomeArgs, ANTIGRAVITY_TOKEN_FILE } from './provider-registry.js';
import { ensureAntigravityCli } from './provider-cli.js';
import { providerFailure } from './limits.js';

/**
 * Antigravity (Google AI Pro/Ultra) logins on the host (docs/agent-providers.md
 * § Plan sign-ins behind switches).
 *
 * With file token storage (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE`) Antigravity
 * keeps its Google sign-in in `<gemini dir>/antigravity-cli/antigravity-oauth-token`:
 * `{ token: { access_token, refresh_token, expiry, … }, auth_method, id_token_email }`
 * (agy 1.5.20). The refresh token is long-lived and its scopes include
 * `cloud-platform`, so a sandbox — where the agent can read every file —
 * receives the access token alone (`antigravitySandboxCredential`), which
 * Antigravity uses until it expires and never tries to renew without a
 * refresh token. The host renews it before each remote turn, under the
 * login's refresh lease, by running Antigravity itself on a private copy:
 * marked expired, the copy makes Antigravity renew the token with its own
 * OAuth client when a session opens, and it writes the result back. tavya
 * never calls Google's token endpoint as Antigravity's client.
 */

interface AntigravityToken { token?: { access_token?: unknown; refresh_token?: unknown; expiry?: unknown } }

function readToken(home: string): AntigravityToken | undefined {
  try { return JSON.parse(fs.readFileSync(path.join(home, ANTIGRAVITY_TOKEN_FILE), 'utf8')) as AntigravityToken; }
  catch { return undefined; }
}

const expiryOf = (token: AntigravityToken | undefined) => {
  const at = typeof token?.token?.expiry === 'string' ? Date.parse(token.token.expiry) : NaN;
  return Number.isFinite(at) ? at : undefined;
};

/** A turn starts only on an access token with at least this long to live (Google's last an hour). */
export const ANTIGRAVITY_REMOTE_ACCESS_TOKEN_SAFETY_MS = 20 * 60_000;

/** Whether a login's access token lapses within `minValidityMs` and can be renewed. */
export function antigravityTokenStale(home: string, now = Date.now(), minValidityMs = ANTIGRAVITY_REMOTE_ACCESS_TOKEN_SAFETY_MS): boolean {
  const token = readToken(home);
  const expiry = expiryOf(token);
  return expiry !== undefined && typeof token?.token?.refresh_token === 'string' && !!token.token.refresh_token
    && expiry - now < minValidityMs;
}

/** The sign-in as a sandbox receives it: the access token alone. */
export function antigravitySandboxCredential(content: Buffer): Buffer {
  try {
    const parsed = JSON.parse(content.toString('utf8')) as AntigravityToken & Record<string, unknown>;
    if (!parsed?.token || typeof parsed.token !== 'object') return content;
    const { refresh_token: _refresh, ...token } = parsed.token as Record<string, unknown>;
    return Buffer.from(JSON.stringify({ ...parsed, token }));
  } catch { return content; }
}

/** Have Antigravity renew the sign-in in `home`: mark it expired, open (and
 * close) a session over ACP in a scratch directory, and read back what it
 * wrote. A refused refresh token is a person's to redo. */
export async function runAntigravityRenewal(home: string, opts: { timeoutMs?: number; command?: string } = {}): Promise<void> {
  const file = path.join(home, ANTIGRAVITY_TOKEN_FILE);
  const before = readToken(home);
  if (!before?.token) throw new Error('the Antigravity sign-in has no token to renew');
  fs.writeFileSync(file, JSON.stringify({ ...before, token: { ...before.token, expiry: new Date(0).toISOString() } }), { mode: 0o600 });
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-agy-renew-'));
  const command = opts.command ?? process.env.KARMAX_ANTIGRAVITY_CMD ?? await ensureAntigravityCli();
  const child = spawn(command, ['acp', ...acpHomeArgs('antigravity', home)], {
    cwd: scratch, env: scrubbedEnv({ provider: 'antigravity', configHome: home }), stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-2000); });
  try {
    const answer = await new Promise<{ error?: string }>((resolve) => {
      const timer = setTimeout(() => resolve({ error: 'timed out' }), opts.timeoutMs ?? 60_000);
      let buffer = '';
      let id = 0;
      const send = (method: string, params: unknown) => child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })}\n`);
      child.stdout!.on('data', (chunk) => {
        buffer += chunk;
        let index: number;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          let message: { id?: number; result?: any; error?: { message?: string } };
          try { message = JSON.parse(line); } catch { continue; }
          if (message.error && message.id) { clearTimeout(timer); resolve({ error: message.error.message ?? 'refused' }); return; }
          if (message.id === 1) send('session/new', { cwd: scratch, mcpServers: [] });
          else if (message.id === 2) send('session/close', { sessionId: message.result?.sessionId });
          else if (message.id === 3) { clearTimeout(timer); resolve({}); }
        }
      });
      child.once('exit', (code) => { clearTimeout(timer); resolve({ error: `exited ${code}` }); });
      send('initialize', { protocolVersion: 1, clientCapabilities: {} });
    });
    const after = readToken(home);
    const renewed = (expiryOf(after) ?? 0) > Date.now() && after?.token?.access_token !== undefined;
    if (!renewed) {
      // Not renewed: put back what it had (still valid, perhaps, for a while).
      if (expiryOf(after) === 0 || !after) fs.writeFileSync(file, JSON.stringify(before), { mode: 0o600 });
      const detail = answer.error ?? 'no new token';
      if (/authentication required|not logged in|invalid_grant|unauthorized/i.test(`${detail} ${stderr}`)) {
        const message = 'Google refused the saved Antigravity sign-in';
        throw providerFailure(`${message}; sign in again in Settings → Agents`, { kind: 'credential', permanence: 'hard', provider: 'antigravity',
          diagnostic: { message, operation: 'antigravity refresh' } });
      }
      throw new Error(`Antigravity could not renew its sign-in (${detail})`);
    }
  } finally {
    child.stdin?.end();
    if (child.exitCode === null) child.kill();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Renew an Antigravity login's lapsing access token before a remote turn,
 * under the login's lease. Returns whether a renewal ran. */
export async function ensureAntigravityLoginFresh(opts: { configHome: string; now?: number; minValidityMs?: number; logins?: ModelLogins;
  onRefresh?: () => void; renew?: (home: string) => Promise<void> }): Promise<boolean> {
  const logins = modelLoginsFor(opts.configHome, opts.logins);
  await logins?.sync(opts.configHome);
  const now = opts.now ?? Date.now();
  if (!antigravityTokenStale(opts.configHome, now, opts.minValidityMs)) return false;
  opts.onRefresh?.();
  const renew = opts.renew ?? ((home: string) => runAntigravityRenewal(home));
  const run = async (home: string) => {
    // Under the lease: renewed meanwhile by someone else, nothing to do.
    if (!antigravityTokenStale(home, now, opts.minValidityMs)) return false;
    await renew(home);
    return true;
  };
  if (!logins) return await run(opts.configHome);
  const { result } = await logins.refresh(opts.configHome, run, { skipIfChanged: true });
  return result ?? true;
}
