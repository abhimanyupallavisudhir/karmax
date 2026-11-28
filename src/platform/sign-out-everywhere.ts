import type { Store } from '../store/db.js';
import type { AppGrant, AppGrants } from '../auth/app-grants.js';
import { ChatLinks } from '../integrations/chat-links.js';
import type { KarmaxApi, StoppingTask } from './api.js';

/**
 * "Sign out everywhere" (SPEC §8.2, wiki features/sign-out-everywhere): one
 * action that ends every way of acting as a person and stops every task
 * acting for them, for when someone may have had their signed-in session.
 *
 * Who may, and what ends:
 * - **The person themselves, or an installation administrator** (`user:write`
 *   on the installation, for a compromised account): everything, everywhere —
 *   browser, desktop and phone-app sessions, CLI and MCP sign-ins with their
 *   refresh tokens, personal tokens, push devices, linked chat accounts — and
 *   every task, series and armed trigger acting for them.
 * - **An organization's administrator**: only what is that organization's —
 *   the delegations of tasks there, the tokens scoped to it, sign-ins limited
 *   to it, and chat accounts linked through its bots. A person's sessions span
 *   every organization they belong to, so one organization's administrator
 *   does not end them (that would sign them out of organizations the
 *   administrator has no say in). Sessions cannot be refused for one
 *   organization alone either; they need not be: every request is authorized
 *   against the person's live membership, so removing them from the
 *   organization is what cuts a compromised account off from it.
 *
 * Sessions and tokens go first, so nothing new can be authorized while the
 * delegations are being revoked. The delegations are revoked through the same
 * path as a revocation by hand (`KarmaxApi.withdrawPersonDelegations`).
 */
export interface SignOutScope {
  /** The person signed out. */
  userId: string;
  /** Who did it: themselves (`user:<them>`), or an administrator. */
  by: string;
  /** An organization's administrator: only what is this organization's.
   * Undefined: the person themselves or an installation administrator, everything. */
  organizationId?: string;
}

export interface SignOutPreview {
  /** Signed-in sessions (browsers, desktop and phone apps); 0 for an organization. */
  sessions: number;
  /** CLI and MCP sign-ins and personal tokens. */
  apps: number;
  /** What stops: series, triggers and tasks under way (runs and sub-tasks folded in). */
  stopping: StoppingTask[];
  /** How many tasks stop, with the runs and sub-tasks folded into `stopping`. */
  total: number;
}

export interface SignOutResult {
  sessions: number;
  apps: number;
  tokens: number;
  delegations: number;
  devices: number;
  chatLinks: number;
  /** Tasks that stop (series, triggers, tasks under way) and those disarmed. */
  stopped: string[];
  disarmed: string[];
}

export interface SignOutDeps {
  store: Store;
  api: KarmaxApi;
  grants: AppGrants;
  /** Without one (an installation without sign-in) there are no sessions. */
  identity?: { userSessionCount(userId: string): Promise<number>; revokeUserSessions(userId: string): Promise<void> };
}

export class SignOutEverywhere {
  constructor(private deps: SignOutDeps) {}

  async preview(scope: SignOutScope): Promise<SignOutPreview> {
    const [sessions, grants, automations] = await Promise.all([
      scope.organizationId ? 0 : this.deps.identity?.userSessionCount(scope.userId) ?? 0,
      this.grantsEnded(scope),
      this.deps.api.personAutomations(scope.userId, scope.organizationId ? { organizationId: scope.organizationId } : 'everywhere'),
    ]);
    // A phone app's grant is its console session: counted once, as a session.
    return { sessions, apps: grants.filter((grant) => grant.kind !== 'app').length, ...automations };
  }

  async run(scope: SignOutScope): Promise<SignOutResult> {
    const { store } = this.deps;
    let sessions = 0;
    if (!scope.organizationId) {
      sessions = (await this.deps.identity?.userSessionCount(scope.userId)) ?? 0;
      // The sessions' tokens are revoked with them (the gateway's listener).
      (await this.deps.identity?.revokeUserSessions(scope.userId));
    }
    const grants = (await this.grantsEnded(scope));
    for (const grant of grants) (await this.deps.grants.revoke(grant.id, scope.userId));
    const tokens = (await store.revokeUserScopedTokens(scope.userId, scope.organizationId));
    const where = scope.organizationId ? { organizationId: scope.organizationId } : 'everywhere' as const;
    const withdrawn = (await this.deps.api.withdrawPersonDelegations(scope.userId, scope.by, where));
    const devices = scope.organizationId ? 0 : (await store.deletePushSubscriptionsOf(scope.userId));
    const links = new ChatLinks(store);
    let chatLinks = 0;
    for (const link of (await links.forUser(scope.userId))) {
      if (scope.organizationId && link.organizationId !== scope.organizationId) continue;
      (await links.remove(link));
      chatLinks++;
    }
    const result: SignOutResult = { sessions, apps: grants.filter((grant) => grant.kind !== 'app').length, tokens,
      delegations: withdrawn.delegations, devices, chatLinks, stopped: withdrawn.stopped, disarmed: withdrawn.disarmed };
    const { stopped, disarmed, ...counts } = result;
    (await store.appendAudit({ principalId: scope.by, action: 'user.signed-out-everywhere',
      ...(scope.organizationId ? { scopeKey: `organization:${scope.organizationId}` } : {}),
      detail: { userId: scope.userId, ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        ...counts, stopped: stopped.length, disarmed: disarmed.length, tasks: stopped.slice(0, 200) } }));
    return result;
  }

  /** The app sign-ins it ends: all of them, or for an organization's
   * administrator, those limited to their organization (one that reaches
   * further is the person's, not the organization's). */
  private async grantsEnded(scope: SignOutScope): Promise<AppGrant[]> {
    const grants = (await this.deps.grants.list(scope.userId));
    if (!scope.organizationId) return grants;
    const projects = new Set((await this.deps.store.listOrganizationProjects(scope.organizationId)).map((project) => project.id));
    return grants.filter(({ ceiling }) => !!ceiling
      && (ceiling.organizationId ? ceiling.organizationId === scope.organizationId
        : !!ceiling.projectIds?.length && ceiling.projectIds.every((id) => projects.has(id))));
  }
}
