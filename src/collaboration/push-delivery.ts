import crypto from 'node:crypto';
import type { CredentialBroker } from '../autonomy/broker.js';
import { INSTALLATION_SCOPE } from '../autonomy/vault-keys.js';
import { urgencyRank, type InboxItem, type NativePushDevice, type PushSend, type PushSendKind, type PushSubscriptionRecord } from '../domain/types.js';
import type { NativePush } from './native-push.js';
import type { DesktopPushSockets } from './desktop-push.js';
import type { Store } from '../store/db.js';
import { DeliveryHeld, inboxItemPath, type DeliveryAdapter, type DeliveryEnvelope } from './delivery.js';
import { alertText, pushTag } from '../domain/alert-text.js';
import { notificationAnswers, type AskAnswer, type PushAnswer } from '../domain/ask-answers.js';
import { RING_DAY_MS, ringDecision } from '../domain/ring-policy.js';
import { withAccount } from '../domain/account-links.js';
import { newId } from '../util/id.js';
import { generateVapidKeys, sendPush, vapidKeyPair, type PushUrgency, type VapidKeyPair } from './web-push.js';

/** The installation's VAPID private key (wiki features/push-and-voice). */
export const VAPID_KEY_HANDLE = 'web-push:vapid-key';

/**
 * The installation's VAPID key pair, made once and kept in the vault under the
 * installation's scope. Every browser subscription is bound to its public key,
 * so it must never change: a concurrent first use keeps whichever was written
 * first (`ensureHandle`). Losing it (a vault restored without it) silently
 * orphans every subscription until each device turns push on again.
 */
export function vaultVapidKeys(broker: CredentialBroker): () => Promise<VapidKeyPair> {
  let loading: Promise<VapidKeyPair> | undefined;
  return () => loading ??= (async () => {
    if (!await broker.hasHandle(VAPID_KEY_HANDLE))
      await broker.ensureHandle(VAPID_KEY_HANDLE, generateVapidKeys().privateKey, INSTALLATION_SCOPE);
    return vapidKeyPair(await broker.resolve(VAPID_KEY_HANDLE, { caps: [`use-credential:${VAPID_KEY_HANDLE}`] }));
  })().catch((error) => { loading = undefined; throw error; });
}

/**
 * What a device shows (wiki features/push-and-voice § What it says, #1546):
 * the title says what to do, the body which task; one notification per task or
 * notice (`tag`), a new ask replacing the last; `renotify` alerts again when it
 * replaces one (critical, or louder than what it replaces), else it updates
 * silently. `id` is the push log row of this device's copy: a tap or a swipe
 * is recorded against it. A close (`close: tag`) takes a notification away
 * whose ask is answered.
 */
export interface PushMessage { title: string; body: string; url: string; tag: string; urgency: InboxItem['urgency']; renotify?: boolean; id?: string;
  /** The ask (its inbox row's id): the service worker's receipts name it (src/domain/alert-receipts.ts). */
  ask?: string;
  /** The question's first picture (a signed URL on the user-content origin): Web Push's and Android's big picture. */
  image?: string;
  /** Its one-tap answers, best first (src/domain/ask-answers.ts notificationAnswers): each device shows what fits as
   *  buttons, and a tap answers through POST /api/inbox/:ask/answer {answer: id}. `whole`: a quick question's options,
   *  shown all or none; `unlock`: an answer grants something, so only where the device makes its person unlock first. */
  answers?: PushAnswer[]; whole?: true; unlock?: true;
  /** The Status item its answers answer (one inbox row may stand for several asks of a task): sent back with the answer. */
  item?: string }
export interface PushClose { close: string; id?: string }

/**
 * The page a notification opens names the push it came from (`?push=<push log id>`), so the page it
 * lands on records the tap, whichever shell opened it: the service worker, the phone app, the desktop
 * app (web/app.js takePushOpen). A report from the service worker alone was the only record of a tap,
 * and a tap whose report never arrived left no trace (tavya-error b362bb0c3ec80770).
 */
export const PUSH_OPEN_PARAM = 'push';
export function withPushOpen(url: string, sendId: string): string {
  const hashAt = url.indexOf('#');
  const [before, hash] = hashAt < 0 ? [url, ''] : [url.slice(0, hashAt), url.slice(hashAt)];
  const [path, query = ''] = before.split('?', 2);
  const params = new URLSearchParams(query);
  params.set(PUSH_OPEN_PARAM, sendId);
  return `${path}?${params}${hash}`;
}

