import crypto from 'node:crypto';

/**
 * Agent mailbox (wiki plans/PLAN-passwords §8). Registration and email-verification
 * flows need somewhere to receive codes and magic links — but never the user's
 * real inbox. karmax mints a dedicated agent address; an inbound mail webhook
 * drops messages here; the `check_agent_mail` tool reads them and pulls out the
 * verification code so an agent can complete "check your email" steps on its
 * own. Existing accounts on the user's personal mail still escalate to a human.
 *
 * Mailboxes are **per organization** — the organization is karmax's tenant
 * boundary, and a shared inbox would let one tenant's agents read another's
 * confirmation mails. Each organization gets its own address with a random,
 * unguessable local part; the ingest webhook routes each message to the
 * organization that owns the recipient address and silently drops mail for
 * unknown recipients (a catch-all domain forwards everything). Reads go through
 * the organization-scoped route, so the token/session machinery enforces that
 * an agent only ever sees its own organization's inbox.
 *
 * Storage is deliberately simple: a bounded, store-backed message list (kv) per
 * organization. With no provider configured, local/dev ingestion uses the
 * `agent.local` placeholder.
 */

export interface AgentMessage {
  id: string;
  from: string;
  to: string;
  subject?: string;
  text: string;
  /** Verification code extracted from subject/body, if any. */
  code?: string;
  /** First login/verify link found in the body, if any. */
  link?: string;
  receivedAt: number;
}

export interface AgentMailStore {
  transaction<T>(operation: () => Promise<T>): Promise<T>;
  kvGet(k: string): (string | undefined) | Promise<string | undefined>;
  /** Store.lock: entity locks held until the transaction ends. */
  lock?(...keys: string[]): Promise<void>;
  kvSet(k: string, v: string): (void) | Promise<void>;
  countServiceUsage?(meter: string, at?: number): Promise<void>;
}

const kvMessages = (organizationId: string) => `agent-mail:messages:${organizationId}`;
const kvAddress = (organizationId: string) => `agent-mail:address:${organizationId}`;
/** Reverse route: full address → owning organization. */
const kvOwner = (address: string) => `agent-mail:owner-address:${address}`;
const MAX_MESSAGES = 200;

/** Pull a one-time code out of mail text — 4–8 digits, or a 6–8 char
 *  alphanumeric token near a "code"/"verify" cue. Conservative on purpose. */
export function extractCode(subject: string | undefined, body: string): string | undefined {
  const hay = `${subject ?? ''}\n${body}`;
  // A labelled code wins ("your code is 123456", "verification code: AB12CD").
  const labelled = hay.match(/(?:code|otp|passcode|pin)[^0-9a-z]{0,12}([0-9]{4,8}|[0-9A-Z]{6,8})\b/i);
  if (labelled) return labelled[1]!.toUpperCase();
  // Otherwise a standalone 6-digit block is the overwhelmingly common shape.
  const sixDigit = hay.match(/\b(\d{6})\b/);
  if (sixDigit) return sixDigit[1];
  const anyDigits = hay.match(/\b(\d{4,8})\b/);
  return anyDigits?.[1];
}

