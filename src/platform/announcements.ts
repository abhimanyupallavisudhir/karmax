import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { EmailSendError, type EmailMessage } from '../autonomy/email.js';

/**
 * Announcements (wiki features/announcements): one message from the
 * installation's operator to every person on it — an email to each (never one
 * email with everyone in To/CC), with an RFC 8058 one-click unsubscribe, and a
 * dismissible banner in the console.
 *
 * Profile → Notifications → Product news is the one opt-out: every send and the
 * banner honour it, and the email's unsubscribe link flips it without sign-in.
 *
 * State lives in kv rows:
 *  - `announcement:<id>`             the record: who sent it, when, the count, the subject, progress;
 *  - `announcement-sent:<id>:<user>` claimed before a person is mailed, so a retry, a resume or a
 *                                    second send of the same id never mails them twice;
 *  - `announcement-latest`           the id the console's banner shows;
 *  - `product-news-optout:<user>`    when the person turned Product news off.
 */

export const PRODUCT_NEWS_PURPOSE = 'product-news-unsubscribe';
/** How long the console shows an announcement's banner after it was sent. */
export const BANNER_DAYS = 30;
const LATEST_KEY = 'announcement-latest';
const RECORD = (id: string) => `announcement:${id}`;
const CLAIM_PREFIX = (id: string) => `announcement-sent:${id}:`;
const OPT_OUT = (userId: string) => `product-news-optout:${userId}`;
/** Messages a second each provider takes by default: Resend's API allows 2 requests a second per team;
 * SMTP relays (Gmail, SES sandbox) are slower still. */
export const EMAIL_RATE_PER_SECOND: Record<string, number> = { resend: 2, smtp: 1 };
/** Attempts per person when the provider asks to slow down or is briefly unreachable. */
const ATTEMPTS = 5;

/** Who receives it. Only `all` exists; filters (e.g. "has no Android device") become other kinds. */
export type AnnouncementAudience = { kind: 'all' };

export interface AnnouncementInput {
  id: string;
  subject: string;
  markdown: string;
  audience: AnnouncementAudience;
  /** Optional link the console's banner opens (https). */
  link?: string;
  /** Where replies go: the From is the installation's no-reply address. */
  replyTo?: string;
}

export interface AnnouncementRecord {
  id: string;
  subject: string;
  markdown: string;
  audience: AnnouncementAudience;
  link?: string;
  replyTo?: string;
  /** The person (or, with taskId, the task's agent acting for them) who sent it. */
  sentBy: { userId: string; name?: string; taskId?: string };
  /** When the send started (ISO). */
  startedAt: string;
  finishedAt?: string;
  status: 'sending' | 'sent' | 'stopped';
  /** People it was for when the send (last) started. */
  recipients: number;
  sent: number;
  failed: number;
  /** Turned Product news off during the send. */
  skipped: number;
  error?: string;
  /** The console origin its links were made for, so a resume makes the same ones. */
  origin: string;
}

export interface AnnouncementUser { id: string; email: string; name?: string; emailVerified?: boolean }

export interface RenderedEmail { subject: string; html: string; text: string; headers: Record<string, string> }

interface KvStore {
  kvGet(k: string): Promise<string | undefined>;
  kvSet(k: string, v: string): Promise<unknown>;
  kvClaim(k: string, v: string): Promise<boolean>;
  kvDelete(k: string): Promise<void>;
  kvEntries(prefix: string): Promise<Array<{ key: string; value: string }>>;
}

export interface AnnouncementDeps {
  store: KvStore;
  listUsers: () => Promise<AnnouncementUser[]>;
  accountClosed?: (userId: string) => Promise<boolean>;
  email?: { configured(): Promise<boolean>; send(msg: EmailMessage): Promise<void>; provider?(): Promise<string | undefined> };
  /** A domain-separated HMAC under the installation's vault-held key (ArtifactUrls.seal). */
  seal: (purpose: string, message: string) => Promise<string>;
  siteName: () => Promise<string>;
  renderMarkdown?: (markdown: string) => string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Overrides the provider's pace (tests). */
  ratePerSecond?: number;
}

/** A request the caller must fix (400), or an id already used for other words (409). */
export class AnnouncementError extends Error {
  constructor(message: string, readonly status = 400) { super(message); this.name = 'AnnouncementError'; }
}

/** The send cannot go on now (the provider's quota, its key refused): stop, keep who was mailed, resume later. */
class StopSending extends Error {}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

