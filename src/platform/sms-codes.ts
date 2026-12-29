import crypto from 'node:crypto';
import type { Store } from '../store/db.js';
import { SMS_CLIENT_ID, type AppGrant, type AppGrants } from '../auth/app-grants.js';
import { askOpen } from '../domain/task-asks.js';
import { agentSelector, MAIN_AGENT } from '../domain/participants.js';
import { CODE_FIELD_MINUTES, MAX_ASK_MINUTES } from '../domain/message-forms.js';
import { codeAnswerText, codeAskOf, codeInText, pickCodeAsk, SMS_TEXT_MAX, type CodeAskCandidate } from '../domain/sms-codes.js';
import type { TaskRecord } from '../domain/types.js';
import type { TodoItemView } from '../domain/todos.js';

/**
 * One-time codes a person's phone forwards (wiki features/sms-codes, task #1855).
 *
 * A phone — an iPhone Shortcuts automation, or the Android app with its switch
 * on — holds one `tvs_` token of an `sms` grant whose only power is to submit
 * a text (`receive`). A text is kept only when it carries a one-time code
 * (src/domain/sms-codes.ts) and its person has an open code ask: a form with a
 * `code` field, asked of them in the last hour (MAX_ASK_MINUTES). Then:
 *
 * - one ask it is for (the only one open, or the one naming the sender): the
 *   code is posted as their own answer to it, which closes the ask and wakes
 *   the agent, as a form they filled in would;
 * - several and none told apart: the code waits on those asks (an offer, for
 *   CODE_FIELD_MINUTES) for the person to pick one with a tap. Never a guess.
 *
 * Everything else — a chat, a delivery note, a code with no ask open — is
 * dropped as it arrives: neither the text nor its sender is stored. Each
 * forwarded code is logged (audit `sms.code-forwarded`: who, which phone,
 * which ask, when; not the text, not the code). The phone still shows every
 * text as before: forwarding copies, it never takes one away.
 */

export type SmsPlatform = 'iphone' | 'android';
export const SMS_PLATFORMS: readonly SmsPlatform[] = ['iphone', 'android'];
/** Most phones a person forwards from: a phone or two, an old one being replaced. */
export const SMS_DEVICES_MAX = 5;
/** Texts one phone may submit per minute: a burst of codes is a handful; more is a loop or abuse. */
export const SMS_PER_MINUTE = 20;
/** How long a code offered on several asks waits for the person's tap. */
export const SMS_OFFER_MS = CODE_FIELD_MINUTES * 60_000;
/** How long a setup test waits for its text. */
export const SMS_TEST_MS = 15 * 60_000;

export interface SmsDeviceView {
  id: string;
  platform: SmsPlatform;
  name: string;
  createdAt: number;
  /** When it last submitted a text (any text, kept or not): the phone is forwarding. */
  lastTextAt?: number;
  /** The setup test: the code to text, until when, and when it arrived. */
  test?: { code: string; expiresAt: number; passedAt?: number };
  /** The last code it forwarded: when, and to which ask's task. */
  lastCode?: { at: number; taskId: string; outcome: 'answered' | 'offered' };
}

export interface SmsOffer {
  id: string;
  code: string;
  at: number;
  expiresAt: number;
  device: string;
  /** The asks it may answer: the person taps one. */
  asks: Array<{ taskId: string; item: string; title: string; taskTitle?: string; taskNum?: number }>;
}

/** What became of a text, for the phone's own log and the tests: the phone itself is told nothing but "received". */
export type SmsOutcome =
  | { outcome: 'dropped'; why: 'no-code' | 'no-ask' | 'too-long' }
  | { outcome: 'answered'; taskId: string; item: string }
  | { outcome: 'offered'; offer: string; asks: number }
  | { outcome: 'tested' };

/** What it needs of the API: the person's own asks and their answer, as they would give it. */
export interface SmsCodesApi {
  autoApproverToken(userId: string, task: TaskRecord, organizationId: string): Promise<string | undefined>;
  listTodos(token: string, taskId: string): Promise<{ items: TodoItemView[] }>;
  postTaskMessage(token: string, taskId: string, input: { text: string; to?: string[] }): Promise<unknown>;
}

