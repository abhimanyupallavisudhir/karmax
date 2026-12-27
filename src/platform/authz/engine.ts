/**
 * The permission engine: one function answers "can X do Y, and if not, why?"
 * (wiki features/permission-engine, SPEC §8.7).
 *
 *   authorize(principal, action, resource, context) → { allow, reasons, missing?, whoCanGrant? }
 *
 * Every access decision tavya makes goes through it: the gateway's route gate,
 * each platform tool, the decisions people and agents take on requests, owner-
 * only personal items, calling an Authorizer, and the flags the console shows
 * buttons by (so what is shown and what works cannot disagree). The principal
 * is resolved once (principal.ts); each action is judged by one rule (rules/).
 *
 * The capability step is `TokenAuthority.check`, which only this module calls:
 * it verifies the bearer on every use (revocation by another replica bites at
 * once), matches the capability and fences the scope.
 */
import type { Store } from '../../store/db.js';
import type { AuthorizationService } from '../authorization.js';
import { allows, type Capability } from '../capabilities.js';
import { CapabilityError } from '../errors.js';
import type { FenceCause, ScopedToken, TokenAuthority } from '../tokens.js';
import { allowed, refused, step, type Decision } from './decision.js';
import { isPublicPrincipal, resolvePrincipal, type AnyPrincipal, type Principal } from './principal.js';
import { DECIDE_IN_BROWSER, DECIDING_ACTIONS, confirmsOwnTask, presenceRefusal, refusedForPresence, undecidingPerson } from './presence.js';
import { PUBLIC_READ, publicReadRule } from './rules/public.js';
import { recordShadow, type ShadowOutcome } from './shadow.js';

export type Scope = { projectId?: string; taskId?: string; organizationId?: string;
  audience?: ScopedToken['audience']; executionId?: string; worldGeneration?: number };

/** What the capability step answers, in the shape callers of `TokenAuthority.check` always had. */
export interface CapabilityCheck { ok: boolean; record?: ScopedToken; reason?: string; missing?: Capability; fence?: FenceCause }

export interface EngineDeps {
  store?: Store;
  tokens: TokenAuthority;
  authorization?: AuthorizationService;
}

/** Cost of the engine, measured where it runs (`GET /api/authorization/engine`). */
export interface EngineStats { calls: number; totalMs: number; maxMs: number; byAction: Record<string, { calls: number; totalMs: number }> }

/** A rule judges one kind of action. It may ask the engine anything, including other rules. */
export type Rule<A = unknown> = (engine: AuthorizationEngine, principal: Principal, action: A, context: RuleContext) => Promise<Decision>;
export interface RuleContext { scope: Scope }

export class AuthorizationEngine {
  readonly stats: EngineStats = { calls: 0, totalMs: 0, maxMs: 0, byAction: {} };
  private rules = new Map<string, Rule<any>>();
  private requestRules = new Map<string, Rule<any>>();

  constructor(readonly deps: EngineDeps) {}

  get store(): Store | undefined { return this.deps.store; }
  get tokens(): TokenAuthority { return this.deps.tokens; }
  get authorization(): AuthorizationService | undefined { return this.deps.authorization; }

  /** Teach the engine a kind of action (rules/index.ts registers them all). */
  register<A>(kind: string, rule: Rule<A>): this {
    this.rules.set(kind, rule as Rule<any>);
    return this;
  }

  /** Teach the engine who decides one more kind of request (`decide-request` with this `type`). */
  registerRequest<A>(type: string, rule: Rule<A>): this {
    this.requestRules.set(type, rule as Rule<any>);
    return this;
  }

  requestRule(type: string): Rule<any> | undefined { return this.requestRules.get(type); }

  /** The principal a bearer is, verified now; undefined when it is not valid. */
  async principal(bearer: string): Promise<Principal | undefined> {
    const token = await this.deps.tokens.verify(bearer);
    return token ? resolvePrincipal(this.deps.store, token, bearer) : undefined;
  }

  /** The principal a verified token is (its bearer, when known, keeps capability checks live). */
  principalOf(token: ScopedToken, bearer?: string): Promise<Principal> {
    return resolvePrincipal(this.deps.store, token, bearer);
  }