/** First verification/login URL in the body. */
export function extractLink(body: string): string | undefined {
  const urls = body.match(/https?:\/\/[^\s"'<>)]+/g) ?? [];
  return urls.find((u) => /verif|confirm|activate|login|magic|token|auth/i.test(u)) ?? urls[0];
}

/** "Display Name <addr@host>" / "addr@host" / comma lists → the first address. */
export function cleanAddress(value: string): string {
  const m = String(value).match(/[A-Za-z0-9._%+=-]+@[A-Za-z0-9.-]+/);
  return (m?.[0] ?? String(value).trim()).toLowerCase();
}

// ── inbound payload normalization (§8): meet providers where they are ─────────
// Forwarding services each POST their own shape; the webhook accepts them all
// rather than demanding a custom adapter from the operator.

export interface InboundFields {
  /** The To header: who the sender wrote to (shown; a forward keeps it). */
  to?: string;
  /** The envelope recipient: the address the mail was delivered to, which
   * routes it. Differs from `to` for forwarded, Bcc'd and list mail. */
  recipient?: string;
  from?: string;
  subject?: string;
  text?: string;
}

/** Map one inbound POST body (already parsed to a flat object) to our fields.
 *  Recognizes: karmax's own shape, Postmark, CloudMailin, Mailgun routes,
 *  SendGrid Inbound Parse, and a Cloudflare Email Worker's raw-MIME payload. */
export function normalizeInbound(b: Record<string, any>): InboundFields {
  // Postmark: {To, From, Subject, TextBody, HtmlBody, ToFull:[{Email}]}
  if (b.TextBody !== undefined || b.HtmlBody !== undefined || b.ToFull || b.FromFull) {
    return { to: b.ToFull?.[0]?.Email ?? b.To, recipient: b.OriginalRecipient || undefined, from: b.FromFull?.Email ?? b.From, subject: b.Subject, text: b.TextBody || stripHtml(b.HtmlBody) };
  }
  // CloudMailin: {envelope:{to,from}, headers:{subject}, plain, html}
  if (b.envelope?.to || b.plain !== undefined) {
    return { to: b.headers?.to ?? b.envelope?.to, recipient: b.envelope?.to, from: b.envelope?.from ?? b.headers?.from, subject: b.headers?.subject, text: b.plain || stripHtml(b.html) };
  }
  // Mailgun routes: {recipient, sender|from, subject, 'body-plain'|'stripped-text'}
  if (b.recipient || b['body-plain'] !== undefined) {
    return { to: b.To ?? b.recipient, recipient: b.recipient, from: b.sender ?? b.from, subject: b.subject, text: b['stripped-text'] || b['body-plain'] || stripHtml(b['body-html']) };
  }
  // SendGrid Inbound Parse / our own JSON / a raw-MIME forward: {to, from, subject, text|email|raw},
  // SendGrid's envelope a JSON string {"to":[…],"from":…}.
  const text = b.text ?? b.email ?? b.raw ?? '';
  return { to: b.to, recipient: envelopeRecipient(b.envelope) ?? b.recipient, from: b.from, subject: b.subject, text: looksLikeMime(text) ? extractMimeText(text) : String(text) };
}

function envelopeRecipient(envelope: unknown): string | undefined {
  try {
    const parsed = typeof envelope === 'string' ? JSON.parse(envelope) : envelope;
    const to = (parsed as { to?: unknown } | undefined)?.to;
    const first = Array.isArray(to) ? to[0] : to;
    return typeof first === 'string' && first ? first : undefined;
  } catch {
    return undefined;
  }
}

/** Readable text of an HTML body. A web link keeps its target beside its label
 * (`Activate (https://…)`): HTML-only mail often hides its one verify or
 * activate link behind a button, and stripping the tag lost it. */
export function htmlToText(html?: string): string {
  return String(html ?? '').replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a\s*>/gi, (_, dq, sq, label) => {
      const href = String(dq ?? sq ?? '').trim().replace(/&amp;/g, '&');
      return /^https?:\/\//i.test(href) && !String(label).includes(href) ? `${label} (${href})` : label;
    })
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
}
const stripHtml = htmlToText;

function looksLikeMime(text: unknown): text is string {
  return typeof text === 'string' && /^(?:[A-Za-z-]+:[^\n]*\r?\n)+\r?\n/.test(text) && /content-type:/i.test(text.slice(0, 4000));
}

export function decodeQuotedPrintable(input: string): string {
  return input.replace(/=\r?\n/g, '').replace(/=([0-9A-Fa-f]{2})/g, (_, h) => {
    try {
      return Buffer.from(h, 'hex').toString('latin1');
    } catch {
      return _;
    }
  });
}

/**
 * Minimal raw-MIME → readable text: split multipart bodies, prefer text/plain
 * (else stripped text/html), honor base64/quoted-printable transfer encodings.
 * Not a full MIME implementation — enough that verification codes and links in
 * real signup mail survive intact (tested against the common shapes).
 */
export function extractMimeText(raw: string): string {
  const headerEnd = raw.search(/\r?\n\r?\n/);
  if (headerEnd < 0) return raw;
  const headers = raw.slice(0, headerEnd);
  const body = raw.slice(headerEnd).replace(/^\r?\n\r?\n/, '');
  // Anchored to a line's start: a relay's DKIM/ARC signature names the signed
  // headers in its h= list (`h=from:to:content-transfer-encoding:content-type`),
  // and an unanchored match there left Cloudflare-routed mail undecoded.
  const contentType = /^content-type:\s*([^\r\n;]+)(;[^\r\n]*(?:\r?\n[ \t][^\r\n]*)*)?/im.exec(headers);
  const type = contentType?.[1]?.trim().toLowerCase() ?? 'text/plain';
  const params = (contentType?.[2] ?? '').replace(/\r?\n[ \t]/g, ' ');
  if (type.startsWith('multipart/')) {
    const boundary = /boundary\s*=\s*"?([^";\r\n]+)"?/i.exec(params)?.[1];
    if (!boundary) return body;
    const parts = body.split(new RegExp(`--${boundary.replace(/[.*+?^${'{'}}()|[\\]\\\\]/g, '\\$&')}(?:--)?\r?\n?`)).filter((p) => p.trim());
    const scored = parts.map((p) => ({ text: extractMimeText(p.replace(/^\r?\n/, '')), plain: /^content-type:\s*text\/plain/im.test(p) || !/^content-type:/im.test(p) }));
    return (scored.find((s) => s.plain && s.text.trim()) ?? scored.find((s) => s.text.trim()))?.text ?? '';
  }
  const encoding = /^content-transfer-encoding:\s*([^\r\n]+)/im.exec(headers)?.[1]?.trim().toLowerCase();
  let decoded = body;
  if (encoding === 'base64') {
    try {
      decoded = Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
    } catch {
      /* keep raw */
    }
  } else if (encoding === 'quoted-printable') {
    decoded = decodeQuotedPrintable(body);
  }
  return type === 'text/html' ? stripHtml(decoded) : decoded;
}

