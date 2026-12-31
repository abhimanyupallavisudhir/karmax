/**
 * The one mechanism that resumes work waiting on a person's device (wiki
 * features/person-devices): a refusal writes a waiter, the device's hello wakes
 * it. Kept in kv, so it survives a tavya restart and either app of a deploy
 * drain settles it; presence itself stays in each hub (in memory) and is asked
 * through `presence`.
 *
 * - `wait(need, task)`: the task waits for that person's device of that kind
 *   (written before the refusal is said; if the device arrived meanwhile, the
 *   caller is told it is online instead).
 * - `online(device)`: a hub's hello. Each waiter it satisfies (same account and
 *   kind: the key; version high enough) is claimed once — a compare-and-set
 *   delete, so two devices connecting at once wake a task once — and woken
 *   through `wake` (the durable queue of messages, KarmaxApi.deviceNotice).
 * - `sweep()`: once after boot and then every few minutes: waiters whose
 *   device is online (a hello that reached the other app), whose task ended
 *   (dropped), or older than DEVICE_WAIT_KEPT_MS (told once, dropped).
 *
 * #1645's browser waiters (`person-browser:waiting:<owner>:<task>`) are read as
 * browser waiters too, so none written before this is lost.
 */
import type { Store } from '../store/db.js';
import { markPersonDeviceUse, type LiveFlowReason } from '../scheduling/live-flow.js';
import { loudnessFloor, withFloor } from '../domain/ask-loudness.js';
import { randomUUID } from 'node:crypto';
import {
  AGENT_INPUT_CAPABILITY, DEVICE_ASIDE_MS, DEVICE_KINDS, agentInputMinimum, outdatedBrowser, DEVICE_WAIT_KEPT_MS, accountSelector, capabilityVersion, cliVersionOfRelay, parseRelayVersion, deviceAskedText, deviceAsideText, deviceBackText, deviceCause,
  deviceGaveUpText, devicePutAsideText, deviceStepShowAt, deviceStepText, deviceTooOldText, endedBlocked, satisfies, selfHealing, versionAtLeast,
  type DeviceCause, type DeviceKind, type DeviceNeed, type DeviceSeen, type DeviceStepText, type DeviceWaiter, type RelayApp,
} from '../domain/person-devices.js';

/** What a step's device must be: online, and new enough (a version, or what its hello says it can). */
type Need = Pick<DeviceNeed, 'user' | 'kind' | 'minVersion' | 'capabilities'>;
const needOf = (user: string, kind: DeviceKind, of: Pick<DeviceNeed, 'minVersion' | 'capabilities'>): Need =>
  ({ user, kind, ...(of.minVersion ? { minVersion: of.minVersion } : {}), ...(of.capabilities?.length ? { capabilities: of.capabilities } : {}) });
const union = (...lists: Array<readonly string[] | undefined>): string[] | undefined => {
  const all = [...new Set(lists.flatMap((list) => list ?? []))].sort();
  return all.length ? all : undefined;
};

type DevicesStore = Pick<Store, 'kvGet' | 'kvSet' | 'kvDelete' | 'kvEntries' | 'kvCompareAndSet' | 'getTask' | 'userDisplayName'>
  & Partial<Pick<Store, 'getProject' | 'findPerson' | 'linkedAccounts' | 'syncDeviceInbox' | 'eventsOfType'>>;

const WAIT = 'person-device:wait:';
const TASK = 'person-device:task:';
const SEEN = 'person-device:seen:';
/** One shared step per person and device kind: `person-device:ask:<user>:<kind>` (wiki features/person-devices § The ask). */
const ASK = 'person-device:ask:';
/** Which steps a task waits on: `person-device:asked:<task>:<user>:<kind>` = the step's id (a turn that ends on one parks). */
const ASKED = 'person-device:asked:';
/** "Not now" (DEVICE_ASIDE_MS): `person-device:aside:<user>:<kind>` = {at, title}. */
const ASIDE = 'person-device:aside:';
/** An outdated browser's step was raised (once per browser: its sign-in): `person-device:outdated:<user>:<grant>` = {at, version}. */
const OUTDATED = 'person-device:outdated:';
/** #1645's browser waiters: `person-browser:waiting:<owner>:<task>` = when (ms). */
const LEGACY_BROWSER = 'person-browser:waiting:';

const waitKey = (user: string, kind: DeviceKind, taskId: string) => `${WAIT}${user}:${kind}:${taskId}`;
const taskKey = (taskId: string, user: string, kind: DeviceKind) => `${TASK}${taskId}:${user}:${kind}`;
const seenKey = (user: string, kind: DeviceKind) => `${SEEN}${user}:${kind}`;
const askKey = (user: string, kind: DeviceKind) => `${ASK}${user}:${kind}`;
const askedKey = (taskId: string, user: string, kind: DeviceKind) => `${ASKED}${taskId}:${user}:${kind}`;
const asideKey = (user: string, kind: DeviceKind) => `${ASIDE}${user}:${kind}`;
const outdatedKey = (user: string, grant: string) => `${OUTDATED}${user}:${grant}`;
const ENDED = new Set(['done', 'cancelled', 'failed']);

/** A waiter row, parsed from its key and value. */
export interface WaiterRow extends DeviceWaiter { user: string; kind: DeviceKind; taskId: string; key: string; raw: string; legacy?: boolean }

/** When a device of this kind was last connected (kept per person and kind). */
export interface DeviceLastSeen { at: number; version: string; label?: string; app?: RelayApp; service?: boolean; copy?: DeviceSeen['copy'] }

/** The person said "Not now" to their step for a kind: when, and to what. */
export interface DeviceAside { at: number; title: string }

/** A person's one step for a device kind, shared by every task waiting on it. */
export interface DeviceAsk {
  id: string;
  cause: DeviceCause;
  /** The step's title as last said (a waiting task's words). */
  title: string;
  minVersion?: string;
  /** What the device must say it can (every waiting task's, together): when any, these tick it, not a version. */
  capabilities?: string[];
  /** What it said when last shown (title and how): a step whose words changed is shown again in place, unrung. */
  shown?: string;
  /** Where its row is listed: the organization of the first task that asked. */
  organizationId: string;
  openedAt: number;
  /** When it is shown (and pushed): at once, or once a device that may come back by itself has been away DEVICE_STEP_AFTER_MS. */
  showAt: number;
  shownAt?: number;
  /** Its person was rung for it already (a per-task relay step carried over at boot): shown later without ringing. */
  quiet?: boolean;
  tasks: Array<{ taskId: string; at: number; why?: string }>;
  /**
   * Raised by tavya itself for an outdated browser (wiki features/person-devices § Outdated browsers), not by a task: it
   * stays open with no task on it, until a browser of this kind that agents may give input to connects (settle), its
   * person puts it aside, or every outdated browser it names (`grants`) is signed out.
   */
  standing?: boolean;
  /** The outdated browsers (their sign-ins) a standing step was raised for. */
  grants?: string[];
}

