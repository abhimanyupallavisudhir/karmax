import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import { publicAddress } from '../mcp/connections/http.js';
import { AsyncInterval } from '../util/async-interval.js';
import { MailboxConfig, defaultMailboxRegistry } from './mailbox.js';
import { extractMimeText, cleanAddress, htmlToText } from './agent-mail.js';

/** A fetched message with the fields ingest needs. `recipient` is the address
 * the mailbox received it for, and routes it; `to` is its To header, shown. A
 * forward keeps the original To, so routing by it drops forwarded mail. */
export interface PulledMessage { to: string; recipient?: string; from: string; subject?: string; text: string; sourceId?: string; receivedAt?: number }

/**
 * Pull-based mail intake (wiki plans/PLAN-passwords §8). Unlike the webhook (push) path,
 * karmax reaches OUT to the mail service and fetches — so it works on a
 * locally-hosted karmax behind NAT, with no public URL. Two backends:
 *
 *   • imap      — poll the organization's configured mailbox (Gmail
 *                 app-password, Fastmail, …).
 *   • agentmail — pull the organization's existing AgentMail inbox via REST.
 *
 * Both funnel into the SAME per-org store via `AgentMail.ingest` (which routes
 * by the recipient address through `ownerOf`), so tenancy, code/link extraction,
 * and reads are identical to the push path.
 */

export interface PullStore {
  kvGet(k: string): (string | undefined) | Promise<string | undefined>;
  kvSet(k: string, v: string): (void) | Promise<void>;
  appendAudit?(e: { principalId: string; action: string; detail?: Record<string, unknown> }): (number) | Promise<number>;
}

export interface PullDeps {
  store: PullStore;
  /** Organization whose provider account is being polled. */
  organizationId?: string;
  /** Resolve a vault handle to its secret (IMAP password / AgentMail key). */
  resolveSecret(handle: string): string | undefined | Promise<string | undefined>;
  /** Inject a fetched message into the per-org inbox (routes by recipient). */
  ingest(msg: PulledMessage): { delivered: boolean } | Promise<{ delivered: boolean }>;
  /** Override the network clients in tests. */
  fetchFn?: typeof fetch;
  openImap?: (opts: ImapOpts) => Promise<ImapConn>;
}

export interface Puller {
  /** Fetch new mail and ingest it; returns how many messages were delivered. */
  poll(): Promise<number>;
}

// ── IMAP ──────────────────────────────────────────────────────────────────────

export interface ImapOpts { servername?: string; host: string; port: number; secure: boolean; user: string; pass: string }
export interface ImapMessage { uid: number; source: string }
export interface ImapConn {
  /** INBOX UIDs in `from..to` (to the newest when `to` is omitted), ascending. */
  uids(from: number, to?: number): Promise<number[]>;
  fetch(uids: number[]): Promise<ImapMessage[]>;
  close(): Promise<void>;
}

/** Messages one poll fetches; new mail always takes the batch first. */
const IMAP_BATCH = 50;

