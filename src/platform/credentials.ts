/**
 * Credential policy (SPEC §7 auth + §9 overlays): the user orders every auth source
 * — specific config-home logins, the ambient login, and API keys — by precedence
 * and can enable/disable each, at global / project / task scope with the lower scope
 * overriding the higher. The account coordinator (§6.2) then leases in that order,
 * skipping disabled (and exhausted) credentials.
 *
 * Pure module: enumeration takes plain data (gathered by the caller from
 * ConfigHomeManager / env / the broker) and resolution is a pure function, so both
 * are trivially testable and safe to import anywhere.
 */
import { openCodeSubscription } from '../agent/provider-registry.js';

export type Provider = string;
export type CredKind = 'login' | 'ambient' | 'key';

export interface Credential {
  /** Stable id: login:<prov>:<acct> | ambient:<prov> | key:<prov> | key:handle:<h>. */
  key: string;
  provider: Provider;
  kind: CredKind;
  label: string;
  /** For login/ambient — the CLAUDE_CONFIG_DIR / CODEX_HOME to run under. */
  configHome?: string;
  /** For a broker-backed API key — the handle to resolve JIT. */
  apiKeyHandle?: string;
  /** Model vendor carried by a model-agnostic harness login (for example xAI). */
  modelProvider?: string;
  /** For a login — the account name. */
  account?: string;
  /** A person's own login that another of their organizations holds: that one's id. */
  elsewhere?: string;
}

/** A per-scope policy layer. `order` (partial or full) sets precedence; `on`/`off`
 *  flip a credential's enablement, overriding higher scopes + the default. */
export interface CredPolicy {
  order?: string[];
  on?: string[];
  off?: string[];
}

/** A policy as stored or sent, made canonical. Policies saved before
 * explanation models were retired may hold `explainerOnly`: keys kept out of
 * agent sessions. That is exactly what `off` means now, so they read as off. */
export function normalizePolicy(raw: unknown): CredPolicy {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const value = raw as Record<string, unknown>;
  const list = (field: unknown) => Array.isArray(field) ? field.filter((item): item is string => typeof item === 'string') : undefined;
  const order = list(value.order), on = list(value.on), legacy = list(value.explainerOnly) ?? [];
  const off = [...new Set([...(list(value.off) ?? []), ...legacy.filter((key) => !on?.includes(key))])];
  return {
    ...(order ? { order } : {}),
    ...(on ? { on } : {}),
    ...(off.length || value.off !== undefined ? { off } : {}),
  };
}

export interface CredentialSources {
  /** Tenant that owns every source in this set. */
  organizationId?: string;
  /** ConfigHomeManager.list() output. */
  logins: { provider: string; account: string; path: string; loggedIn: boolean; modelProvider?: string }[];
  /** Ambient (~/.claude / ~/.codex) login present? */
  ambient: Record<string, boolean>;
  /** Resolved ambient homes. Optional keeps pure callers/tests backwards compatible. */
  ambientHomes?: Record<string, string | undefined>;
  /** Model vendor represented by a model-agnostic ambient login, when detectable. */
  ambientModelProviders?: Record<string, string | undefined>;
  /** ANTHROPIC_API_KEY / OPENAI_API_KEY present in the environment? */
  envKeys: Record<string, boolean>;
  /** Broker-registered API-key handles (e.g. "claude:work"). */
  handles: string[];
}

/** The credential key of a login (the personal organization's predate organizations). */
export function loginKey(organizationId: string, provider: string, account: string): string {
  return organizationId === 'org_personal' ? `login:${provider}:${account}` : `login:${organizationId}:${provider}:${account}`;
}

/** A credential as an organization's pages name it: its own by its key; a
 * person's login that another organization holds, only by its provider
 * (`elsewhere:claude`): its name, its plan and what is left of it are theirs. */
export function shownCredential(key: string, organizationId: string): string {
  const [kind, ...rest] = key.split(':');
  // login:<provider>:<account>, or login:<organization>:<provider>:<account>.
  if (kind !== 'login' || rest.length < 2 || rest.length > 3) return key;
  const holder = rest.length === 2 ? 'org_personal' : rest[0];
  return holder === organizationId ? key : `elsewhere:${rest.at(-2)}`;
}