/** What an ask answered: the device is online (repeat the call), or the step is open for it. */
export type DeviceAskAnswer = { status: 'online'; text: string } | { status: 'asked'; text: string; ask: DeviceAsk }
  /** The person said "Not now" within DEVICE_ASIDE_MS: nothing is asked (the task still waits on its device). */
  | { status: 'aside'; text: string };

export interface PersonDevicesDeps {
  store: DevicesStore;
  /** Tell a task's agent, waking it: durable (KarmaxApi.deviceNotice). */
  wake(taskId: string, text: string): Promise<void>;
  /** Have a task look again at what it waits on (a step it was parked on closed): KarmaxApi.connectionsChanged. */
  nudge?(taskId: string): Promise<void>;
  /** Whether a browser's sign-in still stands (a standing step closes once every outdated browser it names is signed out). */
  grantLive?(grantId: string): Promise<boolean>;
  now?: () => number;
  /** A task's live flow now (src/scheduling/live-flow.ts), if any: its step rings critical (wiki features/ask-loudness, rule 3). */
  liveFlow?(taskId: string): Promise<LiveFlowReason | undefined>;
}

/** What a step said, to tell whether its words changed since it was shown. */
const stepShown = (step: DeviceStepText): string => JSON.stringify([step.title, step.how, step.command ?? '']);

function parseAsk(raw: string): DeviceAsk | undefined {
  try {
    const ask = JSON.parse(raw) as DeviceAsk;
    return typeof ask?.id === 'string' && Array.isArray(ask.tasks) ? ask : undefined;
  } catch { return undefined; }
}

function parseWaiter(key: string, raw: string): WaiterRow | undefined {
  if (key.startsWith(WAIT)) {
    const [user, kind, ...rest] = key.slice(WAIT.length).split(':');
    const taskId = rest.join(':');
    if (!user || !taskId || !DEVICE_KINDS.includes(kind as DeviceKind)) return undefined;
    try {
      const value = JSON.parse(raw) as DeviceWaiter;
      if (typeof value?.at !== 'number') return undefined;
      return { ...value, user, kind: kind as DeviceKind, taskId, key, raw };
    } catch { return undefined; }
  }
  if (key.startsWith(LEGACY_BROWSER)) {
    const [user, ...rest] = key.slice(LEGACY_BROWSER.length).split(':');
    const taskId = rest.join(':');
    const at = Number(raw);
    if (!user || !taskId || !Number.isFinite(at)) return undefined;
    return { at, user, kind: 'browser', taskId, key, raw, legacy: true };
  }
  return undefined;
}

/** Everything kept about a person's devices and the tasks waiting on them (account erasure; #1645's browser rows are its own). */
export async function deletePersonDeviceData(store: Pick<Store, 'kvDelete' | 'kvEntries'>, user: string): Promise<void> {
  for (const kind of DEVICE_KINDS) {
    await store.kvDelete(seenKey(user, kind));
    await store.kvDelete(askKey(user, kind));
    await store.kvDelete(asideKey(user, kind));
    for (const { key } of await store.kvEntries(`${WAIT}${user}:${kind}:`)) await store.kvDelete(key);
  }
  for (const { key } of await store.kvEntries(`${OUTDATED}${user}:`)) await store.kvDelete(key);
  for (const prefix of [TASK, ASKED]) for (const { key } of await store.kvEntries(prefix)) {
    const parts = key.slice(prefix.length).split(':');
    if (parts.at(-2) === user) await store.kvDelete(key);
  }
}

const seenOf = (device: DeviceSeen, at: number): DeviceLastSeen =>
  ({ at, version: device.version, ...(device.label ? { label: device.label } : {}), ...(device.app ? { app: device.app } : {}),
    ...(device.service ? { service: true } : {}), ...(device.copy ? { copy: device.copy } : {}) });

export class PersonDevices {
  private presence = new Map<DeviceKind, (user: string) => DeviceSeen[]>();
  constructor(private deps: PersonDevicesDeps) {}

  private now() { return this.deps.now?.() ?? Date.now(); }

  /** A hub tells how to ask who of a person is online now (each hub keeps its own sockets). */
  setPresence(kind: DeviceKind, online: (user: string) => DeviceSeen[]): void { this.presence.set(kind, online); }

  /** A device of this person and kind that is online now and satisfies the need, if any. */
  onlineNow(need: Need): DeviceSeen | undefined {
    return (this.presence.get(need.kind)?.(need.user) ?? []).find((device) => satisfies(device, need));
  }

  /** A device of this person and kind that is connected now, whatever its version (the registry's answer: Profile → Browser & computer). */
  connectedNow(user: string, kind: DeviceKind): DeviceSeen | undefined {
    return (this.presence.get(kind)?.(user) ?? [])[0];
  }

  /** Why the device a need names is not there now (from presence and last seen). */
  async cause(need: Need): Promise<DeviceCause> {
    const online = this.connectedNow(need.user, need.kind);
    const lastSeen = await this.lastSeen(need.user, need.kind);
    return deviceCause({ ...(lastSeen ? { lastSeen } : {}), ...(online ? { online } : {}), ...needOf(need.user, need.kind, need), now: this.now() });
  }

