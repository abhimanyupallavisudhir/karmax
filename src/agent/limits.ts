/**
 * Usage/session-limit detection + reset-time resolution (SPEC §6.2).
 *
 * `classifyLimitError` is PURE (a string parse) so the deterministic workflow can
 * decide whether a failed turn hit a quota limit. `resetAtFromHint` does the
 * wall-clock/timezone math that turns a human-readable "resets 3:45pm" hint into
 * an absolute instant — it takes `nowMs` explicitly so it stays testable and is
 * only ever called from an activity (never the workflow sandbox).
 *
 * Ground truth (verified against Claude Code docs, 2026-07):
 *   - Subscription (Max/Pro) limits surface only as human-readable strings, e.g.
 *     "You've hit your session limit · resets 3:45pm",
 *     "You've hit your weekly limit · resets Mon 12:00am",
 *     "You've hit your Opus limit · resets 3:45pm".
 *     There is NO machine timestamp and NO quota API — hence parse-with-fallback.
 *   - API-key paths surface a 429 (with retry-after/-reset headers upstream if we
 *     ever thread them through); classification still works off the message.
 */
import { BRAND } from '../domain/brand.js';
import type { UsageResult } from './usage.js';
import type { Provider } from '../domain/types.js';

export type LimitWindow = '5h' | 'weekly' | 'model';
export type ProviderFailureKind = 'quota' | 'credential';

export type ProviderFailureSource = 'structured' | 'message';

/** Secret-safe subset of a provider's native error envelope. Raw envelopes are
 * deliberately never persisted: they can contain Authorization headers, OAuth
 * tokens, request bodies, and account identifiers. */
export interface ProviderNativeDiagnostic {
  message?: string;
  code?: string;
  status?: number;
  requestId?: string;
  model?: string;
  operation?: string;
  /** App-server explicitly says this notification is non-terminal. */
  willRetry?: boolean;
  retryAttempt?: number;
  retryMax?: number;
}

export interface LimitClassification {
  limited: boolean;
  window?: LimitWindow;
  /** Human-readable reset hint extracted from the error, e.g. "3:45pm", "Mon 12:00am". */
  resetHint?: string;
  /** e.g. the model name for a model-specific limit ("opus"). */
  note?: string;
  /** A HARD failure that won't self-recover on a timer — billing/credit exhaustion
   *  or bad auth (typical of an API key out of funds). These escalate to a human
   *  (fund/fix the key) rather than parking for a refresh. */
  hard?: boolean;
  /** Why this account is unavailable. Both categories use the same account-rotation
   *  path, but credential failures always need human attention. */
  kind?: ProviderFailureKind;
  provider?: ProviderFailureMetadata['provider'];
  diagnostic?: ProviderNativeDiagnostic;
  /** Unconfirmed sandbox report: the task waits, the shared login is untouched. */
  taskScoped?: boolean;
}

/** Serializable metadata carried through Temporal ApplicationFailure.details.
 * Provider adapters produce this before human-readable wording is flattened. */
export interface ProviderFailureMetadata {
  kind: ProviderFailureKind;
  permanence: 'hard' | 'transient';
  provider?: Provider;
  source: ProviderFailureSource;
  window?: LimitWindow;
  resetHint?: string;
  note?: string;
  /** Whitelisted provider-native fields suitable for logs and durable history. */
  diagnostic?: ProviderNativeDiagnostic;
  /** `task`: reported from inside a sandbox and not confirmed by the host, so it
   * may make this task wait but must not change the shared login's availability. */
  scope?: 'task';
}

/** A provider-originated account failure. It remains a normal Error to adapters,
 * but preserves routing metadata until the activity serializes it for Temporal. */
export class ProviderFailure extends Error {
  readonly metadata: ProviderFailureMetadata;

  constructor(message: string, metadata: ProviderFailureMetadata) {
    super(message);
    this.name = 'ProviderFailure';
    this.metadata = metadata;
  }
}

/** An error envelope received on the provider protocol, not local bootstrap or
 * sandbox transport. Only adapters at that boundary may apply this tag. */
export class ProviderStreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderStreamError';
  }
}

/**
 * A failed turn in the words of the agent's harness or its model provider
 * ("Claude Agent SDK turn failed (error_during_execution): No conversation
 * found…", "Claude provider invalid_request: Prompt is too long"), passed on
 * by the adapter's one throw site for each kind. Its error reports are told
 * apart by those words (error-reports.ts RELAYED), or every refusal Claude
 * Code relays is one bug (tavya-error e3bd1d135d18dce3 counted a fork's
 * "Prompt is too long" as a lost session). Classified like any other error.
 */
export class HarnessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HarnessError';
  }
}

/** A provider failure a remote sandbox reported. The sandbox controls those bytes
 * (AD-7), so the report may end the turn but only a host-side check can let it
 * change a shared login's availability (`confirmSandboxFailure`). */
export class SandboxProviderFailure extends Error {
  constructor(readonly failure: ProviderFailure | ProviderStreamError) {
    super(failure.message, { cause: failure });
    this.name = 'SandboxProviderFailure';
  }
}

/** Claude Code's structured codes for a login the provider refuses: a person
 * must sign it in again, renew its plan or settle its billing. */
export const CLAUDE_REFUSAL_CODES: readonly string[] = [
  'authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'verification_required', 'cloud_credential_error',
];

/**
 * The notices a harness prints when the provider refuses the subscription login
 * itself (its plan ended, a payment is past due, the plan or seat lacks the
 * harness), each the whole of one harness frame. Claude Code 2.x files all of
 * these under `oauth_org_not_allowed`, and usually says so on the frame; this
 * catches the same notice when it arrives as text alone (#1803). Matched only on
 * the harness's own frame text, anchored at both ends: an agent writing about a
 * past-due payment never starts its reply with Claude Code naming itself in this
 * exact sentence, nor fits a whole answer on that one line.
 */