/** The key the agent-mail Worker signs deliveries with (it holds a copy as a
 * Worker secret). Derived from the installation's auth secret for this one
 * purpose (HKDF), so there is no further secret to store, back up or mount;
 * rotating the auth secret means redeploying the Worker. Empty without one. */
export function agentMailIngestKey(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.KARMAX_AUTH_SECRET ?? '';
  if (root.length < 32) return '';
  return Buffer.from(crypto.hkdfSync('sha256', root, '', 'tavya agent-mail ingest v1', 32)).toString('base64url');
}

/** RFC 2047 encoded words (`=?UTF-8?B?…?=`, `=?ISO-8859-1?Q?…?=`) → text.
 * Sign-up mail often puts the code in the subject, encoded. */
export function decodeEncodedWords(value: string): string {
  return value.replace(/=\?([^?\s]+)\?([BbQq])\?([^?\s]*)\?=(?:\s+(?==\?))?/g, (word, charset: string, encoding: string, data: string) => {
    try {
      const bytes = encoding.toUpperCase() === 'B' ? Buffer.from(data, 'base64')
        : Buffer.from(decodeQuotedPrintable(data.replace(/_/g, ' ')), 'latin1');
      return new TextDecoder(charset.split('*')[0]!.toLowerCase()).decode(bytes);
    } catch {
      return word;
    }
  });
}

/** One header of a raw MIME message (unfolded, encoded words decoded). */
function mimeHeader(headers: string, name: string): string | undefined {
  const match = new RegExp(`^${name}:[ \\t]*((?:[^\\r\\n]*(?:\\r?\\n[ \\t][^\\r\\n]*)*))`, 'im').exec(headers);
  return match ? decodeEncodedWords(match[1]!.replace(/\r?\n[ \t]+/g, ' ').trim()) : undefined;
}

/** A raw RFC 5322 message, as Cloudflare Email Routing hands it to the
 * agent-mail Worker: its To (shown; the envelope recipient routes), subject, Message-ID (deliveries are deduplicated on
 * it, so a retried post is filed once) and readable text. */
