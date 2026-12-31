/**
 * How loudly an ask is passed on (wiki features/time-limited-asks): an agent
 * that passes the question asked of it to people (escalate, escalate_to_human
 * of a sub-task's question) never makes it quieter than it was asked, and a
 * time-limited ask (a one-time code form, `expiresInMinutes`) is critical
 * however it was asked (#1519: a sub-task's critical request for a Google SMS
 * code went to its parent agent, whose escalate named no urgency: it rang
 * nothing and the code lapsed).
 *
 * Pure: workflows, the gateway and tests share it.
 */
import { askMinutes, askTimeLimit } from './message-forms.js';
import { urgencyRank, type Urgency } from './types.js';
import type { LiveFlowReason } from '../scheduling/live-flow.js';

/** The louder of two urgencies (an absent one is no louder than anything). */
export function louder(a: Urgency, b: Urgency | undefined): Urgency {
  return b && urgencyRank(b) > urgencyRank(a) ? b : a;
}

/** How loudly the question a task waits on was asked: its own urgency and headline, critical when it is time-limited. */
export function passedLoudness(waitingFor: { urgency?: Urgency; headline?: string; detail?: string } | undefined): { urgency?: Urgency; headline?: string } {
  if (!waitingFor) return {};
  const floor = loudnessFloor({ ask: 'other', timeLimited: !!askTimeLimit(waitingFor.detail) });
  const urgency = floor ? withFloor(waitingFor.urgency ?? floor.urgency, floor) : waitingFor.urgency;
  return { ...(urgency ? { urgency } : {}), ...(waitingFor.headline ? { headline: waitingFor.headline } : {}) };
}

// ── The floor: how loudly tavya rings an ask, whatever its asker said ──────
//
// Wiki features/ask-loudness. Critical = something outside tavya lapses if
// this waits (the owner, 2026-12-31: "agents often refuse to raise critical
// notifications for critical things"; the CEO's rule, task #1889). tavya
// decides from what it knows, never from an agent's words, and an agent can
// raise an ask above its floor but never below it:
//  1. a time-limited ask (a one-time code, a phone prompt, 3-D Secure; an ask
//     that names its deadline with `expires_in_minutes`, rule 4);
//  2. an identity request (lend a site, use a vault login, an app's sign-in,
//     a card or a payment) raised in a live flow: by a command in the
//     person's browser or computer (a site lend: its page waits there), or
//     while the task works there or has a code out (src/scheduling/live-flow.ts);
//  3. the step to turn on the person's browser or computer while a task that
//     waits on it is in a live flow (any reason: it is what holds the flow).
// Everything else keeps its asker's level (permissions, GitHub access,
// settings, designs, Reviews, plain questions, credentials or payments not
// tied to an open page). Critical still never rings for what the person
// already read (ring-policy.ts), and a request its Authorizer can decide goes
// there first (authorizer-hold.ts reads the asker's own level, not this).

/** What an ask is, for its floor: an identity request, the step to turn a device on, or anything else. */
export type AskClass = 'identity' | 'device-step' | 'other';

/**
 * Why an ask rings critical whatever its asker said. How it rings differs (ring-policy.ts, the CEO's rule of
 * 2026-12-31): `time-limited` (rule 1: a code, a phone prompt, a question with `expires_in_minutes`) rings at once,
 * day or night; `deadline` (rule 4: a request whose asker named what lapses) waits while the person is at a tavya
 * page, which shows it; `live-flow` and `device-step` (rules 2–3) wait for that too, and through the person's quiet
 * hours unless they were at a tavya page in the last half hour: a lapsed sign-in or checkout page can be opened
 * again in the morning, a code the person triggered cannot.
 */
export type FloorReason = 'time-limited' | 'deadline' | 'live-flow' | 'device-step';
export const FLOOR_REASONS: readonly FloorReason[] = ['time-limited', 'deadline', 'live-flow', 'device-step'];

export interface FloorFacts {
  ask: AskClass;
  /** It lapses within minutes, and only the person can answer it (a code form, a question's `expiresInMinutes`). */
  timeLimited?: boolean;
  /** Its asker named what lapses if it waits (a request's `expires_in_minutes`), and it has not lapsed yet. */
  deadline?: boolean;
  /** Raised by a command running in the person's browser or computer: the page it was on waits there. */
  fromDevice?: boolean;
  /** The task's live flow now, if any (src/scheduling/live-flow.ts liveFlow). */
  live?: LiveFlowReason;
}

/** The floor an ask's urgency may not go below: critical with its reason, or none (its asker's level stands). */
export function loudnessFloor(facts: FloorFacts): { urgency: 'critical'; reason: FloorReason } | undefined {
  if (facts.timeLimited) return { urgency: 'critical', reason: 'time-limited' };
  if (facts.deadline) return { urgency: 'critical', reason: 'deadline' };
  // A page outside tavya waits: on the person's device, or mid sign-in with a code out (`answered` alone shows none).
  if (facts.ask === 'identity' && (facts.fromDevice || facts.live === 'device' || facts.live === 'code'))
    return { urgency: 'critical', reason: 'live-flow' };
  if (facts.ask === 'device-step' && facts.live) return { urgency: 'critical', reason: 'device-step' };
  return undefined;
}