const CLAUDE_REFUSAL_NOTICES: readonly RegExp[] = [
  /^Claude Code can['\u2019]t use your Claude subscription, usually because [^\n]*$/,
  /^Claude Code isn['\u2019]t included in your plan\b[^\n]*$/,
  /^Claude Code can['\u2019]t use the Anthropic Console sign-in saved on this computer\b[^\n]*$/,
];

/** The provider code a harness frame's whole text stands for, when it is a
 * login-refusal notice (above); undefined for anything else. */
export function loginRefusalNotice(provider: Provider | undefined, text: string): string | undefined {
  if (provider !== 'claude') return undefined;
  const line = String(text ?? '').trim();
  return CLAUDE_REFUSAL_NOTICES.some((notice) => notice.test(line)) ? 'oauth_org_not_allowed' : undefined;
}

/** What the host's own request with a login said (`probeClaudeAccess`): the
 * provider refused it, with its code and words, or it answered. */
export type LoginAccess = { ok: true } | { refused: { code: string; message?: string } };

/**
 * Decide what a sandbox-reported provider failure may do, from the host's own
 * reading of the leased login (`probe`, a native usage check). A quota the
 * probe confirms, or a sign-in failure on a login the host sees signed out, is
 * trusted: the coordinator may park or flag the login and rotate. A hard
 * refusal the host meets too when it makes its own request with the login
 * (`access`, #1803: a plan that ended reads as "no usage numbers", not signed
 * out) is the login's as well. Anything else that still looks like an account
 * limit stays task-scoped, so the task waits for the reported reset, or moves
 * to another login for a refusal, instead of escalating (audit R-4). A failure
 * that is no account limit at all remains an ordinary error.
 */
export async function confirmSandboxFailure(
  err: SandboxProviderFailure,
  probe: () => Promise<UsageResult | undefined>,
  nowMs: number,
  /** The turn's model: a full weekly cap of that model alone is a model limit
   *  whatever window the sandbox named (Claude Code reports a Fable cap as an
   *  unknown `rateLimitType`, read as weekly). */
  model?: string,
  /** The host's own reading, for whoever caches it. */
  onReading?: (reading: UsageResult) => void | Promise<void>,
  /** The host's own request with the login, asked only about a hard refusal. */
  access?: () => Promise<LoginAccess | undefined>,
): Promise<Error> {
  const { classification, metadata } = classifyProviderTurnError(err.failure);
  if (!classification.limited || !metadata) return new Error(err.message, { cause: err.failure });
  const reading = await probe().catch(() => undefined);
  if (reading) await Promise.resolve(onReading?.(reading)).catch(() => undefined);
  const inSeconds = (at?: number) => (at !== undefined && at > nowMs ? `in ${Math.ceil((at - nowMs) / 1000)}s` : undefined);
  if (classification.hard) {
    if (reading && !reading.ok && reading.reason === 'logged-out') return providerFailure(err.message, metadata);
    const own = access ? await access().catch(() => undefined) : undefined;
    // Refused to the host as well: the login's, with the provider's own words.
    if (own && 'refused' in own) return providerFailure(err.message, { ...metadata,
      diagnostic: { ...metadata.diagnostic, code: own.refused.code, ...(own.refused.message ? { message: own.refused.message } : {}) } });
    // The host has just used this login, so what refused the sandbox was not the
    // login (a network edge's block of its address, a stale projected token):
    // retried as infrastructure, never put to a person as a sign-in to redo.
    if (own?.ok || (reading?.ok && metadata.kind === 'credential')) return new ProviderOutage(`${err.message} (the login itself works: `
      + `${BRAND} just used it, so the provider refused this computer, not the login; ${BRAND} will keep retrying)`, { cause: err.failure });
  } else if (reading?.ok) {
    const full = (w?: { pct: number; resetAt?: number }) => !!w && w.pct >= 100;
    const main = metadata.window === 'model' ? undefined
      : full(reading.session) ? reading.session : full(reading.week) ? reading.week : undefined;
    const modelHit = main ? undefined
      : (metadata.window === 'model' && metadata.note
        ? reading.models?.find((m) => full(m) && modelWindowServes(m.name, metadata.note!))
        : undefined)
        ?? (model ? cappedModelWindow(reading, model, nowMs) : undefined)
        ?? (metadata.window === 'model' && !metadata.note ? reading.models?.find(full) : undefined);
    const hit = main ?? modelHit;
    if (hit) {
      const window: LimitWindow = modelHit ? 'model' : hit === reading.week ? 'weekly' : '5h';
      const resetHint = inSeconds(hit.resetAt) ?? metadata.resetHint;
      // A model's cap leaves the login good for every other model: it stays
      // with the turns of that model (classifyProviderTurnError).
      return providerFailure(err.message, { ...metadata, window, ...(resetHint ? { resetHint } : {}),
        ...(modelHit ? { note: modelWindowName(modelHit.name), scope: 'task' as const } : {}) });
    }
  }
  return providerFailure(err.message, { ...metadata, scope: 'task' });
}

/** A per-model usage window's model, as a model id would contain it:
 * "Fable" → `fable`, "GPT-5.3-Codex-Spark (week)" → `gpt-5.3-codex-spark`. */
function modelWindowName(name: string): string {
  return name.replace(/\s*\([^)]*\)\s*$/, '').trim().toLowerCase().replace(/\s+/g, '-');
}

/** Whether a per-model window ("Fable", "Opus") limits the model `model`
 * (`claude-fable-5-2`, the alias `fable`). */
export function modelWindowServes(name: string, model: string): boolean {
  const family = modelWindowName(name);
  return !!family && model.toLowerCase().includes(family);
}

/** The full weekly window of `model` alone in a usage reading, if it has not
 * reset yet: a login at 57% of its week can be at 100% of its Fable week, and
 * then every Fable turn on it fails within seconds. */
export function cappedModelWindow(reading: UsageResult | undefined, model: string, nowMs: number):
  { name: string; pct: number; resetAt?: number } | undefined {
  if (!reading?.ok) return undefined;
  return reading.models?.find((m) => m.pct >= 100 && (m.resetAt === undefined || m.resetAt > nowMs)
    && modelWindowServes(m.name, model));
}

/** What a resumed agent is told when input to it was lost on the way. */
export const AGENT_INPUT_LOST = 'your connection to tavya broke, so a tool result or message may not have reached you; '
  + 'check what you were doing before relying on it (a job you started keeps running)';

/** The agent's harness resumed work after karmax had closed its input stream —
 * typically a background task it was waiting on (a timer, a CI poll) finished
 * after the settle grace. With the stream closed every karmax tool fails, so the
 * turn is retried as infrastructure: the next attempt resumes the same session
 * with a working channel. `summary` tells the resumed agent what happened.
 * Also input the harness never got: a write its sandbox could not deliver, or
 * the Agent SDK stopping it because it could not write (a4e530f886122123). */
export class AgentChannelLost extends Error {
  constructor(message: string, readonly summary: string) {
    super(message);
    this.name = 'AgentChannelLost';
  }
}

/** Tools the agent was given (MCP servers: the browser, a connected app) did
 * not start. Usually the machine was busy or a server was briefly unreachable,
 * so the turn is retried as infrastructure; the retry starts without whatever
 * still fails (`AdapterTurn.toolsOptional`) and tells the agent, rather than
 * stopping the task for a person. */
export class AgentToolsUnavailable extends Error {
  constructor(readonly servers: ReadonlyArray<{ name: string; status: string }>, options?: { cause?: unknown }) {
    super(`The agent's tools didn't start: ${servers.map((server) => `${server.name} (${server.status})`).join(', ')}`, options);
    this.name = 'AgentToolsUnavailable';
  }
}

/** A tool that cannot start for a reason no retry changes, which its own
 * check named before the agent started (the browser launcher's preflight:
 * another process holds tavya's browser port or profile). The turn starts
 * without it at once, telling the agent `reason`, instead of failing and
 * being retried as `AgentToolsUnavailable` (#1456: 7 restarts in an hour). */
export class AgentToolBlocked extends Error {
  constructor(readonly server: string, readonly reason: string) {
    super(`${server} cannot start: ${reason}`);
    this.name = 'AgentToolBlocked';
  }
}

/** Why each tool that did not start is missing, when its check could tell (AgentToolBlocked). */
export type ToolReasons = Readonly<Record<string, string>>;

/** What the agent is told when its turn starts without some of its tools: one line each, with why and what to do when known. */
export function toolsUnavailableNotice(names: readonly string[], reasons: ToolReasons = {}): string {
  const blocked = names.filter((name) => reasons[name]);
  const other = names.filter((name) => !reasons[name]);
  return [
    ...blocked.map((name) => `[${BRAND} notice] ${name} is unavailable this turn: ${reasons[name]}. It starts again next turn once that is done.`),
    ...(other.length ? [`[${BRAND} notice] These tools didn't start this turn, so they are unavailable: ${other.join(', ')}. `
      + 'Carry on without them; they are started again next turn.'] : []),
  ].join('\n');
}

/** The conversation's note that a turn started without some of its tools. */
export function toolsUnavailableActivity(names: readonly string[], reasons: ToolReasons = {}) {
  const why = names.map((name) => reasons[name]).filter(Boolean);
  return { id: 'tools-unavailable', kind: 'status' as const, phase: 'completed' as const,
    title: `Started without ${names.join(', ')}`,
    detail: why.length ? `${why.join('; ')}.` : "These tools didn't start; the agent carries on without them." };
}

/** A turn ran on the nearest model its login offers because the login does
 * not offer the one asked for (retired, or newer than the harness). */
export function modelReplacedActivity(asked: string, ran: string) {
  return { id: 'model-replaced', kind: 'status' as const, phase: 'completed' as const,
    title: `Ran on ${ran}: ${asked} isn't offered for this login`,
    detail: "Not in this login's model list (retired, or not yet supported), so the turn used the nearest one it lists. Choose another model in Parameters." };
}

/** A provider rejected requests from a login it had just proven valid. Neither
 * a person signing in again nor login rotation can fix that, so it is retried
 * as infrastructure until the provider recovers, never parked as a dead login. */
export class ProviderOutage extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ProviderOutage';
  }
}

/** A model request the provider answered with nothing at all, neither headers
 * nor a byte of the stream, for the harness's whole timeout, and again on its
 * one retry (OpenCode: opencode-stall-guard.mjs, task #1243). The turn ends
 * here rather than waiting on through five more silent windows (half an hour
 * of nothing): it is a provider outage (modelProviderUnavailable), which the
 * workflow waits out and continues, then puts to a person (task #1250). */