export function parseRawMail(raw: string): { to?: string; subject?: string; messageId?: string; text: string } {
  const end = raw.search(/\r?\n\r?\n/);
  const headers = end < 0 ? raw : raw.slice(0, end);
  const to = mimeHeader(headers, 'to');
  return { ...(to ? { to: cleanAddress(to) } : {}), subject: mimeHeader(headers, 'subject'), messageId: mimeHeader(headers, 'message-id'), text: extractMimeText(raw) };
}

/**
 * The ready-to-paste Cloudflare Email Worker (§8 "Your own domain"): Cloudflare
 * Email Routing cannot POST to arbitrary URLs — it forwards to addresses or to
 * an Email Worker — so karmax hands the operator this worker verbatim. It
 * relays each message (raw MIME; the webhook extracts the text) with the
 * shared secret.
 */
/** The installation's webhook secret, minted on first use and stored in the
 *  store — the operator copies a complete URL, never sets an env var. The
 *  legacy KARMAX_AGENT_MAIL_SECRET env remains accepted for old setups. */
const kvSecret = (organizationId: string) => `agent-mail:secret:${organizationId}`;
/** Reverse route for the webhook: sha256(secret) → owning organization. Keyed by
 *  the hash so the lookup's timing says nothing about the secret's bytes. */
const kvSecretOwner = (secret: string) => `agent-mail:secret-owner:${crypto.createHash('sha256').update(secret).digest('hex')}`;

/** The organization's webhook secret, minted on first read. It authenticates
 *  the forwarding service AND names the one tenant its mail may reach: an
 *  installation-wide secret let any administrator who had seen their own
 *  webhook URL forge verification mail into every other organization's inbox. */
export async function ingestSecret(store: AgentMailStore, organizationId: string): Promise<string> {
    return store.transaction(async () => {
  (await store.lock?.(`kv:${kvSecret(organizationId)}`));
  const existing = (await store.kvGet(kvSecret(organizationId)));
  if (existing) return existing;
  const secret = crypto.randomBytes(18).toString('base64url');
  (await store.kvSet(kvSecret(organizationId), secret));
  (await store.kvSet(kvSecretOwner(secret), organizationId));
  return secret;
    });
}

/** What a presented webhook secret unlocks: one organization, or — for the
 *  installation-wide secret earlier releases minted (and the legacy env var),
 *  kept so already-configured forwarders keep delivering — every organization
 *  (`organizationId` undefined). `undefined` means the secret is not accepted. */
export async function ingestScope(store: AgentMailStore, presented: string | undefined, legacyEnvSecret?: string): Promise<{ organizationId?: string } | undefined> {
  if (!presented) return undefined;
  const owner = (await store.kvGet(kvSecretOwner(presented)));
  if (owner && timingSafeEqualStr((await store.kvGet(kvSecret(owner))) ?? '', presented)) return { organizationId: owner };
  const legacy = (await store.kvGet('agent-mail:secret'));
  if ((legacy && timingSafeEqualStr(presented, legacy)) || (legacyEnvSecret && timingSafeEqualStr(presented, legacyEnvSecret))) return {};
  return undefined;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const x = Buffer.from(a); const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** application/x-www-form-urlencoded → flat object (Mailgun test posts etc.). */
export function parseUrlEncoded(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(body)) out[k] = v;
  return out;
}

/** Minimal multipart/form-data → flat object of text fields (what Mailgun
 *  routes and SendGrid Inbound Parse actually POST). Files are ignored. */
export function parseMultipart(body: string, contentType: string): Record<string, string> {
  const boundary = /boundary\s*=\s*"?([^";]+)"?/i.exec(contentType)?.[1];
  const out: Record<string, string> = {};
  if (!boundary) return out;
  for (const part of body.split(`--${boundary}`)) {
    const headerEnd = part.search(/\r?\n\r?\n/);
    if (headerEnd < 0) continue;
    const headers = part.slice(0, headerEnd);
    if (/filename\s*=/.test(headers)) continue; // attachments are not fields
    const name = /name\s*=\s*"?([^";\r\n]+)"?/i.exec(headers)?.[1];
    if (!name) continue;
    out[name] = part.slice(headerEnd).replace(/^\r?\n\r?\n?/, '').replace(/\r?\n(?:--)?\s*$/, '');
  }
  return out;
}