export interface SmsCodesDeps {
  store: Store;
  grants: AppGrants;
  api?: SmsCodesApi;
  /** Revoke a short-lived token minted for the person (TokenAuthority.revoke). */
  revokeToken(token: string): Promise<void>;
  siteName?(): Promise<string>;
  /** The person's open pages re-read what they show (a change notice to them). */
  changed?(userId: string): void;
  now?(): number;
}

const deviceKey = (grantId: string) => `sms-device:${grantId}`;
const testKey = (grantId: string) => `sms-test:${grantId}`;
const lastCodeKey = (grantId: string) => `sms-last-code:${grantId}`;
const offerKey = (userId: string, id: string) => `sms-offer:${userId}:${id}`;
const logKey = (userId: string) => `sms-log:${userId}`;
/** Forwarded codes a person's own list keeps (the audit log keeps them all). */
const SMS_LOG_KEPT = 20;

export interface SmsLogEntry { at: number; device: string; taskId: string; item: string; how: 'matched' | 'tapped' | 'filled'; offer?: string }

const PLATFORM_NAMES: Record<SmsPlatform, string> = { iphone: 'iPhone', android: 'Android phone' };

/** When a code ask last asked: its Resend code (#1853's `resentAt`) asks again and restarts its time limit. */
function askedAt(ask: { createdAt: number }): number {
  return Math.max(ask.createdAt, 'resentAt' in ask && typeof ask.resentAt === 'number' ? ask.resentAt : 0);
}

export class SmsCodes {
  private readonly bursts = new Map<string, { minute: number; count: number }>();
  constructor(private readonly deps: SmsCodesDeps) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  // ── the person's phones ────────────────────────────────────────────────────

