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
 * Live state is this process's: one relay per person, the newest replacing
 * the last ("one computer at a time"). Authorization is re-read from the
 * store on every connect and every 30 s.
 */
import type { WebSocket } from 'ws';
import { decodeFrame, encodeFrame, frameJson, FRAME, normalizeCaps } from '../relay/tunnel.mjs';
import type { Store } from '../store/db.js';
import type { TokenAuthority } from '../platform/tokens.js';
import { chooseRelay, relayStatusText, type RelayCandidate, type RelayState } from '../domain/browsing-relay.js';
import { flushRelayLog, organizationAllowsRelays, relayGrant, relaySettings, type RelayLogDelta } from '../platform/relays.js';

interface RelayConn {
  userId: string;
  ws: WebSocket;
  label: string;
  version: string;
  caps: ReturnType<typeof normalizeCaps>;
  lan: number;
  since: number;
  /** Hub-side stream id → pair. */
  streams: Map<number, Pair>;
  nextId: number;
  alive: boolean;
  /** Whether the sign-in it connected with still holds (revoked, signed out everywhere, account closed). */
  stillValid?: () => Promise<boolean>;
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
  alive: boolean;
}

interface Pair { task: TaskConn; taskSid: number; relay: RelayConn; relaySid: number; host: string; port: number; bytes: number; opened: boolean }

/** Streams one relay may carry at once through the hub, whatever it says. */
const HUB_STREAM_CAP = 512;

type HubStore = Pick<Store, 'kvGet' | 'kvSet' | 'kvDelete' | 'kvEntries' | 'getTask' | 'getProject' | 'taskPersonUserId'
  | 'userDisplayName' | 'hasOrganizationMembershipAsync' | 'getOrganization'>;

export class RelayHub {
  private relays = new Map<string, RelayConn>();
  private tasks = new Set<TaskConn>();
  private log = new Map<string, RelayLogDelta>();
  private timers: NodeJS.Timeout[] = [];

  constructor(private deps: { store: HubStore; tokens: Pick<TokenAuthority, 'verify'>; now?: () => number; pingMs?: number; recheckMs?: number }) {
    const ping = setInterval(() => this.heartbeat(), deps.pingMs ?? 25_000);
    const recheck = setInterval(() => { void this.recheckRelays(); void this.recheckAll(); }, deps.recheckMs ?? 30_000);
    const flush = setInterval(() => { void this.flush(); }, 10_000);
    for (const timer of [ping, recheck, flush]) { timer.unref(); this.timers.push(timer); }
  }

  private now() { return this.deps.now?.() ?? Date.now(); }

  // ── the person's relay ──