  /**
   * The task waits for this person's device (said before its refusal). If one
   * satisfying it is online by the time the waiter is written — it connected
   * between the caller's check and now — the waiter is taken back and that
   * device returned: the caller goes on (or says "back now, repeat").
   */
  async wait(need: DeviceNeed, taskId: string): Promise<{ online?: DeviceSeen; aside?: DeviceAside }> {
    const { store } = this.deps;
    const key = waitKey(need.user, need.kind, taskId);
    const prior = await this.parse(key);
    // Without the hubs (an activity's askIfStuck) the cause is unknown here: keep the one the refusal recorded.
    const cause = this.presence.has(need.kind) ? await this.cause(need) : prior?.cause;
    const now = this.now();
    const waiter: DeviceWaiter = { at: prior?.at ?? now, lastAt: now, ...(need.minVersion ? { minVersion: need.minVersion } : {}),
      ...(need.capabilities?.length ? { capabilities: need.capabilities } : {}), ...(need.feature ? { feature: need.feature } : {}), ...(cause ? { cause } : {}) };
    const raw = JSON.stringify(waiter);
    await store.kvSet(key, raw);
    await store.kvSet(taskKey(taskId, need.user, need.kind), '1');
    const online = this.onlineNow(need);
    if (online && await store.kvCompareAndSet(key, raw, undefined)) {
      await store.kvDelete(taskKey(taskId, need.user, need.kind));
      await this.unlist(need.user, need.kind, taskId);
      return { online };
    }
    const aside = await this.aside(need.user, need.kind);
    return aside ? { aside } : {};
  }

  /** The person's "Not now" for this kind, while it holds (DEVICE_ASIDE_MS). */
  async aside(user: string, kind: DeviceKind): Promise<DeviceAside | undefined> {
    const raw = await this.deps.store.kvGet(asideKey(user, kind));
    if (!raw) return undefined;
    try {
      const aside = JSON.parse(raw) as DeviceAside;
      if (typeof aside?.at === 'number' && this.now() - aside.at < DEVICE_ASIDE_MS) return aside;
    } catch { /* unreadable: gone */ }
    await this.deps.store.kvDelete(asideKey(user, kind));
    return undefined;
  }

  /** What a task waits on now (for its wait's words, and so a turn that ends on it parks). */
  async waitingFor(taskId: string): Promise<WaiterRow[]> {
    const out: WaiterRow[] = [];
    for (const { key } of await this.deps.store.kvEntries(`${TASK}${taskId}:`)) {
      const [user, kind] = key.slice(`${TASK}${taskId}:`.length).split(':');
      if (!user || !DEVICE_KINDS.includes(kind as DeviceKind)) continue;
      const row = await this.parse(waitKey(user, kind as DeviceKind, taskId));
      if (row) out.push(row);
      else await this.deps.store.kvDelete(key);
    }
    return out;
  }

  /** The tasks waiting on this person's device of this kind (a hub's own notes skip them: they hear it from here, once). */
  async waitingTasks(user: string, kind: DeviceKind): Promise<string[]> {
    return [...new Set((await this.rowsOf(user, kind)).map((row) => row.taskId))];
  }

  /** When this person's device of this kind was last connected, if ever (refusal texts: "last seen"). */
  async lastSeen(user: string, kind: DeviceKind): Promise<DeviceLastSeen | undefined> {
    const raw = await this.deps.store.kvGet(seenKey(user, kind));
    if (!raw) return undefined;
    try { return JSON.parse(raw) as DeviceLastSeen; } catch { return undefined; }
  }

  /** A device's hello (or its socket closing: `seen` only). Its waiters are woken; the number woken is returned. */
  async online(device: DeviceSeen): Promise<number> {
    const { store } = this.deps;
    const now = this.now();
    await store.kvSet(seenKey(device.user, device.kind), JSON.stringify(seenOf(device, now)));
    // A device the person set up ends their "Not now": asking again later rings again. A browser still too old for agents'
    // input (one reconnecting after a restart) is not one they set up: their "Not now" to updating it holds.
    if (!((device.kind === 'browser' || device.kind === 'computer-browser') && outdatedBrowser(device))) await store.kvDelete(asideKey(device.user, device.kind));
    await this.settle(device);
    const rows = await this.rowsOf(device.user, device.kind);
    let woken = 0;
    const ownerName = rows.length ? (await store.userDisplayName(device.user)) ?? undefined : undefined;
    for (const row of rows) {
      if (!satisfies(device, row)) { await this.tellTooOld(row, device, ownerName); continue; }
      if (!(await this.claim(row))) continue;
      if (now - row.at > DEVICE_WAIT_KEPT_MS || await this.ended(row.taskId)) continue;
      if (await this.wakeClaimed(row, deviceBackText({ kind: device.kind, ...(ownerName ? { ownerName } : {}),
        ...(device.label ? { label: device.label } : {}), since: row.at, now }))) woken++;
    }
    return woken;
  }

  /** A device closed: when it was last connected (the next refusal's "last seen"). */
  async offline(device: DeviceSeen, at = this.now()): Promise<void> {
    await this.deps.store.kvSet(seenKey(device.user, device.kind), JSON.stringify(seenOf(device, at)));
  }

  /**
   * Every waiter, looked at again: its device online now (a hello the other app
   * took during a deploy drain, or one before this process listened) → woken;
   * its task ended → dropped; kept DEVICE_WAIT_KEPT_MS → told once, dropped.
   */
  async sweep(): Promise<{ woken: number; dropped: number; gaveUp: number }> {
    const counts = { woken: 0, dropped: 0, gaveUp: 0 };
    const now = this.now();
    for (const row of await this.allRows()) {
      if (await this.ended(row.taskId)) { if (await this.claim(row)) counts.dropped++; continue; }
      if (now - row.at > DEVICE_WAIT_KEPT_MS) {
        if (!(await this.claim(row))) continue;
        const ownerName = (await this.deps.store.userDisplayName(row.user)) ?? undefined;
        if (await this.wakeClaimed(row, deviceGaveUpText({ kind: row.kind, ...(ownerName ? { ownerName } : {}), at: row.at }))) counts.gaveUp++;
        continue;
      }
      const device = this.onlineNow(needOf(row.user, row.kind, row));
      if (device && await this.claim(row)) {
        const ownerName = (await this.deps.store.userDisplayName(row.user)) ?? undefined;
        if (await this.wakeClaimed(row, deviceBackText({ kind: row.kind, ...(ownerName ? { ownerName } : {}), ...(device.label ? { label: device.label } : {}),
          since: row.at, now }))) counts.woken++;
      }
    }
    return counts;
  }