/** Where a ring opens: the task's Status tab, on the ask (`?item=` a request id) when it is one. */
export function pushUrl(envelope: DeliveryEnvelope, base: string): string {
  // An ask opens on the task's Status tab, at its item; news (a finished task) opens the task.
  if (!envelope.task || !envelope.inbox.actionable || base === '/inbox' || (envelope.inbox.subject as { kind?: string } | undefined)?.kind) return base;
  const requestId = envelope.alert?.item;
  const [path, query = ''] = base.split('?', 2);
  const params = new URLSearchParams(query);
  if (requestId) params.set('item', requestId);
  return `${path}/status${params.size ? `?${params}` : ''}`;
}

export function pushMessage(envelope: DeliveryEnvelope, context: {
  organization?: { name: string; slug?: string }; project?: { name: string }; siteName: string; renotify?: boolean;
  /** The ask's one-tap answers for its person, the Status item they answer and its title (KarmaxApi.inboxAnswers). */
  answers?: ReadonlyArray<Omit<AskAnswer, 'route'>>; item?: string; itemTitle?: string;
}): PushMessage {
  const { inbox, task } = envelope;
  const text = envelope.alert ?? alertText({ kind: inbox.kind, subject: inbox.subject as Record<string, unknown> | undefined,
    ...(task ? { task: { ...(task.num != null ? { num: task.num } : {}), title: task.title, ...(task.status ? { status: task.status } : {}) } } : {}),
    ...(context.organization ? { organizationName: context.organization.name } : {}), siteName: context.siteName });
  const offered = pushAnswers(context.answers, context.item, context.itemTitle);
  // A grant's buttons stand under what it grants (the ask's own title), the task under it with its number.
  const said = offered.said ? { title: offered.said, body: task?.num != null ? `#${task.num} · ${text.body}` : text.body } : text;
  const { said: _said, ...answers } = offered;
  return {
    title: said.title,
    body: said.body,
    url: pushUrl(envelope, inboxItemPath(inbox, task, context.organization, context.project)),
    // One per task: the console's own popup for it has the same tag, so one replaces the other.
    tag: pushTag(inbox.taskId),
    urgency: inbox.urgency,
    ask: inbox.id,
    ...(envelope.image ? { image: envelope.image.url } : {}),
    ...(context.renotify ? { renotify: true } : {}),
    ...answers,
  };
}

/** What a notification carries of an ask's answers (none: it only opens the task); `said`: the title it then shows. */
export function pushAnswers(answers: ReadonlyArray<Omit<AskAnswer, 'route'>> | undefined, item?: string, itemTitle?: string):
  Pick<PushMessage, 'answers' | 'whole' | 'unlock' | 'item'> & { said?: string } {
  const offered = answers?.length ? notificationAnswers(answers, itemTitle) : undefined;
  return offered?.answers.length ? { answers: offered.answers, ...(offered.whole ? { whole: true } : {}), ...(offered.unlock ? { unlock: true } : {}),
    ...(item ? { item } : {}), ...(offered.title ? { said: offered.title } : {}) } : {};
}

/**
 * What the page's own alert offers of an ask (#1883, GET /api/inbox/:id/answers): exactly what its notification
 * carries (pushAnswers), with the ask's own title when a grant stands under it.
 */
export function pageAlertAnswers(answers: ReadonlyArray<Omit<AskAnswer, 'route'>> | undefined, item: string, itemTitle?: string):
  { item?: string; title?: string; answers: NonNullable<PushMessage['answers']>; whole?: true; unlock?: true } {
  const { said, answers: offered = [], ...rest } = pushAnswers(answers, item, itemTitle);
  return { ...rest, answers: offered, ...(said ? { title: said } : {}) };
}

/**
 * What a linked account's device shows for this ask (#1596): only what to do and
 * whose ask it is, and the task's link marked with that account (`?as=`), which a
 * page signed in to another account answers with "open it in that account's window".
 */