// The console's own Markdown renderer (web/markdown.js): it escapes first, so an
// announcement cannot carry markup of its own into the email.
let consoleMarkdown: ((src: string) => string) | undefined;
function renderConsoleMarkdown(markdown: string): string {
  if (!consoleMarkdown) {
    const file = fileURLToPath(new URL('../../web/markdown.js', import.meta.url));
    const context = vm.createContext({});
    vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
    consoleMarkdown = (context as { KarmaxMarkdown: { renderMarkdown: (src: string) => string } }).KarmaxMarkdown.renderMarkdown;
  }
  return consoleMarkdown(markdown);
}

/** Inline styles for the few tags the renderer makes: mail clients drop <style> and classes. */
function styleForEmail(html: string): string {
  return html
    .replace(/<a href=/g, '<a style="color:#1a56db" href=')
    .replace(/<p>/g, '<p style="margin:0 0 12px">')
    .replace(/<(ol|ul)>/g, '<$1 style="margin:0 0 12px;padding-left:22px">')
    .replace(/<li>/g, '<li style="margin:0 0 6px">')
    .replace(/<code class="md-inline">/g, '<code style="font-family:ui-monospace,Menlo,monospace;background:#f2f2f2;padding:1px 4px;border-radius:3px">');
}

export class AnnouncementService {
  private running = new Map<string, Promise<AnnouncementRecord | undefined>>();
  constructor(private deps: AnnouncementDeps) {}

  private now() { return this.deps.now?.() ?? Date.now(); }
  private sleep(ms: number) { return this.deps.sleep ? this.deps.sleep(ms) : new Promise<void>((resolve) => setTimeout(resolve, ms)); }