export class ModelRequestStalled extends Error {
  constructor(readonly vendor: string, readonly silentMs: number, readonly detail?: string) {
    const minutes = Math.round(silentMs / 60_000);
    const span = silentMs < 90_000 ? `${Math.max(1, Math.round(silentMs / 1000))} seconds` : `${minutes} minutes`;
    super(`${vendor} sent nothing for ${span} on a model request, and again when it was retried.`
      + `${detail ? ` [${detail.slice(0, 200)}]` : ''}`);
    this.name = 'ModelRequestStalled';
  }
}

/** The provider's own name for messages. */
const PROVIDER_NAMES: Record<string, string> = { claude: 'Anthropic', codex: 'OpenAI', opencode: 'The model provider', kimi: 'Moonshot', grok: 'xAI' };

/**
 * A network edge in front of the provider (its CDN/WAF: Cloudflare, for both
 * Anthropic and OpenAI) or a proxy on the way answered instead of the provider,
 * with a block or challenge page. Such a page judges the machine's network
 * address or the request's shape, never the login, so it is not a credential
 * or quota verdict even when the harness calls it one: Claude Code calls every
 * 403 "Failed to authenticate", keeps only the page's <title> and tags it
 * `authentication_failed` (tavya-error 3263761e3afa5929: "Failed to
 * authenticate. API Error: 403 Attention Required! | Cloudflare" stopped a task
 * for a person as a sign-in failure). Pure; for provider error text only.
 */
export function isNetworkEdgeBlock(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? '');
  // A provider API answers in JSON; an HTML page in its place is an intermediary's.
  if (/<(?:!doctype\s+html|html)\b/i.test(text)) return true;
  // Cloudflare's block and challenge pages, by the titles a harness keeps of them,
  // and its plain-text answer to API clients ("error code: 1020").
  return /attention required!\s*\|\s*cloudflare|\bused cloudflare to restrict access\b|\bjust a moment\.\.\.|\bcf-mitigated\b|\berror code:\s*10[0-9]{2}\b/i.test(text)
    || /\b(?:api error|status(?: code)?|http(?:\/[\d.]+)?)\s*:?\s*(?:403|429|503)\b[^{]*\|\s*cloudflare\b/i.test(text);
}

/** A network edge refused this computer (`isNetworkEdgeBlock`). Like an outage,
 * neither signing in again nor another login fixes it, so it is retried as
 * infrastructure. On 2026-11-13 Anthropic's edge blocked a Hetzner VM and an
 * E2B sandbox for a few minutes (10:15–10:19 UTC); a retry three minutes
 * later worked, while three retries seconds apart had asked a person. */
export class NetworkEdgeBlock extends ProviderOutage {
  constructor(provider: string | undefined, raw: string, options?: { cause?: unknown }) {
    const name = PROVIDER_NAMES[provider ?? ''] ?? 'The model provider';
    super(`${name}'s network blocked requests from this computer (${raw.trim().slice(0, 300)}). `
      + `This is not the login; ${BRAND} will keep retrying.`, options);
    this.name = 'NetworkEdgeBlock';
  }
}

/** A provider account's limit across all its machines is full (a Hetzner
 * project's shared-CPU limit). Like an outage, only time fixes it, as other
 * machines stop, so setup waits it out before asking a person. */
export class ProviderCapacityFull extends ProviderOutage {
  /** Which of the account's limits refused, when the provider said: tavya
   * then learns how much of it the account really has (account-room.ts
   * noteCeiling), machines it does not run included. */
  readonly limit?: 'cpu' | 'machines' | 'disk';
  constructor(message: string, options?: { cause?: unknown; limit?: 'cpu' | 'machines' | 'disk' }) {
    super(message, options);
    this.name = 'ProviderCapacityFull';
    if (options?.limit) this.limit = options.limit;
  }
}

// A request-level safety decision says nothing about the shared login's health.
// Codex's CodexErrorInfo names three (cyberPolicy, bioPolicy since 0.171.0,
// misalignmentPolicyViolation); the first two say "flagged for possible
// cybersecurity/biological risk", never "safety systems".
const POLICY_CODE = /^(?:misalignmentPolicyViolation|cyberPolicy|bioPolicy|content_policy_violation|safety_violation)$/i;
const POLICY_TEXT = /misalignmentPolicyViolation|cyberPolicy|bioPolicy|content_policy_violation|safety_violation|blocked by (?:our|the) safety systems|flagged for possible (?:cybersecurity|biological) risk/i;
export function isProviderPolicyRejection(value: unknown, options: LimitClassifierOptions = {}): boolean {
  const diagnostic = nativeProviderDiagnostic(value);
  return POLICY_CODE.test(diagnostic?.code ?? '')
    || !!options.providerOrigin && POLICY_TEXT.test(value instanceof Error ? value.message : diagnostic?.message ?? '');
}

export class ProviderPolicyFailure extends Error {
  readonly diagnostic?: ProviderNativeDiagnostic;
  constructor(value: unknown, provider?: string, context: Pick<ProviderNativeDiagnostic, 'model' | 'operation'> = {}) {
    const diagnostic = nativeProviderDiagnostic(value, context);
    const name = provider ? provider.charAt(0).toUpperCase() + provider.slice(1) : 'Provider';
    super(`${name} safety rejection${diagnostic?.code ? ` · ${diagnostic.code}` : ''}${diagnostic?.model ? ` · model ${diagnostic.model}` : ''}: ${diagnostic?.message ?? 'Request blocked by provider safety systems.'}`);
    this.name = 'ProviderPolicyFailure';
    this.diagnostic = diagnostic;
  }
}

export interface LimitClassifierOptions {
  /** Enables semantic phrase-family matching. Use only at the provider adapter
   * boundary; arbitrary build/git errors must remain on the Resolve path. */
  providerOrigin?: boolean;
  /** Preserve message-only failure routing recorded by older workflow histories. */
  legacy?: boolean;
}

const diagnosticText = (value: unknown, max = 500): string | undefined => {
  if (value === undefined || value === null) return undefined;
  // Provider diagnostics can themselves contain key=value credentials. Keep this
  // last line of defence local so limits.ts remains usable in every adapter.
  const text = String(value)
    .replace(/\b(authorization|access[_-]?token|refresh[_-]?token|api[_-]?key|password|secret)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|(?:Bearer\s+)?\S+)/gi, '$1=[redacted]')
    .trim();
  return text ? (text.length > max ? `${text.slice(0, max)}…` : text) : undefined;
};

/** Extract only actionable, explicitly whitelisted fields from a provider error.
 * This is intentionally not a generic sanitizer or JSON snapshot: unknown fields
 * are discarded, which makes it safe to carry the result through Temporal and the
 * dashboard even when a provider adds new secret-bearing fields later. */
