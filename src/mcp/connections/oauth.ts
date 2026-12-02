import crypto from 'node:crypto';
import { auth, computeScopeUnion, discoverOAuthProtectedResourceMetadata, type OAuthClientProvider } from '@modelcontextprotocol/client';
import { publicFetch, publicUrl } from './http.js';
import type { McpConnection } from './store.js';
import type { RefreshLeases } from '../../autonomy/refresh-lease.js';

/** Credential storage for an OAuth-authorized remote MCP server: project/organization
 * Tools connections and personal app connections share the same OAuth flow. */
export interface OAuthVault {
  secret(c: OAuthTarget, taskId?: string): Promise<any>;
  setSecret(c: OAuthTarget, value: unknown): Promise<void>;
  /** Refresh under the credential's cross-process lease (`refresh-lease.ts`):
   * `run` refreshes the stored data in place; it is written back only if the
   * stored data is still `observed`, and a refresh another process completed
   * meanwhile is returned instead of refreshing again. */
  refresh?(c: OAuthTarget, taskId: string | undefined, observed: any, run: (data: any) => Promise<any>): Promise<any>;
  /** The installation's OAuth app for an authorization server that registers
   *  no clients on demand (`oauth-apps.ts`), if an operator registered one. */
  registeredClient?(authorizationServer: string): Promise<{ client_id: string; client_secret?: string } | undefined>;
}

/** A leased OAuth refresh of the JSON stored under `handle`, for an `OAuthVault`. */
export async function leasedOAuthRefresh(leases: RefreshLeases, handle: string, observed: any,
  read: () => Promise<string | undefined>, write: (current: string | undefined, next: string, held: () => Promise<boolean>) => Promise<boolean>,
  run: (data: any) => Promise<any>): Promise<any> {
  const { stored } = await leases.refresh({
    credential: handle,
    since: { value: JSON.stringify(observed) },
    read,
    refresh: async (current) => current === undefined ? {} : { next: JSON.stringify(await run(JSON.parse(current))) },
    write,
  });
  return stored === undefined ? {} : JSON.parse(stored);
}
export type OAuthTarget = Pick<McpConnection, 'id' | 'organizationId' | 'projectId' | 'label' | 'auth' | 'transport' | 'revision'>;

