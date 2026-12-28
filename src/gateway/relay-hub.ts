/**
 * The meeting point of browsing relays (wiki features/browsing-relay): the
 * relay on a person's computer (`/ws/relay`, signed in as that person) and the
 * proxy on each task's computer (`/ws/relay/task`, the turn's task token) each
 * hold one WebSocket here. The hub pairs a task's stream with a stream on the
 * relay that serves it and forwards frames between them with their ids
 * rewritten: it never opens a connection itself, never reads the bytes it
 * passes on (an https page stays TLS end to end), and keeps nothing but the
 * host names each task reached, for the owner's log.
 *
 * Live state is this process's. A person may have several computers online
 * (a laptop, and an always-on machine running an installed relay): each
 * task's browsing sticks to the computer it went through first while that
 * computer is online, and moves to another of the same person's only when it
 * drops (`pickComputer`, wiki features/browsing-relay § Several computers).
 * Which computer a task is bound to is kept in the store, so a gateway restart
 * moves no session. A relay that drops with nothing of its person's to take
 * over is told, after a grace that rides out a reconnect, to the agents that
 * used it or wait on it; when it comes back, the asks to turn it on tick
 * themselves and wake their tasks. Authorization is re-read from the store on
 * every connect and every 30 s: for a relay, whether the sign-in it connected
 * with (its app grant or console session) still holds, never the one-hour
 * access token it presented, and a re-check that fails keeps it (§ Sign-in).
 */