export function nativeProviderDiagnostic(
  value: unknown,
  context: Pick<ProviderNativeDiagnostic, 'model' | 'operation'> = {},
): ProviderNativeDiagnostic | undefined {
  let root = value;
  if (typeof root === 'string') {
    try { root = JSON.parse(root); } catch { /* a plain provider message */ }
  }
  const records: Record<string, unknown>[] = [];
  const seen = new Set<unknown>();
  const visit = (candidate: unknown, depth: number): void => {
    if (!candidate || typeof candidate !== 'object' || depth > 4 || seen.has(candidate)) return;
    seen.add(candidate);
    const record = candidate as Record<string, unknown>;
    // Prefer the canonical nested error/response/cause before wrapper fields.
    for (const key of ['error', 'cause', 'response', 'data']) visit(record[key], depth + 1);
    records.push(record);
  };
  visit(root, 0);

  const first = (...keys: string[]): unknown => {
    for (const record of records) {
      for (const key of keys) if (record[key] !== undefined && record[key] !== null) return record[key];
    }
    return undefined;
  };
  const message = diagnosticText(first('message', 'detail', 'reason'))
    ?? (typeof root === 'string' ? diagnosticText(root) : undefined);
  const rawStatus = first('status', 'statusCode', 'httpStatusCode', 'httpStatus', 'http_status');
  const structuredStatus = typeof rawStatus === 'number' ? rawStatus : Number(rawStatus);
  // Some current app-server terminal envelopes retain only the rendered HTTP
  // error in `message` (codexErrorInfo is merely "other"). Recover the same
  // whitelisted fields without persisting the provider envelope.
  const messageStatus = message?.match(/\b(?:unexpected\s+)?status\s+([1-5]\d{2})\b/i)
    ?? message?.match(/\bhttp\s*([1-5]\d{2})\b/i);
  const parsedStatus = Number.isInteger(structuredStatus) ? structuredStatus : Number(messageStatus?.[1]);
  // Codex's CodexErrorInfo is a tagged enum: a unit variant is a string, any
  // other `{ variant: {...} }`, named by its variant (tavya-error
  // 04bd4b786b22c16b read "[object Object]"). Any other object names nothing.
  const rawCode = first('code', 'errorCode', 'error_code', 'codexErrorInfo');
  const variants = rawCode && typeof rawCode === 'object' && !Array.isArray(rawCode) ? Object.keys(rawCode) : undefined;
  const code = diagnosticText(variants ? (variants.length === 1 ? variants[0] : undefined) : rawCode, 120);
  const requestId = diagnosticText(first('request_id', 'requestId', 'xRequestId', 'x-request-id'), 200)
    ?? diagnosticText(message?.match(/\brequest[ _-]?id\s*:\s*([A-Za-z0-9._-]+)/i)?.[1], 200);
  const model = diagnosticText(context.model, 160);
  const operation = diagnosticText(context.operation, 160);
  const rawWillRetry = first('willRetry', 'will_retry');
  const willRetry = typeof rawWillRetry === 'boolean' ? rawWillRetry : undefined;
  const retry = message?.match(/\breconnecting(?:\.{3}|\s)*\s*(\d+)\s*\/\s*(\d+)\b/i);
  const diagnostic: ProviderNativeDiagnostic = {
    ...(message ? { message } : {}),
    ...(code ? { code } : {}),
    ...(Number.isInteger(parsedStatus) && parsedStatus >= 100 && parsedStatus <= 599 ? { status: parsedStatus } : {}),
    ...(requestId ? { requestId } : {}),
    ...(model ? { model } : {}),
    ...(operation ? { operation } : {}),
    ...(willRetry !== undefined ? { willRetry } : {}),
    ...(retry ? { retryAttempt: Number(retry[1]), retryMax: Number(retry[2]) } : {}),
  };
  return Object.keys(diagnostic).length ? diagnostic : undefined;
}

/** Stable operator-facing summary built from typed metadata, not guessed prose. */
export function providerFailureDisplay(metadata: ProviderFailureMetadata, fallback?: string): string {
  const provider = metadata.provider
    ? metadata.provider.charAt(0).toUpperCase() + metadata.provider.slice(1)
    : 'Provider';
  const title = metadata.kind === 'credential'
    ? `${provider} credential rejected`
    : metadata.permanence === 'hard'
      ? `${provider} billing/quota unavailable`
      : `${provider} usage limit reached`;
  const diagnostic = metadata.diagnostic;
  const facts = [
    diagnostic?.code,
    diagnostic?.status ? `HTTP ${diagnostic.status}` : undefined,
    diagnostic?.model ? `model ${diagnostic.model}` : undefined,
    diagnostic?.operation,
    diagnostic?.requestId ? `request ${diagnostic.requestId}` : undefined,
    diagnostic?.retryAttempt && diagnostic.retryMax
      ? `retry ${diagnostic.retryAttempt}/${diagnostic.retryMax}`
      : undefined,
    metadata.resetHint ? `resets ${metadata.resetHint}` : undefined,
  ].filter((part): part is string => !!part);
  const message = diagnostic?.message ?? diagnosticText(fallback);
  return `${title}${facts.length ? ` · ${facts.join(' · ')}` : ''}${message ? `: ${message}` : ''}`;
}

const words = (text: string): string[] => text.toLowerCase().match(/[a-z0-9_]+/g) ?? [];

function termsNear(tokens: string[], left: Set<string>, right: Set<string>, distance = 5): boolean {
  for (let i = 0; i < tokens.length; i++) {
    if (!left.has(tokens[i]!)) continue;
    const from = Math.max(0, i - distance);
    const to = Math.min(tokens.length - 1, i + distance);
    for (let j = from; j <= to; j++) if (right.has(tokens[j]!)) return true;
  }
  return false;
}

/** HTTP statuses that say the provider, or a gateway in front of it, failed
 * this request: a retry of the same request may well succeed. */
const TRANSIENT_STATUSES = [408, 500, 502, 503, 504, 529];

/** The same, as provider error envelopes name it: OpenRouter's
 * `metadata.error_type`, Anthropic's and OpenAI's `error.type`, Google's
 * (gRPC) `error.status`. A refusal of the request itself (invalid_request,
 * payload_too_large, rate limits) is deliberately absent. */
const TRANSIENT_ERROR_TYPES = new Set(['provider_unavailable', 'overloaded_error', 'api_error', 'server_error',
  'unavailable', 'internal', 'deadline_exceeded']);

/** The JSON objects written into an error's text, outermost first; bounded,
 * since a message may carry a provider's whole response. */
export function embeddedJsonObjects(text: string, limit = 8): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  const source = text.length > 65_536 ? text.slice(0, 65_536) : text;
  let at = source.indexOf('{');
  let tries = 0;
  while (at >= 0 && found.length < limit && tries++ < 64) {
    const end = closingBrace(source, at);
    if (end < 0) break;
    try {
      const parsed: unknown = JSON.parse(source.slice(at, end + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        found.push(parsed as Record<string, unknown>);
        at = source.indexOf('{', end + 1);
        continue;
      }
    } catch { /* not JSON: look inside it */ }
    at = source.indexOf('{', at + 1);
  }
  return found;
}

/** Where the object opened at `start` closes, ignoring braces inside strings; -1 if it never does. */
function closingBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i;
  }
  return -1;
}

/**
 * Transient transport/infrastructure failure: the stream or socket died under
 * the turn (host slept, network dropped, provider hiccuped) — nothing the agent
 * said or did. Pure (structured error inspection plus a string parse).
 * Deliberately conservative: an
 * unrecognized error is NOT transport, so it keeps flowing to the Resolve path
 * instead of being blindly retried. Check limits FIRST — a 429 is a quota
 * signal, not transport.
 */
export function isTransportError(error: unknown): boolean {
  if (error instanceof ProviderOutage) return true;
  if (error instanceof ProviderPolicyFailure || isProviderPolicyRejection(error, { providerOrigin: true })) return false;
  if (isNetworkEdgeBlock(error)) return true;
  const seen = new Set<unknown>();
  const inspect = (value: unknown): boolean => {
    if (value && typeof value === 'object') {
      if (seen.has(value)) return false;
      seen.add(value);
      const structured = value as Record<string, unknown>;
      const code = String(structured.code ?? structured.errno ?? '').toUpperCase();
      if (['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH',
        'EAI_AGAIN', 'ENOTFOUND', 'EAGAIN', 'EMFILE', 'ENFILE'].includes(code)) return true;
      const status = Number(structured.statusCode ?? structured.status);
      if (TRANSIENT_STATUSES.includes(status)) return true;
      // A provider's error envelope: OpenRouter's `{code: 502, metadata: {error_type}}`,
      // Google's `{error: {code: 503, status: 'UNAVAILABLE'}}`, Anthropic's
      // `{type: 'error', error: {type: 'overloaded_error'}}`. A numeric `code`
      // is an HTTP status there; errno codes are strings and checked above.
      if (typeof structured.code === 'number' && TRANSIENT_STATUSES.includes(structured.code)) return true;
      if ([structured.type, structured.error_type, structured.status]
        .some((name) => typeof name === 'string' && TRANSIENT_ERROR_TYPES.has(name.toLowerCase()))) return true;
      if (/timeout/i.test(String(structured.name ?? ''))) return true;
      // E2B's name for a ConnectRPC `unavailable` from the sandbox daemon; the
      // sandbox is usually alive but stalled (task 349), else retries escalate.
      if (structured.name === 'SandboxNotFoundError') return true;
      if (inspect(structured.cause) || inspect(structured.error) || inspect(structured.response)
        || inspect(structured.metadata)) return true;
      if (Array.isArray(structured.errors) && structured.errors.some(inspect)) return true;
    }
    const text = String(value instanceof Error ? value.message : typeof value === 'object' ? '' : value ?? '');
    // Adapters relay a provider's refusal as text with its JSON body inside
    // ("Internal error: {"code":502,…}", tavya-error bf89b814e9f9c739): read
    // that body as the structure it is, not by the wording around it.
    if (embeddedJsonObjects(text).some(inspect)) return true;
    const lc = text.toLowerCase();
    return (
      /connection (closed|error|refused|reset|terminated|timed? out)|lost the connection|network connection lost|socket hang ?up|network error|network is unreachable|no route to host|fetch failed|premature close|server disconnected|stream (closed|disconnected|ended unexpectedly|error)|turn interrupted before completion|request(?:\s+[a-z-]+){0,3}\s+timed?\s*out|operation (?:timed?\s*out|(?:was )?aborted due to (?:a )?timeout)|tls handshake timeout|temporary failure in name resolution|unexpected eof|broken pipe|econnreset|econnrefused|etimedout|epipe|enetunreach|ehostunreach|eai_again|enotfound|\boverloaded\b|service unavailable|gateway timeout|upstream (?:connect )?error|internal server error|\bserver_error\b/.test(
        lc,
      ) ||
      // Codex app-server reports a dropped connection as a reconnect banner. In
      // task #225 the only terminal text after five internal reconnect attempts was
      // a model-refresh child-process timeout, so neither the old socket matcher nor
      // the HTTP-status matcher recognized the outage.
      /\breconnecting(?:\.{3}|\s)*\s*\d+\s*\/\s*\d+\b/.test(lc) ||
      /timeout waiting for (?:a |the )?child process to exit/.test(lc) ||
      // ConnectRPC's terse transport failure from E2B PTY/control streams. A
      // bare `terminated` without this protocol status is deliberately not
      // enough: an ordinary agent process can terminate for a code/config bug.
      /^\s*\d+\s*:\s*\[(?:unknown|unavailable|internal)\]\s*terminated\s*$/.test(lc) ||
      // Short-lived host process-table / descriptor pressure. Disk-full and
      // permission errors are intentionally absent: those need intervention.
      /\b(?:eagain|emfile|enfile)\b/.test(lc) ||
      /\b(?:http(?:\/\d(?:\.\d)?)?|(?:unexpected\s+)?status(?:\s+code)?|api(?:\s+error)?)\s*[:=]?\s*(?:408|50[0234]|529)\b/.test(lc)
    );
  };
  return inspect(error);
}