export class ImapPuller implements Puller {
  constructor(private config: MailboxConfig, private deps: PullDeps) {}
  async poll(): Promise<number> {
    const imap = this.config.imap;
    const passHandle = this.config.apiKeyHandle;
    if (!passHandle) return 0;
    const pass = await this.deps.resolveSecret(passHandle);
    if (!imap || !pass) return 0;
    const open = this.deps.openImap ?? defaultOpenImap;
    let host = imap.host;
    if (process.env.KARMAX_DEPLOYMENT === 'hosted') {
      if (!imap.secure || imap.port !== 993) throw new Error('hosted IMAP requires TLS on port 993');
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const addresses = isIP(host) ? [{ address: host }] : await Promise.race([
          dns.lookup(host, { all: true }),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('IMAP DNS lookup timed out')), 5000); }),
        ]);
        if (!addresses.length || addresses.some(a => !publicAddress(a.address))) throw new Error('IMAP host must resolve to public addresses, not private networks');
        host = addresses[0]!.address;
      } finally { clearTimeout(timer); }
    }
    const conn = await open({ host, servername: imap.host, port: imap.port, secure: imap.secure, user: imap.user, pass });
    let delivered = 0;
    const uidKey = `agent-mail:imap-uid:${this.deps.organizationId ?? 'legacy'}`;
    const gapKey = `agent-mail:imap-gaps:${this.deps.organizationId ?? 'legacy'}`;
    const stored = await this.deps.store.kvGet(uidKey);
    let maxUid = Number(stored ?? 0);
    const gaps: Array<[number, number]> = JSON.parse((await this.deps.store.kvGet(gapKey)) ?? '[]');
    try {
      // Newest first, so a verification code never waits behind a backlog.
      // History from before the first poll is not agent mail and is skipped;
      // mail skipped since then (a burst larger than a batch) is backfilled.
      const fresh = (await conn.uids(maxUid + 1)).filter(uid => uid > maxUid);
      const wanted = fresh.slice(-IMAP_BATCH);
      if (stored !== undefined && fresh.length > wanted.length) gaps.push([maxUid + 1, wanted[0]! - 1]);
      if (wanted.length) maxUid = wanted.at(-1)!;
      while (wanted.length < IMAP_BATCH && gaps.length) {
        const [from, to] = gaps.at(-1)!;
        const missed = await conn.uids(from, to);
        const backfill = missed.slice(-(IMAP_BATCH - wanted.length));
        if (backfill.length < missed.length) gaps[gaps.length - 1] = [from, backfill[0]! - 1];
        else gaps.pop();
        wanted.push(...backfill);
      }
      const messages = new Map((wanted.length ? await conn.fetch(wanted) : []).map(m => [m.uid, m]));
      for (const m of wanted.map(uid => messages.get(uid)).filter((m): m is ImapMessage => !!m)) {
        // One mailbox holds several organizations' +tagged addresses (and
        // perhaps its owner's own mail), so the address it was delivered to
        // routes, never the To header a forward keeps.
        const recipient = firstDeliveredTo(m.source) ?? firstHeader(m.source, 'to');
        const to = firstHeader(m.source, 'to') ?? recipient;
        const from = firstHeader(m.source, 'from');
        if (recipient && to) {
          const { delivered: ok } = (await this.deps.ingest({
            to: cleanAddress(to), recipient: cleanAddress(recipient), from: cleanAddress(from ?? 'unknown@unknown'),
            subject: firstHeader(m.source, 'subject'), text: extractMimeText(m.source),
          }));
          if (ok) delivered++;
        }
      }
    } finally {
      await conn.close().catch(() => undefined);
    }
    (await this.deps.store.kvSet(uidKey, String(maxUid)));
    (await this.deps.store.kvSet(gapKey, JSON.stringify(gaps)));
    return delivered;
  }
}

/** The real IMAP client (imapflow), loaded lazily so the package is optional. */
async function defaultOpenImap(opts: ImapOpts): Promise<ImapConn> {
  let ImapFlow: any;
  try {
    ({ ImapFlow } = await import('imapflow'));
  } catch {
    throw new Error('IMAP support needs the "imapflow" package — run `npm install imapflow`.');
  }
  const client = new ImapFlow({ host: opts.host, servername: opts.servername, port: opts.port, secure: opts.secure,
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000, maxLineLength: 65_536, maxLiteralSize: 65_536, auth: { user: opts.user, pass: opts.pass }, logger: false });
  const deadline = setTimeout(() => client.close(), 30_000);
  deadline.unref();
  try { await client.connect(); } catch (error) { clearTimeout(deadline); client.close(); throw error; }
  return {
    async uids(from: number, to?: number): Promise<number[]> {
      const lock = await client.getMailboxLock('INBOX');
      try {
        // `n:*` always matches the newest message, even below n.
        const found: number[] = (await client.search({ uid: `${from}:${to ?? '*'}` }, { uid: true })) || [];
        return found.filter(uid => uid >= from && uid <= (to ?? Infinity)).sort((a, b) => a - b);
      } finally {
        lock.release();
      }
    },
    async fetch(uids: number[]): Promise<ImapMessage[]> {
      const out: ImapMessage[] = [];
      const lock = await client.getMailboxLock('INBOX');
      try {
        for await (const msg of client.fetch(uids.join(','), { uid: true, source: { maxLength: 65_536 } }, { uid: true })) {
          if (msg.source) out.push({ uid: msg.uid, source: msg.source.toString('utf8') });
          if (out.length >= IMAP_BATCH) break;
        }
      } finally {
        lock.release();
      }
      return out;
    },
    async close() {
      clearTimeout(deadline);
      client.close();
    },
  };
}