  /** A new phone for `userId`: its grant and its one token, shown once (the Shortcut or the app keeps it). */
  async addDevice(userId: string, input: { platform: unknown; name?: unknown }): Promise<{ device: SmsDeviceView; token: string }> {
    const platform = SMS_PLATFORMS.find((known) => known === input.platform);
    if (!platform) throw new SmsCodesError(400, 'platform must be iphone or android');
    const existing = await this.deviceGrants(userId);
    if (existing.length >= SMS_DEVICES_MAX) throw new SmsCodesError(409, `At most ${SMS_DEVICES_MAX} phones forward texts: remove one first`);
    const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 60) : PLATFORM_NAMES[platform];
    const grant = await this.deps.grants.create({ userId, kind: 'sms', clientId: SMS_CLIENT_ID, name, createdBy: { kind: 'user' } });
    await this.deps.store.kvSet(deviceKey(grant.id), JSON.stringify({ platform }));
    const token = await this.deps.grants.smsToken(grant);
    await this.deps.store.appendAudit({ principalId: `user:${userId}`, action: 'sms.device-added', detail: { device: grant.id, platform } });
    return { device: await this.view(grant), token };
  }

  async devices(userId: string): Promise<SmsDeviceView[]> {
    return Promise.all((await this.deviceGrants(userId)).map((grant) => this.view(grant)));
  }

  /** Stop a phone forwarding: its token stops working at once (Apps and tokens' Revoke does the same). */
  async removeDevice(userId: string, id: string): Promise<boolean> {
    const grant = await this.deps.grants.get(id);
    if (grant?.kind !== 'sms' || grant.userId !== userId) return false;
    await this.deps.grants.revoke(id, userId);
    for (const key of [deviceKey(id), testKey(id), lastCodeKey(id)]) await this.deps.store.kvDelete(key);
    await this.deps.store.appendAudit({ principalId: `user:${userId}`, action: 'sms.device-removed', detail: { device: id } });
    return true;
  }

  /** Start the setup test: a code for the person to text to this phone; its arrival proves the whole way works. */
  async startTest(userId: string, id: string): Promise<SmsDeviceView['test']> {
    const grant = await this.deps.grants.get(id);
    if (grant?.kind !== 'sms' || grant.userId !== userId) throw new SmsCodesError(404, 'no such phone of yours');
    const test = { code: String(crypto.randomInt(100_000, 1_000_000)), expiresAt: this.now() + SMS_TEST_MS };
    await this.deps.store.kvSet(testKey(id), JSON.stringify(test));
    return test;
  }

  private async deviceGrants(userId: string): Promise<AppGrant[]> {
    return (await this.deps.grants.list(userId)).filter((grant) => grant.kind === 'sms');
  }

  private async view(grant: AppGrant): Promise<SmsDeviceView> {
    const meta = readJson<{ platform?: SmsPlatform }>(await this.deps.store.kvGet(deviceKey(grant.id))) ?? {};
    const test = readJson<SmsDeviceView['test']>(await this.deps.store.kvGet(testKey(grant.id)));
    const lastCode = readJson<SmsDeviceView['lastCode']>(await this.deps.store.kvGet(lastCodeKey(grant.id)));
    return { id: grant.id, platform: meta.platform ?? 'iphone', name: grant.name, createdAt: grant.createdAt,
      ...(grant.lastUsedAt ? { lastTextAt: grant.lastUsedAt } : {}),
      ...(test && (test.passedAt || test.expiresAt > this.now()) ? { test } : {}),
      ...(lastCode ? { lastCode } : {}) };
  }

  // ── a text arrives ─────────────────────────────────────────────────────────

  /** A phone's token → its grant, or undefined (unknown, revoked, or not a phone's). */
  async device(token: string): Promise<AppGrant | undefined> {
    return this.deps.grants.authenticateSms(token);
  }

  /** Whether a phone may submit another text this minute. */
  allow(grant: AppGrant): boolean {
    const minute = Math.floor(this.now() / 60_000);
    const burst = this.bursts.get(grant.id);
    if (!burst || burst.minute !== minute) { this.bursts.set(grant.id, { minute, count: 1 }); return true; }
    if (this.bursts.size > 10_000) this.bursts.clear();
    return ++burst.count <= SMS_PER_MINUTE;
  }

  /** A text from a person's phone: kept only as a code for one of their open code asks (see the class). */
  async receive(grant: AppGrant, sms: { text: string; from?: string }): Promise<SmsOutcome> {
    const text = String(sms.text ?? '');
    if (text.length > SMS_TEXT_MAX * 4) return { outcome: 'dropped', why: 'too-long' };
    const found = codeInText(text);
    if (!found) return { outcome: 'dropped', why: 'no-code' };
    const userId = grant.userId;
    // The setup test: its own code, texted by the person, proves the way from their phone works.
    const test = readJson<NonNullable<SmsDeviceView['test']>>(await this.deps.store.kvGet(testKey(grant.id)));
    if (test && !test.passedAt && test.expiresAt > this.now() && test.code === found.code) {
      await this.deps.store.kvSet(testKey(grant.id), JSON.stringify({ ...test, passedAt: this.now() }));
      this.deps.changed?.(userId);
      return { outcome: 'tested' };
    }
    const asks = await this.openCodeAsks(userId);
    const picked = pickCodeAsk({ text, ...(sms.from ? { from: String(sms.from) } : {}) }, asks);
    if (!picked) return { outcome: 'dropped', why: 'no-ask' };
    if ('ask' in picked) {
      const answered = await this.answer(userId, picked.ask, found.code, { device: grant.id, how: 'matched' });
      if (answered) return { outcome: 'answered', taskId: picked.ask.taskId, item: picked.ask.item };
      // Its answer was refused (the ask closed meanwhile, their access changed): the person still sees it, to pick.
    }
    const choose = 'ask' in picked ? [picked.ask] : picked.choose;
    const offer: SmsOffer = { id: `smo_${crypto.randomBytes(9).toString('hex')}`, code: found.code, at: this.now(),
      expiresAt: this.now() + SMS_OFFER_MS, device: grant.id,
      asks: choose.map((ask) => ({ taskId: ask.taskId, item: ask.item, title: ask.title,
        ...(ask.taskTitle ? { taskTitle: ask.taskTitle } : {}), ...(ask.taskNum !== undefined ? { taskNum: ask.taskNum } : {}) })) };
    await this.deps.store.kvSet(offerKey(userId, offer.id), JSON.stringify(offer));
    await this.deps.store.kvSet(lastCodeKey(grant.id), JSON.stringify({ at: offer.at, taskId: choose[0]!.taskId, outcome: 'offered' }));
    this.deps.changed?.(userId);
    return { outcome: 'offered', offer: offer.id, asks: offer.asks.length };
  }

  /**
   * The person's open code asks: the tasks that ask them something now (their
   * actionable inbox rows), each one's open forms with a texted-code field,
   * asked in the last hour, that they may answer (their Status card's
   * `mayDecide`, read as them).
   */
  async openCodeAsks(userId: string): Promise<CodeAskCandidate[]> {
    const api = this.deps.api;
    if (!api) return [];
    const since = this.now() - MAX_ASK_MINUTES * 60_000;
    const out: CodeAskCandidate[] = [];
    for (const taskId of await this.deps.store.personAskTaskIds(userId)) {
      const derived = await this.deps.store.derivedAsks(taskId).catch(() => undefined);
      const asks = (derived?.asks ?? []).filter((ask) => askOpen(ask) && !!ask.form && askedAt(ask) >= since && !!codeAskOf(ask.form));
      if (!asks.length) continue;
      const task = await this.deps.store.getTask(taskId);
      const organizationId = task && (await this.deps.store.getProject(task.projectId))?.organizationId;
      if (!task || !organizationId) continue;
      const token = await api.autoApproverToken(userId, task, organizationId);
      if (!token) continue;
      try {
        const items = new Map((await api.listTodos(token, taskId).catch(() => ({ items: [] as TodoItemView[] }))).items.map((item) => [item.id, item]));
        for (const ask of asks) {
          const item = items.get(ask.id);
          if (!item || item.mayDecide === false || !askOpen(item)) continue;
          out.push({ taskId, item: ask.id, asker: ask.asker ?? MAIN_AGENT, createdAt: askedAt(ask), title: ask.title,
            ...(ask.body ? { body: ask.body } : {}), form: ask.form!, taskTitle: task.title, ...(task.num != null ? { taskNum: task.num } : {}) });
        }
      } finally { await this.deps.revokeToken(token).catch(() => undefined); }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Post the code as the person's own answer to the ask, and log it. False when it could not be (closed, refused). */
  private async answer(userId: string, ask: CodeAskCandidate, code: string, via: { device: string; how: 'matched' | 'tapped'; offer?: string }): Promise<boolean> {
    const api = this.deps.api;
    const task = await this.deps.store.getTask(ask.taskId);
    const organizationId = task && (await this.deps.store.getProject(task.projectId))?.organizationId;
    if (!api || !task || !organizationId) return false;
    const token = await api.autoApproverToken(userId, task, organizationId);
    if (!token) return false;
    try {
      await api.postTaskMessage(token, ask.taskId, { text: codeAnswerText(ask, code, await this.deps.siteName?.() ?? 'tavya'),
        to: [agentSelector(ask.asker)] });
    } catch {
      return false;
    } finally { await this.deps.revokeToken(token).catch(() => undefined); }
    const at = this.now();
    await this.record(userId, { at, device: via.device, taskId: ask.taskId, item: ask.item, how: via.how, ...(via.offer ? { offer: via.offer } : {}) });
    if (via.device) await this.deps.store.kvSet(lastCodeKey(via.device), JSON.stringify({ at, taskId: ask.taskId, outcome: 'answered' }));
    this.deps.changed?.(userId);
    return true;
  }

  // ── codes waiting for the person's tap ─────────────────────────────────────

  /** The person's live offers, each with only the asks still open (an offer with none left goes). */
  async offers(userId: string): Promise<SmsOffer[]> {
    const out: SmsOffer[] = [];
    const entries = await this.deps.store.kvEntries(`sms-offer:${userId}:`);
    if (!entries.length) return out;
    const open = new Set((await this.openCodeAsks(userId)).map((ask) => `${ask.taskId} ${ask.item}`));
    for (const { key, value } of entries) {
      const offer = readJson<SmsOffer>(value);
      const asks = offer?.asks.filter((ask) => open.has(`${ask.taskId} ${ask.item}`)) ?? [];
      if (!offer || offer.expiresAt <= this.now() || !asks.length) { await this.deps.store.kvDelete(key); continue; }
      out.push({ ...offer, asks });
    }
    return out.sort((a, b) => b.at - a.at);
  }

  /** The person tapped an offered code on one of its asks: it answers that one, and the offer is gone from the others. */
  async useOffer(userId: string, offerId: string, choice: { taskId?: unknown; item?: unknown }): Promise<{ answered: boolean }> {
    const offer = readJson<SmsOffer>(await this.deps.store.kvGet(offerKey(userId, offerId)));
    if (!offer || offer.expiresAt <= this.now()) throw new SmsCodesError(404, 'This code is no longer waiting: it was used or it lapsed');
    const ask = (await this.openCodeAsks(userId)).find((candidate) => candidate.taskId === choice.taskId && candidate.item === choice.item
      && offer.asks.some((offered) => offered.taskId === candidate.taskId && offered.item === candidate.item));
    if (!ask) throw new SmsCodesError(409, 'That question no longer waits for this code');
    const form = codeAskOf(ask.form);
    // A form that needs more than the code is filled in on the task: the console puts the code in its field.
    if (!form?.alone) throw new SmsCodesError(409, 'This question needs more than the code: fill it in on the task');
    const answered = await this.answer(userId, ask, offer.code, { device: offer.device, how: 'tapped', offer: offer.id });
    if (!answered) throw new SmsCodesError(409, 'The answer was not accepted: open the task to answer');
    await this.deps.store.kvDelete(offerKey(userId, offerId));
    return { answered };
  }

  /** The person put an offered code in a form themselves (one that needs more than the code): logged, and the offer goes. */
  async offerFilled(userId: string, offerId: string, choice: { taskId?: unknown; item?: unknown }): Promise<void> {
    const offer = readJson<SmsOffer>(await this.deps.store.kvGet(offerKey(userId, offerId)));
    const asked = offer?.asks.find((ask) => ask.taskId === choice.taskId && ask.item === choice.item);
    if (!offer || !asked) throw new SmsCodesError(404, 'This code is no longer waiting');
    await this.deps.store.kvDelete(offerKey(userId, offerId));
    await this.record(userId, { at: this.now(), device: offer.device, taskId: asked.taskId, item: asked.item, how: 'filled', offer: offer.id });
    this.deps.changed?.(userId);
  }

  /** The person's forwarded codes, newest first: when, which phone, which ask, how (never the text or the code). */
  async log(userId: string): Promise<SmsLogEntry[]> {
    return readJson<SmsLogEntry[]>(await this.deps.store.kvGet(logKey(userId))) ?? [];
  }

  /** Every forwarded code: the audit log (who, which ask, when), and the person's own short list of the last ones. */
  private async record(userId: string, entry: SmsLogEntry): Promise<void> {
    await this.deps.store.appendAudit({ ts: entry.at, principalId: `user:${userId}`, action: 'sms.code-forwarded', scopeKey: `task:${entry.taskId}`,
      detail: { ...entry } });
    for (let attempt = 0; attempt < 5; attempt++) {
      const raw = (await this.deps.store.kvGet(logKey(userId))) ?? undefined;
      const next = JSON.stringify([entry, ...(readJson<SmsLogEntry[]>(raw) ?? [])].slice(0, SMS_LOG_KEPT));
      if (await this.deps.store.kvCompareAndSet(logKey(userId), raw, next)) return;
    }
  }
}

export class SmsCodesError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

function readJson<T>(raw: string | undefined | null): T | undefined {
  if (!raw) return undefined;
  try { return JSON.parse(raw) as T; } catch { return undefined; }
}