/** Provider wording for "temporarily unavailable", as a harness relays it in
 * text: Anthropic's `overloaded_error` and "API Error: 529 …", Claude Code's
 * "API Error: Connection error." / "Request timed out.", OpenAI's and
 * OpenRouter's gateway phrases, Codex's reconnect banner and CodexErrorInfo, OpenCode's silent-
 * request timeouts. Deliberately absent: a bare "connection reset" or
 * "terminated", which a sandbox's own transport says too. */
const PROVIDER_UNAVAILABLE_TEXT = new RegExp([
  String.raw`\boverloaded(?:_error)?\b`,
  String.raw`\bprovider[_ ]unavailable\b`,
  String.raw`service (?:temporarily )?unavailable`,
  String.raw`bad gateway`,
  String.raw`gateway time-?out`,
  String.raw`internal server error`,
  String.raw`\bserver_error\b`,
  String.raw`upstream (?:connect )?error|upstream request timeout`,
  String.raw`\bapi error:\s*(?:connection error|connection closed|request timed out|terminated)`,
  String.raw`\b(?:http(?:\/\d(?:\.\d)?)?|(?:unexpected\s+)?status(?:\s+code)?|api(?:\s+error)?)\s*[:=]?\s*(?:408|50[0234]|529)\b`,
  String.raw`stream disconnected before completion`,
  // Codex's CodexErrorInfo for the provider failing a turn (app-server protocol 0.171).
  String.raw`\b(?:serverOverloaded|internalServerError|responseStreamDisconnected|responseStreamConnectionFailed|responseTooManyFailedAttempts)\b`,
  String.raw`\breconnecting(?:\.{3}|\s)*\s*\d+\s*\/\s*\d+\b`,
  String.raw`provider response headers timed out|sse read timed out`,
].join('|'), 'i');

/** Errors of the world layer, which name the computer's provider or its parts. */
const WORLD_TRANSPORT = /\b(?:E2B|Daytona|envd|Agent37|Hetzner|Fly\.io)\b|\bsandbox\b|\bthe VM\b/i;

/**
 * Whether a failed turn's error says its model provider was temporarily
 * unavailable, and if so the few words that say how ("502 Network connection
 * lost.", "529 overloaded_error", "sent nothing for 5 minutes"). Such a turn is
 * waited out and continued (workflows/failures.ts PROVIDER_WAIT_MS), never put
 * to a Resolve agent, which cannot reach the provider (nonvf#6, 2026-12-03: an
 * OpenRouter 502 waited 21 hours for a person).
 *
 * Positive evidence only, read from the structure first: a status or code of
 * 408/5xx/529 or a provider error type (`provider_unavailable`,
 * `overloaded_error`, Google's `UNAVAILABLE`) on the error, its causes or a
 * JSON body quoted in its text; then provider wording (PROVIDER_UNAVAILABLE_TEXT);
 * then a transport failure of the provider's own stream (ProviderStreamError).
 * A request the provider left silent through its retry (ModelRequestStalled)
 * counts too. Limits, sign-ins, invalid requests, policy and context errors are
 * not provider outages: callers classify those first, and this refuses a
 * policy rejection or an account limit itself. A sandbox or VM transport
 * failure is not one either (no provider evidence), and keeps the shorter
 * infrastructure waits. Pure.
 */
export function modelProviderUnavailable(error: unknown): string | undefined {
  if (error instanceof ModelRequestStalled)
    return `no answer for ${Math.max(1, Math.round(error.silentMs / 60_000))} minutes`;
  // A network edge's block of this computer (isNetworkEdgeBlock) keeps the
  // infrastructure waits, which outlast such a block (2026-11-13: 4 minutes).
  if (error instanceof ProviderPolicyFailure || error instanceof ProviderFailure || error instanceof ProviderOutage
    || isNetworkEdgeBlock(error) || isProviderPolicyRejection(error, { providerOrigin: true })) return undefined;
  const text = error instanceof Error ? error.message : String(error ?? '');
  if (classifyLimitError(text, { providerOrigin: true }).limited || isUnsendableSession(text)) return undefined;
  // The task's computer, not the model: its provider's control plane answering
  // 503 ("E2B file write failed: HTTP 503: upstream connect error", 2026-11)
  // keeps the infrastructure waits.
  for (let e: unknown = error, depth = 0; e && depth < 8; e = (e as { cause?: unknown }).cause, depth++)
    if (WORLD_TRANSPORT.test(e instanceof Error ? e.message : String(e))) return undefined;
  const seen = new Set<unknown>();
  let reason: string | undefined;
  const inspect = (value: unknown, depth: number): boolean => {
    if (!value || typeof value !== 'object' || seen.has(value) || depth > 8) return false;
    seen.add(value);
    const o = value as Record<string, unknown>;
    const status = [o.status, o.statusCode, o.code].map(Number).find((n) => TRANSIENT_STATUSES.includes(n));
    const named = [o.type, o.error_type, o.status, o.code]
      .find((n): n is string => typeof n === 'string' && TRANSIENT_ERROR_TYPES.has(n.toLowerCase()));
    if (status !== undefined || named) {
      const said = typeof o.message === 'string' ? o.message.trim()
        : typeof (o.error as { message?: unknown } | undefined)?.message === 'string' ? String((o.error as { message: string }).message).trim() : '';
      reason = [status, named && named !== said ? named : undefined, said].filter(Boolean).join(' ').slice(0, 120);
      return true;
    }
    return inspect(o.error, depth + 1) || inspect(o.metadata, depth + 1) || inspect(o.response, depth + 1)
      || inspect(o.cause, depth + 1)
      || (typeof o.message === 'string' && embeddedJsonObjects(o.message).some((json) => inspect(json, depth + 1)));
  };
  if (inspect(error, 0) || embeddedJsonObjects(text).some((json) => inspect(json, 0))) return reason || 'unavailable';
  const chain: string[] = [];
  let fromStream = false;
  for (let e: unknown = error, depth = 0; e && depth < 8; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof ProviderStreamError) fromStream = true;
    chain.push(e instanceof Error ? e.message : String(e));
  }
  const words = chain.find((m) => PROVIDER_UNAVAILABLE_TEXT.test(m))?.match(PROVIDER_UNAVAILABLE_TEXT)?.[0];
  if (words) return words.trim().slice(0, 120);
  // The provider's stream itself broke ("ACP connection closed" is OpenCode's
  // relay, not its provider, and stays infrastructure).
  if (fromStream && isTransportError(error) && !/\bacp connection closed\b/i.test(text)) return 'its connection dropped';
  return undefined;
}

