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
import {
  DEVICE_KINDS, DEVICE_WAIT_KEPT_MS, deviceBackText, deviceGaveUpText, deviceTooOldText, satisfies,
  type DeviceKind, type DeviceNeed, type DeviceSeen, type DeviceWaiter,
} from '../domain/person-devices.js';

type DevicesStore = Pick<Store, 'kvGet' | 'kvSet' | 'kvDelete' | 'kvEntries' | 'kvCompareAndSet' | 'getTask' | 'userDisplayName'>;

const WAIT = 'person-device:wait:';
const TASK = 'person-device:task:';
const SEEN = 'person-device:seen:';
/** #1645's browser waiters: `person-browser:waiting:<owner>:<task>` = when (ms). */
const LEGACY_BROWSER = 'person-browser:waiting:';

const waitKey = (user: string, kind: DeviceKind, taskId: string) => `${WAIT}${user}:${kind}:${taskId}`;
const taskKey = (taskId: string, user: string, kind: DeviceKind) => `${TASK}${taskId}:${user}:${kind}`;
const seenKey = (user: string, kind: DeviceKind) => `${SEEN}${user}:${kind}`;
const ENDED = new Set(['done', 'cancelled', 'failed']);

/** A waiter row, parsed from its key and value. */
export interface WaiterRow extends DeviceWaiter { user: string; kind: DeviceKind; taskId: string; key: string; raw: string; legacy?: boolean }

/** When a device of this kind was last connected (kept per person and kind). */
export interface DeviceLastSeen { at: number; version: string; label?: string }

export interface PersonDevicesDeps {
  store: DevicesStore;
  /** Tell a task's agent, waking it: durable (KarmaxApi.deviceNotice). */
  wake(taskId: string, text: string): Promise<void>;
  now?: () => number;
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
    for (const { key } of await store.kvEntries(`${WAIT}${user}:${kind}:`)) await store.kvDelete(key);
  }
  for (const { key } of await store.kvEntries(TASK)) {
    const parts = key.slice(TASK.length).split(':');
    if (parts.at(-2) === user) await store.kvDelete(key);
  }
}

export class PersonDevices {
  private presence = new Map<DeviceKind, (user: string) => DeviceSeen[]>();
  constructor(private deps: PersonDevicesDeps) {}

  private now() { return this.deps.now?.() ?? Date.now(); }

  /** A hub tells how to ask who of a person is online now (each hub keeps its own sockets). */
  setPresence(kind: DeviceKind, online: (user: string) => DeviceSeen[]): void { this.presence.set(kind, online); }

  /** A device of this person and kind that is online now and satisfies the need, if any. */
  onlineNow(need: Pick<DeviceNeed, 'user' | 'kind' | 'minVersion'>): DeviceSeen | undefined {
    return (this.presence.get(need.kind)?.(need.user) ?? []).find((device) => satisfies(device, need));
  }

  /**
   * The task waits for this person's device (said before its refusal). If one
   * satisfying it is online by the time the waiter is written — it connected
   * between the caller's check and now — the waiter is taken back and that
   * device returned: the caller goes on (or says "back now, repeat").
   */
  async wait(need: DeviceNeed, taskId: string): Promise<{ online?: DeviceSeen }> {
    const { store } = this.deps;
    const key = waitKey(need.user, need.kind, taskId);
    const prior = await this.parse(key);
    const waiter: DeviceWaiter = { at: prior?.at ?? this.now(), ...(need.minVersion ? { minVersion: need.minVersion } : {}),
      ...(need.feature ? { feature: need.feature } : {}) };
    const raw = JSON.stringify(waiter);
    await store.kvSet(key, raw);
    await store.kvSet(taskKey(taskId, need.user, need.kind), '1');
    const online = this.onlineNow(need);
    if (online && await store.kvCompareAndSet(key, raw, undefined)) {
      await store.kvDelete(taskKey(taskId, need.user, need.kind));
      return { online };
    }
    return {};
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
    await store.kvSet(seenKey(device.user, device.kind), JSON.stringify({ at: now, version: device.version, ...(device.label ? { label: device.label } : {}) }));
    const rows = await this.rowsOf(device.user, device.kind);
    let woken = 0;
    const ownerName = rows.length ? (await store.userDisplayName(device.user)) ?? undefined : undefined;
    for (const row of rows) {
      if (!satisfies(device, row)) { await this.tellTooOld(row, device, ownerName); continue; }
      if (!(await this.claim(row))) continue;
      if (now - row.at > DEVICE_WAIT_KEPT_MS || await this.ended(row.taskId)) continue;
      await this.deps.wake(row.taskId, deviceBackText({ kind: device.kind, ...(ownerName ? { ownerName } : {}),
        ...(device.label ? { label: device.label } : {}), since: row.at, now }))
        .catch((error) => console.warn(`[devices] could not wake ${row.taskId}:`, error?.message ?? error));
      woken++;
    }
    return woken;
  }

  /** A device closed: when it was last connected (the next refusal's "last seen"). */
  async offline(device: DeviceSeen, at = this.now()): Promise<void> {
    await this.deps.store.kvSet(seenKey(device.user, device.kind), JSON.stringify({ at, version: device.version, ...(device.label ? { label: device.label } : {}) }));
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
        await this.deps.wake(row.taskId, deviceGaveUpText({ kind: row.kind, ...(ownerName ? { ownerName } : {}), at: row.at })).catch(() => undefined);
        counts.gaveUp++;
        continue;
      }
      const device = this.onlineNow({ user: row.user, kind: row.kind, ...(row.minVersion ? { minVersion: row.minVersion } : {}) });
      if (device && await this.claim(row)) {
        const ownerName = (await this.deps.store.userDisplayName(row.user)) ?? undefined;
        await this.deps.wake(row.taskId, deviceBackText({ kind: row.kind, ...(ownerName ? { ownerName } : {}), ...(device.label ? { label: device.label } : {}), since: row.at, now }))
          .catch(() => undefined);
        counts.woken++;
      }
    }
    return counts;
  }

  /**
   * Sweep once `firstMs` after boot (devices reconnect within it: extension
   * ≤ ~2 min, relay ≤ ~1 min) and then every `everyMs`. Either app of a deploy
   * drain may sweep: a waiter is claimed once, so a task is woken once.
   */
  start(opts: { firstMs?: number; everyMs?: number } = {}): () => void {
    const run = () => void this.sweep().then((counts) => {
      if (counts.woken || counts.gaveUp) console.log(`[devices] sweep: woke ${counts.woken}, gave up on ${counts.gaveUp}, dropped ${counts.dropped}`);
    }, (error) => console.warn('[devices] sweep failed:', error?.message ?? error));
    let every: NodeJS.Timeout | undefined;
    const first = setTimeout(() => { run(); every = setInterval(run, opts.everyMs ?? 5 * 60_000); every.unref?.(); }, opts.firstMs ?? 2 * 60_000);
    first.unref?.();
    return () => { clearTimeout(first); if (every) clearInterval(every); };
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

  /** Take a waiter: only the caller that deletes exactly what it read has it (a task is woken once). */
  private async claim(row: WaiterRow): Promise<boolean> {
    if (!(await this.deps.store.kvCompareAndSet(row.key, row.raw, undefined))) return false;
    if (!row.legacy) await this.deps.store.kvDelete(taskKey(row.taskId, row.user, row.kind));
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
    await this.deps.wake(row.taskId, deviceTooOldText({ kind: row.kind, ...(ownerName ? { ownerName } : {}), version: device.version, minVersion: row.minVersion }))
      .catch(() => undefined);
  }
}
