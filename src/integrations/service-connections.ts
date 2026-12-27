import * as __asyncCollections from '../util/async-collections.js';
import { currentTiming, timed, toolFailed } from '../timing/index.js';
import crypto from 'node:crypto';
import Composio from '@composio/client';
import type { Store } from '../store/db.js';
import { cellAt } from '../domain/autonomy.js';
import type { CredentialBroker } from '../autonomy/broker.js';
import { INSTALLATION_SCOPE, organizationScope } from '../autonomy/vault-keys.js';
import { newId } from '../util/id.js';
import { CONNECTION_PREFIX as PREFIX, OPEN_CONNECTION as OPEN, CONNECTION_CARD as CARD, signInError, accountSharing } from './connection-requests.js';
export { accountSharing, LEGACY_ACCOUNT_SHARING } from './connection-requests.js';
import { delegatingAncestors } from '../platform/delegation.js';
import type { Via } from '../platform/sub-task-asks.js';
import { abandonOAuth, beginOAuth, finishOAuth, connectionHeaders, leasedOAuthRefresh, type OAuthVault, type OAuthTarget } from '../mcp/connections/oauth.js';
import { RefreshLeases } from '../autonomy/refresh-lease.js';
import { authChallenge, authorizesWithGitHub, openRemoteMcp, remoteMcpAuth, type RemoteMcpTransport } from '../mcp/connections/remote.js';
import { ProtocolError, InsufficientScopeError, computeScopeUnion } from '@modelcontextprotocol/client';
import { scopeLabels, scopeList } from '../domain/oauth-scopes.js';
import { ElicitingCalls, waitingResult } from '../mcp/connections/elicit-call.js';
import type { AskInput, McpElicitations } from '../platform/mcp-elicitations.js';
import type { AppAutonomy } from '../platform/autonomy/apps.js';
import { PROJECT_OWNER_CAPABILITY } from '../platform/owner-authority.js';
import { registryServer } from '../mcp/connections/registry.js';
import { validateTransport } from '../mcp/connections/store.js';
import { publicResourceFetch } from '../mcp/connections/http.js';
import { OAuthApps } from '../mcp/connections/oauth-apps.js';
import { DEFAULT_SHARING, inResolutionOrder, normalizeSharing, sharingAllows, sharingAlwaysFor, sharingShows,
  type PersonalSharing, type ResolutionTier } from '../domain/personal-items.js';
import { personalAvatar } from '../platform/personal-owner.js';

const MCP_CREDENTIALS = 'service-connection-mcp:';
/** The most of an app's resource an agent opens at once (decoded bytes). */
export const RESOURCE_MAX_BYTES = 8_000_000;
const KEY = 'service-connections:composio:api-key';
/** Composio Instant (wiki features/service-connections § Paid tools): the
 * installation's switch, and what one call holds on the organization's credit
 * until Composio says what it charged (its prices are descriptions, not limits). */
const INSTANT_KEY = 'service-connections:instant';
export const INSTANT_CALL_HOLD_MICROS = 500_000;
const TTL = 30 * 60_000;

/** A sign-in that no longer waits: withdrawn by its task (withdraw_ask), or ended. */
const notPending = (c: Pick<ServiceConnection, 'status'>) => new ConnectionError(c.status === 'withdrawn'
  ? 'The task no longer needs this: it withdrew the request.' : 'This sign-in is no longer pending. Connect again.', 409);
export interface ServiceConnection {
  id: string;
  organizationId: string;
  /** The person whose account it is; absent on a project's account and on a
   *  task's request nobody has answered yet. */
  ownerId?: string;
  /** The project whose account it is: usable by that project's tasks only,
   *  connected and disconnected by its maintainers (people or agents), never
   *  shared with another project, deleted with the project. Its provider
   *  identity is the project's, not the person's who signed in. */
  ownerProjectId?: string;
  /** The person whose GitHub sign-in a project's GitHub-authorized MCP account uses. */
  signedInBy?: string;
  toolkit: string;
  label: string;
  projectIds: string[];
  taskId?: string;
  role?: string;
  why?: string;
  /** `withdrawn`: the task that asked took the request back (withdraw_ask) before anyone connected it. */
  status: 'requested' | 'connecting' | 'active' | 'expired' | 'denied' | 'disconnected' | 'withdrawn';
  createdAt: number;
  updatedAt: number;
  accountId?: string;
  sessionId?: string;
  /** Set on a task grant: the owner's existing connection it uses. A grant
   * holds no provider account; revoking it never touches the account. */
  grantedConnectionId?: string;
  /** A sign-in again of this existing account (its id), asked by a task
   * (`requestReconnect`) or started by its owner: it signs in here, apart, and
   * once it completes the account takes its credentials (`adopt`), keeping its
   * id, grants and sharing; until then the account works as before. A task's
   * then becomes its grant of the account; its owner's own is forgotten. */
  reconnects?: string;
  /** A sign-in again for permissions the app's server said the account lacks
   * (`insufficient_scope`): the sign-in asks for these on top of those granted. */
  scopes?: string[];
  /** Provider accounts a newer sign-in replaced that the provider could not
   * sign out yet: `reconcile` retries. */
  retiring?: string[];
  /** A native MCP server account (instead of a Composio toolkit). Its OAuth
   * credentials stay in the vault; the gateway calls the server for the task. */
  mcp?: McpServer;
  /** Paid through Composio Instant: no account; each call is charged to the
   * organization's credit at what Composio reports (instant_charge). */
  instant?: boolean;
  /** Changes on every sign-in, so a stale OAuth exchange cannot overwrite it. */
  revision?: string;
  notifiedAt?: number;
  /** An open request a person ignored: it no longer notifies anyone, but stays open. */
  dismissed?: { by: string; at: number };
  /** Taken back by the task that asked (status `withdrawn`). */
  withdrawn?: { by: string; at: number; reason: string };
  /** The last sign-in that ended without an account: it timed out, or the
   *  person came back from the provider with an error (in plain words). The
   *  card stays, to try again; cleared once the connection is active. */
  attempt?: { endedAt: number; error?: string };
  /** Composio cannot connect this card's app at all (it has no such app, or
   *  no sign-in for it), in plain words. The card stays, saying so instead of
   *  offering Connect; asking for the app again clears it. */
  unavailable?: string;
  /** When it last became active through a sign-in: a task's earlier asks for
   *  the app it answers close (`settleCards`). */
  connectedAt?: number;
  /** The task's earlier cards for this app it replaced (one card per task and app). */
  supersedes?: string[];
  /** Whom a task's request asks, when its parent named them (sub-task-asks.ts),
   * or the owners of the people's accounts it offers (`offers`);
   * absent ⇒ its creator and the organization's owners. */
  audience?: string[];
  /** A person's own account: who reaches it and who decides for it (wiki
   * features/personal-items § App connections). Absent on an account
   * connected before it existed: `LEGACY_ACCOUNT_SHARING`. */
  sharing?: PersonalSharing;
  /** A task's card: the people's accounts it asks to use (Allow), each decided
   * by its owner or the Authorizer they chose — never by organization authority. */
  offers?: string[];
  /** A task's grant of a person's account: who allowed it (`user:<owner>`, or
   * `avatar:<id>`, which it holds only while that Authorizer still decides for them). */
  grantedBy?: string;
  /** A sub-task's request: the parent it came through, and its agent's note. */
  via?: Via;
}
/** `github`: the server authorizes through GitHub, so the owner signs in with
 * the installation's GitHub App; `githubAccountId` pins the account used. */
export interface McpServer extends RemoteMcpTransport { auth: 'oauth' | 'none' | 'github'; githubAccountId?: string; registry?: { name: string; version: string } }
type OpenMcp = typeof openRemoteMcp;
/** Who makes an app call, and what tells their task's parent or Authorizer of a card it opens. */
export interface SignInContext { role?: string; signal?: AbortSignal; asked?: (card: ServiceConnection) => Promise<void>;
  /** The project's Authorizer, for an account whose answer policy lets it decide the app's questions (wiki features/mcp-elicitation § Answer policy). */
  elicitationAvatar?: (account: ServiceConnection) => AskInput['avatar'] }
/** The installation's GitHub App, as a person's GitHub sign-in. */
export interface GitHubSignIn {
  /** The person's signed-in GitHub account (their active one), if any. */
  account(userId: string): Promise<string | undefined>;
  token(userId: string, accountId: string): Promise<string>;
  /** Where the person signs in to GitHub; returning finishes their pending GitHub connections. */
  authorizationUrl(organizationId: string, userId: string): Promise<string>;
}
export interface ServiceTool { slug: string; name: string; description?: string; inputParameters?: unknown;
  /** MCP tool annotations (readOnlyHint, destructiveHint, idempotentHint, openWorldHint): hints, never trusted for policy. */
  annotations?: Record<string, unknown>;
  /** MCP output schema: the shape of the call's structuredContent. */
  outputParameters?: unknown }
export interface ConnectionBackend {
  catalog(search: string): Promise<Array<{ slug: string; name: string }>>;
  /** The app with exactly this slug, or undefined when the provider has none
   * (a definite answer); throws when it cannot say. A backend without it is
   * never asked, and every slug is taken as it comes. */
  toolkit?(slug: string): Promise<{ slug: string; name: string } | undefined>;
  authorize(userId: string, toolkit: string): Promise<{ id: string; url: string }>;
  active(accountId: string, toolkit: string): Promise<boolean>;
  session(userId: string, toolkit: string, accountId: string): Promise<string>;
  tools(toolkit: string, search: string): Promise<ServiceTool[]>;
  execute(sessionId: string, slug: string, args: Record<string, unknown>): Promise<unknown>;
  /** Deletes the account; `revoke: false` keeps its upstream grant (see `signOut`). */
  disconnect(accountId: string, options?: { revoke?: boolean }): Promise<void>;
  /** The account's OAuth access token, for a built-in that calls the provider's own API (Files' imports). */
  accessToken?(accountId: string, toolkit: string): Promise<string>;
  /** Composio Instant: whether any of the toolkit's tools can be paid from the installation's wallet. */
  instantSupported?(toolkit: string): Promise<boolean>;
  /** A session whose calls Composio pays and reports (instant_charge). */
  instantSession?(userId: string, toolkit: string): Promise<string>;
}

/** The SDK runs only in the gateway. No provider key, session/MCP URL, account
 * credentials, or automatic host-file upload is exposed to an agent. */
export class ComposioBackend implements ConnectionBackend {
  private client: Composio;
  constructor(key: string) {
    // Never automatically retry external writes or upload gateway files.
    this.client = new Composio({ apiKey: key, maxRetries: 0, timeout: 30_000 });
  }
  async catalog(search: string) {
    const page = await this.client.toolkits.list({ search, limit: 50 });
    return page.items.map(({ slug, name }) => ({ slug, name }));
  }
  // One GET (`/toolkits/{slug}`), answered 404 `Toolkit_ToolkitNotFound` for an
  // app Composio lacks; it matches slugs case-insensitively, so the slug it
  // returns must be the one asked for.
  async toolkit(slug: string) {
    try {
      const found = await this.client.toolkits.retrieve(slug);
      return found.slug === slug ? { slug: found.slug, name: found.name } : undefined;
    } catch (error) {
      if (error instanceof Composio.NotFoundError) return undefined;
      throw error;
    }
  }
  async authorize(userId: string, toolkit: string) {
    const session = await this.client.toolRouter.session.create({ user_id: userId, toolkits: { enable: [toolkit] }, multi_account: { enable: true }, workbench: { enable: false } });
    const request = await this.client.toolRouter.session.link(session.session_id, { toolkit });
    return { id: request.connected_account_id, url: request.redirect_url };
  }
  async active(accountId: string, toolkit: string) {
    const account = await this.client.connectedAccounts.retrieve(accountId);
    if (account.id !== accountId || account.toolkit.slug !== toolkit) throw new Error('Account identity mismatch');
    return account.status === 'ACTIVE' && !account.is_disabled;
  }
  async session(userId: string, toolkit: string, accountId: string) {
    const session = await this.client.toolRouter.session.create({ user_id: userId, toolkits: { enable: [toolkit] },
      connected_accounts: { [toolkit]: [accountId] }, multi_account: { enable: false }, manage_connections: { enable: false }, workbench: { enable: false } });
    return session.session_id;
  }
  async tools(toolkit: string, search: string) {
    const page = await this.client.tools.list({ toolkit_slug: toolkit, search, limit: 20 });
    return page.items.map(({ slug, name, description, input_parameters }) => ({ slug, name, description, inputParameters: input_parameters }));
  }
  async execute(sessionId: string, slug: string, args: Record<string, unknown>) {
    return this.client.toolRouter.session.execute(sessionId, { tool_slug: slug, arguments: args });
  }
  /** The token Composio keeps for an OAuth account (its `state.val`), as long as the account is active.
   *  A project that masks connected accounts' secrets answers it masked: then there is none to use. */
  async accessToken(accountId: string, toolkit: string) {
    const account = await this.client.connectedAccounts.retrieve(accountId);
    if (account.id !== accountId || account.toolkit.slug !== toolkit) throw new Error('Account identity mismatch');
    if (account.status !== 'ACTIVE' || account.is_disabled) throw new ConnectionError('The account’s access expired: sign in again', 409);
    const state = account.state as { val?: { access_token?: unknown } } | undefined;
    const token = state?.val?.access_token ?? (account.data as { access_token?: unknown } | undefined)?.access_token;
    if (typeof token !== 'string' || !token || /\*{3}|\.{3}$/.test(token))
      throw new ConnectionError('Composio does not reveal this account’s token (its project masks connected accounts’ secrets): connect the provider’s own MCP server instead', 409);
    return token;
  }
  // Instant's fields (docs.composio.dev/docs/instant-tools) postdate the pinned
  // client's types; it sends them as given.
  async instantSupported(toolkit: string) {
    const query = { toolkit_slug: toolkit, limit: 50, include_pricing: true, toolkit_versions: 'latest' };
    const page = await this.client.tools.list(query as unknown as Parameters<Composio['tools']['list']>[0]);
    return page.items.some((tool) => (tool as { instant?: { supported?: boolean } }).instant?.supported === true);
  }
  async instantSession(userId: string, toolkit: string) {
    const body = { user_id: userId, toolkits: { enable: [toolkit] }, instant: { toolkits: { enable: [toolkit] }, return_instant_charge: true },
      multi_account: { enable: false }, manage_connections: { enable: false }, workbench: { enable: false } };
    return (await this.client.toolRouter.session.create(body as unknown as Parameters<Composio['toolRouter']['session']['create']>[0])).session_id;
  }
  async disconnect(accountId: string, { revoke = true }: { revoke?: boolean } = {}) {
    try { await this.client.connectedAccounts.delete(accountId, { revoke_on_delete: revoke }); }
    catch (error) { if (!(error instanceof Composio.APIError && error.status === 404)) throw error; }
  }
}