export function linkedPushMessage(message: PushMessage, owner: { id: string; name?: string }): PushMessage {
  // Its answers are the other account's to give, in that account's window: none here.
  const { image: _image, answers: _answers, whole: _whole, unlock: _unlock, item: _item, ...words } = message;
  return { ...words, body: `For ${owner.name || 'your other account'}`, url: withAccount(message.url, owner.id) };
}


const PUSH_URGENCY: Record<InboxItem['urgency'], PushUrgency> = { low: 'low', normal: 'normal', high: 'high', critical: 'high' };
/** An ask a day old is still in the inbox; a device that was off that long need not ring for it. */
const PUSH_TTL_SECONDS = 24 * 3600;

/**
 * The inbox's `push` channel: one message to each of the person's devices —
 * encrypted Web Push to a browser, FCM to a phone app (`native-push.ts`), the
 * live connection of a running desktop app (`desktop-push.ts`; none: skipped).
 * A device its push service no longer knows (404/410, FCM UNREGISTERED) is
 * forgotten. The delivery is retried only when no device took it and one
 * might later (429, 5xx, a network error) — retrying after a partial success
 * would ring the devices that already showed it. Phones are skipped while the
 * installation has no Firebase account; they stay listed for when it does.
 */
export class PushDeliveryAdapter implements DeliveryAdapter {
  /** An ask's one-tap answers for its person (KarmaxApi.inboxAnswers), read when it rings (set by main: the API is made later). */
  answersOf?: (inbox: InboxItem) => Promise<{ item: string; title?: string; answers: ReadonlyArray<Omit<AskAnswer, 'route'>> } | undefined>;
  constructor(private options: {
    store: Store;
    keys: () => Promise<VapidKeyPair>;
    siteName: () => Promise<string>;
    /** The console's origin; an https one names this installation to push services (VAPID `sub`). */
    publicUrl?: string;
    /** The phone apps' sender; without one, phones are skipped. */
    native?: NativePush;
    /** The desktop apps' live connections; without them, desktops are skipped. */
    desktop?: DesktopPushSockets;
    fetcher?: typeof fetch;
    log?: (line: string) => void;
    /** Whether the sign-in that registered a phone holding several accounts is still signed in (TokenAuthority.identitySessionLive). */
    signInLive?: (signIn: string, userId: string) => Promise<boolean>;
    /** Until when a person counts as at a tavya page (PresenceBoard.activeUntil): their devices wait. */
    presence?: (userId: string) => number | undefined;
    /** When a person last used a tavya page (PresenceBoard.lastActive): up, so a floor-raised critical rings at night. */
    lastActive?: (userId: string) => number | undefined;
    now?: () => number;
  }) {}

  /** RFC 8292 §2.1: a contact for the push service's operator. */
  private subject(): string {
    try {
      const url = new URL(this.options.publicUrl ?? '');
      if (url.protocol === 'https:') return url.origin;
      return `mailto:webpush@${url.hostname || 'localhost'}`;
    } catch { return 'mailto:webpush@localhost'; }
  }

  /** A device whose sends fail for good: removed, with its reason in the log and the audit log. */
  private async expire(device: { id: string; kind: string; label?: string }, reason: string): Promise<void> {
    const removed = await this.options.store.expirePushSubscription(device.id, reason);
    if (removed) this.options.log?.(`removed ${device.kind} device ${device.id}${device.label ? ` (${device.label})` : ''}: ${reason}`);
  }

