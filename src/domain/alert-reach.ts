import type { Urgency } from './types.js';
import { formFences, parseForm } from './message-forms.js';

/**
 * What can interrupt one person for an ask at one urgency, in one organization,
 * right now (wiki features/push-and-voice § Who an ask can alert). The inbox
 * row and an open console page are always there; these are the channels that
 * reach a person who is not looking at tavya.
 */
export interface AlertReach {
  userId: string;
  name?: string;
  urgency: Urgency;
  /** The person asked for this level to interrupt them (its Push box in Profile → Notifications). */
  wanted: boolean;
  /** Devices this ask is pushed to: their devices when the level is pushed, else 0. */
  pushDevices: number;
  /** Devices they have at all (some with the level off). */
  devices: number;
  /** Email goes out for this level, and this installation sends email. */
  email: boolean;
  /** Its ring waits until then: they were rung about this task a moment ago ({@link ringTime}). */
  heldUntil?: number;
}

/** The first urgent ask that could not interrupt a person: the console's
 * one-time tip (`GET /api/inbox/unalerted`), until they dismiss it or a device
 * of theirs gets push. */
export interface MissedAlert {
  at: number;
  urgency: Urgency;
  organizationId: string;
  inboxId: string;
  taskId: string;
  seenAt?: number;
}

/** Per person first, so a device of theirs clears every organization's at once. */
export const missedAlertPrefix = (userId: string): string => `unalerted:${userId}:`;
export const missedAlertKey = (organizationId: string, userId: string): string => `${missedAlertPrefix(userId)}${organizationId}`;

export function readMissedAlert(raw: string | undefined): MissedAlert | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<MissedAlert>;
    return typeof value?.at === 'number' && typeof value.inboxId === 'string' && typeof value.organizationId === 'string'
      && typeof value.taskId === 'string' && typeof value.urgency === 'string' ? value as MissedAlert : undefined;
  } catch { return undefined; }
}

/** Something will interrupt them: a pushed device or an email. */
export function alerts(reach: AlertReach): boolean {
  return reach.pushDevices > 0 || reach.email;
}

/** One person's line in an agent's tool result: who it reached, and through what. */
export function reachLine(reach: AlertReach): string {
  const who = reach.name || `user:${reach.userId}`;
  const via = [
    ...(reach.pushDevices ? [`push to ${reach.pushDevices} device${reach.pushDevices === 1 ? '' : 's'}`] : []),
    ...(reach.email ? ['email'] : []),
  ];
  if (via.length) return `${who}: ${via.join(' and ')}${reach.heldUntil ? ` at ${utcTime(reach.heldUntil)} (they were rung about this task a moment ago)` : ''}`;
  if (!reach.wanted) return `${who}: in their inbox only (they don't get alerts for ${reach.urgency} asks)`;
  const missing = reach.devices ? 'Notify is off for this level' : 'no device of theirs has notifications on';
  return `${who}: nothing can alert them (${missing}; email off): they see it only when they open tavya`;
}

const utcTime = (at: number) => `${new Date(at).toISOString().slice(11, 16)} UTC`;

/** Where an asking agent's reach waits for its next turn: escalate_to_human stops the turn inside the call, so its result is never read. */
export const askReachNoticeKey = (taskId: string, speaker: string) => `reach-notice:${taskId}:${speaker}`;
/** What that next turn is told: when it asked, who it reached and through what. */
export function askReachNotice(at: number, reached: readonly string[], note?: string): string {
  return `Your question at ${utcTime(at)} reached ${reached.join('; ')}.${note ? ` ${note}` : ''}`;
}

/** The note an agent reads when an urgent ask can ring nobody it went to. */
export function unreachableNote(reaches: AlertReach[]): string | undefined {
  const silent = reaches.filter((reach) => reach.wanted && !alerts(reach));
  if (!silent.length || silent.length < reaches.filter((reach) => reach.wanted).length) return undefined;
  return 'No device can alert them now: they see this when they next open tavya, which then shows them how to turn alerts on. '
    + 'If it cannot wait, plan for a late answer.';
}

/** At most one ring (push, email, Slack) per person per task in this long
 * about the same ask, unless it got more urgent (wiki features/push-and-voice § Repeated rings). */
export const RING_INTERVAL_MS = 5 * 60_000;
/** …and about another ask on the same task, at least this long after the last ring. */
export const RING_FLOOR_MS = 60_000;

/** The last ring a person got about one task (table `alert_rings`): when, how urgent (its rank), and which ask ({@link askRingKey}). */
export interface LastRing { at: number; urgency: number; ask?: string }

/**
 * When a ring at `urgency` (its rank) about `ask`, due at `at`, goes: at once,
 * or once the hold ends — never dropped (#1494: a second critical ask, a new
 * SMS code 2 min 46 s after the first, rang nothing). Louder than the last
 * ring: at once. The same ask again (restated, or replaced by a reworded
 * copy, which keeps its key): {@link RING_INTERVAL_MS} after the last ring.
 * Another ask: at least {@link RING_FLOOR_MS} after it.
 */
export function ringTime(last: LastRing | undefined, urgency: number, at: number, ask?: string): number {
  if (!last || urgency > last.urgency) return at;
  const hold = (last.ask ?? '') === (ask ?? '') ? RING_INTERVAL_MS : RING_FLOOR_MS;
  return Math.max(at, last.at + hold);
}

/** Which ask a ring is about: its words, so the lifecycle tick that lists a
 * wait and the escalation that states its urgency are one ask. */
export function askRingKey(text: unknown): string {
  const words = String(text ?? '').replace(/\s+/g, ' ').trim();
  // FNV-1a: short, stable and pure.
  let hash = 0x811c9dc5;
  for (let i = 0; i < words.length; i++) { hash ^= words.charCodeAt(i); hash = Math.imul(hash, 0x01000193) >>> 0; }
  return `ask:${hash.toString(36)}:${words.length}`;
}

/** How much of an ask a device shows (push, the console's popup and row): its first line, this long at most. */
export const ASK_LINE_MAX = 120;

/**
 * An ask's first line, for a notification (#1494: a push that said only
 * "#1456 · escalated" asked nothing a person could act on): forms and code
 * dropped (a form's fields, defaults and placeholders never leave the task),
 * markdown plain, cut to {@link ASK_LINE_MAX} characters. Credentials are the
 * caller's to scrub first.
 */
export function askFirstLine(text: unknown, max = ASK_LINE_MAX): string {
  const said = String(text ?? '').replace(/\r\n?/g, '\n');
  const line = said.replace(/```[\s\S]*?(?:```|$)/g, '\n').split('\n')
    .map((part) => part.replace(/^[#>*\-\s]+/, '').replace(/\*\*|__|`/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').trim())
    .find(Boolean) ?? formQuestion(said);
  const chars = [...line];
  return chars.length > max ? `${chars.slice(0, max - 1).join('').trimEnd()}…` : line;
}

/** A message that is only a form says what it asks by its title or its first question ("Which logo?"). */
function formQuestion(text: string): string {
  const fence = formFences(text)[0];
  const parsed = fence ? parseForm(fence.source) : undefined;
  return (parsed?.form?.title || parsed?.form?.fields[0]?.label || '').trim();
}