/**
 * The provider refuses the session itself, so resuming it fails the same way
 * on every retry and every follow-up, while a fresh session given the
 * conversation so far goes on (the workflow's agent-context recovery).
 *
 * - Larger than the model's context window (legibench3#18: "prompt is too
 *   long: 11922478 tokens > 1000000 maximum", after Claude Code's own compaction).
 * - Larger than the provider accepts, in bytes rather than tokens: every
 *   request carries the whole session, images included, so one that read too
 *   many or too large images can never be sent again (f09e12b58cece40d: nine
 *   rendered PDF pages, OpenRouter's 413 "Downloaded image content cannot
 *   exceed 30MB"; Anthropic's 413 `request_too_large`, its 5 MB per image and
 *   its image count).
 * - Content the provider cannot read: a file attached by its name that is not
 *   what its name says (f09e12b58cece40d again, 2026-11-30: an HTML "Access
 *   Denied" page saved as a .pdf, read by OpenCode's read tool as a PDF, and
 *   Google's bare "Request contains an invalid argument" to every request
 *   after). Google names no cause, so another invalid argument meets the same
 *   recovery: one fresh session, then a person.
 */
export function isUnsendableSession(message: string): boolean {
  return unsendableReason(String(message ?? '')) !== undefined;
}

/** A refusal over the pictures a session holds (their bytes or their number). */
export function isImageRefusal(message: string): boolean {
  return unsendableReason(String(message ?? '')) === 'too-large' && /image/i.test(String(message ?? ''));
}