  async deliver(envelope: DeliveryEnvelope): Promise<void> {
    const { store } = this.options;
    const { inbox } = envelope;
    const devices = await this.devices(inbox.userId);
    // The person's linked accounts (#1596): their devices ring for a high or critical ask too, unless that
    // account has an unread ask of its own about the task (it rings for that one: one alert per ask).
    const linked: Array<{ userId: string; devices: PushSubscriptionRecord[] }> = [];
    if (inbox.kind !== 'test' && (inbox.urgency === 'high' || inbox.urgency === 'critical'))
      for (const userId of await store.linkedAccounts(inbox.userId))
        if (!(await store.linkedAsks(userId)).every((item) => item.id !== inbox.id)) {
          const theirs = await this.devices(userId);
          if (theirs.length) linked.push({ userId, devices: theirs });
        }
    // Only a desktop app, closed now: what would ring now is kept, and rings once the app connects (catchUpDesktop).
    const closedDesktop = !devices.length && !linked.length && inbox.kind !== 'test'
      && (await store.listPushSubscriptions(inbox.userId)).some((device) => device.kind === 'desktop');
    if (!devices.length && !linked.length && !closedDesktop) return;
    // Rings now, later or never (src/domain/ring-policy.ts). A test (Profile → Notifications) rings at once.
    const now = this.options.now?.() ?? Date.now();
    const tag = pushTag(inbox.taskId);
    const last = await store.lastPushRing(inbox.userId, tag, now - RING_DAY_MS);
    let renotify = true;
    if (inbox.kind !== 'test') {
      const preferences = await store.getDeliveryPreferences(inbox.userId, inbox.organizationId);
      const timeZone = await store.userTimeZone(inbox.userId);
      // At a tavya page in any of the accounts: the page shows it (one person).
      const people = [inbox.userId, ...linked.map((account) => account.userId)];
      const activeUntil = Math.max(0, ...people.map((userId) => this.options.presence?.(userId) ?? 0));
      const lastActiveAt = Math.max(0, ...people.map((userId) => this.options.lastActive?.(userId) ?? 0));
      const decision = ringDecision({ urgency: inbox.urgency, queuedAt: envelope.queuedAt ?? now, now, unread: inbox.unread,
        ...(activeUntil ? { activeUntil } : {}), quiet: { on: preferences.quietHours !== false, ...(timeZone ? { timeZone } : {}) },
        ringsToday: inbox.urgency === 'critical' ? 0 : await store.pushRingsSince(inbox.userId, now - RING_DAY_MS),
        ...(last ? { last: { urgency: last.urgency } } : {}), ...(inbox.floor ? { floor: inbox.floor } : {}),
        ...(lastActiveAt ? { lastActiveAt } : {}) });
      if ('hold' in decision) throw new DeliveryHeld(decision.hold, decision.why);
      if ('drop' in decision) {
        this.options.log?.(`not rung for ${inbox.id}: ${decision.drop === 'read' ? 'already read' : 'over the day\'s rings'}`);
        return;
      }
      renotify = decision.renotify && !!last;
    }
    const organization = await store.getOrganization(inbox.organizationId);
    const project = envelope.task?.projectId ? await store.getProject(envelope.task.projectId) : undefined;
    // Read when it rings (a held ring's answers may have changed while it waited); a ring never waits on them.
    const answers = inbox.kind === 'test' || inbox.subject ? undefined : await this.answersOf?.(inbox).catch(() => undefined);
    const message = pushMessage(envelope, { organization, project, siteName: await this.options.siteName(), renotify, ...(answers ? { answers: answers.answers, item: answers.item, itemTitle: answers.title } : {}) });
    // The same decision as a ring now (held: the held delivery comes back; dropped: never kept), then kept for the app.
    if (closedDesktop) { await this.remember(inbox.userId, message, { inboxId: inbox.id, taskId: inbox.taskId }); return; }
    // A test ask (Profile's Test) is logged as a test: its devices say "Test alert", and it counts against no cap.
    const about = { inboxId: inbox.id, taskId: inbox.taskId, tag, urgency: inbox.urgency, kind: 'ring' as const, ...(inbox.kind === 'test' ? { test: true } : {}) };
    const sends = devices.length ? await this.send(inbox.userId, devices, message, about) : [];
    const owner = { id: inbox.userId, ...(envelope.user?.name ? { name: envelope.user.name } : {}) };
    for (const account of linked) sends.push(...await this.send(account.userId, account.devices, linkedPushMessage(message, owner), about));
    const retryable = sends.filter((send) => send.outcome === 'retry').map((send) => `${send.deviceId}: ${send.detail ?? send.status}`);
    if (!sends.some((send) => send.outcome === 'accepted') && retryable.length) throw new Error(`push delivery failed: ${retryable.join('; ')}`);
  }