  /** Validate a request body. An announcement without an id takes its words' digest, so the same words never go twice. */
  parse(body: Record<string, unknown>): AnnouncementInput {
    const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
    if (!subject || subject.length > 200 || /[\r\n]/.test(subject)) throw new AnnouncementError('subject must be one line of 1–200 characters');
    const markdown = typeof body.markdown === 'string' ? body.markdown.replace(/\r\n?/g, '\n').trim() : '';
    if (!markdown || markdown.length > 20_000) throw new AnnouncementError('markdown must be 1–20000 characters');
    const audience = body.audience === 'all' || (body.audience && typeof body.audience === 'object' && (body.audience as { kind?: unknown }).kind === 'all')
      ? { kind: 'all' as const } : undefined;
    if (!audience) throw new AnnouncementError(body.audience === undefined ? 'audience is required: "all"' : 'audience must be "all" (the only audience so far)');
    let link: string | undefined;
    if (body.link !== undefined && body.link !== null && body.link !== '') {
      try {
        const url = new URL(String(body.link));
        if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('scheme');
        link = url.href;
      } catch { throw new AnnouncementError('link must be an http(s) URL'); }
    }
    const replyTo = typeof body.replyTo === 'string' ? body.replyTo.trim() : '';
    if (replyTo && !/^[^@\s,;<>"]+@[^@\s,;<>"]+\.[^@\s,;<>"]+$/.test(replyTo)) throw new AnnouncementError('replyTo must be one email address');
    let id = typeof body.id === 'string' ? body.id.trim() : '';
    if (id && !/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new AnnouncementError('id must be 1–64 letters, digits, - or _');
    if (!id) id = `ann_${crypto.createHash('sha256').update(`${subject}\0${markdown}`).digest('hex').slice(0, 16)}`;
    return { id, subject, markdown, audience, ...(link ? { link } : {}), ...(replyTo ? { replyTo } : {}) };
  }

  // ── Product news (Profile → Notifications) ────────────────────────────────
  async productNews(userId: string): Promise<boolean> { return !(await this.deps.store.kvGet(OPT_OUT(userId))); }

  async setProductNews(userId: string, subscribed: boolean): Promise<boolean> {
    if (subscribed) await this.deps.store.kvDelete(OPT_OUT(userId));
    else await this.deps.store.kvSet(OPT_OUT(userId), new Date(this.now()).toISOString());
    return subscribed;
  }

  /** People an announcement goes to: a confirmed email, an open account, Product news on. */
  async recipients(audience: AnnouncementAudience | 'all'): Promise<AnnouncementUser[]> {
    void audience; // `all` is the only audience; a filter narrows the list here.
    const optedOut = new Set((await this.deps.store.kvEntries('product-news-optout:')).map((entry) => entry.key.slice('product-news-optout:'.length)));
    const seen = new Set<string>();
    const out: AnnouncementUser[] = [];
    for (const user of await this.deps.listUsers()) {
      const email = String(user.email ?? '').trim();
      if (!email || !/^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/.test(email) || user.emailVerified !== true || optedOut.has(user.id)) continue;
      if (seen.has(email.toLowerCase()) || await this.deps.accountClosed?.(user.id)) continue;
      seen.add(email.toLowerCase());
      out.push({ ...user, email });
    }
    return out;
  }

  // ── the unsubscribe token ─────────────────────────────────────────────────
  /** `<user id, base64url>.<HMAC>`: names one person, needs no sign-in, never expires (RFC 8058 wants it to keep working). */
  async unsubscribeToken(userId: string): Promise<string> {
    return `${Buffer.from(userId, 'utf8').toString('base64url')}.${await this.deps.seal(PRODUCT_NEWS_PURPOSE, userId)}`;
  }

  async verifyUnsubscribe(token: string): Promise<string | undefined> {
    const parts = String(token ?? '').split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined;
    const userId = Buffer.from(parts[0], 'base64url').toString('utf8');
    if (!userId || Buffer.from(userId, 'utf8').toString('base64url') !== parts[0]) return undefined;
    const expected = Buffer.from(await this.deps.seal(PRODUCT_NEWS_PURPOSE, userId));
    const given = Buffer.from(parts[1]);
    return expected.length === given.length && crypto.timingSafeEqual(expected, given) ? userId : undefined;
  }

  /** The email's link: turns Product news off for the person it names. */
  async unsubscribe(token: string): Promise<string | undefined> {
    const userId = await this.verifyUnsubscribe(token);
    if (userId) await this.setProductNews(userId, false);
    return userId;
  }

  unsubscribeUrl(origin: string, token: string): string {
    return `${origin.replace(/\/$/, '')}/api/announcements/unsubscribe?t=${encodeURIComponent(token)}`;
  }

  // ── the email ─────────────────────────────────────────────────────────────
  async render(input: AnnouncementInput, recipient: { id: string }, origin: string): Promise<RenderedEmail> {
    const site = await this.deps.siteName();
    const unsubscribe = this.unsubscribeUrl(origin, await this.unsubscribeToken(recipient.id));
    const body = styleForEmail((this.deps.renderMarkdown ?? renderConsoleMarkdown)(input.markdown));
    const why = `You get this because you have a ${site} account. We send these rarely.`;
    const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#1a1a1a">
  <div style="font-size:20px;font-weight:600;margin-bottom:16px">◇ ${esc(site)}</div>
  <h1 style="font-size:18px;margin:0 0 12px">${esc(input.subject)}</h1>
  <div style="font-size:14px;line-height:1.55;color:#333">${body}</div>
  ${input.link ? `<p style="margin:8px 0 24px"><a href="${esc(input.link)}" style="display:inline-block;background:#1a1a1a;color:#fff;text-decoration:none;padding:10px 20px;border-radius:6px;font-size:14px;font-weight:500">Open</a></p>` : ''}
  <p style="font-size:12px;color:#888;line-height:1.5;margin:24px 0 0;border-top:1px solid #eee;padding-top:12px">${esc(why)}
    <a href="${esc(unsubscribe)}" style="color:#666">Unsubscribe</a> from product news, or change it in Profile → Notifications.</p>
</div>`;
    const text = `${input.subject}\n\n${input.markdown}\n${input.link ? `\n${input.link}\n` : ''}\n—\n${why}\nUnsubscribe from product news: ${unsubscribe}\n`;
    return { subject: input.subject, html, text,
      headers: { 'List-Unsubscribe': `<${unsubscribe}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } };
  }

  /** Dry run: the count and the email as `viewer` would get it; nothing is sent or recorded. */
  async preview(input: AnnouncementInput, viewer: { id: string }, origin: string) {
    return { id: input.id, recipients: (await this.recipients(input.audience)).length, email: await this.render(input, viewer, origin) };
  }

  // ── sending ───────────────────────────────────────────────────────────────
  async get(id: string): Promise<AnnouncementRecord | undefined> {
    const raw = await this.deps.store.kvGet(RECORD(id));
    try { return raw ? JSON.parse(raw) as AnnouncementRecord : undefined; } catch { return undefined; }
  }

  async list(): Promise<AnnouncementRecord[]> {
    return (await this.deps.store.kvEntries('announcement:')).flatMap((entry) => {
      try { return [JSON.parse(entry.value) as AnnouncementRecord]; } catch { return []; }
    }).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  /** Resolves once this process's send of `id` (if any) has finished; the record as it then stands. */
  async settled(id: string): Promise<AnnouncementRecord | undefined> {
    await this.running.get(id);
    return this.get(id);
  }

  /**
   * Start (or resume) sending. Idempotent per id: a finished send answers
   * `duplicate`; a stopped one resumes with only the people not yet mailed;
   * the same id for other words is refused (409).
   */
  async send(input: AnnouncementInput, sender: { userId: string; name?: string; taskId?: string }, origin: string):
    Promise<{ announcement: AnnouncementRecord; duplicate?: boolean }> {
    if (!this.deps.email || !(await this.deps.email.configured())) throw new AnnouncementError('connect an email provider first (Installation → Email)');
    const fresh: AnnouncementRecord = { id: input.id, subject: input.subject, markdown: input.markdown, audience: input.audience,
      ...(input.link ? { link: input.link } : {}), ...(input.replyTo ? { replyTo: input.replyTo } : {}), sentBy: { userId: sender.userId, ...(sender.name ? { name: sender.name } : {}), ...(sender.taskId ? { taskId: sender.taskId } : {}) },
      startedAt: new Date(this.now()).toISOString(), status: 'sending', recipients: 0, sent: 0, failed: 0, skipped: 0, origin };
    if (await this.deps.store.kvClaim(RECORD(input.id), JSON.stringify(fresh))) return { announcement: this.start(fresh) };
    const existing = await this.get(input.id);
    if (!existing) throw new AnnouncementError('that announcement id cannot be read', 409);
    if (existing.subject !== input.subject || existing.markdown !== input.markdown)
      throw new AnnouncementError(`announcement ${input.id} was already used for “${existing.subject}”: choose another id`, 409);
    if (existing.status === 'sent') return { announcement: existing, duplicate: true };
    if (this.running.has(input.id)) return { announcement: existing };
    // Stopped (quota, provider), or left sending by a process that went away: go on from where it was.
    return { announcement: this.start({ ...existing, status: 'sending', error: undefined }) };
  }

  /** Registers the run before anything else can await, so two sends of one id in this process make one run. */
  private start(record: AnnouncementRecord): AnnouncementRecord {
    const run = this.run(record).finally(() => this.running.delete(record.id));
    this.running.set(record.id, run);
    return record;
  }

  private async save(record: AnnouncementRecord) {
    const { error, ...rest } = record;
    await this.deps.store.kvSet(RECORD(record.id), JSON.stringify(error ? { ...rest, error } : rest));
  }

  private async run(start: AnnouncementRecord): Promise<AnnouncementRecord | undefined> {
    const record = { ...start };
    const email = this.deps.email!;
    try {
      await this.save(record);
      await this.deps.store.kvSet(LATEST_KEY, record.id);
      const people = await this.recipients(record.audience);
      // People this announcement already reached (or tried to) before a stop or a restart.
      const done = new Map((await this.deps.store.kvEntries(CLAIM_PREFIX(record.id)))
        .map((entry) => [entry.key.slice(CLAIM_PREFIX(record.id).length), entry.value]));
      const count = (state: string) => [...done.values()].filter((value) => value === state).length;
      Object.assign(record, { recipients: new Set([...people.map((p) => p.id), ...done.keys()]).size,
        sent: count('sent'), failed: count('failed'), skipped: count('skipped') });
      await this.save(record);
      const provider = (await email.provider?.()) ?? 'smtp';
      const rate = Math.max(1, this.deps.ratePerSecond ?? EMAIL_RATE_PER_SECOND[provider] ?? 1);
      const input: AnnouncementInput = { id: record.id, subject: record.subject, markdown: record.markdown, audience: record.audience,
        ...(record.link ? { link: record.link } : {}) };
      const replyTo = record.replyTo;
      const todo = people.filter((person) => !done.has(person.id));
      for (let i = 0; i < todo.length; i += rate) {
        const began = this.now();
        const outcomes = await Promise.all(todo.slice(i, i + rate).map((person) => this.sendOne(input, person, record.origin, provider, replyTo)));
        for (const outcome of outcomes) if (outcome !== 'claimed-elsewhere') record[outcome]++;
        await this.save(record);
        const left = 1000 - (this.now() - began);
        if (i + rate < todo.length && left > 0) await this.sleep(left);
      }
      Object.assign(record, { status: 'sent', finishedAt: new Date(this.now()).toISOString() });
      delete record.error;
    } catch (error) {
      if (!(error instanceof StopSending)) console.error(`[announcements] ${record.id} stopped:`, error);
      Object.assign(record, { status: 'stopped', finishedAt: new Date(this.now()).toISOString(),
        error: error instanceof Error ? error.message : String(error) });
    }
    // The claims are the truth: another process (a deploy's overlap) may have mailed some of them.
    const states = (await this.deps.store.kvEntries(CLAIM_PREFIX(record.id)).catch(() => [])).map((entry) => entry.value);
    if (states.length) Object.assign(record, { sent: states.filter((v) => v === 'sent').length,
      failed: states.filter((v) => v === 'failed').length, skipped: states.filter((v) => v === 'skipped').length });
    await this.save(record);
    return record;
  }

  /** One person, once: claimed before the provider is called; released only when the provider certainly did not take it. */
  private async sendOne(input: AnnouncementInput, person: AnnouncementUser, origin: string, provider: string, replyTo?: string):
    Promise<'sent' | 'failed' | 'skipped' | 'claimed-elsewhere'> {
    const key = `${CLAIM_PREFIX(input.id)}${person.id}`;
    const store = this.deps.store;
    if (!(await store.kvClaim(key, 'sending'))) return 'claimed-elsewhere';
    // Turned Product news off since the list was read.
    if (!(await this.productNews(person.id))) { await store.kvSet(key, 'skipped'); return 'skipped'; }
    const rendered = await this.render(input, person, origin);
    let lastError: unknown;
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      try {
        await this.deps.email!.send({ to: person.email, subject: rendered.subject, text: rendered.text, html: rendered.html,
          headers: rendered.headers, ...(replyTo ? { replyTo } : {}) });
        await store.kvSet(key, 'sent');
        return 'sent';
      } catch (error) {
        lastError = error;
        const verdict = classify(error, provider);
        if (verdict === 'retry') { await this.sleep(retryDelay(error, attempt)); continue; }
        if (verdict === 'stop') { await store.kvDelete(key); throw new StopSending(error instanceof Error ? error.message : String(error)); }
        await store.kvSet(key, 'failed');
        console.warn(`[announcements] ${input.id}: not delivered to ${person.id}: ${error instanceof Error ? error.message : error}`);
        return 'failed';
      }
    }
    await store.kvDelete(key);
    throw new StopSending(`the email provider kept refusing: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
  }

  /** The banner a signed-in person sees: the latest announcement, for {@link BANNER_DAYS} days, unless they opted out. */
  async current(userId: string, now = this.now()) {
    const id = await this.deps.store.kvGet(LATEST_KEY);
    const record = id ? await this.get(id) : undefined;
    if (!record || now - Date.parse(record.startedAt) > BANNER_DAYS * 86_400_000) return undefined;
    if (!(await this.productNews(userId))) return undefined;
    return { id: record.id, subject: record.subject, markdown: record.markdown, ...(record.link ? { link: record.link } : {}), sentAt: record.startedAt };
  }
}

/** retry: wait and send again; stop: the whole send pauses (quota, key, not configured); fail: this address only. */
function classify(error: unknown, provider: string): 'retry' | 'stop' | 'fail' {
  if (!(error instanceof EmailSendError)) return 'stop';
  const status = error.status;
  if (status === undefined) return 'retry';
  if (provider === 'smtp') {
    if (status === 530 || status === 535 || status === 534) return 'stop';
    return status >= 400 && status < 500 ? 'retry' : 'fail';
  }
  if (status === 429) return /quota/i.test(`${error.code ?? ''} ${error.message}`) ? 'stop' : 'retry';
  if (status >= 500) return 'retry';
  if (status === 401 || status === 403) return 'stop';
  return 'fail';
}

function retryDelay(error: unknown, attempt: number): number {
  const asked = error instanceof EmailSendError ? error.retryAfterMs : undefined;
  return asked && asked > 0 ? Math.min(asked, 60_000) : Math.min(1000 * 2 ** attempt, 30_000);
}