/** Enumerate every usable credential from the gathered sources. */
export function enumerateCredentials(s: CredentialSources): Credential[] {
  const out: Credential[] = [];
  const organizationId = s.organizationId ?? 'org_personal';
  for (const l of s.logins) {
    if (!l.loggedIn || !l.provider) continue;
    const key = loginKey(organizationId, l.provider, l.account);
    out.push({
      key,
      provider: l.provider,
      kind: 'login',
      // A subscription signed in through OpenCode is named for what the
      // person added (copilot:work), as Claude and Codex logins are.
      label: l.provider === 'opencode' && openCodeSubscription(l.modelProvider)
        ? `${openCodeSubscription(l.modelProvider)!.slug}:${l.account}`
        : `${l.provider}:${l.account}${l.modelProvider ? ` (${l.modelProvider})` : ''}`,
      configHome: l.path,
      account: l.account,
      ...(l.modelProvider ? { modelProvider: l.modelProvider } : {}),
    });
  }
  for (const [provider, present] of Object.entries(s.ambient)) {
    const modelProvider = s.ambientModelProviders?.[provider];
    if (present) out.push({
      key: `ambient:${provider}`,
      provider,
      kind: 'ambient',
      label: `${provider} (ambient login${modelProvider ? ` · ${modelProvider}` : ''})`,
      configHome: s.ambientHomes?.[provider],
      ...(modelProvider ? { modelProvider } : {}),
    });
  }
  for (const [provider, present] of Object.entries(s.envKeys)) {
    if (present) out.push({ key: `key:${provider}`, provider, kind: 'key', label: `${provider} API key (environment)` });
  }
  for (const h of s.handles) {
    const prov = h.split(':')[0] ?? '';
    if (!prov) continue;
    out.push({
      key: `key:handle:${h}`,
      provider: prov,
      kind: 'key',
      label: `API key: ${h}`,
      apiKeyHandle: h,
      account: h.split(':').at(-1),
    });
  }
  return out;
}

/** Default enablement, given the full set: subscriptions/logins ON; API keys OFF
 *  *when a subscription exists for that provider* (so a stray/dead env key never
 *  shadows a working subscription) — but ON when a key is the ONLY credential for
 *  its provider (so a key-only setup still works out of the box). */
export function defaultEnabled(c: Credential, all: Credential[]): boolean {
  if (c.kind !== 'key') return true;
  const hasSubscription = all.some((x) => x.provider === c.provider && x.kind !== 'key');
  return !hasSubscription;
}

/** Default precedence: specific logins first, then the ambient login, then keys —
 *  and within a kind, stable by label. */
function defaultRank(c: Credential): number {
  return c.kind === 'login' ? 0 : c.kind === 'ambient' ? 1 : 2;
}

/** Is a credential enabled under the resolved policy (task → project → global →
 *  default)? A lower scope's on/off overrides a higher one. */
export function isEnabled(key: string, layers: { global?: CredPolicy; project?: CredPolicy; task?: CredPolicy }, def: boolean): boolean {
  for (const L of [layers.task, layers.project, layers.global]) {
    if (L?.on?.includes(key)) return true;
    if (L?.off?.includes(key)) return false;
  }
  return def;
}

/**
 * The effective, ENABLED credentials in precedence order (highest first). `order`
 * from the lowest scope that sets it wins; enablement resolves per-credential with
 * the lower scope overriding. Credentials not named in `order` keep the default rank
 * (appended after ordered ones, stable by kind then label).
 */
export function resolveCredentials(
  all: Credential[],
  layers: { global?: CredPolicy; project?: CredPolicy; task?: CredPolicy },
): Credential[] {
  const order = layers.task?.order ?? layers.project?.order ?? layers.global?.order;
  const rankOf = (c: Credential): [number, number, string] => {
    const idx = order ? order.indexOf(c.key) : -1;
    return idx >= 0 ? [0, idx, c.key] : [1, defaultRank(c), c.label];
  };
  return all.filter((c) => isEnabled(c.key, layers, defaultEnabled(c, all))).sort((a, b) => {
    const [ra0, ra1, ra2] = rankOf(a);
    const [rb0, rb1, rb2] = rankOf(b);
    return ra0 - rb0 || ra1 - rb1 || (typeof ra2 === 'string' ? ra2.localeCompare(rb2 as string) : 0);
  });
}

/** The ordered, enabled credentials for one provider (the lease allow-list). */
export function credentialsForProvider(
  all: Credential[],
  provider: Provider,
  layers: { global?: CredPolicy; project?: CredPolicy; task?: CredPolicy },
): Credential[] {
  return resolveCredentials(all, layers).filter((c) => c.provider === provider);
}