  /**
   * Sweep once `firstMs` after boot (devices reconnect within it: extension
   * ≤ ~2 min, relay ≤ ~1 min) and then every `everyMs`. Either app of a deploy
   * drain may sweep: a waiter is claimed once, so a task is woken once.
   */
  start(opts: { firstMs?: number; everyMs?: number; asksEveryMs?: number } = {}): () => void {
    const run = () => void this.sweep().then((counts) => {
      if (counts.woken || counts.gaveUp) console.log(`[devices] sweep: woke ${counts.woken}, gave up on ${counts.gaveUp}, dropped ${counts.dropped}`);
    }, (error) => console.warn('[devices] sweep failed:', error?.message ?? error));
    const runAsks = () => void this.sweepAsks().then((counts) => {
      if (counts.shown) console.log(`[devices] steps: showed ${counts.shown}, closed ${counts.closed}`);
    }, (error) => console.warn('[devices] step sweep failed:', error?.message ?? error));
    let every: NodeJS.Timeout | undefined;
    let asks: NodeJS.Timeout | undefined;
    const first = setTimeout(() => {
      run(); runAsks();
      void this.nudgeListed().then((nudged) => { if (nudged) console.log(`[devices] boot: ${nudged} task(s) on a step looked again`); },
        (error) => console.warn('[devices] boot nudge failed:', error?.message ?? error));
      every = setInterval(run, opts.everyMs ?? 5 * 60_000); every.unref?.();
      // A step waiting to be shown (a drop past DEVICE_STEP_AFTER_MS) is seen within a minute of its time.
      asks = setInterval(runAsks, opts.asksEveryMs ?? 60_000); asks.unref?.();
    }, opts.firstMs ?? 2 * 60_000);
    first.unref?.();
    return () => { clearTimeout(first); if (every) clearInterval(every); if (asks) clearInterval(asks); };
  }

  // ── the person's one step (wiki features/person-devices § The ask) ──

  /**
   * Ask the person for their device: the task waits on it (a waiter), and joins
   * their one step for this kind — opened if none is, never a second one. It is
   * shown (and pushed, once) at once when the device cannot come back by itself
   * or the agent asked, else only if it is still away DEVICE_STEP_AFTER_MS after
   * it was last seen. A device already online and new enough answers "online".
   */
  async ask(need: DeviceNeed & { why?: string }, taskId: string, opts: { explicit?: boolean; cause?: DeviceCause; /** Shown without ringing (a step its person was rung for already). */ quiet?: boolean } = {}): Promise<DeviceAskAnswer> {
    const { store } = this.deps;
    const ownerName = (await store.userDisplayName(need.user)) ?? undefined;
    const back = (device: DeviceSeen): DeviceAskAnswer => ({ status: 'online',
      text: `${deviceBackText({ kind: need.kind, ...(ownerName ? { ownerName } : {}), ...(device.label ? { label: device.label } : {}), now: this.now() })
        .replace(' Continue the work that needed it.', '')} Repeat your call.` });
    const here = this.onlineNow(need);
    if (here) return back(here);
    const { online, aside } = await this.wait(need, taskId);
    if (online) return back(online);
    // "Not now" holds: nothing is opened or rung, and the agent hears so (it still wakes if the device comes back).
    if (aside) return { status: 'aside', text: deviceAsideText({ kind: need.kind, ...(ownerName ? { ownerName } : {}), title: aside.title, at: aside.at }) };
    const now = this.now();
    const cause = opts.cause ?? await this.cause(need);
    const lastSeen = await this.lastSeen(need.user, need.kind);
    const showAt = deviceStepShowAt(cause, { ...(lastSeen ? { lastSeenAt: lastSeen.at } : {}), explicit: !!opts.explicit, now });
    const task = await store.getTask(taskId);
    const organizationId = (task && (await store.getProject?.(task.projectId))?.organizationId) ?? 'org_personal';
    let joined = false;
    let ask: DeviceAsk | undefined;
    for (let attempt = 0; attempt < 5 && !ask; attempt++) {
      const raw = await store.kvGet(askKey(need.user, need.kind));
      const prior = raw ? parseAsk(raw) : undefined;
      joined = !!prior;
      const minVersion = [prior?.minVersion, need.minVersion].filter((v): v is string => !!v)
        .reduce<string | undefined>((max, v) => !max || versionAtLeast(v, max) ? v : max, undefined);
      const capabilities = union(prior?.capabilities, need.capabilities);
      // A cause that cannot heal by itself is the step's (what the person must do), else the latest.
      const stepCause = prior && !selfHealing(prior.cause) && selfHealing(cause) ? prior.cause : cause;
      const next: DeviceAsk = prior
        ? { ...prior, ...(opts.quiet && prior.shownAt === undefined ? { quiet: true } : {}), cause: stepCause, ...(minVersion ? { minVersion } : {}),
          ...(capabilities ? { capabilities } : {}), showAt: Math.min(prior.showAt, showAt),
          tasks: [...prior.tasks.filter((t) => t.taskId !== taskId), { taskId, at: now, ...(need.why ? { why: need.why } : {}) }] }
        : { id: `dev_${randomUUID().slice(0, 12)}`, cause, title: '', ...(minVersion ? { minVersion } : {}), ...(capabilities ? { capabilities } : {}), ...(opts.quiet ? { quiet: true } : {}), organizationId, openedAt: now, showAt,
          tasks: [{ taskId, at: now, ...(need.why ? { why: need.why } : {}) }] };
      next.title = (await this.stepText(need.user, need.kind, next)).title;
      if (await store.kvCompareAndSet(askKey(need.user, need.kind), raw, JSON.stringify(next))) ask = next;
    }
    if (!ask) throw new Error('could not open the step: try again');
    await store.kvSet(askedKey(taskId, need.user, need.kind), ask.id);
    // Shown now, or (shown already) said again in place when its words changed: a task needing more than the step said.
    if (ask.showAt <= now || ask.shownAt !== undefined) await this.show(need.user, need.kind, { ring: ask.shownAt === undefined });
    return { status: 'asked', ask, text: deviceAskedText({ kind: need.kind, ...(ownerName ? { ownerName } : {}), title: ask.title,
      showAt: ask.shownAt ?? ask.showAt, now, joined: joined && ask.shownAt !== undefined, cause: ask.cause }) };
  }