export const MCP_CLIENT_METADATA_PATH = '/api/mcp-client-metadata';
export function mcpClientMetadata(publicOrigin = process.env.KARMAX_PUBLIC_URL) {
  if (!publicOrigin) return undefined;
  try {
    const origin = publicUrl(publicOrigin).origin;
    return { client_id: new URL(MCP_CLIENT_METADATA_PATH, origin).href,
      client_name: 'Tavya', redirect_uris: [new URL('/mcp-callback', origin).href],
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' as const };
  } catch { return undefined; }
}

async function authorize(...args: Parameters<typeof auth>) {
  try { return await auth(...args); }
  catch (error) {
    // Without registration or client metadata documents, the server accepts only clients registered with it in advance.
    if (error instanceof Error && error.message.includes('does not support dynamic client registration'))
      throw new Error('This MCP server needs an OAuth app registered with its sign-in server. An installation operator adds one in Installation → Sign-in apps (or add the server in Settings → Connected apps → + Add custom MCP with that app’s client details).');
    throw new Error('MCP authorization failed. Retry sign-in, or check the server’s required OAuth client details and installation callback URL.');
  }
}

const locks = new Map<string, Promise<unknown>>();
const waiters = new Map<string, number>();
async function exclusive<T>(key: string, run: () => Promise<T>): Promise<T> {
  if ((!locks.has(key) && locks.size >= 24) || (waiters.get(key) ?? 0) >= 8) throw new Error('Connection service is busy. Retry shortly.');
  waiters.set(key, (waiters.get(key) ?? 0) + 1);
  const old = locks.get(key) ?? Promise.resolve();
  const next = old.catch(() => {}).then(run); locks.set(key, next);
  try { return await next; } finally { const count = (waiters.get(key) ?? 1) - 1; if (count) waiters.set(key, count); else waiters.delete(key); if (locks.get(key) === next) locks.delete(key); }
}
/**
 * What an authorization server needs beyond the standard to keep a sign-in:
 * Google issues a refresh token only when asked for offline access, and on a
 * later sign-in only with fresh consent — without them, an MCP account of
 * Google's would need signing in again every hour.
 */
const AUTHORIZATION_PARAMS: Record<string, Record<string, string>> = {
  // `include_granted_scopes`: a sign-in again for one more permission keeps the ones granted before.
  'accounts.google.com': { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' },
};
function withAuthorizationParams(url: URL): URL {
  for (const [key, value] of Object.entries(AUTHORIZATION_PARAMS[url.hostname] ?? {})) url.searchParams.set(key, value);
  return url;
}
function provider(service: OAuthVault, connection: OAuthTarget, data: any, redirect: string,
  onRedirect: (url: string) => void): OAuthClientProvider {
  // The installation's app for the server discovery found (saved before the SDK asks
  // for a client), stamped with that server so the SDK never saves it as this connection's.
  const registered = async () => {
    const server = data.discovery?.authorizationServerUrl;
    const client = server && await service.registeredClient?.(server);
    return client ? { ...client, issuer: server } : undefined;
  };
  return {
    redirectUrl: redirect,
    clientMetadataUrl: data.clientMetadataUrl,
    clientMetadata: { client_name: 'Tavya', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: data.manualClient?.token_endpoint_auth_method ?? 'none' },
    state: () => data.pending.state,
    clientInformation: async () => data.manualClient ?? (await registered()) ?? data.client,
    saveClientInformation: async (client) => { data.client = client; (await service.setSecret(connection, data)); },
    tokens: () => data.tokens,
    saveTokens: async (tokens) => { data.tokens = { ...tokens, refresh_token: tokens.refresh_token ?? data.tokens?.refresh_token }; data.expiresAt = Date.now() + (tokens.expires_in ?? 3600) * 1000; (await service.setSecret(connection, data)); },
    redirectToAuthorization: (url) => { onRedirect(withAuthorizationParams(publicUrl(url.href)).href); },
    saveCodeVerifier: async (verifier) => { data.pending.verifier = verifier; (await service.setSecret(connection, data)); },
    codeVerifier: () => data.pending?.verifier ?? '',
    discoveryState: () => data.discovery,
    saveDiscoveryState: async (state) => { data.discovery = state; (await service.setSecret(connection, data)); },
  };
}
/**
 * Starts a sign-in. `step` asks for more than the server's defaults: a sign-in
 * again for permissions the server said its sign-in lacks (`insufficient_scope`)
 * asks for those and everything granted before, never fewer (so the account
 * keeps doing what it did).
 */
export async function beginOAuth(service: OAuthVault, c: OAuthTarget, actor: string, redirect: string,
  step?: { add: string[]; granted?: string }) {
  if (c.auth !== 'oauth' || c.transport.type === 'stdio') throw new Error('This connection does not use OAuth');
  return exclusive(`${c.organizationId}:${c.id}`, async () => {
    const data = await service.secret(c);
    // Dynamic registration is tied to its redirect URI. Do not reuse it after
    // the installation's public origin changes.
    if (data.redirect && data.redirect !== redirect) { delete data.client; delete data.discovery; }
    const metadata = mcpClientMetadata();
    data.clientMetadataUrl = metadata?.redirect_uris.includes(redirect) ? metadata.client_id : undefined;
    data.tokens = undefined;
    data.pending = { state: crypto.randomBytes(32).toString('hex'), actor, expires: Date.now() + 600_000, revision: c.revision };
    data.redirect = redirect;
    // What the server publishes is what a plain sign-in asks for; a step-up adds to it and to what was granted.
    const published = step && await discoverOAuthProtectedResourceMetadata((c.transport as { url: string }).url, undefined, publicFetch)
      .then((m) => m.scopes_supported?.join(' ')).catch(() => undefined);
    data.scope = step ? computeScopeUnion(step.granted, published, step.add.join(' ')) : undefined;
    (await service.setSecret(c, data));
    let authorizationUrl = '';
    await authorize(provider(service, c, data, redirect, (url) => { authorizationUrl = url; }),
      { serverUrl: (c.transport as any).url, fetchFn: publicFetch, ...(data.scope ? { scope: data.scope } : {}) });
    if (!authorizationUrl) throw new Error('Server did not provide an authorization URL');
    return { authorizationUrl };
  });
}
/** The sign-in this browser return belongs to, or a refusal. */
function claimPending(data: any, c: OAuthTarget, actor: string, state: unknown) {
  const pending = data.pending;
  if (!pending || pending.actor !== actor || pending.revision !== c.revision || pending.expires < Date.now()
    || typeof state !== 'string' || !/^[a-f0-9]{64}$/.test(state) || !crypto.timingSafeEqual(Buffer.from(state), Buffer.from(pending.state))) throw new Error('Authorization expired or belongs to another session. Connect again.');
}
/** The person came back from the sign-in page with an error instead of a code: that sign-in is over. */
export async function abandonOAuth(service: OAuthVault, c: OAuthTarget, actor: string, state: string) {
  return exclusive(`${c.organizationId}:${c.id}`, async () => {
    const data = await service.secret(c);
    claimPending(data, c, actor, state);
    (await service.setSecret(c, { ...data, pending: undefined }));
  });
}
export async function finishOAuth(service: OAuthVault, c: OAuthTarget, actor: string, state: string, code: string) {
  return exclusive(`${c.organizationId}:${c.id}`, async () => {
    const data = await service.secret(c);
    claimPending(data, c, actor, state);
    if (typeof code !== 'string' || !code || code.length > 4096) throw new Error('Invalid authorization code');
    // Consume before exchanging. Preserve verifier only inside this invocation.
    (await service.setSecret(c, { ...data, pending: undefined }));
    const p = provider(service, c, data, data.redirect, () => { throw new Error('Authorization must be restarted'); });
    try {
      await authorize(p, { serverUrl: (c.transport as any).url, authorizationCode: code, fetchFn: publicFetch });
    } finally { delete data.pending; (await service.setSecret(c, data)); }
  });
}
export async function connectionHeaders(service: OAuthVault, c: OAuthTarget, taskId?: string): Promise<Record<string, string>> {
  if (c.auth === 'none') return {};
  if (c.auth === 'secrets') return service.secret(c, taskId);
  return exclusive(`${c.organizationId}:${c.id}`, async () => {
    let data = await service.secret(c, taskId);
    const refresh = async (current: any, store: OAuthVault) => {
      await authorize(provider(store, c, current, current.redirect, () => { throw new Error(`Reconnect “${c.label}” in ${c.projectId ? 'Project settings' : 'Settings'} → Connected apps`); }),
        { serverUrl: (c.transport as any).url, fetchFn: publicFetch });
      return current;
    };
    // A refresh another process completed while this one waited may leave the
    // data changed but still stale (it saved other state); look again, briefly.
    for (let attempt = 0; attempt < 3 && data.tokens?.access_token && data.expiresAt < Date.now() + 60_000; attempt++) {
      if (!service.refresh) { await refresh(data, service); break; }
      // The SDK saves into `current` as it goes; the lease writes it back once.
      data = await service.refresh(c, taskId, data, (current) => refresh(current, { secret: async () => current, setSecret: async () => {},
        registeredClient: service.registeredClient?.bind(service) }));
    }
    if (!data.tokens?.access_token) throw new Error(`Connect “${c.label}” in ${c.projectId ? 'Project settings' : 'Settings'} → Connected apps before running this task`);
    return { Authorization: `Bearer ${data.tokens.access_token}` };
  });
}