function firstHeader(raw: string, name: string): string | undefined {
  const headerBlock = raw.slice(0, raw.search(/\r?\n\r?\n/) < 0 ? raw.length : raw.search(/\r?\n\r?\n/));
  const re = new RegExp(`^${name}:\\s*([^\\r\\n]*(?:\\r?\\n[ \\t][^\\r\\n]*)*)`, 'im');
  return re.exec(headerBlock)?.[1]?.replace(/\r?\n[ \t]/g, ' ').trim();
}
function firstDeliveredTo(raw: string): string | undefined {
  return firstHeader(raw, 'delivered-to') ?? firstHeader(raw, 'x-original-to');
}

// ── AgentMail (agentmail.to REST) ─────────────────────────────────────────────

const AGENTMAIL_BASE = process.env.KARMAX_AGENTMAIL_BASE || 'https://api.agentmail.to/v0';
export async function verifyAgentMailInbox(key: string, address: string, fetcher: typeof fetch = fetch): Promise<void> {
  const response = await fetcher(`${AGENTMAIL_BASE}/inboxes/${encodeURIComponent(address)}`, {
    headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error('AgentMail key cannot access this inbox');
  const inbox = await response.json() as { inbox_id?: string };
  if (cleanAddress(inbox.inbox_id ?? '') !== cleanAddress(address)) throw new Error('AgentMail returned a different inbox');
}

const amCursorKey = (address: string) => `agent-mail:am-cursor:${address}`;
/** Set once the inbox is polled with inbox routing. Before it, mail whose To
 * header was another address (a forward) was passed and dropped, so the first
 * such poll goes back over the last `AGENTMAIL_REPLAY_MS` (tavya-error 4e7de1aa6db8ae4c).
 * Replaying is harmless: messages already filed dedupe on their AgentMail id,
 * and ones older than the inbox keeps are not filed again. */
const amInboxRoutedKey = (address: string) => `agent-mail:am-inbox-routed:${address}`;
const AGENTMAIL_REPLAY_MS = 30 * 86_400_000;

/** The address of the inbox `m` is shown as sent to: the inbox's own (with its
 * +tag) when the sender named it, else the first To — for forwarded mail, the
 * address it was forwarded from. */
function shownRecipient(m: any, inbox: string): string {
  const list = (value: unknown) => (Array.isArray(value) ? value : value ? [value] : []).map((v) => cleanAddress(String(v)));
  const base = (address: string) => address.replace(/\+[^@]*@/, '@');
  const named = [...list(m.to), ...list(m.cc), ...list(m.bcc)];
  return named.find((address) => base(address) === base(inbox)) ?? named[0] ?? inbox;
}

async function readMailResponse(response: Response): Promise<any> {
  if (!response.body) return response.headers.get('content-type')?.includes('json') ? response.json() : response.text();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 2 * 1_048_576) throw new Error('AgentMail response exceeds size limit');
      chunks.push(chunk.value);
    }
  } finally { await reader.cancel(); }
  const text = Buffer.concat(chunks).toString('utf8');
  return response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
}

export class AgentMailPuller implements Puller {
  constructor(private config: MailboxConfig, private deps: PullDeps) {}
  private async key(): Promise<string | undefined> {
    return this.config.apiKeyHandle ? this.deps.resolveSecret(this.config.apiKeyHandle) : undefined;
  }
  private async api(path: string, init: RequestInit = {}): Promise<any> {
    const key = await this.key();
    const doFetch = this.deps.fetchFn ?? fetch;
    const res = await doFetch(`${AGENTMAIL_BASE}${path}`, {
      ...init, signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
    });
    if (res.status === 404) return undefined;
    const body = await readMailResponse(res);
    if (!res.ok) {
      const message = typeof body === 'object'
        ? (body as any)?.message ?? (body as any)?.error?.message ?? (body as any)?.error ?? (body as any)?.detail
        : body;
      throw new Error(typeof message === 'string' && message ? message : `AgentMail HTTP ${res.status}`);
    }
    return body;
  }