export function cloudflareWorkerScript(ingestUrl: string): string {
  return `export default {
  async email(message, env, ctx) {
    const raw = await new Response(message.raw).text();
    await fetch(${JSON.stringify(ingestUrl)}, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        to: message.to,
        from: message.from,
        subject: message.headers.get("subject") || "",
        text: raw,
      }),
    });
  },
};`;
}

export class AgentMail {
  /**
   * `domain` is resolved from the connected mailbox provider (mailbox.ts) and
   * passed in by the gateway — no env var. Undefined ⇒ the `agent.local`
   * placeholder (usable for local/test ingestion, not real mail).
   *
   * `fixedLocal` covers the domain-free path (§8): a provider that issues ONE
   * inbound address (e.g. `ab12cd@inbound.postmarkapp.com`) rather than a whole
   * domain. Org addresses then ride plus-addressing on that single mailbox —
   * `ab12cd+agent-<hex>@…` — which such services deliver to the same inbox
   * while karmax routes on the tag.
   */
  constructor(
    private store: AgentMailStore,
    private domain?: string,
    private fixedLocal?: string,
    private exactAddress?: string,
  ) {}

  /**
   * The organization's stable agent address; minted (with its reverse-route
   * entry) on first read, with a random unguessable local part. If a real
   * domain gets connected AFTER an org first read a placeholder `@agent.local`
   * address, the address upgrades automatically (the org's random token is
   * preserved, so inbound routing keeps working) — connecting a provider
   * "just works" for organizations that already existed.
   */
  async address(organizationId: string): Promise<string> {
    return this.store.transaction(async () => {
      await this.store.lock?.(`kv:${kvAddress(organizationId)}`);
      const existing = await this.store.kvGet(kvAddress(organizationId));
      const token = existing?.match(/(agent-[0-9a-f]+)/)?.[1] ?? `agent-${crypto.randomBytes(6).toString('hex')}`;
      const local = this.fixedLocal ? `${this.fixedLocal}+${token}` : token;
      const address = this.exactAddress ? cleanAddress(this.exactAddress)
        : existing && !this.domain ? existing : `${local}@${this.domain || 'agent.local'}`;
      // An address is claimed by one organization.
      await this.store.lock?.(`kv:${kvOwner(address)}`);
      const owner = await this.store.kvGet(kvOwner(address)) || await this.ownerOf(address);
      if (owner && owner !== organizationId) throw new Error('mailbox address is already owned by another organization');
      if (existing && existing !== address) await this.store.kvSet(kvOwner(existing), '');
      await this.store.kvSet(kvOwner(address), organizationId);
      await this.store.kvSet(kvAddress(organizationId), address);
      return address;
    });
  }

  configured(): boolean {
    return !!(this.domain || this.exactAddress);
  }

  /** Exact addresses and subaddresses on the same domain only. Legacy local
   * routes are accepted only when the owner's current full address agrees. */
  async ownerOf(to: string): Promise<string | undefined> {
    const address = cleanAddress(to);
    const [local, domain] = address.split('@');
    if (!local || !domain) return undefined;
    const baseAddress = `${local.split('+')[0]}@${domain}`;
    for (const candidate of [...new Set([address, baseAddress])]) {
      const owner = await this.store.kvGet(kvOwner(candidate))
        || await this.store.kvGet(`agent-mail:owner:${candidate.split('@')[0]}`);
      if (owner && await this.store.kvGet(kvAddress(owner)) === candidate) return owner;
    }
    return undefined;
  }