  /**
   * The one decision function. `action` is a capability (`task:edit`) or a
   * named action a rule judges (`{ kind: 'decide-request', … }`).
   */
  async authorize(principal: AnyPrincipal | string, action: Capability | { kind: string }, scope: Scope = {}): Promise<Decision> {
    const started = performance.now();
    const kind = typeof action === 'string' ? 'capability' : action.kind;
    try {
      const resolved = typeof principal === 'string' ? await this.principal(principal) : principal;
      if (!resolved) return refused([step('principal', false, 'the token is not valid (signed out, revoked or expired)')],
        { text: 'a valid sign-in' });
      // What anyone may read is the same for everyone, signed in or not.
      if (typeof action !== 'string' && action.kind === PUBLIC_READ) return await publicReadRule(this, resolved, action as never, { scope });
      // Fail closed: the public principal holds no capability and reaches no other rule.
      if (isPublicPrincipal(resolved)) return refused([step('principal', false, 'anyone not signed in may only read what is public')],
        { text: 'a sign-in' });
      if (typeof action === 'string') return await this.capability(resolved, action, scope);
      // What only a person decides, a token standing for them never does: only their browser (presence.ts, #1816).
      // Save a Review its own credential asked for: whoever created a task confirms it (confirmsOwnTask).
      if (DECIDING_ACTIONS.has(action.kind) && undecidingPerson(resolved)
        && !(this.store && await confirmsOwnTask(this.store, resolved, action as never))) return presenceRefusal(resolved);
      const rule = this.rules.get(action.kind);
      if (!rule) throw new Error(`no authorization rule for ${action.kind}`);
      return await rule(this, resolved, action, { scope });
    } finally {
      const ms = performance.now() - started;
      this.stats.calls++; this.stats.totalMs += ms; this.stats.maxMs = Math.max(this.stats.maxMs, ms);
      const entry = this.stats.byAction[kind] ??= { calls: 0, totalMs: 0 };
      entry.calls++; entry.totalMs += ms;
    }
  }

  /** `authorize`, thrown as a 403 when refused; the verified token when allowed. */
  async require(principal: AnyPrincipal | string, action: Capability | { kind: string }, scope: Scope = {}): Promise<Decision> {
    const decision = await this.authorize(principal, action, scope);
    if (!decision.allow) throw new CapabilityError(refusalText(decision), refusedForPresence(decision) ? { code: DECIDE_IN_BROWSER } : {});
    return decision;
  }

  /** A refusal's 403 message, in words `reader` may see (#1102). */
  async refusal(reader: Principal | undefined, decision: Decision): Promise<string> {
    const { refusalMessage } = await import('./explain.js');
    return refusalMessage(this, reader, decision);
  }

  /** The decision path in words, for `reader` (`GET /api/authorization/explain`). */
  async explain(reader: Principal | undefined, decision: Decision) {
    const { explain } = await import('./explain.js');
    return explain(this, reader, decision);
  }

  /**
   * The capability step, in its historical shape: whether the bearer holds
   * `capability` in `scope` now. Every caller that only needs that asks here.
   */
  async check(bearer: string, capability: Capability, scope?: Scope): Promise<CapabilityCheck> {
    const started = performance.now();
    try { return await this.deps.tokens.check(bearer, capability, scope); }
    finally {
      const ms = performance.now() - started;
      this.stats.calls++; this.stats.totalMs += ms; this.stats.maxMs = Math.max(this.stats.maxMs, ms);
      const entry = this.stats.byAction.capability ??= { calls: 0, totalMs: 0 };
      entry.calls++; entry.totalMs += ms;
    }
  }

  /**
   * A refused check in words for its bearer (refusal-words.ts): a person's
   * session gets what they can't do, where and who can fix it; anyone else the
   * precise reason. Computed only for a refusal someone will read.
   */
  async refusalWords(bearer: string, capability: Capability, scope: Scope | undefined, checked: CapabilityCheck): Promise<string> {
    const { refusalWords } = await import('./refusal-words.js');
    return refusalWords(this, bearer, capability, scope, checked);
  }

  /** `check`, thrown as a 403 worded for its bearer when refused; the token record when allowed. */
  async requireCapability(bearer: string, capability: Capability, scope?: Scope): Promise<ScopedToken> {
    const checked = await this.check(bearer, capability, scope);
    if (checked.ok) return checked.record!;
    throw new CapabilityError(await this.refusalWords(bearer, capability, scope, checked),
      { detail: checked.reason ?? `missing capability ${capability}`, ...(checked.missing ? { missing: checked.missing } : {}) });
  }

  /** Whether the bearer holds `capability` in `scope` (a flag for the console, or a guard). */
  async can(bearer: string, capability: Capability, scope?: Scope): Promise<boolean> {
    return (await this.check(bearer, capability, scope)).ok;
  }

  /**
   * The organization's members who now hold every capability of any one of
   * `alternatives` (in its project, else organization-wide), as principals:
   * who could decide or grant something, for `whoCanGrant`.
   */
  async holders(organizationId: string, alternatives: Array<{ capabilities: Capability[]; projectId?: string }>): Promise<string[]> {
    const { store, authorization } = this.deps;
    if (!store || !authorization) return [];
    const holders: string[] = [];
    for (const { userId } of await store.listOrganizationMemberships(organizationId)) {
      for (const { capabilities, projectId } of alternatives) {
        const held = await authorization.capabilities(`user:${userId}`, projectId, organizationId);
        if (capabilities.every((capability) => allows(held, capability))) { holders.push(`user:${userId}`); break; }
      }
    }
    return holders;
  }

  /** Principals in words: "Ada Owner, Grace Admin or 3 others". */
  async names(principals: string[]): Promise<string | undefined> {
    if (!this.deps.store || !principals.length) return undefined;
    const { decidersText } = await import('../decision-maker.js');
    return decidersText(this.deps.store, principals);
  }