/** An urgency raised to its floor (never lowered). */
export function withFloor(urgency: Urgency, floor: { urgency: Urgency } | undefined): Urgency {
  return louder(urgency, floor?.urgency);
}

/** Vault items that sign in as someone or pay: using one is lending an identity (wiki features/simple-permissions). */
const IDENTITY_ITEMS = new Set(['login', 'session', 'card', 'passkey']);

/**
 * What an ask event is, for its floor, from what tavya wrote on it (never an
 * agent's words). `fromDevice`: a site lend is raised only by a command in the
 * person's own browser or on their computer (PersonBrowser.borrowSite,
 * person-screen-identity), and an older browser asked through a `browser-site:`
 * card; either way the page it was on waits for the answer.
 */
export function askClassOf(type: string, payload: Record<string, unknown>): { ask: AskClass; fromDevice?: boolean } {
  if (type === 'relay.approval-requested') return { ask: payload.want === 'online' ? 'device-step' : 'other' };
  if (type === 'credential.approval-requested') {
    if (typeof payload.site === 'string' && payload.site) return { ask: 'identity', fromDevice: true };
    // A login's new site (a fill refused on a page of another site), a login, a session, a card; an item not in the vault for a site.
    if (payload.kind === 'site' || IDENTITY_ITEMS.has(String(payload.itemType ?? ''))
      || (!payload.itemId && !payload.itemType && typeof payload.domain === 'string' && payload.domain)) return { ask: 'identity' };
    return { ask: 'other' };
  }
  // A payment (not a report that one failed, which asks to release it).
  if (type === 'spend.approval-requested') return { ask: payload.fillReport ? 'other' : 'identity' };
  // An app account, signed in by its person (an OAuth consent).
  if (type === 'connection.requested') return { ask: 'identity' };
  if (type === 'mcp.elicitation-requested' && typeof payload.connectionId === 'string' && /^browser-(site|resume):/.test(payload.connectionId))
    return { ask: 'identity', fromDevice: true };
  return { ask: 'other' };
}

/**
 * A request's deadline, as its asker named it (`expires_in_minutes` on request_spend or request_permission, rule 4):
 * kv `ask-deadline:<requestId>` = `{minutes, at}`, kept beside the request so every raise of it (its Authorizer
 * leaving it to people, a parent passing it on) reads the same limit, counted from when it was asked.
 */
export const askDeadlineKey = (requestId: string) => `ask-deadline:${requestId}`;
export interface AskDeadline { minutes: number; at: number }
export function readAskDeadline(raw: string | undefined): AskDeadline | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as { minutes?: unknown; at?: unknown };
    const minutes = askMinutes(value.minutes);
    return minutes && typeof value.at === 'number' ? { minutes, at: value.at } : undefined;
  } catch { return undefined; }
}

/** Whether a request's deadline still lasts at `now`. */
export function deadlineLasts(deadline: AskDeadline | undefined, now = Date.now()): boolean {
  return !!deadline && deadline.at + deadline.minutes * 60_000 > now;
}

/**
 * Whether an ask event lapses within minutes and only its person can answer: its `expiresInMinutes`, or a form with
 * a code field or a time limit in its words. The ask itself only: a lifecycle tick that restates it (`view.updated`)
 * carries the level it was asked at (pause sets critical at the tool), and lifting the row again on every tick
 * re-rang it as a new ask, a minute after the last instead of five (tests/ask-alert-journey).
 */
export function askEventTimeLimited(type: string, payload: Record<string, unknown>): boolean {
  if (type === 'view.updated') return false;
  if (askMinutes(payload.expiresInMinutes)) return true;
  const words = type === 'task.escalated' || type === 'ask.unreached' ? payload.detail : undefined;
  return typeof words === 'string' && !!askTimeLimit(words);
}

// ── What agents are told (tool descriptions: src/agent/tools.ts, src/platform/mcp.ts) ──

/** `urgency` on every ask: what it does, and that tavya's floor stands under it. */
export const URGENCY_WORDS = 'How loudly to ring them. What lapses if it waits rings critical by itself; never ask quieter: give expires_in_minutes.';

/** `expires_in_minutes` on a question (pause; escalate_to_human says "As on pause"). Kept short: both count
 * against Antigravity's tool budget, and past it Antigravity drops the largest tool, which pause nearly is. */
export const EXPIRES_WORDS = 'Minutes until it lapses (1–60), if waiting loses something: a one-time code or phone prompt, '
  + 'a session, cart, held seat, slot or offer timing out. Rings this task\'s person at once, critical; a "code" form field implies 10.';

/** `expires_in_minutes` on a request (request_spend, request_permission). */
export const REQUEST_EXPIRES_WORDS = 'If what this unblocks will lapse (a checkout or sign-in session, cart, held seat, slot, offer): '
  + 'minutes left, 1–60. Its decider is then rung critical. E.g. a checkout timing out in 15 minutes: 15.';