  /**
   * A browser said hello too old for agents' input (wiki features/person-devices § Outdated browsers): its person gets
   * the one step for its kind at once, rung once, with no task needing to ask — raised once per browser (its sign-in),
   * whatever happened to the step since. It ticks itself when a browser of this kind that agents may use connects
   * (`settle`: capabilities decide). Not raised while the person's "Not now" holds, nor when one of theirs of this kind
   * that agents may use is online too (agents use that one: BrowserHub.pick). Whether it was raised now.
   */
  async outdated(device: DeviceSeen, browser: { grant: string; organizationId: string }): Promise<boolean> {
    const { store } = this.deps;
    if ((device.kind !== 'browser' && device.kind !== 'computer-browser') || !outdatedBrowser(device)) return false;
    const now = this.now();
    if (!(await store.kvCompareAndSet(outdatedKey(device.user, browser.grant), undefined, JSON.stringify({ at: now, version: device.version })))) return false;
    if (await this.aside(device.user, device.kind)) return false;
    const minVersion = agentInputMinimum(device.kind === 'browser' ? 'extension' : device.app ?? 'cli');
    const need: Need = { user: device.user, kind: device.kind, minVersion, capabilities: [AGENT_INPUT_CAPABILITY] };
    if (this.onlineNow(need)) return false;
    let ask: DeviceAsk | undefined;
    for (let attempt = 0; attempt < 5 && !ask; attempt++) {
      const raw = await store.kvGet(askKey(device.user, device.kind));
      const prior = raw ? parseAsk(raw) : undefined;
      const capabilities = union(prior?.capabilities, need.capabilities)!;
      const highest = [prior?.minVersion, minVersion].filter((v): v is string => !!v).reduce((max, v) => versionAtLeast(v, max) ? v : max);
      const grants = union(prior?.grants, [browser.grant])!;
      const next: DeviceAsk = prior
        ? { ...prior, standing: true, grants, cause: 'too-old', minVersion: highest, capabilities, showAt: Math.min(prior.showAt, now) }
        : { id: `dev_${randomUUID().slice(0, 12)}`, cause: 'too-old', title: '', minVersion, capabilities, organizationId: browser.organizationId,
          openedAt: now, showAt: now, tasks: [], standing: true, grants };
      next.title = (await this.stepText(device.user, device.kind, next)).title;
      if (await store.kvCompareAndSet(askKey(device.user, device.kind), raw, JSON.stringify(next))) ask = next;
    }
    if (!ask) return false;
    await this.show(device.user, device.kind, { ring: ask.shownAt === undefined });
    return true;
  }

  /** The steps a task waits on (its wait's words; a turn that ends on one parks). */
  async asksFor(taskId: string): Promise<Array<{ user: string; kind: DeviceKind; ask: DeviceAsk }>> {
    const { store } = this.deps;
    const out: Array<{ user: string; kind: DeviceKind; ask: DeviceAsk }> = [];
    for (const { key, value } of await store.kvEntries(`${ASKED}${taskId}:`)) {
      const [user, kind] = key.slice(`${ASKED}${taskId}:`.length).split(':');
      if (!user || !DEVICE_KINDS.includes(kind as DeviceKind)) continue;
      const raw = await store.kvGet(askKey(user, kind as DeviceKind));
      const ask = raw ? parseAsk(raw) : undefined;
      // Held only while it still waits on that device: a waiter woken (or given up on) frees it, whatever the step.
      const waiting = !!(await this.parse(waitKey(user, kind as DeviceKind, taskId)));
      if (waiting && ask?.id === value && ask.tasks.some((t) => t.taskId === taskId)) { out.push({ user, kind: kind as DeviceKind, ask }); continue; }
      await store.kvDelete(key);
      if (!waiting) await this.unlist(user, kind as DeviceKind, taskId);
    }
    return out;
  }

  /**
   * The steps that hold a task, read only (a view, get_task): what `asksFor`
   * answers, without tidying the stale rows it would drop.
   */
  async heldBy(taskId: string): Promise<Array<{ user: string; kind: DeviceKind; ask: DeviceAsk }>> {
    const { store } = this.deps;
    const out: Array<{ user: string; kind: DeviceKind; ask: DeviceAsk }> = [];
    for (const { key, value } of await store.kvEntries(`${ASKED}${taskId}:`)) {
      const [user, kind] = key.slice(`${ASKED}${taskId}:`.length).split(':');
      if (!user || !DEVICE_KINDS.includes(kind as DeviceKind)) continue;
      const raw = await store.kvGet(askKey(user, kind as DeviceKind));
      const ask = raw ? parseAsk(raw) : undefined;
      if (ask?.id === value && ask.tasks.some((t) => t.taskId === taskId) && await store.kvGet(waitKey(user, kind as DeviceKind, taskId)) !== undefined)
        out.push({ user, kind: kind as DeviceKind, ask });
    }
    return out;
  }

  /**
   * Every live task listed on a step looks again at what holds it (once after
   * boot): a Do wait parked under an earlier release re-checks under this one's
   * rules (a turn that opened its pull request, a wait its person put aside),
   * so it moves on without anyone touching it. One that still waits parks again.
   */
  async nudgeListed(): Promise<number> {
    const tasks = new Set<string>();
    for (const { key } of await this.deps.store.kvEntries(ASKED)) {
      const taskId = key.slice(ASKED.length).split(':')[0];
      if (taskId) tasks.add(taskId);
    }
    let nudged = 0;
    for (const taskId of tasks) {
      if (!this.deps.nudge || await this.ended(taskId)) continue;
      await this.nudge(taskId);
      nudged++;
    }
    return nudged;
  }

  /** A person's open step for a kind, if any. */
  async openAsk(user: string, kind: DeviceKind): Promise<DeviceAsk | undefined> {
    const raw = await this.deps.store.kvGet(askKey(user, kind));
    return raw ? parseAsk(raw) : undefined;
  }

  /**
   * A turn ended on a refusal without asking (CEO, 2026-12-20): a device that
   * cannot come back by itself (never set up, too old) opens the step anyway —
   * joining an open one, never a second. Only when the turn ENDED blocked on
   * it: a turn that carried on after its last refusal (its own browser, its own
   * connection; `endedBlocked`) finished another way, and nobody is asked.
   */
  async askIfStuck(taskId: string): Promise<boolean> {
    let asked = false;
    const rows = (await this.waitingFor(taskId)).filter((row) => row.cause && !selfHealing(row.cause));
    if (!rows.length) return false;
    const steps = ((await this.deps.store.eventsOfType?.(taskId, 'agent.activity')) ?? [])
      .map((event) => ({ at: event.ts, ...(event.payload as { kind?: string; phase?: string; title?: string }) }));
    for (const row of rows) {
      if (!endedBlocked(row.lastAt ?? row.at, steps)) continue;
      if ((await this.asksFor(taskId)).some((a) => a.user === row.user && a.kind === row.kind)) continue;
      const answer = await this.ask({ ...needOf(row.user, row.kind, row), ...(row.feature ? { feature: row.feature } : {}) }, taskId, { cause: row.cause });
      asked ||= answer.status === 'asked';
    }
    return asked;
  }