export class ConnectionError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

/** What else an agent can do when Composio cannot connect an app. */
export const OTHER_ROUTES = 'Other ways in: request_connection({mcp}) with the app’s MCP Registry name or its official HTTPS MCP URL, '
  + 'or the app’s own API with a token the person creates for it (request_credential).';
/** Why Composio cannot sign anyone in to an app, in plain words: none of it is
 * the provider's own text, which may carry secrets. */
export const appMissing = (app: string) => `Composio has no app called ${app}.`;
export const appNeedsSetup = (app: string) => `${app} can’t be connected through Composio without its own sign-in setup.`;
/** Composio cannot connect this app, whoever tries or retries. */
export class AppUnavailable extends ConnectionError {
  constructor(public reason: 'missing' | 'needs-setup', app: string) {
    super(reason === 'missing' ? appMissing(app) : appNeedsSetup(app), reason === 'missing' ? 404 : 409);
  }
}
/**
 * Which of Composio's refusals says that an app cannot be connected at all
 * (read from its error object `{error: {slug, code, message}}`, verified
 * against the live API 2026-12-16):
 * - no such toolkit: `Toolkit_ToolkitNotFound` (404, toolkit lookups) or
 *   `ToolRouterV2_InvalidToolkitSlugs` (400, code 4305, sessions);
 * - no sign-in Composio can make for it: `ToolRouterV2_BadRequest` (code 4300)
 *   "…require auth configs but none exist and cannot be auto-created…".
 * Anything else (a key refused, rate limits, network, 5xx) is undefined: as before.
 */
export function composioRefusal(error: unknown): AppUnavailable['reason'] | undefined {
  if (!(error instanceof Composio.APIError) || ![400, 404, 422].includes(error.status ?? 0)) return undefined;
  const body = (error.error as { error?: { slug?: unknown; code?: unknown; message?: unknown } } | undefined)?.error ?? {};
  const slug = typeof body.slug === 'string' ? body.slug : '';
  const message = typeof body.message === 'string' ? body.message : '';
  if (/^(Toolkit_ToolkitNotFound|ToolRouterV2_InvalidToolkitSlugs)$/.test(slug) || body.code === 4305
    || /invalid toolkit slugs?|toolkit \S+ not found/i.test(message)) return 'missing';
  if (/auth ?configs?\b.*\b(none exist|cannot be (auto-)?created|not found)|no (composio )?managed auth/i.test(message)
    || /AuthConfig.*NotFound|NoAuthConfig|ManagedAuth/i.test(slug)) return 'needs-setup';
  return undefined;
}
/** How long a lookup of an app's slug is believed: found, missing, or unknown (Composio did not answer). */
export const TOOLKIT_FOUND_MS = 60 * 60_000;
export const TOOLKIT_MISSING_MS = 10 * 60_000;
export const TOOLKIT_UNKNOWN_MS = 60_000;
type ToolkitLookup = { slug: string; name: string } | null | undefined;
/** The app's server refused for permissions the account's sign-in lacks (`insufficient_scope`). */
export class ScopeMissing extends ConnectionError {
  constructor(public account: ServiceConnection, public scopes: string[]) {
    super(`${account.label} refused: its sign-in lacks a permission${scopes.length ? ` (${scopes.join(' ').slice(0, 300)})` : ''}. `
      + `Ask its owner to sign in again with request_connection({reconnect: "${account.id}", why}); the new sign-in asks for it.`, 403);
  }
}
/** How long a call that needs a sign-in again waits for it before saying "not done yet" (as for a question to a person). */
export const SIGN_IN_WAIT_MS = 120_000;
/** Marks a result that is tavya's, not the server's: the call waits for a sign-in again. */
export const SIGN_IN_META = 'io.tavya/sign-in';

const hostOf = (url: string) => { try { return new URL(url).host; } catch { return url; } };

/** Where an account stands for a task's need (wiki features/personal-items §
 * Resolution), and whether the task may use it now or must ask its owner. */
interface Reach { c: ServiceConnection; tier: ResolutionTier; usable: boolean }

export class ServiceConnections {
  private client?: ConnectionBackend;
  /** Where an MCP server's questions go (set by the gateway): without it, servers are not told tavya can ask. */
  elicitations?: McpElicitations;
  /** decide() on a person's account's calls and its server's questions (wiki features/autonomy § Apps; set by the gateway). */
  autonomy?: AppAutonomy;
  private locks = new Map<string, Promise<unknown>>();
  /** Apps looked up at Composio, by slug, until they are no longer believed (TOOLKIT_*_MS). */
  private toolkitLookups = new Map<string, { until: number; value: Promise<ToolkitLookup> }>();
  constructor(private store: Store, private broker: CredentialBroker,
    private factory: (key: string) => ConnectionBackend = key => new ComposioBackend(key),
    private openMcp: OpenMcp = openRemoteMcp, private github?: GitHubSignIn) {}
  private vault: OAuthVault = {
    secret: async (c) => {
      const handle = MCP_CREDENTIALS + c.id;
      return await this.broker.hasHandle(handle) ? JSON.parse(await this.broker.resolve(handle, { caps: [`use-credential:${handle}`] })) : {};
    },
    setSecret: async (c, value) => {
      if ((await this.get(c.organizationId, c.id)).revision !== c.revision) throw new Error('Connection changed during authorization. Connect again.');
      (await this.broker.registerHandle(MCP_CREDENTIALS + c.id, JSON.stringify(value), organizationScope(c.organizationId)));
    },
    refresh: (c, _taskId, observed, run) => {
      const handle = MCP_CREDENTIALS + c.id;
      return leasedOAuthRefresh(new RefreshLeases(this.store.db), handle, observed,
        async () => await this.broker.hasHandle(handle) ? this.broker.resolve(handle, { caps: [`use-credential:${handle}`] }) : undefined,
        async (current, next, held) => (await this.store.lock(`vault:${c.organizationId}`), await held())
          && (await this.get(c.organizationId, c.id)).revision === c.revision
          && this.broker.replaceHandleIfUnchanged(handle, current, next, organizationScope(c.organizationId)),
        run);
    },
    registeredClient: (server) => new OAuthApps(this.store, this.broker).client(server),
  };
  private target(c: ServiceConnection): OAuthTarget {
    return { id: c.id, organizationId: c.organizationId, projectId: c.ownerProjectId, label: c.label, auth: c.mcp!.auth === 'github' ? 'oauth' : c.mcp!.auth,
      transport: { type: c.mcp!.type, url: c.mcp!.url }, revision: c.revision ?? '' };
  }

