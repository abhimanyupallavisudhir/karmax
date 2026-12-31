/**
 * A turn that continues a flow that is live now (wiki features/quota-scheduling
 * § Live flows): a person just answered one of the task's asks, a one-time code
 * is out or just came back, or the task is working in the person's own browser
 * or computer. Such a turn is never kept back for higher-priority work: the
 * person is at the screen, a code lapses in minutes, a sign-in or a checkout
 * times out, and holding it makes them do the step again. These turns are short
 * (a reply, the next steps on a page), so letting them through does not
 * threaten the quota kept for better work; what they spend still counts.
 *
 * Read from what tavya records, never from what an agent says: a person's
 * answer is a message by a signed-in person that answered an open ask, or a
 * person's decision on one of the task's requests; a code ask is a form with a
 * code field or a time limit (wiki features/time-limited-asks); device use is a
 * command the person's browser or computer ran for the task. Pure: the planner
 * reads the facts (Store.liveFlowFacts) and asks this.
 */

/** Why a turn is let through. */
export type LiveFlowReason = 'code' | 'device' | 'answered';

export interface LiveFlowFacts {
  /** When a person last answered or acted on one of the task's asks (a question, a form, a request's card, a device step). */
  answeredAt?: number;
  /** The task's time-limited asks: when asked, how many minutes they last, when a person answered. */
  timeLimited?: { askedAt: number; minutes: number; answeredAt?: number }[];
  /** When the person's browser or computer last ran something for the task, and which. */
  device?: { at: number; kind: PersonDeviceKind };
}

/** `browser`: the tavya extension; `computer`: the browsing relay; `computer-browser`: tavya's browser on their computer; `screen`: their own screen (wiki features/person-computer-use). */
export type PersonDeviceKind = 'browser' | 'computer' | 'computer-browser' | 'screen';
const PERSON_DEVICE_KINDS: readonly string[] = ['browser', 'computer', 'computer-browser', 'screen'] satisfies PersonDeviceKind[];

export interface LiveFlow { reason: LiveFlowReason; /** Until when it stays live (ms), unless something new happens. */ until: number }

/**
 * How long after a person's answer its task's turns count as live (rule 1).
 * Production, 2026-11-27 → 12-27 (754 answers): the turn an answer wakes asks
 * for a login at once (p99 7.6 min); the requests that follow come at 162 per
 * 5 minutes in the first 5, then 72, 43, and from 15 minutes on at the ~20 per
 * 5 minutes of the agent's ordinary later work. 15 minutes is that knee.
 */
export const ANSWER_WINDOW_MS = 15 * 60_000;
/**
 * How long after the person's browser or computer last ran something for the
 * task its turns count as live (rule 3). Production, same 30 days (251 turns
 * that used the device again): since its previous use, 89 came within 15
 * minutes, 18 more by 30, then ≈ 1 per 5 minutes (save a 40–45 minute bump of
 * timed pauses). 30 minutes keeps the dense part and its shoulder, and is how
 * long sign-in steps and checkouts usually stay open.
 */
export const DEVICE_WINDOW_MS = 30 * 60_000;

/** The live flow a task's next turn continues at `now`, if any: a code first (it lapses soonest), then the device, then an answer. */
export function liveFlow(facts: LiveFlowFacts | undefined, now: number): LiveFlow | undefined {
  if (!facts) return undefined;
  const live: LiveFlow[] = [];
  for (const ask of facts.timeLimited ?? []) {
    if (ask.askedAt > now) continue;
    // Out and unanswered: live while it lasts. Answered: live as any answer is, from the answer.
    const until = ask.answeredAt !== undefined ? ask.answeredAt + ANSWER_WINDOW_MS : ask.askedAt + ask.minutes * 60_000;
    if (until > now && (ask.answeredAt === undefined || ask.answeredAt <= now)) live.push({ reason: 'code', until });
  }
  if (facts.device && facts.device.at <= now && facts.device.at + DEVICE_WINDOW_MS > now)
    live.push({ reason: 'device', until: facts.device.at + DEVICE_WINDOW_MS });
  if (facts.answeredAt !== undefined && facts.answeredAt <= now && facts.answeredAt + ANSWER_WINDOW_MS > now)
    live.push({ reason: 'answered', until: facts.answeredAt + ANSWER_WINDOW_MS });
  const order: LiveFlowReason[] = ['code', 'device', 'answered'];
  return live.sort((a, b) => order.indexOf(a.reason) - order.indexOf(b.reason))[0];
}

/** The kv mark of a task's last use of a person's device (Store.liveFlowFacts reads it). */
export const personDeviceUseKey = (taskId: string) => `person-device:used:${taskId}`;
/** A turn the planner let through for its live flow, while it runs: `{turnId, reason, at}`. */
export const letThroughKey = (taskId: string) => `scheduling:let-through:${taskId}`;
export interface LetThrough { turnId: string; reason: LiveFlowReason; at: number }

/**
 * The person's device ran something for `taskId` (a browser command, relay traffic, a device step that woke it).
 * The identity requests the task has open now lapse with its flow, so they rise to critical, ringing once
 * (Store.raiseToFloor; wiki features/ask-loudness): looked at when the device is first used, then at most once a
 * {@link DEVICE_WINDOW_MS}, after the use is recorded (asks raised since are lifted where they are raised).
 */
export async function markPersonDeviceUse(store: { kvSet(k: string, v: string): Promise<void> | void; kvGet?(k: string): Promise<string | undefined> | string | undefined;
  raiseToFloor?(taskId: string, at: number, live: LiveFlowReason): Promise<number> }, taskId: string,
  kind: PersonDeviceKind, at = Date.now()): Promise<void> {
  if (!taskId) return;
  await store.kvSet(personDeviceUseKey(taskId), JSON.stringify({ at, kind }));
  if (!store.raiseToFloor || !store.kvGet) return;
  const raised = Number(await store.kvGet(floorRaisedKey(taskId)));
  if (Number.isFinite(raised) && raised > 0 && raised + DEVICE_WINDOW_MS > at) return;
  await store.kvSet(floorRaisedKey(taskId), String(at));
  await store.raiseToFloor(taskId, at, 'device').catch((error) => console.warn(`[asks] could not raise ${taskId}'s asks to their floor:`, (error as Error)?.message ?? error));
}

/** When a task's open asks were last lifted for its device use (markPersonDeviceUse). */
export const floorRaisedKey = (taskId: string) => `ask-floor:device:${taskId}`;

export function readDeviceUse(raw: string | undefined): LiveFlowFacts['device'] {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as { at?: unknown; kind?: unknown };
    return typeof value.at === 'number' && PERSON_DEVICE_KINDS.includes(String(value.kind))
      ? { at: value.at, kind: value.kind as PersonDeviceKind } : undefined;
  } catch { return undefined; }
}