  /**
   * The task takes back its part of a person's step (withdraw_ask `device:<kind>`,
   * wiki features/task-status § Withdrawing an ask): it no longer waits on that
   * device and leaves the step, which closes (off For you) when no task is left
   * on it. Nobody is woken: the task itself said it no longer needs it.
   * Returns how many of its waits it ended (0: it waited on none).
   */
  async withdraw(taskId: string, kind?: DeviceKind): Promise<number> {
    let ended = 0;
    for (const row of await this.waitingFor(taskId)) {
      if (kind && row.kind !== kind) continue;
      if (await this.claim(row)) ended++;
    }
    for (const { key } of await this.deps.store.kvEntries(`${ASKED}${taskId}:`)) {
      const [user, other] = key.slice(`${ASKED}${taskId}:`.length).split(':');
      if (user && DEVICE_KINDS.includes(other as DeviceKind) && (!kind || other === kind)) await this.unlist(user, other as DeviceKind, taskId);
    }
    return ended;
  }

  /** "I did it": the step's device is looked at again; ticked if it is online (as the right account, new enough). */
  async check(user: string, kind: DeviceKind): Promise<{ done: boolean; text?: string }> {
    const ask = await this.openAsk(user, kind);
    if (!ask) return { done: true };
    const device = this.onlineNow(needOf(user, kind, ask));
    if (device) { await this.online(device); return { done: true }; }
    const name = (await this.deps.store.userDisplayName(user)) ?? 'your account';
    const any = this.connectedNow(user, kind);
    const needed = capabilityVersion(ask.capabilities, kind === 'browser' ? 'extension' : any?.app ?? 'cli') ?? ask.minVersion;
    return { done: false, text: any && (ask.minVersion || ask.capabilities?.length)
      ? `It is connected, but runs ${any.version || 'an unknown version'}: this needs ${needed ? `${needed} or later` : 'a newer one'}.`
      : `Not connected to tavya as ${name} yet. ${kind === 'browser' ? 'Open the tavya extension and check it is signed in as you.'
        : kind === 'computer-browser' ? 'Open it on your computer as the step says.' : 'Run the command in the step, or turn on the tavya app’s switch.'}` };
  }

  /** "Not now": the step closes for every task waiting on it, and each is woken to carry on without the device. */
  async putAside(user: string, kind: DeviceKind): Promise<number> {
    const { store } = this.deps;
    const raw = await store.kvGet(askKey(user, kind));
    const ask = raw ? parseAsk(raw) : undefined;
    if (!ask || !(await store.kvCompareAndSet(askKey(user, kind), raw, undefined))) return 0;
    // It sticks (DEVICE_ASIDE_MS): no task's ask opens or rings it again meanwhile.
    await store.kvSet(asideKey(user, kind), JSON.stringify({ at: this.now(), title: ask.title } satisfies DeviceAside));
    await store.syncDeviceInbox?.(user, kind, undefined);
    const ownerName = (await store.userDisplayName(user)) ?? undefined;
    let told = 0;
    for (const { taskId } of ask.tasks) {
      await store.kvDelete(askedKey(taskId, user, kind));
      const row = await this.parse(waitKey(user, kind, taskId));
      if (!row || !(await this.claim(row)) || await this.ended(taskId)) { await this.nudge(taskId); continue; }
      if (await this.wakeClaimed(row, devicePutAsideText({ kind, ...(ownerName ? { ownerName } : {}), title: ask.title }))) told++;
    }
    return told;
  }

  /**
   * Every open step, looked at again (each minute): its device online (a hello
   * the other app took) → ticked; its tasks ended → dropped from it (none left:
   * closed); its time to be shown come → shown and pushed, once.
   */
  async sweepAsks(): Promise<{ shown: number; closed: number }> {
    const { store } = this.deps;
    const counts = { shown: 0, closed: 0 };
    const now = this.now();
    for (const { key, value } of await store.kvEntries(ASK)) {
      const [user, kind] = key.slice(ASK.length).split(':') as [string, DeviceKind];
      const ask = parseAsk(value);
      if (!user || !DEVICE_KINDS.includes(kind) || !ask) continue;
      const device = this.onlineNow(needOf(user, kind, ask));
      if (device) { await this.online(device); counts.closed++; continue; }
      const live: DeviceAsk['tasks'] = [];
      for (const task of ask.tasks) if (!(await this.ended(task.taskId))) live.push(task);
      if (!live.length && !(ask.standing && await this.stillOutdated(user, kind, ask))) {
        if (await store.kvCompareAndSet(key, value, undefined)) { await store.syncDeviceInbox?.(user, kind, undefined); counts.closed++; }
        continue;
      }
      if (live.length !== ask.tasks.length && !(await store.kvCompareAndSet(key, value, JSON.stringify({ ...ask, tasks: live })))) continue;
      if (ask.shownAt === undefined && ask.showAt <= now && await this.show(user, kind)) counts.shown++;
      // Shown already: said again in place (never rung) when its tasks or its words changed — a step an earlier
      // release worded otherwise ("Open" for a browser that needs an update) updates itself after a deploy.
      else if (ask.shownAt !== undefined && (live.length !== ask.tasks.length || ask.shown !== stepShown(await this.stepText(user, kind, ask))))
        await this.show(user, kind, { ring: false });
    }
    return counts;
  }

  /** A standing step still has a browser to update: one of its kind connected that agents may not use, or one it names still signed in. */
  private async stillOutdated(user: string, kind: DeviceKind, ask: DeviceAsk): Promise<boolean> {
    if ((this.presence.get(kind)?.(user) ?? []).some(outdatedBrowser)) return true;
    if (!this.deps.grantLive) return true;
    for (const grant of ask.grants ?? []) if (await this.deps.grantLive(grant).catch(() => true)) return true;
    return false;
  }