  /**
   * Close the notifications of asks nobody needs any more (#1546): answered,
   * withdrawn, read on another device, or their task ended
   * (Store.pushClearsDue). Each running desktop app the ring reached gets
   * `{close: tag}` over its own connection. Never a browser (#1673): a web push
   * that shows nothing spends Chrome's budget for silent pushes, and once it is
   * spent Chrome posts "This site has been updated in the background" in its
   * place, a notification tavya never meant. A browser's notification closes
   * when its next push arrives or a tavya page opens there (the service worker
   * checks what is still open, /api/push/open-tags), or on a tap. The phone
   * apps' notifications are cleared when the app next opens.
   */
  async sweepClears(): Promise<number> {
    const { store } = this.options;
    let closed = 0;
    for (const due of await store.pushClearsDue(this.options.now?.() ?? Date.now())) {
      const devices = (await this.devices(due.userId)).filter((device) => device.kind === 'desktop' && due.deviceIds.includes(device.id));
      const sends = devices.length ? await this.send(due.userId, devices, { close: due.tag }, { taskId: due.taskId, tag: due.tag, urgency: due.urgency, kind: 'clear' }) : [];
      // Nothing to send it to (only browsers or phones, which close it themselves; a device removed, a desktop closed):
      // settled all the same, so it is not looked at again.
      if (!sends.some((send) => send.outcome === 'accepted'))
        await store.recordPushSends(due.userId, [{ deviceId: due.deviceIds[0]!, kind: 'web', service: 'none', outcome: 'accepted', detail: 'no close sent' }],
          { at: this.options.now?.() ?? Date.now(), taskId: due.taskId, tag: due.tag, urgency: due.urgency, kind: 'clear' });
      closed++;
    }
    return closed;
  }

  /**
   * A test alert (Profile → Notifications, a level's Test; `POST /api/user/push-test`):
   * one at `urgency` to each of the person's devices now, outside any inbox row,
   * and what each push service answered, so people check their own setup. Its
   * tag is the console's own test popup's, so on the device testing it is one.
   */
  async test(userId: string, urgency: InboxItem['urgency'] = 'critical'): Promise<PushSend[]> {
    const devices = await this.devices(userId);
    if (!devices.length) return [];
    const message: PushMessage = { title: `Test ${urgency} notification`, body: `${await this.options.siteName()}: alerts reach this device.`,
      url: '/profile#notifications', tag: `test-${urgency}`, urgency, renotify: true };
    return this.send(userId, devices, message, { test: true, tag: message.tag, urgency, kind: 'test' });
  }

  /**
   * A desktop app that was closed (or offline) when its person was rung (G10, wiki features/person-devices § 5): once it
   * connects, each ring of the past day whose ask is still open and that never reached this device is sent to it, once
   * (the push log then holds it). The message is the one the other devices showed (`push:last:<user>:<tag>`). More than
   * {@link CATCH_UP_EACH} due: one summary instead ("5 things need you", opening the Inbox), and each tag it covers is
   * logged against the device (`skipped`, {@link IN_SUMMARY}: no ring of the day's cap), so none is replayed later.
   */
  async catchUpDesktop(userId: string, deviceId: string): Promise<number> {
    const { store, desktop } = this.options;
    const device = (await store.listPushSubscriptions(userId)).find((entry) => entry.id === deviceId && entry.kind === 'desktop');
    if (!device || !desktop?.connected(deviceId)) return 0;
    const now = this.options.now?.() ?? Date.now();
    const open = new Set(await store.openPushTags(userId));
    const reached = await store.listPushSends(userId, { deviceId, limit: 500 });
    const due: Array<{ at: number; message: PushMessage; inboxId?: string; taskId?: string }> = [];
    for (const { key, value } of await store.kvEntries(lastRingKey(userId, ''))) {
      let last: { at: number; message: PushMessage; inboxId?: string; taskId?: string } | undefined;
      try { last = JSON.parse(value); } catch { /* unreadable */ }
      if (!last || now - last.at > RING_DAY_MS) { await store.kvDelete(key); continue; }
      const tag = last.message.tag;
      if (!open.has(tag) || reached.some((send) => send.tag === tag && send.at >= last.at
        && (send.outcome === 'accepted' || (send.outcome === 'skipped' && send.detail === IN_SUMMARY)))) continue;
      due.push(last);
    }
    const about = (last: (typeof due)[number]) => ({ ...(last.inboxId ? { inboxId: last.inboxId } : {}), ...(last.taskId ? { taskId: last.taskId } : {}),
      tag: last.message.tag, urgency: last.message.urgency, kind: 'ring' as const });
    if (due.length <= CATCH_UP_EACH) {
      let sent = 0;
      for (const last of due) {
        const sends = await this.send(userId, [device], { ...last.message, renotify: true }, about(last));
        if (sends.some((send) => send.outcome === 'accepted')) sent++;
      }
      return sent;
    }
    const urgency = due.map((last) => last.message.urgency).reduce((a, b) => (urgencyRank(b) > urgencyRank(a) ? b : a));
    const summary: PushMessage = { title: `${due.length} things need you`, body: await this.options.siteName(), url: '/inbox',
      tag: CATCH_UP_TAG, urgency, renotify: true };
    const sends = await this.send(userId, [device], summary, { tag: CATCH_UP_TAG, urgency, kind: 'ring' });
    if (!sends.some((send) => send.outcome === 'accepted')) return 0;
    const at = this.options.now?.() ?? Date.now();
    for (const last of due)
      await store.recordPushSends(userId, [{ id: newId('pushsend'), deviceId, kind: 'desktop', ...(device.label ? { label: device.label } : {}),
        service: 'desktop app', outcome: 'skipped', detail: IN_SUMMARY }], { ...about(last), at })
        .catch((error) => this.options.log?.(`push log not written: ${error instanceof Error ? error.message : String(error)}`));
    return 1;
  }