  configured(): Promise<boolean> { return this.broker.hasHandle(KEY); }
  async configure(key: string) {
    if (!key.trim()) throw new ConnectionError('Composio project API key is required');
    // Verify before rotating a working key. Raw provider errors can contain secrets.
    const candidate = this.factory(key.trim());
    await this.remote(() => candidate.catalog('gmail'));
    // A rotated key must still address the same project’s existing accounts.
    // Changing projects would orphan their grants and sessions.
    for (const c of (await this.all()).filter(c => c.accountId))
      await this.remote(() => candidate.active(c.accountId!, c.toolkit));
    (await this.broker.registerHandle(KEY, key.trim(), INSTALLATION_SCOPE));
    this.client = candidate;
    this.toolkitLookups.clear();
  }
  private async backend() {
    if (!await this.configured()) throw new ConnectionError('Connections need a Composio project API key configured by the installation administrator', 503);
    return this.client ??= this.factory(await this.broker.resolve(KEY, { caps: [`use-credential:${KEY}`] }));
  }
  /** `app`: the toolkit the call is for; a refusal saying it cannot be connected names it (`AppUnavailable`). */
  private async remote<T>(fn: () => Promise<T>, app?: string): Promise<T> {
    try { return await fn(); } catch (e) {
      if (e instanceof ConnectionError) throw e;
      const refused = app ? composioRefusal(e) : undefined;
      if (refused) throw new AppUnavailable(refused, app!);
      throw new ConnectionError('The connection provider could not complete this request. Retry or check the account in Connections.', 502);
    }
  }
  /**
   * The app with exactly this slug at Composio: found, `null` when Composio has
   * none, `undefined` when nobody can say (no key, a backend that cannot look
   * up, Composio unreachable). Believed for a while (TOOLKIT_*_MS), so asking
   * again, and every sweep, costs no call.
   */
  private async lookupToolkit(slug: string): Promise<ToolkitLookup> {
    let backend: ConnectionBackend | undefined;
    try { backend = await this.configured() ? await this.backend() : undefined; } catch { backend = undefined; }
    if (!backend?.toolkit) return undefined;
    const hit = this.toolkitLookups.get(slug);
    if (hit && hit.until > Date.now()) return hit.value;
    const value: Promise<ToolkitLookup> = backend.toolkit(slug).then((found) => found ?? null, () => undefined);
    const entry = { until: Infinity, value };
    if (this.toolkitLookups.size >= 1000) this.toolkitLookups.delete(this.toolkitLookups.keys().next().value!);
    this.toolkitLookups.set(slug, entry);
    const found = await value;
    entry.until = Date.now() + (found ? TOOLKIT_FOUND_MS : found === null ? TOOLKIT_MISSING_MS : TOOLKIT_UNKNOWN_MS);
    return found;
  }
  /** Up to five catalog apps close to a slug Composio lacks ("blogger" finds those for "blog"). */
  private async closeMatches(slug: string): Promise<Array<{ slug: string; name: string }>> {
    const backend = await this.backend();
    const words = slug.split('_').filter(Boolean);
    const queries = new Set([words.join(' '), ...words.filter(w => w.length >= 4).map(w => w.slice(0, Math.max(4, w.length - 3)))]);
    const matches = new Map<string, { slug: string; name: string }>();
    for (const query of queries) {
      if (matches.size >= 5) break;
      let found: Array<{ slug: string; name: string }>;
      try { found = await backend.catalog(query); } catch { break; }
      for (const t of found) if (matches.size < 5 && t.slug !== slug && typeof t.slug === 'string' && /^[a-z][a-z0-9_]{0,79}$/.test(t.slug))
        matches.set(t.slug, { slug: t.slug, name: String(t.name ?? t.slug).replace(/\s+/g, ' ').slice(0, 60) });
    }
    return [...matches.values()];
  }
  /** An agent asks for an app Composio has no such slug for: refused, with close
   * matches and the other ways in, and no card. When Composio cannot say, nothing is refused. */
  private async requireToolkit(slug: string) {
    if (await this.lookupToolkit(slug) !== null) return;
    const matches = await this.closeMatches(slug).catch(() => []);
    throw new ConnectionError(`${appMissing(slug)} No request was made.`
      + `${matches.length ? ` Close matches in Composio: ${matches.map(m => `${m.slug} (${m.name})`).join(', ')}.` : ''} ${OTHER_ROUTES}`, 404);
  }
  /** A task's card Composio cannot connect: it stays, saying why, and its agent is told once (reconcile). */
  private async markUnavailable(c: ServiceConnection, message: string) {
    Object.assign(c, { status: 'expired', attempt: { endedAt: Date.now(), error: message }, unavailable: message, notifiedAt: undefined });
    return this.save(c);
  }
  /** Cards already open for apps Composio has no such slug for (asked before
   * requests were checked): each says so instead of offering a Connect that cannot work. */
  private async markMissingToolkits() {
    const cards = (await this.all()).filter(c => !!c.taskId && c.status === 'requested' && !c.mcp && !c.instant && !c.reconnects
      && !c.grantedConnectionId && !c.unavailable && /^[a-z][a-z0-9_]{0,79}$/.test(c.toolkit));
    for (const slug of new Set(cards.map(c => c.toolkit))) {
      if (await this.lookupToolkit(slug) !== null) continue;
      for (const card of cards.filter(c => c.toolkit === slug)) await this.locked(card.id, async () => {
        const c = await this.get(card.organizationId, card.id).catch(() => undefined);
        if (c?.status === 'requested' && !c.unavailable) await this.markUnavailable(c, appMissing(slug));
      });
    }
  }
  private async locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    // Publish the lock before yielding for diagnostic settings; otherwise two
    // callers can both observe the same predecessor and run concurrently.
    const waitEnd = currentTiming().then(trace => trace?.start('service.lock.wait'));
    const work = previous.catch(() => {}).then(async () => { await (await waitEnd)?.(); return fn(); });
    this.locks.set(key, work);
    try { return await work; } finally { if (this.locks.get(key) === work) this.locks.delete(key); }
  }
  /** Whether agents may use paid tools through Composio Instant, on their organization's credit. */
  /** How long a call waits for a sign-in again, and how often it looks (tests shorten them). */
  signInWaitMs = SIGN_IN_WAIT_MS;
  signInPollMs = 1_000;
  async instantEnabled(): Promise<boolean> { return (await this.store.kvGet(INSTANT_KEY)) === 'on'; }
  async setInstant(enabled: boolean) {
    if (enabled && !await this.configured()) throw new ConnectionError('Save the Composio key first');
    (await this.store.kvSet(INSTANT_KEY, enabled ? 'on' : 'off'));
  }
  /** The provider identity an organization's Instant sessions run under. */
  private async instantUser(org: string) {
    const installation = (await this.store.kvGet('service-connections:installation')) ?? 'installation';
    return 'karmax_' + crypto.createHash('sha256').update(JSON.stringify([installation, org, 'instant'])).digest('hex');
  }
  async all(): Promise<ServiceConnection[]> { return (await this.store.kvEntries(PREFIX)).map(row => JSON.parse(row.value)); }
  async get(org: string, id: string) {
    const raw = (await this.store.kvGet(PREFIX + id));
    const c: ServiceConnection | undefined = raw ? JSON.parse(raw) : undefined;
    if (!c || c.organizationId !== org) throw new ConnectionError('Connection not found', 404);
    return c;
  }
  private async save(c: ServiceConnection) {
    c.updatedAt = Date.now();
    // Ignoring silences one open request; an account that later needs attention asks afresh.
    if (!OPEN.includes(c.status)) delete c.dismissed;
    if (c.status === 'active') { delete c.attempt; delete c.unavailable; }
    const stamp = (before?: ServiceConnection) => { if (c.status === 'active' && before?.status !== 'active') c.connectedAt = c.updatedAt; };
    const read = async () => { const raw = (await this.store.kvGet(PREFIX + c.id)); return raw ? JSON.parse(raw) as ServiceConnection : undefined; };
    if (!c.taskId) { stamp(await read()); (await this.store.kvSet(PREFIX + c.id, JSON.stringify(c))); return c; }
    // A task's request is announced on the task with the write that changed it,
    // whichever path changed it: its conversation and inbox follow the events.
    return this.store.transaction(async () => {
      const before = await read();
      stamp(before);
      (await this.store.kvSet(PREFIX + c.id, JSON.stringify(c)));
      const announce = async (type: string, payload: Record<string, unknown>) =>
        (await this.store.appendEvent({ taskId: c.taskId!, type, ts: c.updatedAt, payload: { requestId: c.id, ...payload } }));
      const ask = () => announce('connection.requested', { connectionId: c.id, toolkit: c.toolkit, ...(c.why ? { why: c.why } : {}),
        ...(c.via ? { via: c.via } : {}), ...(c.reconnects ? { reconnects: c.reconnects } : {}), ...(c.audience ? { audience: c.audience } : {}),
        ...(c.ownerProjectId ? { ownerProjectId: c.ownerProjectId } : {}), ...(c.offers?.length ? { offers: c.offers } : {}) });
      // A paid tool (Composio Instant) is usable at once: nobody is asked.
      if (!before) { if (c.status === 'requested') (await ask()); }
      // Asked again after a sign-in that did not finish, or of other people's accounts: the same request asks again.
      else if (c.status === 'requested' && (!OPEN.includes(before.status) || (before.dismissed && !c.dismissed)
        || (!!c.offers?.length && JSON.stringify(c.offers) !== JSON.stringify(before.offers)))) (await ask());
      else if (before.status !== c.status) (await announce('connection.updated', { connectionId: c.id, status: c.status }));
      if (c.dismissed && !before?.dismissed) (await announce('connection.dismissed', {}));
      return c;
    });
  }
  view(c: ServiceConnection) {
    const { accountId, sessionId, notifiedAt, retiring, ...view } = c;
    return { ...view, ...(c.status === 'disconnected' && accountId ? { disconnectPending: true } : {}),
      // What a sign-in again adds, in plain words (the card says it).
      ...(c.scopes?.length ? { adds: scopeLabels(c.scopes) } : {}),
      // Recorded before attempts were: an MCP account and a sign-in again never
      // lapse to expired, so theirs is a sign-in that did not finish.
      ...(c.status === 'expired' && !c.attempt && (c.mcp || c.reconnects) ? { attempt: { endedAt: c.updatedAt } } : {}) };
  }
  /** A task's cards: one per app, at most (`CONNECTION_CARD`). */
  async cards(taskId: string) { return (await this.all()).filter(c => c.taskId === taskId && CARD.includes(c.status)); }
  /** What a task already has for an app: an account it uses, its card (the newest, if older records stacked), a declined request. */
  private async taskHas(org: string, taskId: string, app: Pick<ServiceConnection, 'toolkit' | 'mcp'>) {
    const mine = (await this.all()).filter(c => c.organizationId === org && c.taskId === taskId && this.sameApp(app as ServiceConnection, c));
    return { active: mine.find(c => c.status === 'active'), denied: mine.find(c => c.status === 'denied'),
      card: mine.filter(c => CARD.includes(c.status)).sort((a, b) => b.createdAt - a.createdAt)[0] };
  }
  /** The agent asks for an app its task already has a card for: that card, with
   * the newest reason; one whose sign-in did not finish asks again. Never a second card. */
  private async askAgain(c: ServiceConnection, why: string, via?: Via, scopes?: string[], offers?: ServiceConnection[]) {
    c.why = why.slice(0, 2000);
    if (scopes?.length) c.scopes = scopeList([...(c.scopes ?? []), ...scopes].join(' '));
    if (via) c.via = via;
    // Whose accounts it asks for now (an account connected, shared or hidden since).
    if (offers && c.status === 'requested' && !c.reconnects && !c.ownerId) Object.assign(c, this.offering(offers, c));
    // An Ignore silenced the ask it was given; a new ask is heard again (as a question's Not now is).
    delete c.dismissed;
    // Asked again (and found at Composio this time): Connect is offered again.
    if (c.unavailable) { delete c.unavailable; delete c.attempt; }
    if (c.status === 'expired') { c.status = 'requested'; c.notifiedAt = undefined; }
    return this.save(c);
  }
  /** Whose account it is: `project:<id>` or `user:<id>`. */
  private actor(c: ServiceConnection): string {
    if (c.ownerProjectId) return `project:${c.ownerProjectId}`;
    if (!c.ownerId) throw new ConnectionError('Connection has no owner');
    return `user:${c.ownerId}`;
  }
  /** The person whose GitHub sign-in a GitHub-authorized account uses. */
  private githubUser(c: ServiceConnection) { return c.ownerProjectId ? c.signedInBy : c.ownerId; }
  private async user(c: ServiceConnection) {
    return this.store.transaction(async () => {
    if (!c.ownerId && !c.ownerProjectId) throw new ConnectionError('Connection has no owner');
    (await this.store.lock('kv:service-connections:installation'));
    let installation = (await this.store.kvGet('service-connections:installation'));
    if (!installation) { installation = crypto.randomUUID(); (await this.store.kvSet('service-connections:installation', installation)); }
    // A project's accounts live under the project's own provider identity, so
    // whichever maintainer signs in, they stay the project's (and never a person's).
    const owner = c.ownerProjectId ? `project:${c.ownerProjectId}` : c.ownerId;
    return 'karmax_' + crypto.createHash('sha256').update(JSON.stringify([installation, c.organizationId, owner])).digest('hex');
      });
  }
  /** `taskIds`: the task and those it acts with the authority of (a sub-task's parents, delegation.ts). */
  canUse(c: ServiceConnection, taskIds: string[], projectId: string) {
    if (c.ownerProjectId) return c.ownerProjectId === projectId;
    return (!!c.taskId && taskIds.includes(c.taskId)) || c.projectIds.includes(projectId);
  }
  /**
   * Where an account stands for a task acting for `person` (wiki
   * features/personal-items § Resolution), judged live: 0 the task's own (or
   * its parents'), 1 its person's own, 2 the project's (or shared with it), 4
   * another member's that they show the organization. A person's account
   * reaches nobody once its owner left the organization. `usable`: the task
   * may use it now; otherwise its owner (or their Authorizer) is asked.
   */
  private async reach(c: ServiceConnection, at: { chain: string[]; projectId: string; person?: string }): Promise<Reach | undefined> {
    if (!this.isAccount(c) || c.instant) return undefined;
    if (c.ownerProjectId) return c.ownerProjectId === at.projectId ? { c, tier: 2, usable: true } : undefined;
    if (!c.ownerId || !(await this.store.organizationMembership(c.organizationId, c.ownerId))) return undefined;
    const own = !!at.person && c.ownerId === at.person;
    if (this.canUse(c, at.chain, at.projectId)) return { c, tier: c.taskId && at.chain.includes(c.taskId) ? 0 : own ? 1 : 2, usable: true };
    const sharing = accountSharing(c);
    if (!sharingShows(sharing, c.ownerId, at.person)) return undefined;
    return { c, tier: own ? 1 : 4, usable: own ? await this.ownTasksUse(c) : sharingAllows(sharing, c.ownerId, at.person, 'use') };
  }
  /** Whether its owner's own tasks open their account without asking: their Read row at its app (wiki features/autonomy § Personal items). */
  private async ownTasksUse(c: ServiceConnection): Promise<boolean> {
    const { autonomyFor } = await import('../platform/autonomy/index.js');
    const { itemPlace } = await import('../platform/autonomy/items.js');
    return cellAt(await autonomyFor(this.store as unknown as Store).deps.tables.get({ kind: 'user', id: c.ownerId! }), 'read', itemPlace(c.id)) === 'do';
  }
  /**
   * May a task use this record now, without asking — judged live: given to it
   * (its own record, a parent's, a project's account or one shared with the
   * project: `canUse`), or a person's account whose sharing lets the task's
   * person use it (their own tasks; "always for" people). A person's account
   * or grant whose owner left the organization is usable by nobody.
   */
  async usableBy(c: ServiceConnection, taskId: string, projectId: string): Promise<boolean> {
    if (c.ownerId && !c.ownerProjectId && !c.instant && !(await this.store.organizationMembership(c.organizationId, c.ownerId))) return false;
    if (this.canUse(c, await this.taskChain(taskId), projectId)) return true;
    if (!c.ownerId || c.ownerProjectId || c.grantedConnectionId || c.instant || c.reconnects) return false;
    const person = await this.personOf(taskId);
    if (person === c.ownerId) return this.ownTasksUse(c);
    return !!person && sharingAllows(accountSharing(c), c.ownerId, person, 'use');
  }
  /** Whom a task acts for: the person whose own accounts are its own (Store.taskPersonUserId). */
  private async personOf(taskId: string) { return (await this.store.taskPersonUserId(taskId).catch(() => undefined)) ?? undefined; }
  /**
   * The accounts of an app a task reaches, in the order tavya picks them: the
   * task's own, its person's, the project's, then — only when none of those, or
   * when the agent names it (`named`) — other members' visible ones. `use`: the
   * first, when the task may use it now; else `offers`: the people's accounts
   * its card asks their owners to allow (several only among other members').
   */
  private async resolveNeed(org: string, taskId: string, app: Pick<ServiceConnection, 'toolkit' | 'mcp'>, named?: string):
    Promise<{ use?: ServiceConnection; offers: ServiceConnection[] }> {
    const chain = await this.taskChain(taskId);
    const projectId = (await this.store.getTask(taskId))?.projectId ?? '';
    const person = await this.personOf(taskId);
    const reached: Reach[] = [];
    for (const c of (await this.all())) if (c.organizationId === org && this.sameApp(app as ServiceConnection, c)) {
      const at = await this.reach(c, { chain, projectId, person });
      if (at) reached.push(at);
    }
    if (named) {
      const hit = reached.find((at) => at.c.id === named);
      if (!hit) throw new ConnectionError(`No account ${named} of this app is one this task may use or ask for: list_connections shows those it may`, 404);
      return hit.usable ? { use: hit.c, offers: [] } : { offers: [hit.c] };
    }
    // The first account usable now, in any tier (another member's only by their
    // own "always for"): an earlier one that would ask never hides it.
    reached.sort((a, b) => a.tier - b.tier || b.c.createdAt - a.c.createdAt);
    const usable = reached.find((at) => at.usable);
    if (usable) return { use: usable.c, offers: [] };
    // Else the earliest that asks; other members' only when nothing earlier fits.
    const ordered = inResolutionOrder(reached.map((at) => ({ item: at, tier: at.tier })));
    const first = ordered[0];
    if (!first) return { offers: [] };
    return { offers: first.tier === 4 ? ordered.map((at) => at.c) : [first.c] };
  }
  /** A card asking for people's accounts: those, and their owners as its audience. */
  private offering(offers: ServiceConnection[], card?: Pick<ServiceConnection, 'audience' | 'offers'>): Pick<ServiceConnection, 'offers' | 'audience'> {
    // Those its parent passed it on to (sub-task-asks.ts) stay asked.
    const prior = card?.offers?.length ? undefined : card?.audience;
    const owners = offers.map((o) => `user:${o.ownerId}`);
    const audience = owners.length ? [...new Set([...owners, ...(prior ?? [])])] : prior;
    return { offers: offers.length ? offers.map((o) => o.id) : undefined, audience };
  }
  /**
   * The accounts a task reaches without having been given them: its person's
   * own and other members' visible ones (list_connections shows them, with
   * `usable` saying whether the task may use one now or asks for it).
   */
  async discoverable(org: string, taskId: string, projectId: string): Promise<Array<{ id: string; label: string; toolkit: string;
    mcp?: { type: string; url: string }; status: ServiceConnection['status']; ownerId: string; usable: boolean }>> {
    const chain = await this.taskChain(taskId);
    const person = await this.personOf(taskId);
    const out = [];
    for (const c of (await this.all())) if (c.organizationId === org && c.ownerId && !c.ownerProjectId && !this.canUse(c, chain, projectId)) {
      const at = await this.reach(c, { chain, projectId, person });
      if (at) out.push({ id: c.id, label: c.label, toolkit: c.toolkit, ...(c.mcp ? { mcp: { type: c.mcp.type, url: c.mcp.url } } : {}),
        status: c.status, ownerId: c.ownerId, usable: at.usable });
    }
    return out;
  }
  /** A task and the tasks whose connections it uses, nearest first. */
  private async taskChain(taskId: string): Promise<string[]> {
    return [taskId, ...(await delegatingAncestors(this.store, taskId)).map((task) => task.id)];
  }
  async list(org: string, ctx: { ownerId?: string; taskId?: string; projectId?: string }) {
    const chain = ctx.taskId ? await this.taskChain(ctx.taskId) : [];
    return (await this.all()).filter(c => c.organizationId === org && (ctx.taskId
      ? this.canUse(c, chain, ctx.projectId!) : (!!ctx.ownerId && c.ownerId === ctx.ownerId) || (!!ctx.projectId && c.projectIds.includes(ctx.projectId)))).map(c => this.view(c));
  }
  async pending(taskId: string) { return (await this.all()).filter(c => c.taskId === taskId && OPEN.includes(c.status)); }
  async catalog(search = '') { return this.remote(async () => (await this.backend()).catalog(search.slice(0, 200))); }
  /** `via`: a sub-task's parent at work, which a new request comes through (sub-task-asks.ts). */
  /** `named`: an account the agent asks for by its id (another member's visible one, say). */
  async request(org: string, toolkit: string, taskId: string, role: string, why: string, via?: Via, named?: string) {
    this.slug(toolkit);
    // An app Composio has no such slug for can never be connected: the agent is
    // refused, with what else to try, and nobody gets a card (personal-website #9).
    if (!named) await this.requireToolkit(toolkit);
    // A paid tool Composio's wallet can pay for, when nobody in the
    // organization connected an account of their own: usable at once, each
    // call on the organization's credit. Asked before the transaction: it is a
    // call to Composio.
    const instant = await this.instantEnabled() && !(await this.all()).some(c => c.organizationId === org && c.toolkit === toolkit && this.isAccount(c))
      && await (async () => { const backend = await this.backend(); return !!backend.instantSupported && await backend.instantSupported(toolkit).catch(() => false); })();
    return this.store.transaction(async () => {
    // One card per task and app.
    (await this.store.lock(`service-connections:${org}:${taskId}`));
    const has = await this.taskHas(org, taskId, { toolkit });
    if (has.active && !named) return has.active;
    // A sub-task uses the account its parent connected.
    const ancestors = (await this.taskChain(taskId)).slice(1);
    const inherited = (await this.all()).find(c => c.organizationId === org && c.toolkit === toolkit && c.status === 'active'
      && !!c.taskId && ancestors.includes(c.taskId));
    if (inherited && !named) return inherited;
    // Then the accounts it reaches, in the order tavya picks (wiki features/personal-items § Resolution).
    const need = await this.resolveNeed(org, taskId, { toolkit }, named);
    if (need.use) return need.use;
    if (has.card) return this.askAgain(has.card, why, via, undefined, need.offers);
    if (has.denied) return has.denied;
    if (instant && !need.offers.length) return (await this.save({ id: newId('conn'), organizationId: org, toolkit, label: toolkit, instant: true,
      taskId, role, why: why.slice(0, 2000), projectIds: [], status: 'active', createdAt: Date.now(), updatedAt: Date.now(),
      ...(via ? { via } : {}) }));
    return (await this.save({ id: newId('conn'), organizationId: org, toolkit, label: need.offers[0]?.label ?? toolkit,
      taskId, role, why: why.slice(0, 2000), projectIds: [], status: 'requested', createdAt: Date.now(), updatedAt: Date.now(),
      ...(via ? { via } : {}), ...(need.offers.length ? this.offering(need.offers) : {}) }));
      });
  }
  /** Resolves an agent's MCP request: an MCP Registry name or a public HTTPS URL. */
  async resolveMcp(target: string): Promise<{ transport: RemoteMcpTransport; label: string; registry?: McpServer['registry'] }> {
    target = target.trim();
    if (target.startsWith('https://')) {
      try { const transport = validateTransport({ type: 'http', url: target }) as RemoteMcpTransport; return { transport, label: new URL(transport.url).hostname }; }
      catch (e) { throw new ConnectionError(e instanceof Error ? e.message : 'Invalid MCP server URL'); }
    }
    let entry;
    try { entry = await registryServer(target); } catch (e) { throw new ConnectionError(e instanceof Error ? e.message : 'MCP Registry is unavailable', 502); }
    if (!entry) throw new ConnectionError(`No MCP Registry server is named ${target}`, 404);
    const remote = entry.options.find((o: any) => o.transport.type !== 'stdio');
    if (!remote) throw new ConnectionError('This MCP server runs as a local process. Ask the user to add it in Settings → Connected apps (+ Add custom MCP).');
    if (remote.fields.some((f: any) => f.isRequired || f.isSecret))
      throw new ConnectionError('This MCP server needs an API key. Ask the user to add it in Settings → Connected apps (+ Add custom MCP).');
    return { transport: remote.transport as RemoteMcpTransport, label: entry.title && entry.title !== entry.name ? entry.title : entry.name,
      registry: { name: entry.name, version: entry.version } };
  }
  async requestMcp(org: string, server: Awaited<ReturnType<ServiceConnections['resolveMcp']>>, taskId: string, role: string, why: string, via?: Via,
    named?: string) {
    const ancestors = (await this.taskChain(taskId)).slice(1);
    const app = { toolkit: '', mcp: server.transport as McpServer };
    // One card per task and server; a sub-task uses the account its parent
    // connected; then the accounts it reaches (wiki features/personal-items § Resolution).
    let offers: ServiceConnection[] = [];
    const open = async () => {
      (await this.store.lock(`service-connections:${org}:${taskId}`));
      const has = await this.taskHas(org, taskId, app);
      if (has.active && !named) return has.active;
      const inherited = (await this.all()).find(c => c.organizationId === org && c.mcp?.url === server.transport.url && c.status === 'active' && !!c.taskId && ancestors.includes(c.taskId));
      if (inherited && !named) return inherited;
      const need = await this.resolveNeed(org, taskId, app, named);
      if (need.use) return need.use;
      offers = need.offers;
      if (has.card) return this.askAgain(has.card, why, via, undefined, offers);
      return has.denied;
    };
    const prior = (await this.store.transaction(open));
    if (prior) return prior;
    // An account offered already knows how its server signs in.
    const offered = offers.find((o) => o.mcp?.url === server.transport.url)?.mcp?.auth;
    let auth: McpServer['auth'];
    if (offered) auth = offered;
    else {
      try { auth = await remoteMcpAuth(server.transport); } catch { throw new ConnectionError('Could not reach that MCP server. Check its URL.', 502); }
      if (auth === 'oauth' && await authorizesWithGitHub(server.transport)) auth = 'github';
    }
    return this.store.transaction(async () => (await open()) ?? (await this.save({ id: newId('conn'), organizationId: org,
      toolkit: `mcp:${server.registry?.name ?? new URL(server.transport.url).hostname}`.slice(0, 120), label: server.label.slice(0, 120),
      mcp: { ...server.transport, auth, ...(server.registry ? { registry: server.registry } : {}) },
      taskId, role, why: why.slice(0, 2000), projectIds: [], status: 'requested', createdAt: Date.now(), updatedAt: Date.now(),
      ...(via ? { via } : {}), ...(offers.length ? this.offering(offers) : {}) })));
  }
  /**
   * A task asks for an account it can use to be signed in again: it lacks a
   * permission, or the provider no longer honours it. Only a fresh sign-in can
   * change what the provider granted, so it is never answered with an existing
   * account; it asks whoever the account is (its owner, or the project's
   * maintainers), and the account stays usable until the new sign-in completes.
   */
  async requestReconnect(org: string, connectionId: string, taskId: string, projectId: string, role: string, why: string, via?: Via,
    /** Permissions the server said the account lacks: the sign-in asks for them too. */
    scopes?: string[]) {
    const used = (await this.get(org, connectionId));
    if (!(await this.usableBy(used, taskId, projectId))) throw new ConnectionError('This account has not been shared with this task or project', 403);
    const account = used.grantedConnectionId ? (await this.get(org, used.grantedConnectionId)) : used;
    if (account.instant) throw new ConnectionError('A paid tool has no account to sign in again', 409);
    if (!['active', 'expired'].includes(account.status) || (!account.ownerId && !account.ownerProjectId))
      throw new ConnectionError(`This account is ${account.status}: ask for the app again with request_connection (mcp or toolkit), not reconnect`, 409);
    return this.store.transaction(async () => {
      (await this.store.lock(`service-connections:${org}:${taskId}`));
      // The task's card for this app, whatever it asked: asking again refreshes it.
      const card = (await this.taskHas(org, taskId, account)).card;
      // A sign-in again asks only an account that can get more by signing in: one signed in with OAuth.
      const adds = account.mcp?.auth === 'oauth' && scopes?.length ? scopeList(scopes.join(' ')) : undefined;
      if (card) return this.askAgain(card, why, via, card.reconnects ? adds : undefined);
      return this.save({ id: newId('conn'), organizationId: org, toolkit: account.toolkit, label: account.label,
        ...(account.mcp ? { mcp: { ...account.mcp, githubAccountId: undefined } } : {}),
        ...(account.ownerProjectId ? { ownerProjectId: account.ownerProjectId, projectIds: [account.ownerProjectId] }
          : { ownerId: account.ownerId, projectIds: [], audience: [`user:${account.ownerId}`] }),
        taskId, role, why: why.slice(0, 2000), reconnects: account.id, status: 'requested', createdAt: Date.now(), updatedAt: Date.now(),
        ...(adds?.length ? { scopes: adds } : {}), ...(via ? { via } : {}) });
    });
  }
  /**
   * A sign-in again has completed: the account it signs in takes its
   * credentials, and the provider account they replace is signed out. A task's
   * request becomes its grant of the account; its owner's own sign-in is
   * forgotten. Returns the account. An account disconnected meanwhile is not
   * revived: the sign-in stays an account of its own.
   */
  private async adopt(r: ServiceConnection): Promise<ServiceConnection> {
    return this.locked(r.reconnects!, async () => {
      const account = await this.get(r.organizationId, r.reconnects!).catch(() => undefined);
      if (!account || ['disconnected', 'denied'].includes(account.status) || account.ownerId !== r.ownerId || account.ownerProjectId !== r.ownerProjectId) {
        r.reconnects = undefined; (await this.save(r));
        return r;
      }
      const replaced = account.accountId !== r.accountId ? account.accountId : undefined;
      if (r.mcp) {
        // Copy before the account's revision changes: a refresh of the old
        // credentials racing this one is then refused (vault.refresh).
        if (r.mcp.auth !== 'none' && r.mcp.auth !== 'github')
          (await this.broker.registerHandle(MCP_CREDENTIALS + account.id, JSON.stringify(await this.vault.secret(this.target(r))), organizationScope(account.organizationId)));
        account.mcp = { ...account.mcp!, githubAccountId: r.mcp.githubAccountId };
        if (r.signedInBy) account.signedInBy = r.signedInBy;
      } else Object.assign(account, { accountId: r.accountId, sessionId: r.sessionId });
      if (account.status !== 'active') account.notifiedAt = undefined;
      Object.assign(account, { status: 'active', revision: crypto.randomUUID(), connectedAt: Date.now() });
      if (replaced) account.retiring = [...(account.retiring ?? []), replaced];
      (await this.save(account));
      (await this.audit(account, r.signedInBy ?? r.ownerId ?? this.actor(r), 'reconnected'));
      (await this.broker.deleteHandle(PREFIX + r.id)); (await this.broker.deleteHandle(MCP_CREDENTIALS + r.id));
      if (r.taskId) {
        Object.assign(r, { grantedConnectionId: account.id, label: account.label, accountId: undefined, sessionId: undefined, status: 'active' });
        (await this.save(r));
      } else (await this.store.kvDelete(PREFIX + r.id));
      await this.retire(account).catch(() => { /* reconcile retries */ });
      return r.taskId ? r : account;
    });
  }
  /** A connection whose sign-in just completed: a sign-in again moves onto its account. */
  private async signedIn(c: ServiceConnection) {
    return c.reconnects && c.status === 'active' && !c.grantedConnectionId ? this.adopt(c) : c;
  }
  /** Sign out, at the provider, the accounts a newer sign-in replaced. */
  private async retire(account: ServiceConnection) {
    for (const old of [...(account.retiring ?? [])]) {
      await this.signOut(account, old);
      const current = (await this.get(account.organizationId, account.id));
      current.retiring = (current.retiring ?? []).filter(id => id !== old);
      if (!current.retiring.length) delete current.retiring;
      (await this.save(current));
    }
  }
  /**
   * Signs a provider account out at Composio. Its upstream grant is revoked
   * only when no other account of the same owner and app still uses it: two
   * sign-ins of one person to one app (a sign-in again and the account it
   * replaces, an unfinished one beside a connected one) share the provider's
   * grant to the app — Google's is per person and app — so revoking one
   * revokes both (admin_docs#6: a reconnect left Gmail answering 401 until a
   * second sign-in). Without revocation the deleted account is unusable, but
   * its token lives on at the provider until the person's last account goes.
   */
  private async signOut(c: ServiceConnection, accountId: string) {
    const owner = (o: ServiceConnection) => o.ownerProjectId ? `project:${o.ownerProjectId}` : o.ownerId;
    const shared = !!owner(c) && (await this.all()).some(o => !o.mcp && o.toolkit === c.toolkit && owner(o) === owner(c)
      && !!o.accountId && o.accountId !== accountId && ['active', 'connecting'].includes(o.status));
    await this.remote(async () => shared ? (await this.backend()).disconnect(accountId, { revoke: false }) : (await this.backend()).disconnect(accountId));
  }
  private slug(value: string) { if (!/^[a-z][a-z0-9_]{0,79}$/.test(value)) throw new ConnectionError('Invalid app identifier'); }
  private sameApp(a: ServiceConnection, b: ServiceConnection) { return a.mcp ? a.mcp.url === b.mcp?.url : !b.mcp && a.toolkit === b.toolkit; }
  /** An account the person connected themselves, rather than a grant of one. */
  private isAccount(c: ServiceConnection) { return !c.grantedConnectionId && c.status === 'active' && (c.mcp ? true : !!c.accountId); }
  /** The person's own connected accounts that a task request can use without another sign-in, newest first. */
  async reusable(org: string, ownerId: string, app: string | ServiceConnection) {
    const wanted = typeof app === 'string' ? { toolkit: app } as ServiceConnection : app;
    return (await this.all()).filter(c => c.organizationId === org && c.ownerId === ownerId && this.sameApp(wanted, c) && this.isAccount(c))
      .sort((a, b) => b.createdAt - a.createdAt).map(c => this.view(c));
  }
  /**
   * Sign an account in. `ownerId` is the person signing in; `ownerProjectId`
   * makes it (or a task's request of that project) the project's account,
   * which any of its maintainers — checked by the gateway — may connect,
   * people and agents alike.
   */
  async connect(org: string, ownerId: string | undefined, input: { id?: string; toolkit?: string; label?: string; restart?: boolean; useConnectionId?: string; redirect?: string; ownerProjectId?: string }): Promise<{ connection: ReturnType<ServiceConnections['view']>; url?: string; callback?: 'mcp' | 'github' }> {
    const result = await this.signIn(org, ownerId, input);
    // Signing an account in again goes on outside the account's lock: a sign-in
    // that completes at once moves onto the account, which takes that lock.
    return 'again' in result ? this.connect(org, ownerId, { id: result.again, restart: result.restart, redirect: input.redirect }) : result;
  }
  private async signIn(org: string, ownerId: string | undefined, input: { id?: string; toolkit?: string; label?: string; restart?: boolean; useConnectionId?: string; redirect?: string; ownerProjectId?: string }) {
    return this.locked(input.id ?? `${org}:${input.ownerProjectId ? `project:${input.ownerProjectId}` : ownerId}:${input.toolkit}`, async () => {
      let c = input.id ? (await this.get(org, input.id)) : undefined;
      const project = input.ownerProjectId ?? c?.ownerProjectId;
      if (project) {
        if (c?.ownerProjectId && c.ownerProjectId !== project) throw new ConnectionError('This account belongs to another project', 403);
        if (c?.ownerId) throw new ConnectionError('This account is a person’s. Connect a new one for the project.', 409);
        if ((await this.store.getProject(project))?.organizationId !== org) throw new ConnectionError('Project not found', 404);
        if (c?.taskId && (await this.store.getTask(c.taskId))?.projectId !== project)
          throw new ConnectionError('A task’s request can become only its own project’s account', 403);
        if (input.useConnectionId) throw new ConnectionError('A project’s account is its own sign-in');
      } else {
        if (!ownerId) throw new ConnectionError('Sign in as a person to connect your own account', 403);
        if (c?.ownerId && c.ownerId !== ownerId) throw await this.ownerOnly(c, c.reconnects ? 'sign in again to' : 'sign in to', 'This connection belongs to another person');
      }
      // Signing an account in again happens apart, so it keeps working until the new sign-in completes.
      if (c?.status === 'active' && input.restart && !c.grantedConnectionId && !c.instant && !c.reconnects) {
        const open = (await this.all()).find(r => r.organizationId === org && r.reconnects === c!.id && !r.taskId && OPEN.includes(r.status));
        const r = open ?? (await this.save({ id: newId('conn'), organizationId: org, toolkit: c.toolkit, label: c.label,
          ...(c.mcp ? { mcp: { ...c.mcp, githubAccountId: undefined } } : {}),
          ...(c.ownerProjectId ? { ownerProjectId: c.ownerProjectId, projectIds: [c.ownerProjectId] } : { ownerId: c.ownerId, projectIds: [] }),
          reconnects: c.id, status: 'requested', createdAt: Date.now(), updatedAt: Date.now() }));
        return { again: r.id, restart: !!open };
      }
      if (c?.status === 'active') return { connection: this.view(c) };
      if (c && project) Object.assign(c, { ownerProjectId: project, projectIds: [project], ownerId: undefined });
      if (input.useConnectionId && ownerId) {
        if (!c?.taskId) throw new ConnectionError('Only a task request can use an existing account');
        const account = (await this.get(org, input.useConnectionId));
        if (account.ownerId !== ownerId) throw new ConnectionError('This connection belongs to another person', 403);
        return { connection: this.view(await this.grantTo(c, account, `user:${ownerId}`)) };
      }
      if (c?.mcp) return this.connectMcp(c, ownerId, input.redirect);
      const toolkit = c?.toolkit ?? input.toolkit ?? '';
      this.slug(toolkit);
      if (input.restart && c?.status === 'connecting' && c.accountId && await this.remote(async () => (await this.backend()).active(c!.accountId!, toolkit))) {
        c.sessionId = await this.remote(async () => (await this.backend()).session((await this.user(c!)), toolkit, c!.accountId!));
        c.status = 'active'; c.notifiedAt = undefined;
        (await this.broker.deleteHandle(PREFIX + c.id)); (await this.save(c));
        return { connection: this.view(await this.signedIn(c)) };
      }
      if (!input.restart && c?.status === 'connecting' && Date.now() - c.updatedAt < TTL && await this.broker.hasHandle(PREFIX + c.id))
        return { connection: this.view(c), url: await this.broker.resolve(PREFIX + c.id, { caps: [`use-credential:${PREFIX + c.id}`] }) };
      c ??= { id: newId('conn'), organizationId: org, toolkit, label: (input.label || toolkit).slice(0, 120),
        projectIds: project ? [project] : [], ...(project ? { ownerProjectId: project } : {}),
        status: 'requested', createdAt: Date.now(), updatedAt: Date.now() };
      if (!project) this.ownedBy(c, ownerId!);
      c.grantedConnectionId = undefined;
      // Retire the previous provider account before replacing its only local
      // reference, so failed/abandoned sign-ins cannot leave orphaned accounts.
      if (c.accountId) {
        await this.signOut(c, c.accountId);
        c.accountId = undefined; c.sessionId = undefined; c.status = 'expired'; c.notifiedAt = undefined;
        (await this.broker.deleteHandle(PREFIX + c.id)); (await this.save(c));
      }
      let auth: { id: string; url: string };
      try { auth = await this.remote(async () => (await this.backend()).authorize((await this.user(c!)), toolkit), toolkit); }
      catch (e) {
        // No sign-in can ever work: a task's card says so from now on (and its
        // agent is told), as stored: not who this sign-in would have made its owner.
        if (e instanceof AppUnavailable && c.taskId && input.id) {
          const card = await this.get(org, input.id).catch(() => undefined);
          if (card && OPEN.includes(card.status)) await this.markUnavailable(card, e.message);
        }
        throw e;
      }
      const url = new URL(auth.url);
      if (url.protocol !== 'https:' || url.hostname !== 'connect.composio.dev' || url.username || url.password)
        throw new ConnectionError('The provider returned an invalid connection URL', 502);
      // A returned account id is trusted only because it came from our own
      // server-side authorize call; a browser callback never supplies it.
      c.accountId = auth.id; c.sessionId = undefined; c.notifiedAt = undefined; c.status = 'connecting';
      (await this.broker.registerHandle(PREFIX + c.id, auth.url, organizationScope(c.organizationId)));
      (await this.save(c));
      return { connection: this.view(c), url: auth.url };
    });
  }
  /** The person signing in owns it. One becoming a person's account now (a
   * new one, or a task's request) is shared as new accounts are; a sign-in
   * again keeps its account's sharing. */
  private ownedBy(c: ServiceConnection, ownerId: string) {
    if (!c.ownerId && !c.reconnects && !c.sharing) c.sharing = { ...DEFAULT_SHARING };
    c.ownerId = ownerId;
    // A card answered by a sign-in no longer asks for others' accounts.
    delete c.offers;
  }
  /**
   * A task's open request answered with a person's existing account: it
   * becomes the task's grant of that account. `by` decided it (the gateway
   * checked they may: the owner, or the Authorizer they chose). Call it holding
   * the request's lock.
   */
  private async grantTo(c: ServiceConnection, account: ServiceConnection, by: string): Promise<ServiceConnection> {
    if (!c.taskId || !OPEN.includes(c.status) || c.ownerProjectId) throw new ConnectionError('Only an open request for an app can be answered with an account', 409);
    if (c.reconnects) throw new ConnectionError('Only a new sign-in can change what the account allows: sign in again');
    if (c.ownerId && c.ownerId !== account.ownerId) throw await this.ownerOnly(c, 'answer');
    if (!account.ownerId || !this.sameApp(c, account) || !this.isAccount(account)) throw new ConnectionError('That account is not connected for this app');
    // An unfinished sign-in for this request is no longer needed.
    if (c.accountId) await this.signOut({ ...c, ownerId: c.ownerId ?? account.ownerId }, c.accountId);
    if (c.mcp) (await this.broker.deleteHandle(MCP_CREDENTIALS + c.id));
    Object.assign(c, { ownerId: account.ownerId, label: account.label, grantedConnectionId: account.id, grantedBy: by, status: 'active',
      accountId: undefined, sessionId: undefined, notifiedAt: undefined, offers: undefined });
    (await this.broker.deleteHandle(PREFIX + c.id)); (await this.save(c));
    (await this.audit(c, by, 'granted'));
    return c;
  }
  /**
   * Allow a task's request with a person's account (wiki features/personal-items):
   * `by` is its owner (`user:<id>`) or the Authorizer they chose (`avatar:<id>`),
   * which the gateway checked. `always`: the asking task's person's tasks use
   * it without asking from now on (their own: `ownTasks: allow`).
   */
  async allow(org: string, cardId: string, accountId: string, opts: { by: string; always?: boolean }) {
    const granted = await this.locked(cardId, async () => this.grantTo((await this.get(org, cardId)), (await this.get(org, accountId)), opts.by));
    const person = opts.always ? await this.personOf(granted.taskId!) : undefined;
    const owner = (await this.get(org, accountId)).ownerId;
    if (person && person === owner) {
      // Their own task: "always" is their own “Always allow” at the app (Read) — theirs alone, never an Authorizer's.
      if (opts.by === `user:${owner}`) {
        const { autonomyFor } = await import('../platform/autonomy/index.js');
        const { itemPlace, withPlaceCell } = await import('../platform/autonomy/items.js');
        const account = await this.get(org, accountId);
        await autonomyFor(this.store as unknown as Store).deps.tables.change({ kind: 'user', id: owner },
          (settings) => withPlaceCell(settings, itemPlace(account.id), 'read', 'do', { by: opts.by, at: Date.now(), via: 'card', label: account.label }),
          { by: opts.by, via: 'card', mayLoosen: true });
      }
    } else if (person) await this.locked(accountId, async () => {
      const account = (await this.get(org, accountId));
      account.sharing = sharingAlwaysFor(accountSharing(account), account.ownerId!, person, 'use');
      (await this.save(account)); (await this.audit(account, opts.by, 'sharing-changed'));
    });
    return this.view(granted);
  }
  /** The owner (or their Authorizer) says no to their account for a task's
   * request: it is no longer offered; a request left offering none is declined. */
  async declineOffer(org: string, cardId: string, accountId: string, by: string) {
    const left = await this.locked(cardId, async () => {
      const c = (await this.get(org, cardId));
      if (!c.offers?.includes(accountId) || !OPEN.includes(c.status)) throw new ConnectionError('That account is not asked for by this request', 409);
      const rest = (await Promise.all(c.offers.filter((id) => id !== accountId).map((id) => this.get(org, id).catch(() => undefined))))
        .filter((o): o is ServiceConnection => !!o);
      Object.assign(c, this.offering(rest, c));
      (await this.save(c)); (await this.audit(c, by, 'offer-declined'));
      return rest.length;
    });
    return left ? this.view((await this.get(org, cardId))) : this.disconnect(org, cardId, by);
  }
  /** A person's own account: who reaches it and who decides for it. The
   * gateway checks the person themself widens it. */
  /** Who sees it and who always may (stored); its old ownTasks / decides go to the owner's table at its app (opening it:
   *  `connect`), where only they loosen (`who.mayLoosen`). */
  async setSharing(org: string, id: string, ownerId: string, sharing: PersonalSharing, who: { by: string; mayLoosen: boolean } = { by: `user:${ownerId}`, mayLoosen: true }) {
    return this.locked(id, async () => {
      const c = (await this.get(org, id));
      if (!c.ownerId || c.grantedConnectionId || c.instant || c.reconnects) throw new ConnectionError('Only a person’s own account has sharing');
      if (c.ownerId !== ownerId) throw await this.ownerOnly(c, 'share');
      const { autonomyFor } = await import('../platform/autonomy/index.js');
      const { applyLegacySharing, itemPlace, storedSharing } = await import('../platform/autonomy/items.js');
      const tables = autonomyFor(this.store as unknown as Store).deps.tables;
      await applyLegacySharing(tables, ownerId, itemPlace(c.id), 'read', sharing, { ...who, label: c.label });
      c.sharing = await storedSharing(tables, ownerId, itemPlace(c.id), 'read', normalizeSharing(sharing));
      (await this.audit(c, `user:${ownerId}`, 'sharing-changed'));
      return this.view((await this.save(c)));
    });
  }
  /** A person's own accounts in every organization (Profile → Vault & payments): not
   * requests, grants or sign-ins again. */
  async personalAccounts(ownerId: string) {
    return (await this.all()).filter((c) => c.ownerId === ownerId && !c.grantedConnectionId && !c.instant && !c.reconnects
      && ['active', 'expired'].includes(c.status))
      .sort((a, b) => a.organizationId.localeCompare(b.organizationId) || a.label.localeCompare(b.label))
      .map((c) => ({ ...this.view(c), sharing: accountSharing(c) }));
  }
  /**
   * A person's own account is owner-based: only they sign in to it, share or
   * disconnect it, whatever another's rank (task #1093). The refusal names them.
   */
  private async ownerOnly(c: ServiceConnection, doing: string, unnamed = `Only the connection owner can ${doing} this account`): Promise<ConnectionError> {
    const owner = c.ownerId ? (await this.store.userDisplayName(c.ownerId)) : undefined;
    return new ConnectionError(owner ? `Only ${owner} can ${doing} their ${c.label} account.` : unnamed, 403);
  }
  /** Signs the owner in to a native MCP server. Each sign-in stores fresh credentials. */
  private async connectMcp(c: ServiceConnection, ownerId: string | undefined, redirect?: string) {
    if (c.ownerProjectId) c.signedInBy = ownerId; else this.ownedBy(c, ownerId!);
    Object.assign(c, { grantedConnectionId: undefined, revision: crypto.randomUUID(), notifiedAt: undefined });
    (await this.broker.deleteHandle(MCP_CREDENTIALS + c.id));
    if (c.mcp!.auth === 'none') { c.status = 'active'; (await this.save(c)); (await this.audit(c, ownerId ?? this.actor(c), 'connected')); return { connection: this.view(await this.signedIn(c)) }; }
    // Requests recorded before GitHub sign-in existed say `oauth`, which GitHub cannot serve.
    if (c.mcp!.auth === 'oauth' && await authorizesWithGitHub(c.mcp!)) c.mcp!.auth = 'github';
    if (c.mcp!.auth === 'github') {
      if (!this.github) throw new ConnectionError('GitHub sign-in is not set up on this installation. Ask its administrator to set up the GitHub App.', 503);
      if (!ownerId) throw new ConnectionError('GitHub sign-in needs a person: ask a project maintainer to connect it', 403);
      c.mcp!.githubAccountId = undefined;
      if (await this.signedInWithGitHub(c)) return { connection: this.view(await this.signedIn(c)) };
      c.status = 'connecting'; (await this.save(c));
      try { return { connection: this.view(c), url: await this.github.authorizationUrl(c.organizationId, ownerId), callback: 'github' as const }; }
      catch (e) { throw new ConnectionError(e instanceof Error ? e.message : 'GitHub sign-in is unavailable', 503); }
    }
    if (!redirect) throw new ConnectionError('Configure the public Tavya URL before signing in to MCP servers', 503);
    c.status = 'connecting'; (await this.save(c));
    try {
      const { authorizationUrl } = await beginOAuth(this.vault, this.target(c), this.actor(c), redirect, await this.stepUp(c));
      return { connection: this.view(c), url: authorizationUrl, callback: 'mcp' as const };
    } catch (e) { throw new ConnectionError(e instanceof Error ? e.message : 'MCP authorization failed', 502); }
  }
  /** A sign-in again for more permissions: those, and what the account was granted (or asked for) before. */
  private async stepUp(c: ServiceConnection): Promise<{ add: string[]; granted?: string } | undefined> {
    if (!c.reconnects || !c.scopes?.length) return undefined;
    const account = await this.get(c.organizationId, c.reconnects).catch(() => undefined);
    const data = account?.mcp ? await this.vault.secret(this.target(account)).catch(() => undefined) : undefined;
    return { add: c.scopes, granted: computeScopeUnion(data?.tokens?.scope, data?.scope) };
  }
  /** Activates a GitHub-authorized connection once its owner is signed in to GitHub. */
  private async signedInWithGitHub(c: ServiceConnection) {
    const person = this.githubUser(c);
    const accountId = person ? await this.github?.account(person) : undefined;
    if (!accountId) return false;
    Object.assign(c, { status: 'active', notifiedAt: undefined, mcp: { ...c.mcp!, githubAccountId: accountId } });
    (await this.save(c)); (await this.audit(c, person!, 'connected'));
    return true;
  }
  /** Completes the owner's MCP sign-in from the browser callback's state and code. */
  /** `ownerId`: the person finishing it; a project's account is finished by
   *  any of its maintainers (checked by the gateway), people or agents. */
  async finishMcp(org: string, id: string, ownerId: string | undefined, state: unknown, code: unknown) {
    return this.locked(id, async () => {
      const c = (await this.get(org, id));
      if (!c.mcp || (!c.ownerProjectId && c.ownerId !== ownerId)) throw c.mcp && c.ownerId ? await this.ownerOnly(c, 'finish signing in to') : new ConnectionError('Only the connection owner can finish this sign-in', 403);
      if (c.status !== 'connecting') throw notPending(c);
      try { await finishOAuth(this.vault, this.target(c), this.actor(c), state as string, code as string); }
      catch (e) { throw new ConnectionError(e instanceof Error ? e.message : 'MCP authorization failed'); }
      c.status = 'active'; c.notifiedAt = undefined;
      (await this.save(c)); (await this.audit(c, ownerId ?? this.actor(c), 'connected'));
      return this.view(await this.signedIn(c));
    });
  }
  /** The owner came back from the MCP server's sign-in page with an error
   * (declined, a misconfigured app…): that sign-in is over, and the card says
   * why. Only the sign-in it belongs to (its state) can end it. */
  async abandonMcp(org: string, id: string, ownerId: string | undefined, state: unknown, error: string, description?: string) {
    return this.locked(id, async () => {
      const c = (await this.get(org, id));
      if (!c.mcp || (!c.ownerProjectId && c.ownerId !== ownerId)) throw c.mcp && c.ownerId ? await this.ownerOnly(c, 'finish signing in to') : new ConnectionError('Only the connection owner can finish this sign-in', 403);
      if (c.status !== 'connecting') throw notPending(c);
      try { await abandonOAuth(this.vault, this.target(c), this.actor(c), state as string); }
      catch (e) { throw new ConnectionError(e instanceof Error ? e.message : 'MCP authorization failed'); }
      Object.assign(c, { status: 'expired', attempt: { endedAt: Date.now(), error: signInError(String(error).slice(0, 100), description?.slice(0, 1000)) }, notifiedAt: undefined });
      return this.view((await this.save(c)));
    });
  }
  async refresh(org: string, id: string) {
    return this.locked(id, async () => {
      const c = (await this.get(org, id));
      if (c.mcp) {
        // MCP sign-in completes only through its callback (or, for GitHub, the
        // owner's GitHub sign-in); abandoned sign-ins expire.
        if (c.status === 'connecting' && c.mcp.auth === 'github' && this.githubUser(c) && await this.signedInWithGitHub(c)) return this.signedIn(c);
        if (c.status === 'connecting' && Date.now() - c.updatedAt > TTL) { c.status = 'expired'; c.attempt = { endedAt: Date.now() }; c.notifiedAt = undefined; (await this.save(c)); }
        return c;
      }
      if (!['connecting', 'active'].includes(c.status) || !c.accountId) return c;
      const active = await this.remote(async () => (await this.backend()).active(c.accountId!, c.toolkit));
      if (active && c.status === 'connecting') {
        c.sessionId = await this.remote(async () => (await this.backend()).session((await this.user(c)), c.toolkit, c.accountId!));
        c.status = 'active'; c.notifiedAt = undefined;
        (await this.broker.deleteHandle(PREFIX + c.id));
        (await this.save(c));
        return this.signedIn(c);
      } else if (!active && (c.status === 'active' || Date.now() - c.updatedAt > TTL)) {
        // A sign-in that did not finish, or an account whose access lapsed.
        if (c.status === 'connecting') c.attempt = { endedAt: Date.now() };
        c.status = 'expired'; c.sessionId = undefined; c.notifiedAt = undefined;
        (await this.broker.deleteHandle(PREFIX + c.id)); (await this.save(c));
      }
      return c;
    });
  }
  async share(org: string, id: string, ownerId: string, projectIds: string[]) {
    return this.locked(id, async () => {
    const c = (await this.get(org, id));
    if (c.ownerProjectId) throw new ConnectionError('This account belongs to the project that connected it; only its tasks use it', 403);
    if (c.ownerId !== ownerId) throw await this.ownerOnly(c, 'share');
    if (projectIds.length > 100 || (await __asyncCollections.some(projectIds, async id => (await this.store.getProject(id))?.organizationId !== org)))
      throw new ConnectionError('Projects must belong to this organization');
    c.projectIds = [...new Set(projectIds)];
    (await this.audit(c, ownerId, 'access-changed'));
    return this.view((await this.save(c)));
    });
  }
  /** Silence an open request without answering it: the task keeps waiting. */
  async dismiss(org: string, id: string, by: string) {
    return this.locked(id, async () => {
      const c = (await this.get(org, id));
      if (!OPEN.includes(c.status)) throw new ConnectionError(`This connection is ${c.status}, not a request`);
      c.dismissed ??= { by, at: Date.now() };
      (await this.audit((await this.save(c)), by, 'dismissed'));
      return this.view(c);
    });
  }
  /** `ownerId`: the person disconnecting their own account, else who acts (a
   *  project's maintainers and a request's deciders are checked by the gateway). */
  async disconnect(org: string, id: string, ownerId: string | undefined) {
    return this.locked(id, async () => {
      const c = (await this.get(org, id));
      if (c.ownerId && c.ownerId !== ownerId) throw await this.ownerOnly(c, 'disconnect');
      // Revoke local access first, even if upstream deletion is unavailable.
      if (!['disconnected', 'denied'].includes(c.status)) c.notifiedAt = undefined;
      // A project's account stays the project's, to reconnect.
      // A declined request, a sign-in again among them, is denied; an account, disconnected.
      c.status = (c.ownerId || c.ownerProjectId) && !(c.reconnects && !c.grantedConnectionId) ? 'disconnected' : 'denied'; c.projectIds = c.ownerProjectId ? [c.ownerProjectId] : []; c.sessionId = undefined;
      (await this.save(c)); (await this.broker.deleteHandle(PREFIX + id)); (await this.broker.deleteHandle(MCP_CREDENTIALS + id));
      for (const grant of (await this.all()).filter(g => g.grantedConnectionId === c.id && g.status !== 'disconnected'))
        (await this.save({ ...grant, status: 'disconnected', notifiedAt: undefined }));
      if (c.accountId) { await this.signOut(c, c.accountId); c.accountId = undefined; (await this.save(c)); }
      (await this.audit(c, ownerId ?? this.actor(c), 'disconnected'));
      return this.view(c);
    });
  }
  private async authorized(org: string, id: string, taskId: string, projectId: string) {
    const c = (await this.get(org, id));
    // A paid tool (Composio Instant) is no one's account: the task that asked for it, and its sub-tasks, use it.
    if (c.instant) {
      if (!this.canUse(c, await this.taskChain(taskId), projectId)) throw new ConnectionError('This account has not been shared with this task or project', 403);
      if (c.status !== 'active') throw new ConnectionError('This paid tool is no longer available', 409);
      return c;
    }
    if (c.ownerProjectId) {
      if ((await this.store.getProject(c.ownerProjectId))?.organizationId !== org) throw new ConnectionError('The project that owned this account no longer exists', 403);
    } else if (!c.ownerId || !(await this.store.organizationMembership(org, c.ownerId))) throw new ConnectionError('The account owner is no longer a member of this organization', 403);
    // A person's account also reaches the tasks its sharing lets use it without
    // asking (their own; those of people they allowed always), judged now.
    if (!(await this.usableBy(c, taskId, projectId))) {
      // One its owner shows this task may be asked for.
      const person = c.ownerId && !c.grantedConnectionId ? await this.personOf(taskId) : undefined;
      const askable = !!person && this.isAccount(c) && sharingShows(accountSharing(c), c.ownerId!, person);
      throw new ConnectionError(`This account has not been shared with this task or project${askable
        ? `: it is ${(await this.store.userDisplayName(c.ownerId!)) ?? 'a member'}’s. Ask for it with request_connection({connection: "${c.id}", why})` : ''}`, 403);
    }
    // A grant an Authorizer gave holds while it still decides for the account's owner.
    if (c.grantedBy?.startsWith('avatar:') && (await personalAvatar(this.store, c.ownerId!, org))?.id !== c.grantedBy.slice('avatar:'.length))
      throw new ConnectionError(`The Authorizer that allowed this account no longer decides for its owner: ask for it again with request_connection`, 403);
    const account = c.grantedConnectionId && c.status === 'active' ? (await this.get(org, c.grantedConnectionId)) : c;
    if (c.status !== 'active' || account.ownerId !== c.ownerId || account.status !== 'active' || !(account.mcp || account.sessionId))
      throw new ConnectionError(`Reconnect this account in ${c.ownerProjectId ? 'Project settings' : 'Settings'} → Connected apps before using it`, 409);
    return account;
  }
  /**
   * Accounts of the apps `apps` picks that someone may use for a built-in of
   * tavya's that reads the provider's own API with the account's token (Files'
   * imports, wiki features/project-files § Imports): a person, their own
   * accounts (owner-only, as every personal item) and the project's own; a
   * task, the accounts it may use without asking (as execute judges them).
   */
  async builtinAccounts(org: string, as: { userId: string; projectId: string } | { taskId: string; projectId: string },
    apps: (c: ServiceConnection) => boolean): Promise<Array<{ id: string; label: string; status: ServiceConnection['status']; account: ServiceConnection; project: boolean }>> {
    const out: Array<{ id: string; label: string; status: ServiceConnection['status']; account: ServiceConnection; project: boolean }> = [];
    const add = (c: ServiceConnection, account: ServiceConnection) => out.push({ id: c.id, label: account.label, status: c.status === 'active' ? account.status : c.status,
      account, project: !!(c.ownerProjectId ?? account.ownerProjectId) });
    for (const c of (await this.all())) {
      if (c.organizationId !== org || c.instant || c.reconnects || !['active', 'expired'].includes(c.status)) continue;
      const account = c.grantedConnectionId ? (await this.get(org, c.grantedConnectionId).catch(() => undefined)) : c;
      if (!account || !apps(account)) continue;
      if ('userId' in as) {
        if (c.grantedConnectionId) continue;
        // A person still in the organization: their own accounts, and the project's own (whose data they may change: the caller judges that).
        if ((c.ownerProjectId ? c.ownerProjectId === as.projectId : c.ownerId === as.userId) && !!(await this.store.organizationMembership(org, as.userId))) add(c, account);
      } else if (await this.usableBy(c, as.taskId, as.projectId)) add(c, account);
    }
    return out;
  }
  /**
   * An account's OAuth access token for such a built-in, judged as
   * `builtinAccounts` does, at every call (so an account unshared or a person
   * gone stops it at once). Never given to an agent: it stays in the gateway.
   * A native MCP account's is the one its server takes (refreshed when near
   * expiry); a Composio account's is the one Composio keeps for it.
   */
  async builtinToken(org: string, id: string, as: { userId: string; projectId: string } | { taskId: string; projectId: string })
    : Promise<{ token: string; account: ServiceConnection }> {
    // Bounded on its own (a provider's token endpoint or Composio that never answers must not hold an import's run and its lease).
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new ConnectionError(`The connection service did not answer in ${this.builtinTokenTimeoutMs / 1000} s`, 504)),
        this.builtinTokenTimeoutMs);
    });
    try { return await Promise.race([this.builtinTokenNow(org, id, as), late]); }
    finally { clearTimeout(timer); }
  }
  /** How long `builtinToken` waits for the connection service (tests shorten it). */
  builtinTokenTimeoutMs = 30_000;
  private async builtinTokenNow(org: string, id: string, as: { userId: string; projectId: string } | { taskId: string; projectId: string })
    : Promise<{ token: string; account: ServiceConnection }> {
    let account: ServiceConnection;
    if ('userId' in as) {
      const c = (await this.get(org, id));
      const own = !c.ownerProjectId && c.ownerId === as.userId && !c.grantedConnectionId && !c.instant && !c.reconnects;
      if (!((own || c.ownerProjectId === as.projectId) && (await this.store.organizationMembership(org, as.userId))))
        throw new ConnectionError(c.ownerId && c.ownerId !== as.userId ? await this.ownerOnly(c, 'use').then((e) => e.message) : 'This account is not yours to use here', 403);
      if (c.status !== 'active' || !(c.mcp || c.accountId)) throw new ConnectionError(`Reconnect ${c.label} in ${c.ownerProjectId ? 'Project settings' : 'Settings'} → Connected apps`, 409);
      account = c;
    } else account = (await this.authorized(org, id, as.taskId, as.projectId));
    if (account.mcp) {
      if (account.mcp.auth !== 'oauth') throw new ConnectionError(`${account.label} signs in no way its provider’s API takes`, 409);
      let headers: Record<string, string>;
      try { headers = await connectionHeaders(this.vault, this.target(account), 'taskId' in as ? as.taskId : undefined); }
      catch { throw new ConnectionError(`Account access expired; reconnect ${account.label} in ${account.ownerProjectId ? 'Project settings' : 'Settings'} → Connected apps`, 409); }
      const token = /^Bearer (.+)$/.exec(headers.Authorization ?? '')?.[1];
      if (!token) throw new ConnectionError(`Reconnect ${account.label}`, 409);
      return { token, account };
    }
    if (!account.accountId) throw new ConnectionError(`Reconnect ${account.label}`, 409);
    const backend = await this.backend();
    if (!backend.accessToken) throw new ConnectionError('This installation’s connection service gives no tokens', 501);
    return { token: await this.remote(() => backend.accessToken!(account.accountId!, account.toolkit)), account };
  }
  async tools(org: string, id: string, taskId: string, projectId: string, search: string) {
    const c = (await this.authorized(org, id, taskId, projectId));
    if (c.mcp) return timed('service.catalog.remote', () => this.mcpCall(c, taskId, async client => {
      // The SDK walks the pages (at most ten: `openRemoteMcp`).
      const { tools } = await client.listTools(undefined, { timeout: 30_000 });
      const words = search.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2);
      const matches = tools.filter(t => words.some(w => `${t.name} ${t.title ?? ''} ${t.description ?? ''}`.toLowerCase().includes(w)));
      // Its hints (read-only, destructive…) and the shape of its structured result help the agent choose and read it.
      return (matches.length ? matches : tools).slice(0, 30).map(t => ({ slug: t.name, name: t.title ?? t.annotations?.title ?? t.name, description: t.description,
        inputParameters: t.inputSchema, ...(t.annotations ? { annotations: t.annotations } : {}), ...(t.outputSchema ? { outputParameters: t.outputSchema } : {}) }));
    }));
    return timed('service.catalog.remote', () => this.remote(async () => (await this.backend()).tools(c.toolkit, search.slice(0, 200))));
  }
  async execute(org: string, id: string, taskId: string, projectId: string, slug: string, args: Record<string, unknown>,
    context: SignInContext = {}) {
    // A native MCP call runs outside the account's lock: its server may ask
    // the person something (elicitation) and wait for minutes, and nothing it
    // does needs the lock (OAuth refresh has its own lease).
    const native = (await this.authorized(org, id, taskId, projectId));
    let approved = false;
    // decide() first (wiki features/autonomy § Apps): a person's account's call may need its owner's yes, on one card.
    if (this.autonomy && !native.instant) {
      if (!(native.mcp ? /^[A-Za-z0-9_.\-/]{1,128}$/ : /^[A-Z][A-Z0-9_]{1,199}$/).test(slug)) throw new ConnectionError('Invalid tool name');
      const gate = await this.autonomy.call({ organizationId: org, projectId, taskId, role: context.role ?? 'do', account: native, tool: slug, args,
        ...(context.elicitationAvatar ? { avatar: context.elicitationAvatar(native) } : {}), ...(context.signal ? { signal: context.signal } : {}) });
      if ('refused' in gate) throw new ConnectionError(gate.refused, 403);
      if ('waiting' in gate) return waitingResult(gate.waiting);
      approved = !!gate.approved;
    }
    if (native.mcp) {
      const c = native;
      if (!/^[A-Za-z0-9_.\-/]{1,128}$/.test(slug)) throw new ConnectionError('Invalid tool name');
      (await this.audit(c, `task:${taskId}`, 'execute', slug));
      const elicitations = this.elicitations;
      const autonomy = this.autonomy;
      // Only where a person can answer is the capability declared (wiki features/mcp-elicitation).
      const eliciting = elicitations && new ElicitingCalls(async (params, binding, stop) => {
        // A person's account: the question is the tool's row (decide()); a project's: its answer policy.
        const routed = autonomy ? await autonomy.question({ organizationId: org, projectId, taskId, role: context.role ?? 'do', account: c,
          tool: binding?.tool ?? slug, args: (binding?.args ?? args) as Record<string, unknown>, params, approved }) : undefined;
        if (routed && 'decline' in routed) return { answer: { action: 'decline' as const } };
        return elicitations.ask({
          organizationId: org, projectId, taskId, role: context.role ?? 'do', params, tool: binding?.tool, args: binding?.args,
          signal: context.signal ? AbortSignal.any([stop, context.signal]) : stop,
          // The account's answer policy applies (a task's grant uses its owner's account, and so its policy).
          source: { kind: 'account', connectionId: id, label: c.label, server: hostOf(c.mcp!.url), accountId: c.id },
          deciders: c.ownerProjectId ? { capability: PROJECT_OWNER_CAPABILITY, projectId: c.ownerProjectId } : { userId: c.ownerId! },
          ...(routed ? { policy: routed.policy, autonomy: routed.autonomy } : {}),
          ...(context.elicitationAvatar && (!routed || routed.policy === 'avatar') ? { avatar: context.elicitationAvatar(c) } : {}),
        });
      }, (elicitationId) => { void elicitations.completed(taskId, id, elicitationId).catch(() => {}); });
      const call = () => timed('service.action.remote', () => this.mcpCall(c, taskId, client => eliciting
        ? eliciting.call(client, { name: slug, arguments: args }, { signal: context.signal })
        : client.callTool({ name: slug, arguments: args }, { timeout: 60_000 }), eliciting), undefined, toolFailed);
      return this.signingIn(org, id, taskId, projectId, context, `to run ${slug}`, call, (text, meta) =>
        ({ isError: true, content: [{ type: 'text' as const, text }], _meta: { [SIGN_IN_META]: meta } }));
    }
    return this.locked(id, async () => {
      const c = (await this.authorized(org, id, taskId, projectId));
      // The session is pinned to exactly one toolkit and connected account.
      // Reject meta-tools, including proxy, remote bash and connection managers.
      if (!/^[A-Z][A-Z0-9_]{1,199}$/.test(slug) || !slug.startsWith(c.toolkit.toUpperCase() + '_') || slug.startsWith('COMPOSIO_'))
        throw new ConnectionError('Tool does not belong to this connection', 403);
      if (c.instant) return this.executeInstant(c, taskId, projectId, slug, args);
      if (!await timed('service.account-check.remote', () => this.remote(async () => (await this.backend()).active(c.accountId!, c.toolkit)))) {
        // Unless a sign-in again replaced the account meanwhile (`adopt`).
        const current = (await this.get(c.organizationId, c.id));
        if (current.accountId === c.accountId) { current.status = 'expired'; current.sessionId = undefined; (await this.save(current)); }
        throw new ConnectionError(`Account access expired; reconnect it in ${c.ownerProjectId ? 'Project settings' : 'Settings'} → Connected apps`, 409);
      }
      // Membership may have changed while checking the provider account.
      (await this.authorized(org, id, taskId, projectId));
      (await this.audit(c, `task:${taskId}`, 'execute', slug));
      // Composio's plan caps tool calls for the whole installation; the
      // operator's service-limits page counts them here (failed ones too).
      try {
        return await timed('service.action.remote', () => this.remote(async () => (await (await this.backend()).execute(c.sessionId!, slug, args))), undefined, toolFailed);
      } finally { await this.store.countServiceUsage('composio.tool-calls').catch(() => {}); }
    });
  }
  /**
   * Opens a resource of an app's MCP server (`resources/read`), as a tool's
   * `resource_link` names it: under the same authorization as a tool call on
   * the account, audited as one. At most `RESOURCE_MAX_BYTES` of content
   * (decoded); text comes back as text, anything else as base64 with its size.
   */
  async readResource(org: string, id: string, taskId: string, projectId: string, uri: string, context: SignInContext = {}) {
    if (typeof uri !== 'string' || !uri || uri.length > 2048 || /[\u0000-\u001f\s]/.test(uri) || !/^[a-z][a-z0-9+.-]*:/i.test(uri))
      throw new ConnectionError('uri must be the resource\'s URI, as the tool returned it');
    const c = (await this.authorized(org, id, taskId, projectId));
    if (!c.mcp) throw new ConnectionError(`${c.label} has no resources to open: only an app's own MCP server offers them`, 409);
    (await this.audit(c, `task:${taskId}`, 'read-resource', uri.slice(0, 200)));
    const read = () => timed('service.resource.remote', () => this.mcpCall(c, taskId, async (client) => {
      if (!client.getServerCapabilities()?.resources) throw new ConnectionError(`${c.label} offers no resources to open`, 409);
      const { contents } = await client.readResource({ uri }, { timeout: 60_000 });
      let total = 0;
      const out = contents.map((item) => {
        const text = 'text' in item && typeof item.text === 'string' ? item.text : undefined;
        const blob = 'blob' in item && typeof item.blob === 'string' ? item.blob : undefined;
        const bytes = text !== undefined ? Buffer.byteLength(text) : blob !== undefined ? Buffer.byteLength(blob, 'base64') : 0;
        total += bytes;
        return { uri: item.uri, ...(item.mimeType ? { mimeType: item.mimeType } : {}), bytes, ...(text !== undefined ? { text } : {}), ...(blob !== undefined ? { blob } : {}) };
      });
      if (total > RESOURCE_MAX_BYTES)
        throw new ConnectionError(`${uri} is ${(total / 1e6).toFixed(1)} MB; tavya opens resources up to ${RESOURCE_MAX_BYTES / 1e6} MB`, 413);
      return { contents: out };
    }, undefined, publicResourceFetch), undefined, toolFailed);
    return this.signingIn(org, id, taskId, projectId, context, `to open ${uri.slice(0, 200)}`, read, (text) => { throw new ConnectionError(text, 403); });
  }
  /**
   * Runs an app call; one the server refuses for permissions the sign-in
   * lacks asks the account's owner to sign in again for exactly those, on the
   * task's card for the app (one per app: an open one is refreshed), and waits
   * up to `signInWaitMs` for it: signed in, the call is made again. Otherwise
   * `waiting` says "not done yet", and the task is told once it is signed in
   * (as for any sign-in again).
   */
  private async signingIn<T, W>(org: string, id: string, taskId: string, projectId: string, context: SignInContext, doing: string,
    run: () => Promise<T>, waiting: (text: string, meta: { id: string; status: 'waiting'; scopes: string[] }) => W): Promise<T | W> {
    try { return await run(); }
    catch (error) {
      if (!(error instanceof ScopeMissing) || error.account.mcp?.auth !== 'oauth' || !error.scopes.length) throw error;
      const { account, scopes } = error;
      const labels = scopeLabels(scopes).map((s) => s.label);
      const since = Date.now();
      const opened = new Set((await this.cards(taskId)).map((card) => card.id));
      const card = await this.requestReconnect(org, id, taskId, projectId, context.role ?? 'do',
        `${account.label} needs ${scopes.length > 1 ? 'more permissions' : 'one more permission'} ${doing}.`, undefined, scopes);
      if (!opened.has(card.id)) await context.asked?.(card).catch(() => {});
      const deadline = Date.now() + this.signInWaitMs;
      while (Date.now() < deadline && !context.signal?.aborted) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(this.signInPollMs, Math.max(0, deadline - Date.now()))));
        const now = await this.get(org, account.id).catch(() => undefined);
        // Signed in again since it was asked: the account has the new credentials.
        if (now?.status === 'active' && (now.connectedAt ?? 0) > since) {
          try { return await run(); }
          catch (again) { throw again instanceof ScopeMissing ? new ConnectionError(`${account.label} still refused after its sign-in again: `
            + `the permission (${scopes.join(' ').slice(0, 300)}) was not granted. Tell the person; do not ask again.`, 403) : again; }
        }
      }
      const who = account.ownerProjectId ? 'a maintainer of this project' : (account.ownerId && await this.store.userDisplayName(account.ownerId)) || 'its owner';
      return waiting(`Not done yet: ${account.label} needs a permission its sign-in lacks (${labels.join('; ')}). ${who} is asked to sign in again on the card ${card.id} in this task. `
        + 'Do not ask for it again or repeat the call now: continue other work or pause; you are told once they have signed in, then make the same call again.',
        { id: card.id, status: 'waiting', scopes });
    }
  }
  /** A paid tool through Composio Instant: hold a bound on the organization's
   * credit, call, book what Composio says it charged, release the hold. */
  private async executeInstant(c: ServiceConnection, taskId: string, projectId: string, slug: string, args: Record<string, unknown>) {
    if (!await this.instantEnabled()) throw new ConnectionError('Paid tools are switched off on this installation', 409);
    const backend = await this.backend();
    if (!backend.instantSession) throw new ConnectionError('Paid tools are unavailable', 409);
    if (!c.sessionId) { c.sessionId = await this.remote(async () => backend.instantSession!(await this.instantUser(c.organizationId), c.toolkit)); (await this.save(c)); }
    const { holdGeneration, ComputeCreditExhausted } = await import('../world/managed-compute.js');
    const holdId = `instant:${crypto.randomUUID()}`;
    const held = await holdGeneration(this.store, { id: holdId, organizationId: c.organizationId, taskId, provider: 'composio',
      costMicros: INSTANT_CALL_HOLD_MICROS, until: Date.now() + 15 * 60_000, what: `a paid ${c.toolkit} call` })
      .catch((e) => { throw e instanceof ComputeCreditExhausted ? new ConnectionError(e.message, 402) : e; });
    (await this.audit(c, `task:${taskId}`, 'execute', slug));
    let result: unknown;
    try {
      result = await timed('service.action.remote', () => this.remote(async () => {
        try { return await backend.execute(c.sessionId!, slug, args); }
        catch (e) {
          if ((e as { status?: number }).status === 402)
            throw new ConnectionError('The installation’s paid-tools balance at Composio has run out, not your credit: nothing was charged. Try again once the operator has topped it up.', 402);
          throw e;
        }
      }), undefined, toolFailed);
      return result;
    } finally {
      await this.store.countServiceUsage('composio.tool-calls').catch(() => {});
      const charge = (result as { instant_charge?: { amount?: unknown }; log_id?: unknown } | undefined);
      const amount = Number(charge?.instant_charge?.amount);
      if (Number.isFinite(amount) && amount > 0)
        (await this.store.recordUsage({ id: `usage:composio:${typeof charge?.log_id === 'string' ? charge.log_id : crypto.randomUUID()}`,
          organizationId: c.organizationId, projectId, taskId, provider: 'composio', kind: 'agent.cost', quantity: 0, unit: 'request',
          costMicros: Math.round(amount * 1e6), startedAt: Date.now(), endedAt: Date.now(), fundingSource: 'managed', costClassification: 'incurred',
          metadata: { tool: slug, costBasis: 'composio-instant-charge' } }).catch((e) => console.warn(`[karmax] could not book a paid ${c.toolkit} call:`, e)));
      if (held) await this.store.closeComputeHold(holdId).catch(() => undefined);
    }
  }
  /** One bounded MCP session with the account's current credentials. Never retried. */
  private async mcpCall<T>(c: ServiceConnection, taskId: string, run: (client: Awaited<ReturnType<OpenMcp>>) => Promise<T>, eliciting?: ElicitingCalls,
    network?: typeof fetch): Promise<T> {
    let headers: Record<string, string>;
    try {
      headers = c.mcp!.auth === 'github'
        ? { Authorization: `Bearer ${await this.github!.token(this.githubUser(c)!, c.mcp!.githubAccountId!)}` }
        : await connectionHeaders(this.vault, this.target(c), taskId);
    }
    catch { throw new ConnectionError(`Account access expired; reconnect it in ${c.ownerProjectId ? 'Project settings' : 'Settings'} → Connected apps`, 409); }
    let client: Awaited<ReturnType<OpenMcp>> | undefined;
    try {
      client = eliciting || network ? await this.openMcp({ type: c.mcp!.type, url: c.mcp!.url }, headers, undefined, eliciting, network)
        : await this.openMcp({ type: c.mcp!.type, url: c.mcp!.url }, headers);
      return await run(client);
    } catch (e) {
      if (e instanceof ConnectionError) throw e;
      const place = c.ownerProjectId ? 'Project settings' : 'Settings';
      const challenge = authChallenge(client) ?? authChallenge(e);
      // A refusal for a missing permission is the owner's to fix by signing in again (RFC 6750 insufficient_scope).
      const scope = challenge?.scope ?? (InsufficientScopeError.isInstance(e) ? e.requiredScope : undefined);
      if (challenge?.error === 'insufficient_scope' || InsufficientScopeError.isInstance(e) || (challenge?.status === 403 && challenge.scope))
        throw new ScopeMissing(c, scopeList(scope));
      if (challenge?.status === 401) throw new ConnectionError(`Account access expired; reconnect it in ${place} → Connected apps`, 409);
      // The server's own JSON-RPC error (bad arguments, unknown tool): the agent can act on what it says.
      if (ProtocolError.isInstance(e) && (e.code === -32602 || e.code === -32002) && /resource/i.test(e.message))
        throw new ConnectionError(`${c.label} has no such resource: ${e.message.slice(0, 300)}`, 404);
      if (e instanceof ProtocolError) throw new ConnectionError(`The MCP server answered: ${e.message.slice(0, 500)}`, 502);
      throw new ConnectionError('The MCP server could not complete this request. Retry or reconnect the account.', 502);
    } finally { await client?.close().catch(() => {}); }
  }
  private async audit(c: ServiceConnection, principalId: string, action: string, tool?: string) {
    (await this.store.appendAudit({ principalId, action: `connection.${action}`, scopeKey: c.organizationId,
      detail: { connectionId: c.id, toolkit: c.toolkit, ...(tool ? { tool } : {}) } }));
  }
  /** Remove a connection and every secret it holds. */
  private async forget(c: ServiceConnection) {
    (await this.broker.deleteHandle(PREFIX + c.id)); (await this.broker.deleteHandle(MCP_CREDENTIALS + c.id));
    (await this.store.kvDelete(PREFIX + c.id));
  }
  /**
   * A project is being deleted: its own accounts are signed out at the
   * provider and forgotten (one the provider cannot sign out now stays,
   * revoked, until `reconcile` manages to), its tasks' unanswered requests and
   * grants go, and accounts people shared with it stay theirs, unshared.
   */
  async deleteProject(org: string, projectId: string, taskIds: string[]) {
    const tasks = new Set(taskIds);
    for (const c of (await this.all()).filter((candidate) => candidate.organizationId === org)) {
      if (c.ownerProjectId === projectId) {
        try { await this.disconnect(org, c.id, undefined); } catch { /* retried by reconcile */ }
        const after = (await this.get(org, c.id));
        if (!after.accountId) (await this.forget(after));
      } else if (c.taskId && tasks.has(c.taskId) && (!c.ownerId || c.grantedConnectionId)) {
        (await this.forget(c));
      } else if (c.projectIds.includes(projectId)) {
        await this.locked(c.id, async () => {
          const current = (await this.get(org, c.id));
          current.projectIds = current.projectIds.filter((id) => id !== projectId);
          (await this.save(current)); (await this.audit(current, 'system:project-deleted', 'access-changed'));
        });
      }
    }
  }
  /** Durable polling/outbox: a restart retries unfinished auth and undelivered
   * task notifications. Provider callbacks and browser query strings are not proof. */
  async reconcile(resume: (c: ServiceConnection) => Promise<boolean>) {
    await this.markMissingToolkits().catch(() => { /* the next sweep retries */ });
    await this.settleCards(resume).catch(() => { /* the next sweep retries */ });
    await this.reconcileEach(resume);
    await this.settleCards(resume).catch(() => { /* the next sweep retries */ });
  }
  /**
   * One card per task and app, in every record (admin_docs #6: four stacked
   * "reconnect needed" cards for one Gmail server, still up after it
   * connected). Run by every sweep, so records from before this rule are
   * folded on the first one.
   * - An account the task can use answers its cards: one that is the task's own
   *   record tells the agent itself; another (a person's account shared with the
   *   project in Settings, the project's, a parent's) is announced to the agent
   *   here, once, and then the cards go. A sign-in again is answered only by a
   *   sign-in after it was asked: the account it signs in was already there.
   * - Otherwise the newest card (an open one first) stays, with the newest reason.
   * Cards that go are recorded on the one that stays (`supersedes`), and their
   * asks are settled (`connection.resolved`), so For me and the inbox drop them.
   */
  private async settleCards(resume: (c: ServiceConnection) => Promise<boolean>) {
    const all = await this.all();
    const groups = new Map<string, ServiceConnection[]>();
    for (const c of all) if (c.taskId && CARD.includes(c.status)) {
      const key = JSON.stringify([c.organizationId, c.taskId, c.mcp ? `mcp:${c.mcp.url}` : c.toolkit]);
      groups.set(key, [...(groups.get(key) ?? []), c]);
    }
    for (const cards of groups.values()) {
      const { organizationId: org, taskId } = cards[0]!;
      // Most sweeps: one card, and no account of its app anywhere to answer it.
      if (cards.length === 1 && !all.some(a => a.organizationId === org && a.status === 'active' && this.sameApp(cards[0]!, a))) continue;
      const chain = await this.taskChain(taskId!);
      const projectId = (await this.store.getTask(taskId!))?.projectId ?? '';
      // (A person's account its sharing lets this task use without asking, too.)
      const person = await this.personOf(taskId!);
      const accounts = (await __asyncCollections.filter(all, async a => a.organizationId === org && a.status === 'active' && this.sameApp(cards[0]!, a)
        && (this.canUse(a, chain, projectId) || !!(await this.reach(a, { chain, projectId, person }))?.usable)))
        .sort((a, b) => (b.connectedAt ?? b.updatedAt) - (a.connectedAt ?? a.updatedAt));
      const answer = (card: ServiceConnection) => accounts.find(a => !card.reconnects || (a.connectedAt ?? a.updatedAt) > card.createdAt);
      const cardOnly = cards.filter(card => this.onlyCard(card, all));
      const answered = cardOnly.filter(card => answer(card));
      const left = cardOnly.filter(card => !answer(card)).sort((a, b) => b.createdAt - a.createdAt);
      if (answered.length) {
        const own = accounts.find(a => a.taskId === taskId);
        const by = own ?? answer(answered[0]!)!;
        if (own) await this.fold(own, answered, 'active');
        else {
          // Told once, before the cards go: a delivery that fails is retried by
          // the next sweep, and cards already told are not told again.
          const at = by.connectedAt ?? by.updatedAt;
          if (answered.some(c => (c.notifiedAt ?? 0) < at)) {
            if (!await resume({ ...by, taskId, role: answered[0]!.role, notifiedAt: undefined })) continue;
            for (const c of answered) await this.locked(c.id, async () => {
              const current = await this.get(c.organizationId, c.id).catch(() => undefined);
              if (current) { current.notifiedAt = Date.now(); (await this.save(current)); }
            });
          }
          await this.fold(undefined, answered, 'active', by.id);
        }
      }
      if (left.length > 1) {
        const keep = left.find(c => OPEN.includes(c.status)) ?? left[0]!;
        await this.fold(keep, left.filter(c => c !== keep), 'superseded', keep.id, left[0]!.why);
      }
    }
  }
  /** A card that is only a request: never an account someone else relies on
   * (one that was connected, shared with projects, or granted to other tasks). */
  private onlyCard(c: ServiceConnection, all: ServiceConnection[]) {
    return !c.connectedAt && !(c.projectIds.length && !c.ownerProjectId) && !all.some(o => o.grantedConnectionId === c.id);
  }
  /**
   * Cards that go: signed out at the provider (an unfinished sign-in may hold
   * an account there) and forgotten, their asks settled. `into`, the task's
   * record that stays, lists them; `connectionId` is what replaced them.
   */
  private async fold(into: ServiceConnection | undefined, gone: ServiceConnection[], status: 'active' | 'superseded',
    connectionId = into?.id, why?: string) {
    const folded: string[] = [];
    for (const g of [...gone].sort((a, b) => a.createdAt - b.createdAt)) {
      const went = await this.locked(g.id, async () => {
        const c = await this.get(g.organizationId, g.id).catch(() => undefined);
        if (!c || !CARD.includes(c.status) || !this.onlyCard(c, (await this.all()))) return false;
        if (c.accountId) await this.signOut(c, c.accountId);
        (await this.forget(c));
        (await this.store.appendEvent({ taskId: c.taskId!, type: 'connection.resolved', ts: Date.now(),
          payload: { requestId: c.id, connectionId, status } }));
        return true;
      }).catch(() => false);
      if (went) folded.push(g.id, ...(g.supersedes ?? []));
    }
    if (!into || !folded.length) return;
    await this.locked(into.id, async () => {
      const c = await this.get(into.organizationId, into.id).catch(() => undefined);
      if (!c) return;
      c.supersedes = [...new Set([...(c.supersedes ?? []), ...folded])];
      if (why !== undefined) c.why = why;
      (await this.save(c));
    });
  }
  private async reconcileEach(resume: (c: ServiceConnection) => Promise<boolean>) {
    for (const c of (await this.all())) {
      try {
        let current = c.status === 'connecting' ? await this.refresh(c.organizationId, c.id) : c;
        if (c.status === 'disconnected' && c.accountId && (c.ownerId || c.ownerProjectId)) {
          try { await this.disconnect(c.organizationId, c.id, c.ownerId); } catch { /* local revocation already succeeded; retry cleanup next sweep */ }
          current = (await this.get(c.organizationId, c.id));
        }
        // A sign-in again whose account did not take it yet, or old sign-ins the provider kept.
        if (current.reconnects && current.status === 'active' && !current.grantedConnectionId) current = await this.adopt(current);
        if (current.retiring?.length) await this.retire(current);
        // An owner's own sign-in again that never completed leaves nothing behind.
        if (current.reconnects && !current.taskId && ['expired', 'denied', 'disconnected'].includes(current.status)) {
          if (current.accountId) await this.signOut(current, current.accountId);
          (await this.forget(current)); continue;
        }
        // A deleted project's account, signed out at the provider at last.
        if (current.ownerProjectId && !current.accountId && !(await this.store.getProject(current.ownerProjectId))) {
          (await this.forget(current)); continue;
        }
        if (current.taskId && !current.notifiedAt && ['active', 'expired', 'disconnected', 'denied'].includes(current.status)) {
          if (await resume(current)) { const latest = (await this.get(current.organizationId, current.id));
            if (latest.status === current.status) { latest.notifiedAt = Date.now(); (await this.save(latest)); } }
        }
      } catch { /* retry transient provider/delivery failures on the next sweep */ }
    }
  }
}