  acceptRelay(ws: WebSocket, userId: string, stillValid?: () => Promise<boolean>): void {
    const conn: RelayConn = { userId, ws, label: 'A computer', version: '', caps: normalizeCaps(), lan: 0, since: this.now(),
      streams: new Map(), nextId: 1, alive: true, ...(stillValid ? { stillValid } : {}) };
    let hello = false;
    ws.on('pong', () => { conn.alive = true; });
    ws.on('message', (data, isBinary) => {
      if (!isBinary) return;
      let frame;
      try { frame = decodeFrame(data as Buffer); } catch { return; }
      if (frame.type === FRAME.CONTROL) {
        const message = frameJson(frame.payload);
        if (message.type === 'hello' && !hello) {
          hello = true;
          conn.label = String(message.label ?? 'A computer').slice(0, 80) || 'A computer';
          conn.version = String(message.version ?? '').slice(0, 40);
          conn.caps = normalizeCaps(message.caps);
          conn.lan = Number(message.lan) || 0;
          const previous = this.relays.get(userId);
          this.relays.set(userId, conn);
          if (previous && previous !== conn) this.retire(previous, conn.label);
          void this.deps.store.userDisplayName(userId).then((owner) => {
            this.sendControl(conn.ws, { type: 'welcome', owner: owner ?? undefined });
          });
          void this.recheckAll();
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
    ws.on('close', () => {
      for (const pair of conn.streams.values()) {
        this.sendFrame(pair.task.ws, FRAME.CLOSE, pair.taskSid, { code: 'relay-offline', message: 'the relay disconnected' });
        this.unpair(pair, 'done');
      }
      if (this.relays.get(userId) === conn) { this.relays.delete(userId); void this.recheckAll(); }
    });
    ws.on('error', () => {});
  }

  /** An older relay of the same person, replaced by a newer one. */
  private retire(conn: RelayConn, by: string) {
    this.sendControl(conn.ws, { type: 'replaced', by });
    setTimeout(() => { try { conn.ws.close(4409, 'replaced'); } catch { /* closed */ } }, 100).unref();
  }

  /** Disconnect a person's relay (they turned it off on another device, or closed their account). */
  disconnect(userId: string, message = 'tavya turned this relay off.') {
    const conn = this.relays.get(userId);
    if (!conn) return;
    this.sendControl(conn.ws, { type: 'refused', message });
    try { conn.ws.close(4403, message.slice(0, 120)); } catch { /* closed */ }
  }

  /** What the owner's profile shows of their relay now. */
  relayStatus(userId: string): { online: boolean; label?: string; version?: string; since?: number; caps?: RelayConn['caps']; lan?: number;
    connections?: number; tasks?: Array<{ taskId: string; taskNum?: number; host: string }> } {
    const conn = this.relays.get(userId);
    if (!conn) return { online: false };
    const tasks = [...conn.streams.values()].map((pair) => ({ taskId: pair.task.taskId, ...(pair.task.taskNum != null ? { taskNum: pair.task.taskNum } : {}), host: pair.host }));
    return { online: true, label: conn.label, version: conn.version, since: conn.since, caps: conn.caps, lan: conn.lan, connections: conn.streams.size,
      tasks: [...new Map(tasks.map((t) => [`${t.taskId}\0${t.host}`, t])).values()].slice(0, 50) };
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
      if (!isBinary) return;
      let frame;
      try { frame = decodeFrame(data as Buffer); } catch { return; }
      if (frame.type === FRAME.CONTROL) return;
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

  private open(conn: TaskConn, taskSid: number, meta: Record<string, unknown>) {
    const refuse = (code: string, message: string) => this.sendFrame(conn.ws, FRAME.CLOSE, taskSid, { code, message });
    if (conn.streams.has(taskSid)) return;
    const status = conn.status;
    const relay = status?.state === 'online' && status.owner ? this.relays.get(status.owner) : undefined;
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
    const owners = new Set<string>([...this.relays.keys(), ...(conn.person ? [conn.person] : []), ...(grantedOwner ? [grantedOwner] : [])]);
    const candidates: RelayCandidate[] = [];
    for (const owner of owners) {
      candidates.push({ owner, sharing: (await relaySettings(store, owner)).sharing, online: this.relays.has(owner),
        member: await store.hasOrganizationMembershipAsync(conn.organizationId, owner).catch(() => false) });
    }
    // A person without a relay yet still has its settings: theirs to turn on.
    const choice = chooseRelay({ person: conn.person, candidates, ...(grantedOwner ? { grantedOwner } : {}), disabled });
    const name = async (userId?: string) => userId ? (await store.userDisplayName(userId)) ?? 'a member' : undefined;
    const organization = disabled ? (await store.getOrganization(conn.organizationId).catch(() => undefined))?.name : undefined;
    let status: TaskStatus;
    if ('via' in choice) {
      const relay = this.relays.get(choice.owner);
      const ownerName = await name(choice.owner);
      const state: RelayState = relay ? 'online' : 'offline';
      const others = await Promise.all(choice.others.map(async (userId) => ({ userId, name: (await name(userId))! })));
      status = { state, owner: choice.owner, ...(ownerName ? { ownerName } : {}), ...(relay ? { label: relay.label } : {}), others,
        message: relayStatusText({ state, ...(ownerName ? { ownerName } : {}), ownTask: choice.owner === conn.person, ...(relay ? { label: relay.label } : {}) }) };
    } else {
      const ownerName = await name(choice.owner);
      const others = await Promise.all(choice.others.map(async (userId) => ({ userId, name: (await name(userId))! })));
      status = { state: choice.refusal, ...(choice.owner ? { owner: choice.owner } : {}), ...(ownerName ? { ownerName } : {}), others,
        message: relayStatusText({ state: choice.refusal, ...(ownerName ? { ownerName } : {}), ...(conn.personName ? { personName: conn.personName } : {}),
          ...(organization ? { organization } : {}) }) };
    }
    conn.status = status;
    const wire = { type: 'status', relay: status.state, message: status.message, ...(status.label ? { label: status.label } : {}),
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

  /** Re-read who serves every connected task (a relay came or went, a setting or approval changed). */
  /** Relays whose sign-in no longer holds are told so and closed (4401: sign in again). */
  async recheckRelays(): Promise<void> {
    await Promise.all([...this.relays.values()].map(async (conn) => {
      if (!conn.stillValid || await conn.stillValid().catch(() => true)) return;
      this.sendControl(conn.ws, { type: 'refused', message: 'Your sign-in ended. Sign in to tavya again.' });
      try { conn.ws.close(4401, 'signed out'); } catch { /* closed */ }
    }));
  }

  async recheckAll(taskId?: string): Promise<void> {
    await Promise.all([...this.tasks].filter((conn) => !taskId || conn.taskId === taskId).map((conn) => this.recheck(conn).catch(() => undefined)));
  }

  private heartbeat() {
    for (const conn of [...this.relays.values(), ...this.tasks]) {
      if (!conn.alive) { try { conn.ws.terminate(); } catch { /* gone */ } continue; }
      conn.alive = false;
      try { conn.ws.ping(); } catch { /* closing */ }
    }
  }

  private sendFrame(ws: WebSocket, type: number, id: number, payload?: Buffer | object) {
    if (ws.readyState === 1) ws.send(encodeFrame(type, id, payload));
  }
  private sendControl(ws: WebSocket, message: object) { this.sendFrame(ws, FRAME.CONTROL, 0, message); }

  async close(): Promise<void> {
    for (const timer of this.timers) clearInterval(timer);
    for (const conn of [...this.relays.values(), ...this.tasks]) { try { conn.ws.close(1001, 'tavya is restarting'); } catch { /* closed */ } }
    await this.flush();
  }
}