  /** The step's words for its person: the exact command for their own account (src/domain/person-devices.ts deviceStepText). */
  async stepText(user: string, kind: DeviceKind, ask: Pick<DeviceAsk, 'cause' | 'minVersion' | 'capabilities'>,
    /** The browser it is about, when not the one connected (a Profile row of one that is away). */
    of?: { version?: string; app?: RelayApp; copy?: DeviceSeen['copy'] }): Promise<DeviceStepText> {
    const { store } = this.deps;
    const found = await store.findPerson?.({ id: user });
    const self: { id: string; name?: string; email?: string } = found
      ? { id: found.id, ...(found.name ? { name: found.name } : {}), ...(found.email ? { email: found.email } : {}) }
      : { id: user, ...((await store.userDisplayName(user)) ? { name: (await store.userDisplayName(user))! } : {}) };
    const linked = await Promise.all(((await store.linkedAccounts?.(user)) ?? []).map(async (id) => (await store.findPerson?.({ id })) ?? { id }));
    const lastSeen = await this.lastSeen(user, kind);
    // Too old: the step speaks of the connected one that does not do what it needs (an old copy left beside a new one).
    const connected = this.presence.get(kind)?.(user) ?? [];
    const online = (ask.cause === 'too-old' ? connected.find((device) => !satisfies(device, ask)) : undefined) ?? connected[0];
    // tavya's browser says its program's own version, and its sign-in which program that is (the CLI's `tavya relay` or
    // the desktop app; one connected before the app could open it was the CLI's). Before it ever connected, the person's
    // relay tells which program they use.
    const browserSeen = kind === 'computer-browser' ? online ?? lastSeen : undefined;
    const relay = kind === 'computer-browser' && !browserSeen?.version
      ? (this.presence.get('computer')?.(user) ?? [])[0] ?? await this.lastSeen(user, 'computer') : undefined;
    const app = kind !== 'computer-browser' ? undefined : of?.app ?? (browserSeen?.version ? browserSeen.app ?? 'cli' : relay?.app);
    const cliVersion = kind === 'computer' ? cliVersionOfRelay(online ?? lastSeen)
      : kind === 'computer-browser' ? (app === 'cli' && browserSeen?.version) || cliVersionOfRelay(relay) || undefined : undefined;
    const appVersion = kind === 'screen' ? parseRelayVersion((online ?? lastSeen)?.version).version || undefined
      : kind !== 'computer-browser' || app !== 'desktop' ? undefined
      : browserSeen?.version || (relay ? parseRelayVersion(relay.version).version : '') || undefined;
    const version = of?.version ?? online?.version ?? lastSeen?.version;
    // What it needs, as the person's own program numbers it (the CLI and the app number their releases apart).
    const program = kind === 'browser' ? 'extension' as const : kind === 'computer-browser' ? app : undefined;
    const minVersion = capabilityVersion(ask.capabilities, program) ?? ask.minVersion;
    // Their CLI relay runs as a service (`tavya relay --install`): its update restarts the service.
    const relaySeen = kind === 'computer-browser' && app === 'cli' ? (this.presence.get('computer')?.(user) ?? [])[0] ?? await this.lastSeen(user, 'computer') : undefined;
    // Which copy only a browser seen says; one never seen (or last seen before hellos said) is not told to move.
    const copy = kind === 'browser' ? of?.copy ?? (online ?? lastSeen)?.copy : undefined;
    return deviceStepText({ kind, cause: ask.cause, selector: accountSelector({ id: self.id, ...(self.name ? { name: self.name } : {}), ...(self.email ? { email: self.email } : {}) },
      linked.map((a) => ({ id: a.id, ...('name' in a && a.name ? { name: a.name } : {}), ...('email' in a && a.email ? { email: a.email } : {}) }))),
      ...(self.name ? { name: self.name } : {}), ...(self.email ? { email: self.email } : {}), severalAccounts: linked.length > 0,
      ...(cliVersion ? { cliVersion } : {}), ...(version ? { version } : {}), ...(minVersion ? { minVersion } : {}),
      ...(app ? { app } : {}), ...(appVersion ? { appVersion } : {}), ...(relaySeen?.service && relaySeen.app === 'cli' ? { service: true } : {}),
      ...(kind === 'browser' && copy ? { copy } : {}) });
  }

  /** The first live flow among a step's tasks, if any. */
  private async liveOf(taskIds: string[]): Promise<LiveFlowReason | undefined> {
    if (!this.deps.liveFlow) return undefined;
    for (const taskId of taskIds) {
      const live = await this.deps.liveFlow(taskId).catch(() => undefined);
      if (live) return live;
    }
    return undefined;
  }

  /** Show the step: its one row for the person (rung once, when it is first shown). Whether it was newly shown. */
  private async show(user: string, kind: DeviceKind, opts: { ring?: boolean } = {}): Promise<boolean> {
    const { store } = this.deps;
    if (!store.syncDeviceInbox) return false;
    const raw = await store.kvGet(askKey(user, kind));
    const ask = raw ? parseAsk(raw) : undefined;
    if (!ask) return false;
    const step = await this.stepText(user, kind, ask);
    const tasks = await Promise.all(ask.tasks.map(async ({ taskId }) => {
      const task = await store.getTask(taskId);
      return { id: taskId, ...(task?.num !== undefined && task?.num !== null ? { num: task.num } : {}), title: task?.title ?? '', ...(task ? { projectId: task.projectId } : {}) };
    }));
    // A row that could not be written leaves the step unshown: the next sweepAsks shows it.
    // While a task it holds is in a live flow (a sign-in, a checkout, a code out), what lapses is outside tavya: critical.
    const floor = loudnessFloor({ ask: 'device-step', live: await this.liveOf(ask.tasks.map((t) => t.taskId)) });
    const fresh = await store.syncDeviceInbox(user, kind, { organizationId: ask.organizationId, askId: ask.id, cause: ask.cause, title: step.title,
      how: step.how, ...(step.command ? { command: step.command } : {}), ...(step.link ? { link: step.link } : {}), ...(ask.standing ? { standing: true } : {}), tasks }, this.now(), { ring: opts.ring !== false && !ask.quiet,
        urgency: withFloor('high', floor), raise: !ask.quiet })
      .catch((error) => { console.warn(`[devices] could not show ${ask.id}:`, (error as Error)?.message ?? error); return undefined; });
    if (fresh === undefined) return false;
    const shown = stepShown(step);
    if (ask.shownAt === undefined || ask.title !== step.title || ask.shown !== shown)
      await store.kvCompareAndSet(askKey(user, kind), raw!, JSON.stringify({ ...ask, title: step.title, shown, shownAt: ask.shownAt ?? this.now() }));
    return fresh;
  }