// Each provider's words for "larger than the model's window": Anthropic ("prompt is
// too long", "input length and `max_tokens` exceed context limit"), Claude Code
// when its own compaction cannot fit ("Conversation too long"), OpenAI and
// OpenRouter ("context_length_exceeded", "maximum context length", "exceeds the
// context window"), Codex ("ran out of room…"), Gemini ("input token count …
// exceeds the maximum number of tokens allowed"), xAI ("maximum prompt length"),
// Moonshot/Kimi ("exceeded model token limit"), Groq ("reduce the length of the
// messages"). Never a rate limit's "tokens per minute".
const CONTEXT_OVERFLOW = /prompt is too long|conversation too long|context[_ ]length[_ ]exceeded|maximum context length|exceeds? (?:the )?(?:model'?s )?context (?:window|limit)|ran out of room in the model'?s context window|input token count[^.]{0,40}exceeds the maximum|maximum prompt length is|exceeded model token limit|reduce the length of the messages/i;
const REQUEST_TOO_LARGE = /payload[_ ]too[_ ]large|request[_ ]too[_ ]large|request entity too large|request exceeds the maximum size|image content cannot exceed|image exceeds \d+(?:\.\d+)? ?[KMG]i?B maximum|too many images/i;
const CONTENT_REFUSED = /request contains an invalid argument|PDF specified (?:was|is) not valid|could not process image|unable to process input image|does not represent a valid image|uploaded an unsupported image/i;

function unsendableReason(message: string): 'too-large' | 'refused' | 'overflow' | undefined {
  if (REQUEST_TOO_LARGE.test(message)) return 'too-large';
  if (CONTENT_REFUSED.test(message)) return 'refused';
  if (CONTEXT_OVERFLOW.test(message)) return 'overflow';
  return undefined;
}

/** What a session ended by isUnsendableSession says to the one that replaces
 * it, so it does not repeat what ended the last: the work in the world is
 * still there, only the conversation is new. */
export function freshSessionNotice(message: string): string {
  const reason = unsendableReason(message) ?? 'overflow';
  const images = reason === 'too-large' && /image/i.test(message);
  const why = reason === 'refused'
    ? "the model's provider refused its requests, most likely over a file it had read"
    : reason === 'too-large'
      ? `its requests became larger than the model's provider accepts${images ? ', through the images it had viewed' : ''}`
      : "it outgrew the model's context window";
  const advice = reason === 'refused'
    ? 'A file you read is sent to the model as what its name says (a .pdf as a PDF, a .png as an image) and stays in the session: before reading a downloaded file, check what it really is (`file <path>`) — a site that refuses a download often answers with an HTML error page, saved under the name you gave it.'
    : images
      ? 'Every image you view stays in the session and is sent again with every request: view only the images you need, downscaled (about 1000 px on the long side is plenty) or cropped to the part that matters.'
      : 'Keep what enters the session small: read files and command output in parts rather than whole.';
  return `Your previous session ended because ${why}: "${message.replace(/\s+/g, ' ').trim().slice(0, 300)}". `
    + 'This is a new session with the conversation so far; what that session did in the world (files, commits, installed tools) is still there, so check before redoing it. '
    + advice;
}

/**
 * A signal-9 / OOM-signature kill: the model subprocess was reaped by SIGKILL
 * (signal 9) or an explicit out-of-memory error surfaced — nothing the agent said
 * or did. The Claude Agent SDK surfaces this as the opaque "Claude Code process
 * terminated by signal SIGKILL" (karmax#4).
 *
 * The SENDER is not encoded in the message and is NOT always the kernel OOM
 * killer. On karmax's single-host deployment two senders dominate: (1) the OS OOM
 * killer under real memory pressure, and (2) karmax's OWN reapOrphans() sweep
 * (src/agent/custody.ts), which SIGKILLs a prior incarnation's in-flight agents
 * after a restart/reload — the confirmed cause in the 2026-07 incident, where
 * journalctl/oomd logged zero kills. Both are environmental and both should
 * retry-and-resume, so this predicate matches either; the caller decides the
 * wording by checking live memory (see signalKillMessage in activities/core.ts).
 *
 * Pure (a string parse) so it is the ONE shared predicate for both the activity's
 * error classifier (classifyTurnError) and the software-dev auto-resolve path
 * (tracked separately) — the two must agree on "is this a signal-9/OOM kill?".
 * Cancellation is filtered out upstream (an aborted turn rethrows before
 * classification), so a SIGKILL that reaches classification is environmental.
 */
export function isResourceKill(message: string): boolean {
  const lc = String(message ?? '').toLowerCase();
  return (
    /\bsigkill\b/.test(lc) ||
    /terminated by signal\s+9\b/.test(lc) ||
    /\bsignal\s+9\b/.test(lc) ||
    // 128 + 9: a wrapper (a shell, the sandbox relay) reporting its child's SIGKILL.
    /\bexited with code 137\b/.test(lc) ||
    /\benomem\b/.test(lc) ||
    /out of memory|cannot allocate memory|memory exhausted|oom[\s-]?kill(?:ed|er)?/.test(lc)
  );
}

/** Exit statuses of a process ended by a signal it handled (128 + N), as
 * Claude Code reports SIGTERM: it exits 143 rather than dying by the signal. */
const STOP_EXIT_CODES: Record<string, NodeJS.Signals> = { 129: 'SIGHUP', 130: 'SIGINT', 131: 'SIGQUIT', 143: 'SIGTERM' };

/**
 * The signal that stopped an agent's harness from outside, read from how its
 * adapter reports the end ("Claude Code process exited with code 143",
 * "… terminated by signal SIGTERM", Codex's "(signal SIGTERM)"), or undefined.
 *
 * A turn that tavya or a person stops never gets here (a cancelled turn
 * rethrows its abort before classification, and the adapter ends a harness
 * it stopped itself with what it reported), so a stop signal that does was
 * sent by nobody's decision about this turn: another launcher's pidfile reaper
 * (#1079), a sandbox or VM shutting down, a command of the agent's own. Like
 * SIGKILL (isResourceKill), it is infrastructure: the turn retries and
 * resumes its session. SIGKILL stays with isResourceKill, which names memory.
 */
export function agentStopSignal(message: string): NodeJS.Signals | undefined {
  const text = String(message ?? '');
  const named = /(?:terminated by signal|killed by signal|\(signal)\s+(SIGTERM|SIGHUP|SIGINT|SIGQUIT)\b/i.exec(text)?.[1];
  if (named) return named.toUpperCase() as NodeJS.Signals;
  const code = /\bprocess exited with code (\d+)\b|\(exit (\d+)\)/i.exec(text);
  return code ? STOP_EXIT_CODES[code[1] ?? code[2]!] : undefined;
}

/** Detect + classify a usage/session-limit error from its message. Pure. */
export function classifyLimitError(message: string, options: LimitClassifierOptions = {}): LimitClassification {
  const m = String(message ?? '');
  if (isProviderPolicyRejection(m, options)) return { limited: false };
  // A CDN's block page ("Access denied | … used Cloudflare …") is no account verdict.
  if (!options.legacy && isNetworkEdgeBlock(m)) return { limited: false };
  const lc = m.toLowerCase();
  const tokens = words(lc);

  // Machine codes and stable protocol statuses remain authoritative.
  const credential = /invalid_api_key|invalid x-api-key|\b401\b|unauthorized|access denied/.test(lc);
  const hardCode = /insufficient_quota|exceeded your current quota|payment required|\b402\b/.test(lc)
    // Codex's CodexErrorInfo for a ChatGPT plan that does not include Codex
    // ("To use Codex with your ChatGPT plan, upgrade to Plus"): only a person
    // can change the plan (#1803). New histories only, like below.
    || (!options.legacy && /usagenotincluded|usage_not_included/.test(lc));
  // A customer-set API spend limit (an API key's, project's or organization's)
  // ends only when a person raises it: Codex's CodexErrorInfo and message since
  // 0.172.0 (#62329), and OpenAI's own codes. Likewise a model gateway's spend
  // limit (Codex 0.180.0, #66999: `gatewaySpendLimitExceeded`, whose message is
  // the gateway's own guidance or Codex's "You've reached your spend limit.
  // Contact your administrator…"). New histories only, like below.
  const spendLimit = !options.legacy
    && /(?:api_?key|project|organization|gateway)_?spend_?limit_?exceeded|has reached its spend limit|reached your spend limit/.test(lc);

  // Stable human phrases retained for compatibility with old workflow histories and
  // with providers (notably subscription CLIs) that expose no machine error code.
  const knownHardCredit = /out of (?:usage )?credits?|insufficient (?:usage )?credits?/.test(lc)
    || (!options.legacy && /credit balance is too low/.test(lc));
  const knownLimit =
    /you'?ve hit your|usage limit|usagelimitreached|session limit|weekly limit|rate.?limit|too many requests|\b429\b/.test(lc)
    // Codex's real CodexErrorInfo code (audit R-10); new histories only, so replay
    // of recorded messages keeps its classification.
    || (!options.legacy && /usagelimitexceeded/.test(lc));

  // Provider-scoped semantic fallback: combine a state word with an account/quota
  // noun within a short window. This generalizes across wording changes without
  // treating arbitrary project errors containing "quota" as provider failures.
  const exhaustion = new Set(['out', 'exhausted', 'depleted', 'insufficient', 'empty', 'consumed', 'spent', 'exceeded']);
  const quotaNouns = new Set(['quota', 'quotas', 'credit', 'credits', 'balance', 'allowance']);
  const limitStates = new Set([...exhaustion, 'hit', 'reached', 'limited', 'remaining']);
  const semanticLimit =
    !!options.providerOrigin &&
    (termsNear(tokens, limitStates, quotaNouns) ||
      /(?:no|zero|0)\s+(?:credits?|quota|allowance)\s+(?:left|remaining|available)/.test(lc) ||
      /(?:maximum|max)\s+(?:usage|requests?)\s+(?:reached|exceeded)/.test(lc));
  const semanticHardCredit =
    !!options.providerOrigin &&
    (termsNear(tokens, exhaustion, new Set(['credit', 'credits', 'balance'])) ||
      /(?:no|zero|0)\s+credits?\s+(?:left|remaining|available)/.test(lc) ||
      /not enough\s+(?:usage\s+)?credits?/.test(lc));

  const hard = credential || hardCode || spendLimit || knownHardCredit || semanticHardCredit;
  const limited = hard || knownLimit || semanticLimit;
  if (!limited) return { limited: false };
  if (hard) return { limited: true, hard: true, kind: credential ? 'credential' : 'quota' };

  let window: LimitWindow = '5h';
  let note: string | undefined;
  if (/weekly limit/.test(lc)) {
    window = 'weekly';
  } else if (/session limit|5-?hour/.test(lc)) {
    window = '5h';
  } else {
    // Replayed (legacy) messages keep the names they were read with.
    const modelLimit = lc.match(options.legacy ? /\b(opus|sonnet|haiku)\b[^.]*limit/ : /\b(opus|sonnet|haiku|fable)\b[^.]*limit/);
    if (modelLimit) {
      window = 'model';
      note = modelLimit[1];
    }
  }
  // "resets Jul 5, 2:19am" (Claude) · "try again at 5:55 PM" / "in 20 minutes" (Codex).
  // Message-only failures in older histories keep the routing they recorded.
  const resetMatch = options.legacy
    ? m.match(/resets?\s+([^\n."']+?)(?:\s*[.\n"']|$)/i)
    : m.match(/(?:resets?|try again)\s+(?:at\s+)?([^\n."']+?)(?:\s*[.\n"']|$)/i);
  const resetHint = resetMatch ? resetMatch[1]!.trim() : undefined;
  return { limited: true, kind: 'quota', window, ...(resetHint ? { resetHint } : {}), ...(note ? { note } : {}) };
}

/** An API-key throttle (HTTP 429, or a rate-limit error inside the stream):
 * the wait the provider asked for, and when an empty bucket refills, in whole
 * seconds. */
export interface ApiThrottle { retryAfterSeconds?: number; refillSeconds?: number }

/** Every throttle wait is capped: a longer one is not a throttle, and the
 * next 429 says again. */
const MAX_THROTTLE_SECONDS = 24 * 3600;
const DURATION_UNIT_SECONDS: Record<string, number> = { h: 3600, m: 60, s: 1, ms: 0.001 };

/** A Go-style relative duration as OpenAI writes it ("1.5s", "120ms", "6m0s"),
 * in seconds; undefined for anything else. */
function goDurationSeconds(text: string): number | undefined {
  if (!/^(?:\d+(?:\.\d+)?(?:ms|h|m|s))+$/.test(text)) return undefined;
  let seconds = 0;
  for (const [, amount, unit] of text.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) seconds += Number(amount) * DURATION_UNIT_SECONDS[unit!]!;
  return seconds;
}
const wait = (seconds: number) => Math.ceil(Math.min(seconds, MAX_THROTTLE_SECONDS));

/** Read the wait an API response asks for (AD-3), the way the providers' own
 * SDKs do: OpenAI's `retry-after-ms`, then `Retry-After` as delta-seconds or an
 * HTTP date. OpenAI's `x-ratelimit-reset-*` give the time to a FULL refill, so
 * only an empty bucket's (`x-ratelimit-remaining-*: 0`) says anything, and
 * less than the message's own wait. Undefined for anything but a 429. */
export function apiThrottle(res: { status: number; headers: Headers }, nowMs = Date.now()): ApiThrottle | undefined {
  if (res.status !== 429) return undefined;
  const raw = res.headers.get('retry-after')?.trim();
  const retryAfter = [
    Number(res.headers.get('retry-after-ms') ?? NaN) / 1000,
    raw && /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : raw ? (Date.parse(raw) - nowMs) / 1000 : NaN,
  ].find((seconds) => seconds > 0);
  const refills = ['requests', 'tokens']
    .filter((bucket) => res.headers.get(`x-ratelimit-remaining-${bucket}`)?.trim() === '0')
    .map((bucket) => goDurationSeconds(res.headers.get(`x-ratelimit-reset-${bucket}`)?.trim() ?? '') ?? NaN)
    .filter((seconds) => seconds > 0);
  return { ...(retryAfter !== undefined ? { retryAfterSeconds: wait(retryAfter) } : {}),
    ...(refills.length ? { refillSeconds: wait(Math.max(...refills)) } : {}) };
}

/** The wait a throttle's own message names, read strictly as a relative
 * duration ("Please try again in 1.5s."). Never a clock time: the general
 * reset parse reads "in 1.5s" as one o'clock, parking a key for half a day. */
function throttleMessageSeconds(message: string): number | undefined {
  const match = /\btry again in\s+(\d+(?:\.\d+)?(?:ms|h|m|s)(?:\d+(?:\.\d+)?(?:ms|h|m|s))*)(?![a-z])/i.exec(message)
    ?? /\btry again in\s+(\d+(?:\.\d+)?)\s*(milliseconds?|seconds?|minutes?|hours?)\b/i.exec(message);
  if (!match) return undefined;
  const seconds = match[2] === undefined ? goDurationSeconds(match[1]!.toLowerCase())
    : Number(match[1]) * ({ millisecond: 0.001, second: 1, minute: 60, hour: 3600 } as Record<string, number>)[match[2].toLowerCase().replace(/s$/, '')]!;
  return seconds !== undefined && seconds > 0 ? wait(seconds) : undefined;
}

/** Convert a provider message into a typed failure when it is recognizable, while
 * leaving unrelated provider errors alone. This is the human-wording fallback; a
 * structured provider signal should call `providerFailure` directly.
 *
 * `throttle` marks an API-key rate limit. Those windows are seconds to a minute,
 * so the reset comes from the provider's Retry-After, else a relative wait the
 * message names, else an empty bucket's refill, else one minute — never the five-hour subscription fallback,
 * which parked a merely throttled key's login for the rest of the afternoon,
 * nor the general reset parse, which reads subscription clock times. */
export function providerErrorFromMessage(
  provider: ProviderFailureMetadata['provider'],
  message: string,
  source: ProviderFailureSource = 'message',
  throttle?: ApiThrottle,
): Error {
  if (isProviderPolicyRejection(message, { providerOrigin: true })) return new ProviderPolicyFailure(message, provider);
  if (isNetworkEdgeBlock(message)) return new NetworkEdgeBlock(provider, message);
  const cls = classifyLimitError(message, { providerOrigin: true });
  if (!cls.limited) return new Error(message);
  if (throttle && !cls.hard)
    cls.resetHint = `in ${throttle.retryAfterSeconds ?? throttleMessageSeconds(message) ?? throttle.refillSeconds ?? 60}s`;
  const diagnostic = nativeProviderDiagnostic(message);
  return new ProviderFailure(message, {
    kind: cls.kind ?? 'quota',
    permanence: cls.hard ? 'hard' : 'transient',
    provider,
    source,
    ...(cls.window ? { window: cls.window } : {}),
    ...(cls.resetHint ? { resetHint: cls.resetHint } : {}),
    ...(cls.note ? { note: cls.note } : {}),
    ...(diagnostic ? { diagnostic } : {}),
  });
}

/** Construct a typed failure from a provider-native quota/error event. */
export function providerFailure(
  message: string,
  metadata: Omit<ProviderFailureMetadata, 'source'> & { source?: ProviderFailureSource },
): ProviderFailure {
  return new ProviderFailure(message, { ...metadata, source: metadata.source ?? 'structured' });
}

/** Only provider-tagged failures may change shared account availability. */
export function classifyProviderTurnError(
  err: unknown,
  provider?: ProviderFailureMetadata['provider'],
): { classification: LimitClassification; metadata?: ProviderFailureMetadata } {
  if (err instanceof ProviderPolicyFailure || isProviderPolicyRejection(err)) return { classification: { limited: false } };
  if (err instanceof ProviderOutage) return { classification: { limited: false } };
  if (err instanceof ProviderFailure) {
    const m = err.metadata;
    // One model's cap is no limit of the login: other models' turns may use
    // it, so it stays with this task, which avoids the login for its model
    // until the reset and asks for another (wiki features/quota-scheduling).
    const modelOnly = m.window === 'model' && m.permanence !== 'hard';
    return {
      classification: {
        limited: true,
        hard: m.permanence === 'hard' || undefined,
        kind: m.kind,
        provider: m.provider,
        window: m.window,
        resetHint: m.resetHint,
        note: m.note,
        diagnostic: m.diagnostic,
        ...(m.scope === 'task' || modelOnly ? { taskScoped: true } : {}),
      },
      metadata: modelOnly && m.scope !== 'task' ? { ...m, scope: 'task' } : m,
    };
  }
  if (!(err instanceof ProviderStreamError)) return { classification: { limited: false } };
  const message = err.message;
  const classification = classifyLimitError(message, { providerOrigin: true });
  if (!classification.limited) return { classification };
  const diagnostic = nativeProviderDiagnostic(message);
  const modelOnly = classification.window === 'model' && !classification.hard;
  return {
    classification: modelOnly ? { ...classification, taskScoped: true } : classification,
    metadata: {
      kind: classification.kind ?? 'quota',
      permanence: classification.hard ? 'hard' : 'transient',
      provider,
      source: 'message',
      ...(classification.window ? { window: classification.window } : {}),
      ...(classification.resetHint ? { resetHint: classification.resetHint } : {}),
      ...(classification.note ? { note: classification.note } : {}),
      ...(diagnostic ? { diagnostic } : {}),
      ...(modelOnly ? { scope: 'task' as const } : {}),
    },
  };
}

/**
 * Resolve an absolute reset instant (epoch ms) from a human-readable hint, in the
 * host local timezone. Falls back conservatively (5h for a session/model limit,
 * 7d for a weekly limit) when the hint is missing or unparseable. Never returns a
 * past instant or one absurdly far out.
 *
 * NOTE (v1 limitation): parsing is in the HOST local timezone. If karmax runs in a
 * different zone than the account's, a `quotaTimezone` setting should be threaded
 * in here later; for now local time matches the common single-host deployment.
 */
export function resetAtFromHint(resetHint: string | undefined, window: LimitWindow, nowMs: number): number {
  const fallback = () => nowMs + (window === 'weekly' ? 7 * 24 : 5) * 3_600_000;
  if (!resetHint) return fallback();
  const hint = resetHint.trim().toLowerCase();

  // Relative forms (machine-readable, e.g. Codex's `resets_in_seconds`): "in 3600s",
  // "in 90 minutes", "in 3 hours". Checked BEFORE clock times so "3600s" isn't
  // misread as a wall-clock time. Bounded to ≤14 days to reject absurd values.
  const rel = hint.match(/(?:in\s+)?(\d+)\s*(s|sec|secs|second|seconds)\b/);
  if (rel) {
    const secs = parseInt(rel[1]!, 10);
    if (secs > 0 && secs <= 14 * 24 * 3600) return nowMs + secs * 1000;
  }
  const relM = hint.match(/in\s+(\d+)\s*(m|min|mins|minute|minutes)\b/);
  if (relM) {
    const n = parseInt(relM[1]!, 10);
    if (n > 0 && n <= 14 * 24 * 60) return nowMs + n * 60_000;
  }
  const relH = hint.match(/in\s+(\d+)\s*(h|hr|hrs|hour|hours)\b/);
  if (relH) {
    const n = parseInt(relH[1]!, 10);
    if (n > 0 && n <= 14 * 24) return nowMs + n * 3_600_000;
  }

  const timeMatch = hint.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/);
  if (!timeMatch) return fallback();
  let hour = parseInt(timeMatch[1]!, 10);
  const min = timeMatch[2] ? parseInt(timeMatch[2], 10) : 0;
  const ampm = timeMatch[3];
  if (ampm === 'pm' && hour < 12) hour += 12;
  if (ampm === 'am' && hour === 12) hour = 0;
  if (hour > 23 || min > 59) return fallback();

  const now = new Date(nowMs);
  const target = new Date(nowMs);
  target.setHours(hour, min, 0, 0);

  const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const dayMatch = hint.match(/\b(sun|mon|tue|wed|thu|fri|sat)/);
  if (dayMatch) {
    const targetDow = days.indexOf(dayMatch[1]!);
    let delta = (targetDow - now.getDay() + 7) % 7;
    if (delta === 0 && target.getTime() <= nowMs) delta = 7;
    target.setDate(target.getDate() + delta);
  } else if (target.getTime() <= nowMs) {
    target.setDate(target.getDate() + 1); // already past today → tomorrow
  }

  const at = target.getTime();
  if (at <= nowMs || at > nowMs + 8 * 24 * 3_600_000) return fallback();
  return at;
}