  /** The person's devices a push can reach now: browsers, a running desktop app, phones once Firebase is set up. */
  private async devices(userId: string): Promise<PushSubscriptionRecord[]> {
    const { store, native, desktop } = this.options;
    const all = await store.listPushSubscriptions(userId);
    const phones: NativePushDevice[] = [];
    for (const device of all) {
      if (device.kind !== 'fcm') continue;
      // A phone holding several accounts keeps an account's row only while that account is signed in there
      // (wiki features/apps-multi-account): a revoked or ended sign-in stops its pushes even if the app never said.
      if (device.signIn && this.options.signInLive && !(await this.options.signInLive(device.signIn, userId).catch(() => true))) {
        await store.dropEndedPushDevice(device.id);
        this.options.log?.(`removed fcm device ${device.id}: its sign-in ended`);
        continue;
      }
      phones.push(device);
    }
    // A desktop app is reachable only while it runs (a connection announced it); otherwise it is skipped, never retried.
    const desktops = desktop ? all.filter((device) => device.kind === 'desktop' && desktop.connected(device.id) > 0) : [];
    return [...all.filter((device) => device.kind === 'web'), ...desktops,
      ...(phones.length && native && await native.available() ? phones : [])];
  }

  /** One message to each device; each answer is kept in the push log (`push_sends`, 7 days). */
  private async send(userId: string, devices: PushSubscriptionRecord[], push: PushMessage | PushClose,
    about: { inboxId?: string; taskId?: string; test?: boolean; tag?: string; urgency?: InboxItem['urgency']; kind?: PushSendKind }): Promise<PushSend[]> {
    const { store, native, desktop } = this.options;
    const vapid = devices.some((device) => device.kind === 'web') ? await this.options.keys() : undefined;
    // A Topic lets a push service replace a message it still holds for an offline device (a close replaces its ring).
    const topic = crypto.createHash('sha256').update('close' in push ? push.close : push.tag).digest('base64url').slice(0, 32);
    const sends = await Promise.all(devices.map(async (device): Promise<PushSend> => {
      // Each device's copy carries its own push log id: its tap or swipe is recorded against it,
      // and the page it opens names it too (withPushOpen).
      const id = newId('pushsend');
      const message = 'close' in push ? { ...push, id } : { ...push, id, url: withPushOpen(push.url, id) };
      const payload = JSON.stringify(message);
      const sent = (service: string, outcome: PushSend['outcome'], status?: number, detail?: string): PushSend =>
        ({ id, deviceId: device.id, kind: device.kind, ...(device.label ? { label: device.label } : {}), service, outcome,
          ...(status !== undefined ? { status } : {}), ...(detail ? { detail: detail.slice(0, 300) } : {}) });
      try {
        if (device.kind === 'desktop') {
          if (!desktop!.send(userId, device.id, message)) return sent('desktop app', 'skipped', undefined, 'the app is not running');
          await store.markPushed(device.id);
          return sent('desktop app', 'accepted');
        }
        if (device.kind === 'fcm') {
          if ('close' in message) return sent('Firebase', 'skipped', undefined, 'phone apps clear their own notifications');
          // Whose it is (the app opens it in that account), named on the phone when it holds several: by email address,
          // as mail apps do, since one person's accounts often share a name.
          const person = device.alongside && await store.pushTokenPeople(device.token) > 1 ? await store.findPerson({ id: userId }) : undefined;
          const account = person?.email || person?.name || undefined;
          const { outcome, detail } = await native!.send(device.token, message, PUSH_TTL_SECONDS, { user: userId, ...(account ? { account } : {}),
            platform: device.platform, ...(device.answers ? { answers: true } : {}) });
          if (outcome === 'sent') {
            await store.markPushed(device.id);
            // Its home-screen widget's count, which an alert alone does not wake the app to update.
            if (device.platform === 'android') await native!.refresh(device.token).catch(() => undefined);
            return sent('Firebase', 'accepted');
          }
          if (outcome === 'gone') { await this.expire(device, `FCM ${detail}`); return sent('Firebase', 'gone', undefined, detail); }
          return sent('Firebase', outcome, undefined, detail);
        }
        const service = pushServiceHost(device.endpoint);
        const status = await sendPush(device, payload, { vapid: vapid!, subject: this.subject(), urgency: 'close' in message ? 'normal' : PUSH_URGENCY[message.urgency],
          ttlSeconds: PUSH_TTL_SECONDS, topic, fetcher: this.options.fetcher });
        if (status >= 200 && status < 300) { await store.markPushed(device.id); return sent(service, 'accepted', status); }
        if (status === 404 || status === 410) { await this.expire(device, `push service ${status}`); return sent(service, 'gone', status); }
        if (status === 429 || status >= 500) return sent(service, 'retry', status);
        // 400/403/413: this request will not succeed by repeating it, but the device may be fine: a 403 is our
        // VAPID JWT or key (Apple's BadJwtToken), a 413 our payload. Kept, so the operator's fix reaches it.
        this.options.log?.(`push to ${device.id} refused with ${status}; kept`);
        return sent(service, 'refused', status);
      } catch (error) {
        const service = device.kind === 'web' ? pushServiceHost(device.endpoint) : device.kind === 'fcm' ? 'Firebase' : 'desktop app';
        return sent(service, 'retry', undefined, error instanceof Error ? error.message : String(error));
      }
    }));
    const at = this.options.now?.() ?? Date.now();
    // How many answers it carried as buttons (none: it only opens), so a person's "no buttons" is answered from the log.
    const answers = 'close' in push ? undefined : push.answers?.length ?? 0;
    await store.recordPushSends(userId, sends, { ...about, at, ...(answers !== undefined ? { answers } : {}) }).catch((error) =>
      this.options.log?.(`push log not written: ${error instanceof Error ? error.message : String(error)}`));
    if (about.kind === 'ring' && !about.test && !('close' in push) && push.tag !== CATCH_UP_TAG) await this.remember(userId, push, about, at);
    return sends;
  }