  /** A device connected: the person's step for its kind ticks itself if it satisfies it (its tasks are woken by their waiters). */
  private async settle(device: DeviceSeen): Promise<void> {
    const { store } = this.deps;
    const raw = await store.kvGet(askKey(device.user, device.kind));
    const ask = raw ? parseAsk(raw) : undefined;
    if (!ask || !satisfies(device, ask)) return;
    if (!(await store.kvCompareAndSet(askKey(device.user, device.kind), raw, undefined))) return;
    await store.syncDeviceInbox?.(device.user, device.kind, undefined);
    for (const { taskId } of ask.tasks) {
      await store.kvDelete(askedKey(taskId, device.user, device.kind));
      // A task listed without a waiter of its own (woken earlier by an older device, a waiter given up on) is
      // parked on this step: it hears no wake from `online`, so it is told to look again. One whose waiter
      // this device does not satisfy (re-refused for a newer version than the step's) still waits on that
      // waiter: nudged now, it could end its turn before it is told the version is too old.
      const row = await this.parse(waitKey(device.user, device.kind, taskId));
      if (!row) await this.nudge(taskId);
    }
  }

  /**
   * Take a task off a person's step for a kind (its waiter was claimed: it no
   * longer waits on it). A step no task waits on any more closes.
   */
  private async unlist(user: string, kind: DeviceKind, taskId: string): Promise<void> {
    const { store } = this.deps;
    await store.kvDelete(askedKey(taskId, user, kind));
    for (let attempt = 0; attempt < 5; attempt++) {
      const raw = await store.kvGet(askKey(user, kind));
      const ask = raw ? parseAsk(raw) : undefined;
      if (!ask || !ask.tasks.some((t) => t.taskId === taskId)) return;
      const tasks = ask.tasks.filter((t) => t.taskId !== taskId);
      // A standing step (an outdated browser's) is its person's whatever tasks leave it.
      const keep = tasks.length > 0 || ask.standing === true;
      if (!(await store.kvCompareAndSet(askKey(user, kind), raw, keep ? JSON.stringify({ ...ask, tasks }) : undefined))) continue;
      if (!keep) await store.syncDeviceInbox?.(user, kind, undefined);
      else if (ask.shownAt !== undefined) await this.show(user, kind);
      return;
    }
  }

  private async nudge(taskId: string): Promise<void> {
    if (await this.ended(taskId)) return;
    await this.deps.nudge?.(taskId).catch((error) => console.warn(`[devices] could not nudge ${taskId}:`, (error as Error)?.message ?? error));
  }

  // ── rows ──

  private async parse(key: string): Promise<WaiterRow | undefined> {
    const raw = await this.deps.store.kvGet(key);
    return raw === undefined ? undefined : parseWaiter(key, raw);
  }

  private async rowsOf(user: string, kind: DeviceKind): Promise<WaiterRow[]> {
    const { store } = this.deps;
    const rows = (await store.kvEntries(`${WAIT}${user}:${kind}:`)).map(({ key, value }) => parseWaiter(key, value));
    if (kind === 'browser') rows.push(...(await store.kvEntries(`${LEGACY_BROWSER}${user}:`)).map(({ key, value }) => parseWaiter(key, value)));
    return rows.filter((row): row is WaiterRow => !!row && row.user === user);
  }

  private async allRows(): Promise<WaiterRow[]> {
    const { store } = this.deps;
    return [...await store.kvEntries(WAIT), ...await store.kvEntries(LEGACY_BROWSER)]
      .map(({ key, value }) => parseWaiter(key, value)).filter((row): row is WaiterRow => !!row);
  }

  /**
   * Wake a claimed waiter's task. If the wake fails (the queue could not be
   * written), the waiter is put back as it was, so the next sweep (or hello)
   * tries again: a claimed row is never lost (CEO, 2026-12-20).
   */
  private async wakeClaimed(row: WaiterRow, text: string): Promise<boolean> {
    try {
      await this.deps.wake(row.taskId, text);
      // The device it waited for is back: the turn this wakes continues the flow on it (src/scheduling/live-flow.ts).
      await markPersonDeviceUse(this.deps.store, row.taskId, row.kind, this.now()).catch(() => undefined);
      return true;
    } catch (error) {
      console.warn(`[devices] could not wake ${row.taskId}; kept for the next sweep:`, (error as Error)?.message ?? error);
      if (await this.deps.store.kvCompareAndSet(row.key, undefined, row.raw).catch(() => false) && !row.legacy)
        await this.deps.store.kvSet(taskKey(row.taskId, row.user, row.kind), '1').catch(() => undefined);
      return false;
    }
  }

  /** Take a waiter: only the caller that deletes exactly what it read has it (a task is woken once). */
  private async claim(row: WaiterRow): Promise<boolean> {
    if (!(await this.deps.store.kvCompareAndSet(row.key, row.raw, undefined))) return false;
    if (!row.legacy) await this.deps.store.kvDelete(taskKey(row.taskId, row.user, row.kind));
    await this.unlist(row.user, row.kind, row.taskId);
    return true;
  }

  private async ended(taskId: string): Promise<boolean> {
    const task = await this.deps.store.getTask(taskId);
    return !task || ENDED.has(task.lastView?.status ?? '');
  }

  /** The device is back but too old for this waiter: its task hears so once (the waiter stays). */
  private async tellTooOld(row: WaiterRow, device: DeviceSeen, ownerName: string | undefined): Promise<void> {
    if (row.legacy || !row.minVersion) return;
    const told: DeviceWaiter & { toldOld?: string } = JSON.parse(row.raw);
    if (told.toldOld === device.version) return;
    if (!(await this.deps.store.kvCompareAndSet(row.key, row.raw, JSON.stringify({ ...told, toldOld: device.version })))) return;
    if (await this.ended(row.taskId)) return;
    const needed = capabilityVersion(row.capabilities, row.kind === 'browser' ? 'extension' : device.app ?? 'cli') ?? row.minVersion;
    await this.deps.wake(row.taskId, deviceTooOldText({ kind: row.kind, ...(ownerName ? { ownerName } : {}), version: device.version, minVersion: needed,
      ...(device.app ? { app: device.app } : {}) }))
      .catch(() => undefined);
  }
}
