import { urgencyRank, type Urgency } from './types.js';

/**
 * Whether a queued push rings now, later or never (wiki features/push-and-voice
 * § What rings; task #1546). Chrome takes away a site's notifications when it
 * sends many that are rarely tapped, so a device rings only for what needs the
 * person now and is not already in front of them:
 *
 *  - **critical** rings at once, unless the person already read it (it was on
 *    their screen). Nothing below holds it.
 *  - **anything else** (high, and the levels a person opted in to):
 *    1. read meanwhile (seen on a page): never rings;
 *    2. waits {@link RING_GRACE_MS} after it was queued, so what is answered,
 *       withdrawn or decided by someone else within the minute never rings;
 *    3. waits while the person is active on a visible tavya page on any device
 *       (the page shows it; it rings once they leave, if still unread);
 *    4. waits through their quiet hours ({@link QUIET_HOURS}, their time zone);
 *    5. beyond {@link RINGS_PER_DAY} rings in the last 24 hours, it does not
 *       ring at all: the Inbox keeps it.
 *
 * The per-task spacing of #1473/#1494 (ringTime) still decides when a ring is
 * queued; this decides what happens when it is due. Test alerts never pass here.
 */
export const RING_GRACE_MS = 2 * 60_000;
/** A page counts as in use this long after its person last touched it. */
export const PRESENCE_IDLE_MS = 2 * 60_000;
/** While they are active, a held ring is looked at again this often (a page that closes says nothing). */
export const PRESENCE_RECHECK_MS = 20_000;
/** At most this many non-critical rings per person per rolling 24 hours. */
export const RINGS_PER_DAY = 6;
export const RING_DAY_MS = 24 * 3_600_000;
/** Local hours [start, end) in which only critical rings. */
export const QUIET_HOURS = { start: 22, end: 8 } as const;

export type RingDecision =
  | { ring: true; renotify: boolean }
  | { hold: number; why: 'grace' | 'presence' | 'quiet' }
  | { drop: 'read' | 'cap' };

export interface RingInput {
  urgency: Urgency;
  /** When the ring was queued (the outbox row's createdAt). */
  queuedAt: number;
  now: number;
  /** The inbox row is still unread. */
  unread: boolean;
  /** Until when the person counts as active on a visible page (PresenceBoard), if they are. */
  activeUntil?: number;
  /** Their quiet hours: on (the default) and their time zone (none known: no quiet hours). */
  quiet?: { on: boolean; timeZone?: string };
  /** Non-critical rings in the last 24 hours. */
  ringsToday: number;
  /** The last notification this tag showed on their devices: a louder one alerts again. */
  last?: { urgency: Urgency };
}

export function ringDecision(input: RingInput): RingDecision {
  const { now } = input;
  if (!input.unread) return { drop: 'read' };
  const louder = !input.last || urgencyRank(input.urgency) > urgencyRank(input.last.urgency);
  if (input.urgency === 'critical') return { ring: true, renotify: true };
  if (now < input.queuedAt + RING_GRACE_MS) return { hold: input.queuedAt + RING_GRACE_MS, why: 'grace' };
  if (input.activeUntil && input.activeUntil > now) return { hold: Math.min(input.activeUntil, now + PRESENCE_RECHECK_MS), why: 'presence' };
  const quietEnd = input.quiet?.on && input.quiet.timeZone ? quietHoursEnd(now, input.quiet.timeZone) : undefined;
  if (quietEnd) return { hold: quietEnd, why: 'quiet' };
  if (input.ringsToday >= RINGS_PER_DAY) return { drop: 'cap' };
  return { ring: true, renotify: louder };
}

/** The local hour and minute at `now` in `timeZone`; undefined for a zone this runtime does not know. */
export function localTime(now: number, timeZone: string): { hour: number; minute: number; second: number } | undefined {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23' })
      .formatToParts(new Date(now));
    const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
    const time = { hour: part('hour') % 24, minute: part('minute'), second: part('second') };
    return Number.isFinite(time.hour) && Number.isFinite(time.minute) ? time : undefined;
  } catch { return undefined; }
}

/** A valid IANA time zone name, as a browser reports it (Intl…resolvedOptions().timeZone). */
export function validTimeZone(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(value)) return undefined;
  return localTime(Date.now(), value) ? value : undefined;
}

/** When the quiet hours `now` falls in end (local {@link QUIET_HOURS}.end:00), or undefined outside them. */
export function quietHoursEnd(now: number, timeZone: string): number | undefined {
  const time = localTime(now, timeZone);
  if (!time) return undefined;
  const { start, end } = QUIET_HOURS;
  const inside = time.hour >= start || time.hour < end;
  if (!inside) return undefined;
  const hoursLeft = time.hour >= start ? 24 - time.hour + end : end - time.hour;
  // Whole minutes from the start of this hour; a DST change tonight moves the end by its hour, which is fine.
  return now + (hoursLeft * 3600 - time.minute * 60 - time.second) * 1000;
}