import type { PersonDevices } from '../platform/person-devices.js';
import { parseRelayVersion, type DeviceSeen } from '../domain/person-devices.js';
import type { WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';
import { decodeFrame, encodeFrame, frameJson, FRAME, normalizeCaps } from '../relay/tunnel.mjs';
import type { Store } from '../store/db.js';
import type { TokenAuthority } from '../platform/tokens.js';
import { chooseRelay, pickComputer, relayBackText, relayCannotReconnect, relayCloseOf, relayDropText, relayKind, relayNetworkChangedText, relayOutdatedText,
  relayRestartStopText, relaySignInEndedText, relayStatusText, relaySwitchText, type RelayBinding, type RelayCandidate, sameNetwork, type RelayComputer,
  type RelayDropCause, type RelayEvent, type RelaySignInState, type RelayState } from '../domain/browsing-relay.js';
import { withTimeout } from '../util/timeout.js';
import { appendRelayEvents, flushRelayLog, latestRelayEvents, organizationAllowsRelays, relayBinding, relayBindings, relayDrop, relayGrant, relayRequests,
  relaySettings, saveRelayBinding, saveRelayDrop, accountClosed, type RelayLogDelta } from '../platform/relays.js';

interface RelayConn {
  /** The relay process's own id (from its hello; stable across its reconnects). */
  id: string;
  userId: string;
  ws: WebSocket;
  label: string;
  version: string;
  /** Installed as a service (`tavya relay --install`). */
  service: boolean;
  /** Where tavya sees it from: the public IP sites see. */
  ip: string;
  caps: ReturnType<typeof normalizeCaps>;
  lan: number;
  since: number;
  /** Hub-side stream id → pair. */
  streams: Map<number, Pair>;
  nextId: number;
  alive: boolean;
  /** When it last answered tavya's ping (or connected): the close log says how long before it closed. */
  lastPong: number;
  /** Why tavya itself ended it, for the close log (heartbeat, replaced, sign-in ended, turned off, restarting, reconnected). */
  endedBy?: string;
  /** Ended by the heartbeat: it stopped answering. */
  terminated?: boolean;
  /** Closed by the hub (replaced by the same machine's newer one): not a drop. */
  retired?: boolean;
  /** Whether the sign-in it connected with still holds: `live`, or why it ended; a rejection means "could not tell". */
  signIn?: () => Promise<RelaySignInState>;
  /** A re-check of its sign-in is under way (one at a time, however slow). */
  checking?: boolean;
  /** Its CLI version when it cannot reconnect by itself (`relayCannotReconnect`): it stops at tavya's next restart. */
  outdated?: string;
  /** Its close is already in the person's history (tavya's shutdown records it before the socket finishes closing). */
  recorded?: boolean;
}

interface TaskStatus { state: RelayState; owner?: string; message: string; label?: string; ownerName?: string; others: Array<{ userId: string; name: string }> }

interface TaskConn {
  ws: WebSocket;
  taskId: string;
  token: string;
  projectId: string;
  organizationId: string;
  taskNum?: number;
  title: string;
  person?: string;
  personName?: string;
  streams: Map<number, Pair>;
  status?: TaskStatus;
  sentStatus?: string;
  /** The computer this task's browsing sticks to (the store's, read at each recheck). */
  binding?: RelayBinding;
  alive: boolean;
}

interface Pair { task: TaskConn; taskSid: number; relay: RelayConn; relaySid: number; host: string; port: number; bytes: number; opened: boolean }

/**
 * A relay as a device tasks wait on: its program (CLI or desktop app) kept
 * apart and its version alone (`cli 1.5.0 service` → cli, 1.5.0), so it compares.
 */
export function relayDevice(conn: Pick<RelayConn, 'userId' | 'version' | 'label'>): DeviceSeen {
  const { app, version, service } = parseRelayVersion(conn.version);
  return { user: conn.userId, kind: 'computer', version, ...(app ? { app } : {}), ...(service ? { service } : {}), ...(conn.label ? { label: conn.label } : {}) };
}

/** What the hub tells tasks' agents (the gateway's KarmaxApi): notes, never wakes — waking is the one mechanism's (PersonDevices). */
export interface RelayPresence {
  /** Tell a task's agent: mid-turn at once; otherwise on its next turn. */
  tell(taskId: string, text: string, opts: { wake: boolean }): Promise<void>;
}

/** Streams one relay may carry at once through the hub, whatever it says. */
const HUB_STREAM_CAP = 512;
/** How often tavya pings each relay: one that answers nothing for two of these is dropped (≤30 s). */
export const RELAY_SERVER_PING_MS = 15_000;
/** A relay that dropped (unreachable) this recently is a blip to its tasks' proxies: they hold new opens for it (≤30 s). */
export const RELAY_BLIP_MS = 60_000;
/** How long a relay may be gone before the agents using it are told: a reconnect (backoff ≤ 30 s) fits inside. */
export const RELAY_DROP_GRACE_MS = 90_000;
/** A person's relay history is written at most once this often (events in between wait and go in one write)… */
export const RELAY_HISTORY_WRITE_MS = 30_000;
/** …after a burst of this many (a connect and a close, a reconnect: written as they happen). */
export const RELAY_HISTORY_BURST = 4;
/** A task that went through a relay this recently is "using" it, and hears when it drops. */
export const RELAY_IN_USE_MS = 24 * 3_600_000;
/** A binding's last use is written at most this often. */
const USED_EVERY_MS = 5 * 60_000;
/** A sign-in re-check that has not answered by then keeps the relay (asked again at the next one). */
const SIGN_IN_CHECK_MS = 10_000;

type HubStore = Pick<Store, 'kvGet' | 'kvSet' | 'kvDelete' | 'kvEntries' | 'kvCompareAndSet' | 'getTask' | 'getProject' | 'taskPersonUserId'
  | 'userDisplayName' | 'hasOrganizationMembershipAsync' | 'getOrganization'>;

const ENDED = new Set(['done', 'cancelled', 'failed']);

/**
 * One line per relay socket that closes, so a drop can be explained after the
 * fact (the owner's relay of 2026-12-16 could not be: nothing was logged).
 * Who ended it — tavya (and why) or the relay's side (a close it sent, or a
 * connection that just ended: 1006) — the close code, how long since it last
 * answered a ping, and how long it was up. Ids only: no addresses, no computer
 * names, no sites.
 */
export function relayCloseLine(conn: Pick<RelayConn, 'id' | 'userId' | 'version' | 'since' | 'lastPong' | 'endedBy'>, code: number, reason: string, now: number): string {
  const by = conn.endedBy ? `tavya (${conn.endedBy})`
    : code === 1006 ? 'the connection (ended without a close: network, sleep or a proxy)'
    : code === 1000 && reason === 'stopped' ? 'the relay (turned off)'
    : code === 1000 && reason === 'reconnect' ? 'the relay (reconnecting)'
    : code === 1001 ? 'the relay (going away)'
    : `the relay${reason ? ` (${reason.replace(/[^\w .:'’-]/g, '').slice(0, 60)})` : ''}`;
  return `[relay] closed: user ${conn.userId} relay ${conn.id || '-'}${conn.version ? ` (${conn.version})` : ''} code ${code} by ${by}; `
    + `${Math.max(0, now - conn.lastPong)} ms since its last pong, up ${Math.round(Math.max(0, now - conn.since) / 1000)} s`;
}

export class RelayHub {
  /** Each person's online computers: userId → relay id → connection. */
  private relays = new Map<string, Map<string, RelayConn>>();
  private tasks = new Set<TaskConn>();
  private log = new Map<string, RelayLogDelta>();
  private timers: NodeJS.Timeout[] = [];
  /** A person's relays all dropped: the agents are told when this fires (cancelled by a return). */
  private dropTimers = new Map<string, NodeJS.Timeout>();
  /** When each person's last relay dropped without being turned off (unreachable): a task's proxy holds new opens for it a moment. */
  private blips = new Map<string, number>();
  /** Presence work, in order (tests await it: `settle`). */
  private pending: Promise<unknown> = Promise.resolve();
  private closing = false;
  /** History events not yet written, per person, and the chain that writes them (never awaited by the hub's own work). */
  private unwritten = new Map<string, RelayEvent[]>();
  private writing: Promise<void> = Promise.resolve();
  /** The per-person write cap: when each person's history was last written, and the write waiting for the cap to pass. */
  private lastWrite = new Map<string, { tokens: number; at: number }>();
  private writeTimers = new Map<string, NodeJS.Timeout>();
  /** Where each person's last relay connected from (this process's view), for the history's network-change flag. */
  private lastAddress = new Map<string, string>();
  private readonly startedAt: number;

  constructor(private deps: { store: HubStore; tokens: Pick<TokenAuthority, 'verify'>; presence?: RelayPresence; now?: () => number;
    /** Work waiting on a person's computer (wiki features/person-devices): told when one of theirs connects or the last one goes. */
    devices?: Pick<PersonDevices, 'online' | 'offline' | 'waitingTasks' | 'openAsk'> & Partial<Pick<PersonDevices, 'wait'>>;
    pingMs?: number; recheckMs?: number; dropGraceMs?: number; signInCheckMs?: number;
    /** At most one write of a person's relay history this often (default RELAY_HISTORY_WRITE_MS). */
    historyWriteMs?: number;
    /** Another app serves beside this one (a deploy drain): a relay a restart left behind may still be connected there. */
    besideAnotherApp?: () => boolean }) {
    // Every 15 s, and anything a relay sends counts as an answer (its own pings too): a dead one is dropped within 30 s
    // (wiki features/person-devices § 5).
    const ping = setInterval(() => this.heartbeat(), deps.pingMs ?? RELAY_SERVER_PING_MS);
    const recheck = setInterval(() => { void this.recheckRelays(); void this.recheckAll(); }, deps.recheckMs ?? 30_000);
    const flush = setInterval(() => { void this.flush(); }, 10_000);
    for (const timer of [ping, recheck, flush]) { timer.unref(); this.timers.push(timer); }
    this.startedAt = this.now();
    void this.queue(() => this.leftBehind());
  }

  private now() { return this.deps.now?.() ?? Date.now(); }
  private queue(work: () => Promise<unknown>) {
    this.pending = this.pending.then(work).catch((error) => console.warn('[relay] presence:', error?.message ?? error));
    return this.pending;
  }
  /** Presence work done so far (drop/return notices). */
  async settle(): Promise<void> { await this.pending; }

  private online(userId: string): RelayConn[] { return [...this.relays.get(userId)?.values() ?? []]; }
  private computers(userId: string): RelayComputer[] {
    return this.online(userId).map((c) => ({ id: c.id, service: c.service, ip: c.ip, since: c.since, label: c.label }));
  }
  /** A person's relays online now, as the devices tasks wait on (wiki features/person-devices). */
  devices(userId: string): DeviceSeen[] { return this.online(userId).map(relayDevice); }
  private relay(userId: string, id: string | undefined) { return id ? this.relays.get(userId)?.get(id) : undefined; }

  // ── the person's relay ──

  /**
   * `signIn`: whether the sign-in it was admitted with still holds (re-asked every 30 s);
   * `address`: where it connects from (the gateway's view of its public IP).
   */
  acceptRelay(ws: WebSocket, userId: string, signIn?: () => Promise<RelaySignInState>, address = ''): void {
    const conn: RelayConn = { id: '', userId, ws, label: 'A computer', version: '', service: false, ip: address, caps: normalizeCaps(), lan: 0,
      since: this.now(), streams: new Map(), nextId: 1, alive: true, lastPong: this.now(), ...(signIn ? { signIn } : {}) };
    let hello = false;
    ws.on('pong', () => { conn.alive = true; conn.lastPong = this.now(); });
    ws.on('message', (data, isBinary) => {
      // Its traffic proves it is there: a relay busy streaming (or a desktop app answering its own pings) is never taken for dead.
      conn.alive = true; conn.lastPong = this.now();
      if (!isBinary) return;
      let frame;
      try { frame = decodeFrame(data as Buffer); } catch { return; }
      if (frame.type === FRAME.CONTROL) {
        const message = frameJson(frame.payload);
        if (message.type === 'hello' && !hello) {
          hello = true;
          conn.id = /^[\w-]{8,64}$/.test(String(message.instance ?? '')) ? String(message.instance) : randomUUID();
          conn.label = String(message.label ?? 'A computer').slice(0, 80) || 'A computer';
          conn.version = String(message.version ?? '').slice(0, 40);
          conn.service = message.service === true;
          conn.caps = normalizeCaps(message.caps);
          conn.lan = Number(message.lan) || 0;
          conn.since = this.now();
          const outdated = relayCannotReconnect(conn.version);
          if (outdated) conn.outdated = outdated;
          this.recordOnline(conn);
          this.arrived(conn);
        } else if (message.type === 'ping') {
          // The relay's own heartbeat: it cannot see WebSocket pings, so after a network switch it would wait out TCP's minutes.
          this.sendControl(ws, { type: 'pong' });
        }
        return;
      }
      const pair = conn.streams.get(frame.id);
      if (!pair) {
        if (frame.type !== FRAME.CLOSE) this.sendFrame(ws, FRAME.CLOSE, frame.id, { code: 'reset', message: 'no such stream' });
        return;
      }
      if (frame.type === FRAME.DATA) { pair.bytes += frame.payload.length; }
      if (frame.type === FRAME.OPENED) pair.opened = true;
      this.sendFrame(pair.task.ws, frame.type, pair.taskSid, frame.payload);
      if (frame.type === FRAME.CLOSE) this.unpair(pair, frameJson(frame.payload).code ? 'refused' : 'done');
    });
    ws.on('close', (code: number, reason: Buffer) => {
      if (hello) console.info(relayCloseLine(conn, code, String(reason ?? ''), this.now()));
      if (hello && !conn.recorded) this.recordClose(conn, code, String(reason ?? ''));
      for (const pair of conn.streams.values()) {
        this.sendFrame(pair.task.ws, FRAME.CLOSE, pair.taskSid, { code: 'relay-offline', message: 'the relay disconnected' });
        this.unpair(pair, 'done');
      }
      const mine = this.relays.get(userId);
      if (!hello || mine?.get(conn.id) !== conn) return;
      mine.delete(conn.id);
      if (!mine.size) this.relays.delete(userId);
      const words = String(reason ?? '');
      // Why it went: a drop to tell agents about, or nothing (replaced, tavya restarting, a deliberate reconnect).
      const cause: RelayDropCause | undefined = conn.retired || this.closing || (code === 1000 && words === 'reconnect') ? undefined
        : conn.terminated ? 'unreachable' : code === 1000 && words === 'stopped' ? 'stopped'
        : code === 4401 ? 'signed-out' : code === 4403 ? 'turned-off' : 'unreachable';
      if (cause === 'unreachable' && !mine?.size) this.blips.set(userId, this.now()); else if (cause) this.blips.delete(userId);
      void this.queue(() => this.departed(conn, cause));
      void this.recheckAll();
    });
    ws.on('error', () => {});
  }

  /** A relay said hello: it joins its person's computers (replacing the same machine's older one). */
  private arrived(conn: RelayConn) {
    const mine = this.relays.get(conn.userId) ?? new Map<string, RelayConn>();
    this.relays.set(conn.userId, mine);
    const wasOnline = mine.size > 0;
    // The same process reconnecting, or the same relay restarted (same name, network and kind): the newer one wins.
    // An installed relay and an interactive one on the same machine both stay (the installed one is preferred).
    const previous = [...mine.values()].filter((other) => other.id === conn.id
      || (other.label === conn.label && sameNetwork(other.ip, conn.ip) && other.service === conn.service));
    for (const old of previous) {
      mine.delete(old.id);
      old.retired = true;
      old.endedBy = old.id === conn.id ? 'reconnected' : 'replaced';
      if (old.id === conn.id) { try { old.ws.terminate(); } catch { /* gone */ } } else this.retire(old, conn.label);
    }
    mine.set(conn.id, conn);
    this.blips.delete(conn.userId);
    void this.deps.store.userDisplayName(conn.userId).then((owner) => {
      // `heartbeat`: it answers the relay's pings (so the relay may treat silence as a dead connection).
      // `took`: it replaced this machine's older relay of the same account (another process): it says so, once.
      const took = previous.some((o) => o.id !== conn.id) ? conn.label : undefined;
      this.sendControl(conn.ws, { type: 'welcome', owner: owner ?? undefined, heartbeat: true, ...(took ? { took } : {}) });
    });
    void this.queue(async () => {
      // The same machine under a new process: its tasks stay with it, unnoticed (same name, same network).
      for (const old of previous.filter((o) => o.id !== conn.id)) await this.rebindAll(old, conn);
      const told = await this.returned(conn, wasOnline);
      await this.moved(conn, told);
      await this.deps.devices?.online(relayDevice(conn));
    });
    void this.recheckAll();
  }

  /** An older relay of the same machine, replaced by a newer one. */
  private retire(conn: RelayConn, by: string) {
    this.sendControl(conn.ws, { type: 'replaced', by });
    setTimeout(() => { try { conn.ws.close(4409, 'replaced'); } catch { /* closed */ } }, 100).unref();
  }

  /** Disconnect a person's relays (they turned it off on another device, or closed their account). */
  disconnect(userId: string, message = 'tavya turned this relay off.') {
    for (const conn of this.online(userId)) {
      conn.endedBy = 'turned-off';
      this.sendControl(conn.ws, { type: 'refused', message });
      try { conn.ws.close(4403, message.slice(0, 120)); } catch { /* closed */ }
    }
  }

  /**
   * Their account is closing (wiki features/browsing-relay § History): every
   * relay of theirs stops now, telling them why, and leaves nothing behind (no
   * close in the history, no drop to report, no pending write) for the erasure
   * to miss. Returns once the sockets are closed.
   */
  async closeAccount(userId: string): Promise<void> {
    clearTimeout(this.dropTimers.get(userId));
    this.dropTimers.delete(userId);
    clearTimeout(this.writeTimers.get(userId));
    this.writeTimers.delete(userId);
    this.unwritten.delete(userId);
    this.lastAddress.delete(userId);
    this.lastWrite.delete(userId);
    const closing = this.online(userId).map((conn) => {
      conn.recorded = true; // no close event
      conn.retired = true;  // no drop to tell anyone about
      const closed = new Promise<void>((resolve) => { if (conn.ws.readyState === 3) resolve(); else conn.ws.once('close', () => resolve()); });
      this.sendControl(conn.ws, { type: 'refused', reason: 'account-closed', message: 'Stopped: this tavya account was closed.' });
      try { conn.ws.close(4403, 'account closed'); } catch { /* closed */ }
      // A relay that never answers the close still goes: its socket is ended after a second.
      setTimeout(() => { try { conn.ws.terminate(); } catch { /* gone */ } }, 1000).unref();
      return closed;
    });
    await Promise.all(closing);
    await this.settleHistory();
  }

  /** What the owner's profile shows of their relay now: the computer a new session would use, and every one online. */
  relayStatus(userId: string): { online: boolean; label?: string; version?: string; since?: number; caps?: RelayConn['caps']; lan?: number;
    connections?: number; tasks?: Array<{ taskId: string; taskNum?: number; host: string }>;
    computers?: Array<{ label: string; version: string; since: number; service: boolean; connections: number; update?: string }> } {
    const list = this.online(userId);
    const top = this.relay(userId, pickComputer(this.computers(userId))?.id);
    if (!top) return { online: false };
    const tasks = list.flatMap((conn) => [...conn.streams.values()]).map((pair) => ({ taskId: pair.task.taskId,
      ...(pair.task.taskNum != null ? { taskNum: pair.task.taskNum } : {}), host: pair.host }));
    return { online: true, label: top.label, version: top.version, since: top.since, caps: top.caps, lan: top.lan,
      connections: list.reduce((n, conn) => n + conn.streams.size, 0),
      tasks: [...new Map(tasks.map((t) => [`${t.taskId}\0${t.host}`, t])).values()].slice(0, 50),
      computers: list.sort((a, b) => b.since - a.since).map((conn) => ({ label: conn.label, version: conn.version, since: conn.since,
        service: conn.service, connections: conn.streams.size, ...(conn.outdated ? { update: relayOutdatedText(conn.outdated) } : {}) })) };
  }

  // ── presence: sticky sessions, drops and returns ──

  private async ended(taskId: string): Promise<boolean> {
    const task = await this.deps.store.getTask(taskId).catch(() => undefined);
    return !task || ENDED.has((task as { lastView?: { status?: string } }).lastView?.status ?? '');
  }

  private async tell(taskId: string, text: string, wake: boolean) {
    await this.deps.presence?.tell(taskId, text, { wake }).catch((error) => console.warn('[relay] could not tell', taskId, error?.message ?? error));
  }

  /**
   * Bind a task's browsing to a computer. Moving from another computer of the
   * same person changes what sites see when its address differs: the agent is
   * told so; on the same network (sameNetwork: the same /64 for IPv6) it is one log line.
   */
  private async bind(taskId: string, prior: RelayBinding | undefined, to: RelayConn): Promise<RelayBinding> {
    const now = this.now();
    if (prior && prior.owner === to.userId && prior.relay === to.id) {
      if (now - prior.used < USED_EVERY_MS) return prior;
      const used = { ...prior, used: now };
      await saveRelayBinding(this.deps.store, taskId, used);
      for (const conn of this.tasks) if (conn.taskId === taskId) conn.binding = used;
      return used;
    }
    const next: RelayBinding = { owner: to.userId, relay: to.id, ip: to.ip, label: to.label, at: now, used: now };
    await saveRelayBinding(this.deps.store, taskId, next);
    for (const conn of this.tasks) if (conn.taskId === taskId) conn.binding = next;
    if (prior && prior.owner === to.userId) {
      if (!sameNetwork(prior.ip, to.ip)) {
        const ownerName = (await this.deps.store.userDisplayName(to.userId)) ?? undefined;
        await this.tell(taskId, relaySwitchText({ ...(ownerName ? { ownerName } : {}), ...(prior.label ? { from: prior.label } : {}), to: to.label, ipChanged: true }), false);
      } else console.info(`[relay] task ${taskId}: “${prior.label ?? prior.relay}” → “${to.label}” (same network)`);
    }
    return next;
  }

  /** The same machine under a new relay process: its tasks follow it. */
  private async rebindAll(from: RelayConn, to: RelayConn) {
    for (const { taskId, binding } of await relayBindings(this.deps.store, from.userId))
      if (binding.relay === from.id) await this.bind(taskId, binding, to);
  }

  /** A relay went away: its sessions move to another computer of the same person (never anyone else's); with none, its agents hear of it after the grace. */
  private async departed(conn: RelayConn, cause: RelayDropCause | undefined) {
    if (!cause) return;
    const remaining = this.computers(conn.userId);
    for (const { taskId, binding } of await relayBindings(this.deps.store, conn.userId)) {
      if (binding.relay !== conn.id) continue;
      if (await this.ended(taskId)) { await saveRelayBinding(this.deps.store, taskId, undefined); continue; }
      const next = this.relay(conn.userId, pickComputer(remaining, binding)?.id);
      if (next) await this.bind(taskId, binding, next);
    }
    if (remaining.length) return;
    const at = this.now();
    void this.deps.devices?.offline(relayDevice(conn), conn.lastPong || at).catch(() => undefined);
    clearTimeout(this.dropTimers.get(conn.userId));
    const timer = setTimeout(() => {
      this.dropTimers.delete(conn.userId);
      void this.queue(() => this.dropped(conn.userId, { at, cause, label: conn.label, version: conn.version }));
    }, this.deps.dropGraceMs ?? RELAY_DROP_GRACE_MS);
    timer.unref();
    this.dropTimers.set(conn.userId, timer);
  }

  /** Still gone after the grace: tell the agents that used it lately, or wait on an approval for it. */
  private async dropped(owner: string, drop: { at: number; cause: RelayDropCause; label: string; version?: string }) {
    if (this.online(owner).length) return;
    const store = this.deps.store;
    if (await accountClosed(store, owner)) return;
    const since = this.now() - RELAY_IN_USE_MS;
    const requests = await relayRequests(store, { owner });
    // One that asked for it to be turned on (the person's one step for their computer) already knows it is off.
    const askingOn = new Set((await this.deps.devices?.openAsk(owner, 'computer'))?.tasks.map((t) => t.taskId) ?? []);
    const tasks = new Set<string>([
      ...(await relayBindings(store, owner)).filter(({ binding }) => binding.used >= since).map(({ taskId }) => taskId),
      ...requests.filter((r) => !r.want && r.status === 'pending' && !r.dismissed).map((r) => r.taskId),
    ]);
    const told: string[] = [];
    const ownerName = (await store.userDisplayName(owner)) ?? undefined;
    for (const taskId of tasks) {
      if (askingOn.has(taskId) || await this.ended(taskId)) continue;
      await this.tell(taskId, relayDropText({ ...(ownerName ? { ownerName } : {}), label: drop.label, cause: drop.cause, at: drop.at,
        ...(drop.version ? { version: drop.version } : {}) }), false);
      told.push(taskId);
    }
    await saveRelayDrop(store, owner, { at: drop.at, cause: drop.cause, label: drop.label, tasks: told });
  }

  /**
   * The same relay back from another network (a VPN switched on or off, another
   * Wi-Fi) before anyone heard of a drop: what sites see changed, so the tasks it
   * carries are told (once; `told` already heard it with their "online again").
   */
  private async moved(conn: RelayConn, told: Set<string>) {
    const store = this.deps.store;
    const since = this.now() - RELAY_IN_USE_MS;
    let ownerName: string | undefined;
    for (const { taskId, binding } of await relayBindings(store, conn.userId)) {
      if (binding.relay !== conn.id || sameNetwork(binding.ip, conn.ip)) continue;
      const next: RelayBinding = { ...binding, ip: conn.ip, label: conn.label };
      await saveRelayBinding(store, taskId, next);
      for (const task of this.tasks) if (task.taskId === taskId) task.binding = next;
      if (told.has(taskId) || binding.used < since || await this.ended(taskId)) continue;
      ownerName ??= (await store.userDisplayName(conn.userId)) ?? undefined;
      await this.tell(taskId, relayNetworkChangedText({ ...(ownerName ? { ownerName } : {}), label: conn.label }), false);
    }
  }

  /**
   * A relay came online: the agents told of its drop hear it is back (the tasks
   * told). Tasks *waiting* on it are not told here: the one mechanism wakes them
   * (PersonDevices.online, right after this; wiki features/person-devices), so each
   * hears one "back", never two; they count as told for `moved`.
   */
  private async returned(conn: RelayConn, wasOnline: boolean): Promise<Set<string>> {
    const store = this.deps.store;
    clearTimeout(this.dropTimers.get(conn.userId));
    this.dropTimers.delete(conn.userId);
    const drop = wasOnline ? undefined : await relayDrop(store, conn.userId);
    if (drop) await saveRelayDrop(store, conn.userId, undefined);
    const told = new Set<string>(await this.deps.devices?.waitingTasks(conn.userId, 'computer') ?? []);
    if (!drop) return told;
    const ownerName = (await store.userDisplayName(conn.userId)) ?? undefined;
    const computers = this.computers(conn.userId);
    for (const taskId of drop.tasks) {
      if (told.has(taskId) || await this.ended(taskId)) continue;
      const binding = await relayBinding(store, taskId);
      const bound = binding?.owner === conn.userId ? binding : undefined;
      const next = pickComputer(computers, bound);
      await this.tell(taskId, relayBackText({ ...(ownerName ? { ownerName } : {}), ...(next?.label ? { label: next.label } : {}),
        ipChanged: !!bound && !!next && !sameNetwork(next.ip, bound.ip), waited: false }), false);
      told.add(taskId);
    }
    return told;
  }

  // ── the task's computer ──

  async acceptTask(ws: WebSocket, token: string, taskId: string): Promise<void> {
    const task = await this.deps.store.getTask(taskId);
    const project = task ? await this.deps.store.getProject(task.projectId) : undefined;
    if (!task || !project) { ws.close(4404, 'no such task'); return; }
    const conn: TaskConn = { ws, taskId, token, projectId: task.projectId, organizationId: project.organizationId ?? 'org_personal',
      ...(task.num != null ? { taskNum: task.num } : {}), title: String(task.title ?? '').slice(0, 120), streams: new Map(), alive: true };
    this.tasks.add(conn);
    ws.on('pong', () => { conn.alive = true; });
    ws.on('message', (data, isBinary) => {
      conn.alive = true;
      if (!isBinary) return;
      let frame;
      try { frame = decodeFrame(data as Buffer); } catch { return; }
      if (frame.type === FRAME.CONTROL) {
        const message = frameJson(frame.payload);
        // The proxy's heartbeat (it cannot see WebSocket pings), and its word that the task waits for the person's computer.
        if (message.type === 'ping') this.sendControl(ws, { type: 'pong' });
        else if (message.type === 'waiting') void this.queue(() => this.taskWaits(conn));
        return;
      }
      if (frame.type === FRAME.OPEN) { this.open(conn, frame.id, frameJson(frame.payload)); return; }
      const pair = conn.streams.get(frame.id);
      if (!pair) {
        if (frame.type !== FRAME.CLOSE) this.sendFrame(ws, FRAME.CLOSE, frame.id, { code: 'reset', message: 'no such stream' });
        return;
      }
      if (frame.type === FRAME.DATA) pair.bytes += frame.payload.length;
      this.sendFrame(pair.relay.ws, frame.type, pair.relaySid, frame.payload);
      if (frame.type === FRAME.CLOSE) this.unpair(pair, 'done');
    });
    ws.on('close', () => {
      this.tasks.delete(conn);
      for (const pair of conn.streams.values()) {
        this.sendFrame(pair.relay.ws, FRAME.CLOSE, pair.relaySid, { code: 'reset', message: 'the task’s browser went away' });
        this.unpair(pair, 'done');
      }
    });
    ws.on('error', () => {});
    await this.recheck(conn);
  }

  /**
   * The task's proxy fell back (or a site turned it away) while its relay is offline: the task waits for that person's
   * computer, a 'computer' waiter, and is woken once by PersonDevices when it is back (wiki features/person-devices).
   */
  private async taskWaits(conn: TaskConn): Promise<void> {
    const owner = conn.status?.state === 'offline' ? conn.status.owner : undefined;
    if (!owner || !this.deps.devices?.wait) return;
    await this.deps.devices.wait({ user: owner, kind: 'computer' }, conn.taskId);
  }

  /** The computer a task's stream goes through: the one it is bound to while online, else the choice (and the binding moves). */
  private computerFor(conn: TaskConn, owner: string): RelayConn | undefined {
    const prior = conn.binding?.owner === owner ? conn.binding : undefined;
    const relay = this.relay(owner, pickComputer(this.computers(owner), prior)?.id);
    if (!relay) return undefined;
    const now = this.now();
    if (!prior || prior.relay !== relay.id || now - prior.used >= USED_EVERY_MS) {
      // Taken now, so the next stream finds it; written (and any move told) in order.
      conn.binding = prior && prior.relay === relay.id ? { ...prior, used: now }
        : { owner, relay: relay.id, ip: relay.ip, label: relay.label, at: now, used: now };
      void this.queue(async () => { await this.bind(conn.taskId, prior ?? await relayBinding(this.deps.store, conn.taskId), relay); });
    }
    return relay;
  }

  private open(conn: TaskConn, taskSid: number, meta: Record<string, unknown>) {
    const refuse = (code: string, message: string) => this.sendFrame(conn.ws, FRAME.CLOSE, taskSid, { code, message });
    if (conn.streams.has(taskSid)) return;
    const status = conn.status;
    const relay = status?.state === 'online' && status.owner ? this.computerFor(conn, status.owner) : undefined;
    if (!status || !relay) return refuse(status?.state === 'online' ? 'relay-offline' : status?.state ?? 'relay-offline', status?.message ?? 'no relay');
    if (relay.streams.size >= HUB_STREAM_CAP) return refuse('cap-connections', `the relay is carrying ${HUB_STREAM_CAP} connections`);
    const host = String(meta.host ?? '').slice(0, 253);
    const port = Number(meta.port);
    if (!host || !Number.isInteger(port)) return refuse('bad-host', 'a stream needs a host and a port');
    const relaySid = relay.nextId;
    relay.nextId += 2;
    const pair: Pair = { task: conn, taskSid, relay, relaySid, host, port, bytes: 0, opened: false };
    conn.streams.set(taskSid, pair);
    relay.streams.set(relaySid, pair);
    // What the relay shows its person: this task, never a claim the task's computer made about itself.
    this.sendFrame(relay.ws, FRAME.OPEN, relaySid, { host, port, task: { id: conn.taskId, num: conn.taskNum ?? null, title: conn.title,
      person: conn.person === relay.userId ? '' : conn.personName ?? '' } });
  }

  private unpair(pair: Pair, outcome: 'done' | 'refused') {
    if (pair.task.streams.get(pair.taskSid) !== pair) return;
    pair.task.streams.delete(pair.taskSid);
    pair.relay.streams.delete(pair.relaySid);
    const key = `${pair.relay.userId}\0${pair.task.taskId}\0${pair.host.toLowerCase()}`;
    const entry = this.log.get(key) ?? { owner: pair.relay.userId, taskId: pair.task.taskId, ...(pair.task.taskNum != null ? { taskNum: pair.task.taskNum } : {}),
      projectId: pair.task.projectId, organizationId: pair.task.organizationId, host: pair.host.toLowerCase(), connections: 0, bytes: 0, refused: 0,
      first: this.now(), last: this.now() };
    entry.last = this.now();
    if (outcome === 'refused' && !pair.opened) entry.refused = (entry.refused ?? 0) + 1;
    else { entry.connections += 1; entry.bytes += pair.bytes; }
    this.log.set(key, entry);
  }

  /** Write the log rows collected since the last flush. */
  async flush(): Promise<void> {
    const rows = [...this.log.values()];
    this.log.clear();
    if (rows.length) await flushRelayLog(this.deps.store, rows, this.now()).catch((error) => console.warn('[relay] log flush failed:', error?.message ?? error));
  }

  /** Which relay serves a task's computer now, and what it is told. */
  private async recheck(conn: TaskConn): Promise<void> {
    const record = await this.deps.tokens.verify(conn.token).catch(() => undefined);
    if (!record || record.taskId !== conn.taskId) {
      try { conn.ws.close(4401, 'this turn’s session ended'); } catch { /* closed */ }
      return;
    }
    const store = this.deps.store;
    conn.person = await store.taskPersonUserId(conn.taskId).catch(() => undefined);
    conn.personName = conn.person ? (await store.userDisplayName(conn.person)) ?? undefined : undefined;
    const disabled = !(await organizationAllowsRelays(store, conn.organizationId));
    const grantedOwner = (await relayGrant(store, conn.taskId))?.owner;
    conn.binding = await relayBinding(store, conn.taskId);
    const boundOwner = conn.binding?.owner;
    const owners = new Set<string>([...this.relays.keys(), ...(conn.person ? [conn.person] : []), ...(grantedOwner ? [grantedOwner] : []),
      ...(boundOwner ? [boundOwner] : [])]);
    const candidates: RelayCandidate[] = [];
    for (const owner of owners) {
      candidates.push({ owner, sharing: (await relaySettings(store, owner)).sharing, online: this.online(owner).length > 0,
        member: await store.hasOrganizationMembershipAsync(conn.organizationId, owner).catch(() => false) });
    }
    // A person without a relay yet still has its settings: theirs to turn on.
    const choice = chooseRelay({ person: conn.person, candidates, ...(grantedOwner ? { grantedOwner } : {}), ...(boundOwner ? { boundOwner } : {}), disabled });
    const name = async (userId?: string) => userId ? (await store.userDisplayName(userId)) ?? 'a member' : undefined;
    const organization = disabled ? (await store.getOrganization(conn.organizationId).catch(() => undefined))?.name : undefined;
    let status: TaskStatus;
    if ('via' in choice) {
      const bound = conn.binding?.owner === choice.owner ? conn.binding : undefined;
      const relay = this.relay(choice.owner, pickComputer(this.computers(choice.owner), bound)?.id);
      const ownerName = await name(choice.owner);
      const state: RelayState = relay ? 'online' : 'offline';
      const others = await Promise.all(choice.others.map(async (userId) => ({ userId, name: (await name(userId))! })));
      status = { state, owner: choice.owner, ...(ownerName ? { ownerName } : {}), ...(relay ? { label: relay.label } : {}), others,
        message: relayStatusText({ state, ...(ownerName ? { ownerName } : {}), ownTask: choice.owner === conn.person,
          ...(relay ? { label: relay.label, version: relay.version } : {}) }) };
    } else {
      const ownerName = await name(choice.owner);
      const others = await Promise.all(choice.others.map(async (userId) => ({ userId, name: (await name(userId))! })));
      status = { state: choice.refusal, ...(choice.owner ? { owner: choice.owner } : {}), ...(ownerName ? { ownerName } : {}), others,
        message: relayStatusText({ state: choice.refusal, ...(ownerName ? { ownerName } : {}), ...(conn.personName ? { personName: conn.personName } : {}),
          ...(organization ? { organization } : {}) }) };
    }
    conn.status = status;
    const blip = status.state === 'offline' && status.owner ? this.blips.get(status.owner) : undefined;
    const wire = { type: 'status', heartbeat: true, relay: status.state, message: status.message,
      ...(blip && this.now() - blip < RELAY_BLIP_MS ? { blip: true } : {}), ...(status.label ? { label: status.label } : {}),
      ...(status.ownerName && status.owner !== conn.person ? { owner: status.ownerName } : {}),
      ...(status.others.length ? { others: status.others } : {}) };
    const text = JSON.stringify(wire);
    if (text !== conn.sentStatus) { conn.sentStatus = text; this.sendControl(conn.ws, wire); }
    // A relay that no longer serves this task stops carrying its streams.
    for (const pair of conn.streams.values()) {
      if (status.state === 'online' && pair.relay.userId === status.owner) continue;
      this.sendFrame(pair.relay.ws, FRAME.CLOSE, pair.relaySid, { code: 'not-allowed', message: 'this relay no longer serves the task' });
      this.sendFrame(conn.ws, FRAME.CLOSE, pair.taskSid, { code: 'not-allowed', message: status.message });
      this.unpair(pair, 'done');
    }
  }

  /**
   * Relays whose sign-in definitely ended (revoked, signed out, account closed) are
   * told why and closed (4401). A re-check that fails or does not answer keeps the
   * relay: a database blip must never sign anyone out.
   */
  async recheckRelays(): Promise<void> {
    await Promise.all([...this.relays.values()].flatMap((mine) => [...mine.values()]).map(async (conn) => {
      if (!conn.signIn || conn.checking) return;
      conn.checking = true;
      let state: RelaySignInState;
      try { state = await withTimeout(conn.signIn(), this.deps.signInCheckMs ?? SIGN_IN_CHECK_MS); }
      catch (error) {
        console.warn(`[relay] could not re-check the sign-in of ${conn.userId}’s relay (kept): ${(error as Error)?.message ?? error}`);
        return;
      } finally { conn.checking = false; }
      if (state === 'live' || conn.ws.readyState !== 1) return;
      conn.endedBy = `sign-in ${state}`;
      this.sendControl(conn.ws, { type: 'refused', reason: state, message: relaySignInEndedText(state) });
      try { conn.ws.close(4401, 'signed out'); } catch { /* closed */ }
    }));
  }

  /** Re-read who serves every connected task (a relay came or went, a setting or approval changed). */
  async recheckAll(taskId?: string): Promise<void> {
    await Promise.all([...this.tasks].filter((conn) => !taskId || conn.taskId === taskId).map((conn) => this.recheck(conn).catch(() => undefined)));
  }

  private heartbeat() {
    for (const conn of [...[...this.relays.values()].flatMap((mine) => [...mine.values()]), ...this.tasks]) {
      if (!conn.alive) { if ('service' in conn) { conn.terminated = true; conn.endedBy = 'heartbeat'; } try { conn.ws.terminate(); } catch { /* gone */ } continue; }
      conn.alive = false;
      try { conn.ws.ping(); } catch { /* closing */ }
    }
  }

  private sendFrame(ws: WebSocket, type: number, id: number, payload?: Buffer | object) {
    if (ws.readyState === 1) ws.send(encodeFrame(type, id, payload));
  }
  private sendControl(ws: WebSocket, message: object) { this.sendFrame(ws, FRAME.CONTROL, 0, message); }

  async close(): Promise<void> {
    this.closing = true;
    for (const timer of this.timers) clearInterval(timer);
    for (const timer of this.dropTimers.values()) clearTimeout(timer);
    for (const conn of [...[...this.relays.values()].flatMap((mine) => [...mine.values()]), ...this.tasks]) {
      if ('service' in conn) {
        conn.endedBy = 'restarting';
        // A CLI older than 1.4.15 exits at this close whatever it is told: tell it why (it prints a `refused` message), so its
        // person reads why it stopped and how to make it stay, not "reconnecting" from a process that is gone. Newer relays
        // reconnect by themselves and are never sent a refusal, which would stop them.
        if (conn.outdated) this.sendControl(conn.ws, { type: 'refused', reason: 'outdated', message: relayRestartStopText(conn.outdated) });
        // Recorded now: the socket's own close may come after this process has stopped writing.
        this.recordClose(conn, 1001, 'tavya is restarting');
      }
      try { conn.ws.close(1001, 'tavya is restarting'); } catch { /* closed */ }
    }
    await this.flush();
    await this.settle();
    await this.settleHistory();
  }

  // ── the person's relay history (wiki features/browsing-relay § History) ──

  /** Write every event still waiting (on the cap or in flight) now (tests; close). */
  async settleHistory(): Promise<void> {
    for (const [owner, timer] of this.writeTimers) { clearTimeout(timer); this.writeTimers.delete(owner); this.chainWrite(owner); }
    // A write may queue another (an online event waits for the address it compares with): wait until nothing new was queued.
    for (let seen = this.writing; ; seen = this.writing) {
      await seen;
      if (seen !== this.writing) continue;
      if (!this.writeTimers.size) return;
      for (const [owner, timer] of this.writeTimers) { clearTimeout(timer); this.writeTimers.delete(owner); this.chainWrite(owner); }
    }
  }

  /**
   * An event for a person's history, written at once unless the person's
   * writes are over their cap (a few at once, then one per
   * RELAY_HISTORY_WRITE_MS): events in between wait and go in one write, so a
   * relay reconnecting in a loop costs the store a write every half minute at
   * most, however fast it loops, and its repeats collapse (addRelayEvents).
   */
  private record(owner: string, event: RelayEvent) {
    const list = this.unwritten.get(owner) ?? [];
    list.push(event);
    this.unwritten.set(owner, list);
    const wait = this.writeWait(owner);
    const waiting = this.writeTimers.get(owner);
    if (waiting && wait > 0 && !this.closing) return;
    clearTimeout(waiting);
    this.writeTimers.delete(owner);
    if (wait <= 0 || this.closing) { this.chainWrite(owner); return; }
    const timer = setTimeout(() => { this.writeTimers.delete(owner); this.chainWrite(owner); }, wait);
    timer.unref();
    this.writeTimers.set(owner, timer);
  }

  /** How long until this person's history may be written again: a burst of RELAY_HISTORY_BURST writes, then one per interval. */
  private writeWait(owner: string): number {
    const every = this.deps.historyWriteMs ?? RELAY_HISTORY_WRITE_MS;
    const bucket = this.lastWrite.get(owner);
    if (!bucket || every <= 0) return 0;
    const tokens = Math.min(RELAY_HISTORY_BURST, bucket.tokens + (this.now() - bucket.at) / every);
    return tokens >= 1 ? 0 : Math.ceil((1 - tokens) * every);
  }

  private chainWrite(owner: string) {
    const every = this.deps.historyWriteMs ?? RELAY_HISTORY_WRITE_MS;
    const bucket = this.lastWrite.get(owner);
    const tokens = !bucket || every <= 0 ? RELAY_HISTORY_BURST : Math.min(RELAY_HISTORY_BURST, bucket.tokens + (this.now() - bucket.at) / every);
    this.lastWrite.set(owner, { tokens: Math.max(0, tokens - 1), at: this.now() });
    this.writing = this.writing.then(() => this.writeHistory(owner));
  }

  /** Write what is waiting for one person in one write. Failures are logged, never thrown. */
  private async writeHistory(owner: string) {
    const events = this.unwritten.get(owner);
    if (!events?.length) return;
    this.unwritten.delete(owner);
    await appendRelayEvents(this.deps.store, owner, events, this.now())
      .catch((error) => console.warn(`[relay] could not add to ${owner}’s relay history:`, error?.message ?? error));
  }

  private eventOf(conn: RelayConn, event: RelayEvent['event']): RelayEvent {
    return { at: this.now(), event, relay: conn.id, label: conn.label, version: conn.version, kind: relayKind(conn.version, conn.service) };
  }

  /** A relay said hello. Whether it came from another network than the person's last relay is read here, the address itself never kept. */
  private recordOnline(conn: RelayConn) {
    const event = this.eventOf(conn, 'online');
    const prior = this.lastAddress.get(conn.userId);
    this.lastAddress.set(conn.userId, conn.ip);
    // The first after a restart compares with the newest computer a task of theirs was bound to (the store keeps its address).
    const before = prior !== undefined ? Promise.resolve(prior)
      : relayBindings(this.deps.store, conn.userId).then((rows) => rows.map((row) => row.binding).sort((a, b) => b.used - a.used)[0]?.ip, () => undefined);
    this.writing = this.writing.then(async () => {
      const address = await before;
      this.record(conn.userId, { ...event, ...(address !== undefined && conn.ip && !sameNetwork(address, conn.ip) ? { networkChanged: true } : {}) });
    });
  }

  private recordClose(conn: RelayConn, code: number, words: string) {
    conn.recorded = true;
    const { closer, reason } = relayCloseOf(code, words, conn.endedBy);
    this.record(conn.userId, { ...this.eventOf(conn, 'closed'), code, closer, ...(reason ? { reason } : {}),
      up: Math.round(Math.max(0, this.now() - conn.since) / 1000) });
  }

  /**
   * A new process: relays that were online when the last one ended (their
   * history ends with tavya closing them to restart, or with them online: the
   * process was killed) get the drop grace to come back. One that does not is
   * `lost`: its tasks hear it once, with why, as any drop (an old CLI cannot
   * reconnect, so it is named), and the history says so, so the next restart
   * does not tell them again.
   */
  private async leftBehind() {
    const latest = await latestRelayEvents(this.deps.store).catch(() => []);
    for (const { owner, event } of latest) {
      const wasOnline = event.event === 'online' || (event.event === 'closed' && event.closer === 'tavya' && event.reason === 'restarting');
      if (!wasOnline || this.online(owner).length || this.dropTimers.has(owner)) continue;
      const timer = setTimeout(() => {
        this.dropTimers.delete(owner);
        void this.queue(() => this.lost(owner, event));
      }, this.deps.dropGraceMs ?? RELAY_DROP_GRACE_MS);
      timer.unref();
      this.dropTimers.set(owner, timer);
    }
  }

  private async lost(owner: string, last: RelayEvent) {
    if (this.closing || this.online(owner).length) return;
    // Mid-drain it may still be on the other app (its hand-off closes it, 1012, and it reconnects here): looked at again
    // after the next grace, never a false "offline" (wiki features/person-devices § 5, G7).
    if (this.deps.besideAnotherApp?.()) {
      const timer = setTimeout(() => { this.dropTimers.delete(owner); void this.queue(() => this.lost(owner, last)); }, this.deps.dropGraceMs ?? RELAY_DROP_GRACE_MS);
      timer.unref();
      this.dropTimers.set(owner, timer);
      return;
    }
    // When it went: when tavya closed it, or (a killed process left it "online") when this one started.
    const at = last.event === 'closed' ? last.at : this.startedAt;
    this.record(owner, { at: this.now(), event: 'lost', relay: last.relay, label: last.label, version: last.version, kind: last.kind });
    if (await relayDrop(this.deps.store, owner)) return;
    await this.dropped(owner, { at, cause: 'restart', label: last.label, version: last.version });
  }
}