  private async all(organizationId: string): Promise<AgentMessage[]> {
    const raw = await this.store.kvGet(kvMessages(organizationId));
    if (raw && Buffer.byteLength(raw) > 8 * 1_048_576) throw new Error('agent inbox exceeds size limit; archive it before polling');
    // A damaged inbox must not read as empty: the next delivery would replace
    // every stored message with just the new one (AU-28).
    try {
      return JSON.parse(raw ?? '[]');
    } catch {
      throw new Error('The agent inbox is unreadable, so it was left untouched; restore it from a backup');
    }
  }

  /**
   * Ingest an inbound message (the mail webhook), routed to the organization
   * owning the recipient address. Mail for an unknown recipient is dropped —
   * a catch-all domain forwards everything, including strangers' typos — and so
   * is mail whose webhook secret belongs to a different organization (`onlyFor`).
   *
   * `recipient` is the address the mail was delivered to (the SMTP envelope,
   * or the polled inbox), and routes it; `to` is its To header, which is what
   * the agent sees. They differ for forwarded mail: a forward from
   * hello@tavya.io keeps `To: hello@tavya.io` (tavya-error 4e7de1aa6db8ae4c).
   * Without `recipient`, `to` routes. Messages are kept in arrival order, so a
   * replayed or late one takes its place rather than reading as the newest.
   */
  async ingest(msg: { from: string; to: string; recipient?: string; subject?: string; text: string; receivedAt?: number; sourceId?: string }, onlyFor?: string): Promise<{ delivered: boolean; message?: AgentMessage }> {
    return this.store.transaction(async () => {
    const organizationId = (await this.ownerOf(msg.recipient || msg.to));
    if (!organizationId || (onlyFor && organizationId !== onlyFor)) return { delivered: false };
    // The inbox is one kv value: deliveries append to it one at a time.
    (await this.store.lock?.(`kv:${kvMessages(organizationId)}`));
    const id = msg.sourceId
      ? `msg_${crypto.createHash('sha256').update(`${organizationId}\0${msg.sourceId}`).digest('hex')}`
      : `msg_${crypto.randomBytes(8).toString('hex')}`;
    const existing = (await this.all(organizationId));
    // Polling may replay a boundary message; keep its original arrival time.
    if (existing.some((message) => message.id === id)) return { delivered: false };
    msg = { ...msg, from: msg.from.slice(0, 512), to: msg.to.slice(0, 512), subject: msg.subject?.slice(0, 1024), text: msg.text.slice(0, 16_384) };
    const record: AgentMessage = {
      id,
      from: msg.from,
      to: msg.to,
      subject: msg.subject,
      text: msg.text,
      ...(extractCode(msg.subject, msg.text) ? { code: extractCode(msg.subject, msg.text) } : {}),
      ...(extractLink(msg.text) ? { link: extractLink(msg.text) } : {}),
      receivedAt: msg.receivedAt ?? Date.now(),
    };
    // Stable: messages of the same moment keep the order they came in.
    const next = [...existing, record].sort((a, b) => a.receivedAt - b.receivedAt).slice(-MAX_MESSAGES);
    let bytes = Buffer.byteLength(JSON.stringify(next));
    while (bytes > 1_048_576 && next.length > 1) {
      next.shift();
      bytes = Buffer.byteLength(JSON.stringify(next));
    }
    // Older than everything a full inbox keeps: it would be dropped at once.
    if (!next.includes(record)) return { delivered: false };
    (await this.store.kvSet(kvMessages(organizationId), JSON.stringify(next)));
    // Mail plans cap emails per month; the operator's service-limits page reads this.
    (await this.store.countServiceUsage?.(`agentmail.received:${organizationId}`, record.receivedAt));
    return { delivered: true, message: record };
      });
}

  /** Recent messages for one organization, newest first. */
  async recent(organizationId: string, opts: { since?: number; limit?: number; match?: string } = {}): Promise<AgentMessage[]> {
    let msgs = (await this.all(organizationId)).filter((m) => (opts.since ? m.receivedAt > opts.since : true));
    if (opts.match) {
      const needle = opts.match.toLowerCase();
      msgs = msgs.filter((m) => `${m.subject ?? ''} ${m.from} ${m.text}`.toLowerCase().includes(needle));
    }
    return msgs.reverse().slice(0, opts.limit ?? 10);
  }
}