  /** What a ring said, kept a day for a desktop app that was closed to catch up on (catchUpDesktop). */
  private async remember(userId: string, message: PushMessage, about: { inboxId?: string; taskId?: string }, at = this.options.now?.() ?? Date.now()) {
    const { id: _copy, ...shown } = message;
    await this.options.store.kvSet(lastRingKey(userId, message.tag), JSON.stringify({ at, message: shown, ...(about.inboxId ? { inboxId: about.inboxId } : {}),
      ...(about.taskId ? { taskId: about.taskId } : {}) })).catch(() => undefined);
  }
}

/** At most this many missed rings are sent one by one when a desktop app connects; more are one summary. */
export const CATCH_UP_EACH = 3;
/** The summary's tag: no task's (`tavya:` + id), so no close is ever due for it; a later summary replaces it. */
export const CATCH_UP_TAG = 'tavya-catch-up';
/** A missed ring the summary covered, as its device's push log says. */
const IN_SUMMARY = 'in a summary';

/** The last ring of a tag on a person's devices (a day at most), for a desktop app that missed it. */
export const lastRingKey = (userId: string, tag: string) => `push:last:${userId}:${tag}`;

/** A push service's host, as people know it (fcm.googleapis.com, web.push.apple.com, updates.push.services.mozilla.com). */
export function pushServiceHost(endpoint: string): string {
  try { return new URL(endpoint).hostname; } catch { return 'unknown'; }
}
