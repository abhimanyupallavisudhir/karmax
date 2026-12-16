import crypto from 'node:crypto';
import type { CredentialBroker } from '../autonomy/broker.js';
import { INSTALLATION_SCOPE } from '../autonomy/vault-keys.js';
import type { InboxItem, NativePushDevice, PushSend, PushSubscriptionRecord } from '../domain/types.js';
import type { NativePush } from './native-push.js';
import type { DesktopPushSockets } from './desktop-push.js';
import type { Store } from '../store/db.js';
import { inboxItemPath, type DeliveryAdapter, type DeliveryEnvelope } from './delivery.js';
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

/** What a device shows: short, and opening where the console's inbox row would. */
export interface PushMessage { title: string; body: string; url: string; tag: string; urgency: InboxItem['urgency'] }

const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The inbox row's own words (web/app.js inboxRowLabel), for a device. */
function label(item: InboxItem, status?: string, ask?: string): string {
  if (ask) return ask;
  const subject = item.subject as Record<string, any> | undefined;
  if (subject?.kind === 'service-limit') return subject.level === 'failed' ? `Can’t read ${subject.serviceName} usage`
    : `${subject.serviceName} at ${Math.floor((subject.used / subject.limit) * 100)}% of its limit${subject.level === 95 ? ' — upgrade now' : ''}`;
  if (subject?.kind === 'compute') {
    const n = Number(subject.computers || 0), computers = `${n} parked computer${n === 1 ? '' : 's'}`;
    if (subject.stage === 'hibernated') return `Out of credits — ${computers} hibernated`;
    if (subject.hibernateAt) return `Out of credits — ${computers} hibernate ${day(subject.hibernateAt)}`;
    return subject.trial ? 'Free trial over — choose a plan' : 'Out of credits — add more';
  }
  if (subject?.kind === 'storage') return subject.stage === 'deleted' ? 'Stored data deleted to fit the limit'
    : `Over the storage limit — free space by ${day(subject.deleteAt)}`;
  if (subject?.kind === 'credential') {
    if (subject.reason === 'signed-out') return 'Signed out — sign in again';
    const days = Math.max(0, Math.ceil((subject.expiresAt - Date.now()) / 86_400_000));
    return `Sign-in expires ${days ? `in ${days} day${days === 1 ? '' : 's'}` : 'today'} — renew it`;
  }
  return item.kind === 'update' ? (status || 'update') : item.kind.replaceAll('-', ' ');
}

function title(item: InboxItem, task: DeliveryEnvelope['task'], siteName: string): string {
  const subject = item.subject as Record<string, any> | undefined;
  if (subject?.kind === 'credential') return `${subject.provider}:${subject.account}`;
  if (subject?.kind === 'storage') return 'Storage';
  if (subject?.kind === 'compute') return 'Compute';
  if (subject?.kind === 'service-limit') return String(subject.serviceName);
  return task?.title || siteName;
}

export function pushMessage(envelope: DeliveryEnvelope, context: {
  organization?: { name: string; slug?: string }; project?: { name: string }; siteName: string;
}): PushMessage {
  const { inbox, task } = envelope;
  const number = task?.num != null ? `#${task.num} · ` : '';
  return {
    title: clip(title(inbox, task, context.siteName), 120),
    body: clip(`${number}${label(inbox, task?.status, envelope.ask)}`, 240),
    url: inboxItemPath(inbox, task, context.organization, context.project),
    // The console's own popup for this ask has the same tag, so one replaces the other.
    tag: inbox.id,
    urgency: inbox.urgency,
  };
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
    const devices = await this.devices(envelope.inbox.userId);
    if (!devices.length) return;
    const organization = await store.getOrganization(envelope.inbox.organizationId);
    const project = envelope.task?.projectId ? await store.getProject(envelope.task.projectId) : undefined;
    const message = pushMessage(envelope, { organization, project, siteName: await this.options.siteName() });
    const sends = await this.send(envelope.inbox.userId, devices, message, { inboxId: envelope.inbox.id, taskId: envelope.inbox.taskId });
    const retryable = sends.filter((send) => send.outcome === 'retry').map((send) => `${send.deviceId}: ${send.detail ?? send.status}`);
    if (!sends.some((send) => send.outcome === 'accepted') && retryable.length) throw new Error(`push delivery failed: ${retryable.join('; ')}`);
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
      url: '/profile#notifications', tag: `test-${urgency}`, urgency };
    return this.send(userId, devices, message, { test: true });
  }

  /** The person's devices a push can reach now: browsers, a running desktop app, phones once Firebase is set up. */
  private async devices(userId: string): Promise<PushSubscriptionRecord[]> {
    const { store, native, desktop } = this.options;
    const all = await store.listPushSubscriptions(userId);
    const phones = all.filter((device): device is NativePushDevice => device.kind === 'fcm');
    // A desktop app is reachable only while it runs (a connection announced it); otherwise it is skipped, never retried.
    const desktops = desktop ? all.filter((device) => device.kind === 'desktop' && desktop.connected(device.id) > 0) : [];
    return [...all.filter((device) => device.kind === 'web'), ...desktops,
      ...(phones.length && native && await native.available() ? phones : [])];
  }

  /** One message to each device; each answer is kept in the push log (`push_sends`, 7 days). */
  private async send(userId: string, devices: PushSubscriptionRecord[], message: PushMessage,
    about: { inboxId?: string; taskId?: string; test?: boolean }): Promise<PushSend[]> {
    const { store, native, desktop } = this.options;
    const payload = JSON.stringify(message);
    const vapid = devices.some((device) => device.kind === 'web') ? await this.options.keys() : undefined;
    // A Topic lets a push service replace a message it still holds for an offline device.
    const topic = crypto.createHash('sha256').update(message.tag).digest('base64url').slice(0, 32);
    const sends = await Promise.all(devices.map(async (device): Promise<PushSend> => {
      const sent = (service: string, outcome: PushSend['outcome'], status?: number, detail?: string): PushSend =>
        ({ deviceId: device.id, kind: device.kind, ...(device.label ? { label: device.label } : {}), service, outcome,
          ...(status !== undefined ? { status } : {}), ...(detail ? { detail: detail.slice(0, 300) } : {}) });
      try {
        if (device.kind === 'desktop') {
          if (!desktop!.send(userId, device.id, message)) return sent('desktop app', 'skipped', undefined, 'the app is not running');
          await store.markPushed(device.id);
          return sent('desktop app', 'accepted');
        }
        if (device.kind === 'fcm') {
          const { outcome, detail } = await native!.send(device.token, message, PUSH_TTL_SECONDS);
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
        const status = await sendPush(device, payload, { vapid: vapid!, subject: this.subject(), urgency: PUSH_URGENCY[message.urgency],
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
    await store.recordPushSends(userId, sends, { ...about, at: Date.now() }).catch((error) =>
      this.options.log?.(`push log not written: ${error instanceof Error ? error.message : String(error)}`));
    return sends;
  }
}

/** A push service's host, as people know it (fcm.googleapis.com, web.push.apple.com, updates.push.services.mozilla.com). */
export function pushServiceHost(endpoint: string): string {
  try { return new URL(endpoint).hostname; } catch { return 'unknown'; }
}