  /** A refusal completed with who could allow it (only computed for refusals: it reads every member). */
  async withGrantors(decision: Decision, principals: () => Promise<string[]>): Promise<Decision> {
    if (decision.allow) return decision;
    const whoCanGrant = decision.whoCanGrant ?? await principals();
    const whoCanGrantText = decision.whoCanGrantText ?? await this.names(whoCanGrant);
    return { ...decision, ...(whoCanGrant.length ? { whoCanGrant } : {}), ...(whoCanGrantText ? { whoCanGrantText } : {}) };
  }

  private async capability(principal: Principal, capability: Capability, scope: Scope): Promise<Decision> {
    const checked = principal.bearer ? await this.check(principal.bearer, capability, scope)
      : { ok: false, reason: 'no bearer to check' } as CapabilityCheck;
    const where = scope.projectId ? `{project:${scope.projectId}}` : scope.taskId ? `{task:${scope.taskId}}`
      : scope.organizationId ? `{organization:${scope.organizationId}}` : 'the installation';
    const reasons = [step('principal', true, describePrincipal(principal)),
      step('capability', checked.ok, checked.ok ? `${capability} is held in ${where}`
        : `${checked.missing ? `${capability} is not held in ${where}` : checked.reason ?? `${capability} is refused`}`)];
    if (checked.ok) return allowed(...reasons);
    const decision = refused(reasons, { ...(checked.missing ? { capability: checked.missing } : {}), text: checked.reason ?? `missing ${capability}` });
    // Who could grant it: the organization's members who hold it there now (anyone who holds a permission may grant it, #1093).
    const organizationId = scope.organizationId ?? (scope.projectId ? await this.deps.store?.projectOrganizationAsync(scope.projectId)
      : scope.taskId ? await this.deps.store?.taskProjectIdAsync(scope.taskId).then((id) => id ? this.deps.store?.projectOrganizationAsync(id) : undefined) : undefined)
      ?? principal.token.organizationId;
    const projectId = scope.projectId ?? (scope.taskId ? await this.deps.store?.taskProjectIdAsync(scope.taskId) : undefined);
    if (!checked.missing || !organizationId) return decision;
    return this.withGrantors(decision, async () => (await this.holders(organizationId, [{ capabilities: [capability], ...(projectId ? { projectId } : {}) }]))
      .filter((holder) => holder !== principal.id));
  }

  /**
   * Shadow mode (the behaviour-preserving migration): judge with the engine,
   * compare with the code it replaces, and record any disagreement. The
   * engine's answer is the one used; `legacy` is only measured. The outcome
   * says why the engine decided — the principal's kind, the rules of its path
   * and the capability it missed — as ids only: a reason's words may name
   * people and resources, so they are never recorded.
   */
  async shadow(site: string, principal: Pick<Principal, 'kind'>, decision: Decision, legacy: () => Promise<boolean>,
    detail: Record<string, unknown> = {}): Promise<Decision> {
    if (!shadowEnabled()) return decision;
    let old: boolean;
    try { old = await legacy(); } catch { old = false; }
    const outcome: ShadowOutcome = { site, engine: decision.allow, legacy: old, at: Date.now(), detail: { ...detail,
      principal: principal.kind, rules: decision.reasons.map((reason) => reason.rule),
      ...(decision.missing?.capability ? { missing: decision.missing.capability } : {}) } };
    await recordShadow(outcome, this.deps.authorization, this.deps.store);
    return decision;
  }
}

/** The principal in words (names are filled in by `explain`). */
export function describePrincipal(principal: AnyPrincipal): string {
  switch (principal.kind) {
    case 'public': return 'anyone (not signed in, or without access)';
    case 'person': return `{user:${principal.person}}${!principal.interactive ? ' (through an agent)' : principal.decides ? '' : ' (through a token)'}`;
    case 'task-agent': return `{task:${principal.taskId}}'s ${principal.participant && principal.participant !== 'do' ? principal.participant : 'agent'} acts for {user:${principal.person}}`;
    case 'avatar': return principal.taskId
      ? `{task:${principal.taskId}} is a fork of {avatar:${principal.avatarId}}${principal.calledFor ? ` called for {user:${principal.calledFor}}` : ''}`
      : `{avatar:${principal.avatarId}}`;
    case 'no-person-task': return `{task:${principal.taskId}} acts for no person`;
    default: return 'tavya';
  }
}

/** A refusal's message: what failed, and who can. */
export function refusalText(decision: Decision): string {
  const failed = decision.reasons.filter((reason) => !reason.ok).map((reason) => reason.text).join('; ');
  return `${failed || decision.missing?.text || 'not allowed'}${decision.whoCanGrantText ? `. ${decision.whoCanGrantText} can.` : ''}`;
}

/**
 * Shadow comparisons run in tests (vitest.config.ts) and on staging (`KARMAX_INSTANCE=staging`, or
 * `KARMAX_AUTHZ_SHADOW=1` anywhere); off elsewhere: they double the cost of the sites they compare.
 * `KARMAX_AUTHZ_SHADOW=0` turns them off on staging too.
 */
export function shadowEnabled(): boolean {
  const value = process.env.KARMAX_AUTHZ_SHADOW;
  if (value === '1' || value === 'true') return true;
  if (value === '0' || value === 'false') return false;
  return process.env.KARMAX_INSTANCE === 'staging';
}