  async poll(): Promise<number> {
    const address = this.config.agentmailAddress;
    if (!await this.key() || !address) return 0;
    let delivered = 0;
    const stored = await this.deps.store.kvGet(amCursorKey(address));
    const routed = !!await this.deps.store.kvGet(amInboxRoutedKey(address));
    const replay = !routed && stored !== undefined && Number.isFinite(Date.parse(stored));
    const cursor = replay ? new Date(Date.parse(stored) - AGENTMAIL_REPLAY_MS).toISOString() : stored;
    const list = await this.api(`/inboxes/${encodeURIComponent(address)}/messages?limit=50&ascending=true${cursor ? `&after=${encodeURIComponent(cursor)}` : ''}`);
    if (!list) throw new Error(`AgentMail inbox ${address} was not found`);
    const messages: any[] = list?.messages ?? list?.data ?? (Array.isArray(list) ? list : []);
    let newest = stored;
    for (const summary of messages.slice(0, 50)) {
      const messageId = summary.message_id ?? summary.id;
      const m = (!summary.text && messageId)
        ? (await this.api(`/inboxes/${encodeURIComponent(address)}/messages/${encodeURIComponent(String(messageId))}`) ?? summary)
        : summary;
      const from = m.from ?? m.sender ?? 'unknown@unknown';
      const text = m.text ?? m.extracted_text ?? m.plain ?? m.preview ?? (m.html ? htmlToText(m.html) : '');
      const at = Date.parse(m.timestamp ?? m.created_at ?? '');
      const { delivered: ok } = (await this.deps.ingest({
        ...(messageId ? { sourceId: `agentmail:${address}:${messageId}` } : {}),
        // Every message listed in this inbox was delivered to it.
        recipient: cleanAddress(address),
        to: shownRecipient(m, address),
        ...(Number.isFinite(at) ? { receivedAt: Math.min(at, Date.now()) } : {}),
        from: cleanAddress(from),
        subject: m.subject,
        text: String(text),
      }));
      if (ok) delivered++;
      newest = m.timestamp ?? m.created_at ?? newest;
    }
    if (newest && newest !== stored) (await this.deps.store.kvSet(amCursorKey(address), String(newest)));
    if (!routed) await this.deps.store.kvSet(amInboxRoutedKey(address), '1');
    return delivered;
  }
}

/** The puller for the active provider, or undefined for push providers. */
export function createPuller(config: MailboxConfig, deps: PullDeps): Puller | undefined {
  if (!defaultMailboxRegistry().activeIsPull(config)) return undefined;
  if (config.provider === 'imap') return new ImapPuller(config, deps);
  if (config.provider === 'agentmail') return new AgentMailPuller(config, deps);
  return undefined;
}

// ── the poll loop (mirrors WorldLifecycleManager) ─────────────────────────────

export class MailPoller {
  private timer?: AsyncInterval;
  private active?: Promise<number>;
  constructor(
    private deps: {
      readConfigs(): { organizationId: string; config: MailboxConfig }[] | Promise<{ organizationId: string; config: MailboxConfig }[]>;
      resolveSecret(handle: string): string | undefined | Promise<string | undefined>;
      store: PullStore;
      makeIngest(organizationId: string, config: MailboxConfig): (msg: PulledMessage) => { delivered: boolean } | Promise<{ delivered: boolean }>;
    },
    private intervalMs = Number(process.env.KARMAX_MAIL_POLL_MS) || 30_000,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = new AsyncInterval(() => this.sweep(), this.intervalMs, error => {
      console.error('[mail] poll failed:', error instanceof Error ? error.message : String(error));
    });
    this.timer.unref();
  }
  async stop(): Promise<void> {
    const timer = this.timer;
    this.timer = undefined;
    await timer?.stop();
    await this.active?.catch(() => {});
  }

  /** Provider failures are audited and retried next tick. Database failures
   * propagate to the caller (the periodic runner observes and reports them). */
  sweep(): Promise<number> {
    if (this.active) return Promise.resolve(0);
    return this.active = this.sweepOnce().finally(() => { this.active = undefined; });
  }

  private async sweepOnce(): Promise<number> {
    let delivered = 0;
    for (const { organizationId, config } of (await this.deps.readConfigs())) {
      try {
        const puller = createPuller(config, {
          store: this.deps.store,
          organizationId,
          resolveSecret: this.deps.resolveSecret,
          ingest: this.deps.makeIngest(organizationId, config),
        });
        if (puller) delivered += await puller.poll();
      } catch (e) {
        (await this.deps.store.appendAudit?.({
          principalId: 'system:mail-poller',
          action: 'agent-mail.poll.failed',
          detail: { organizationId, error: e instanceof Error ? e.message : String(e) },
        }));
      }
    }
    return delivered;
  }
}
