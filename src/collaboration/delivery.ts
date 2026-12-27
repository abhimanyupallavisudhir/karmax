import type { Store } from '../store/db.js';
import type { DeliveryChannel, InboxItem } from '../domain/types.js';
import type { AlertText } from '../domain/alert-text.js';
import { consoleOrigin, organizationPath, taskPath, type LinkOrganization, type LinkProject } from '../domain/console-links.js';

export interface DeliveryEnvelope {
  inbox: InboxItem;
  task?: { id: string; num?: number; attempt?: number; title: string; projectId?: string; status?: string };
  user?: { id: string; name?: string; email?: string };
  /** Where it opens in the console (inboxItemPath), absolute once the console's origin is known: what an email or Slack message links. */
  url?: string;
  /** What an approval asks, in words (Store.inboxAsks). */
  ask?: string;
  /** What a notification says (Store.inboxAlerts): what to do, and about which task. */
  alert?: AlertText;
  /** When this delivery was queued (the outbox row's createdAt). */
  queuedAt?: number;
  /** The first picture of the question it asks (wiki features/message-forms § Notifications): an absolute URL on the
   *  user-content origin, signed for ASK_IMAGE_URL_TTL_MS; a push shows it where the device can, an email embeds it. */
  image?: { url: string; mediaType: string };
}

export interface DeliveryAdapter {
  deliver(envelope: DeliveryEnvelope): Promise<void>;
}

/** Thrown by an adapter for a delivery that is due later (a ring held: src/domain/ring-policy.ts): retried at `until`, no attempt counted. */
export class DeliveryHeld extends Error {
  constructor(readonly until: number, readonly why: string) { super(`held until ${new Date(until).toISOString()}: ${why}`); }
}

/** Browser delivery is the durable inbox itself; the UI's event/poll cursor is
 * merely transport. Completing this adapter acknowledges materialization.
 * One that comes due later than it was queued (an ask held for an Authorizer
 * deciding, which lists only from then: Authorizer first) is written by no
 * event, so its person's open pages are told to read their inbox again. */
export class BrowserDeliveryAdapter implements DeliveryAdapter {
  constructor(private changed?: (userIds: string[]) => void, private now: () => number = Date.now) {}
  async deliver(envelope?: DeliveryEnvelope): Promise<void> {
    if (envelope?.queuedAt !== undefined && this.now() - envelope.queuedAt > HELD_DELIVERY_MS) this.changed?.([envelope.inbox.userId]);
  }
}
/** Later than this after it was queued, a browser delivery was held: nothing else told the page. */
const HELD_DELIVERY_MS = 5_000;

/** Where an inbox item opens (web/app.js inboxItemRoute): a same-origin path. */
export function inboxItemPath(item: InboxItem, task: DeliveryEnvelope['task'],
  organization?: LinkOrganization, project?: LinkProject): string {
  const kind = (item.subject as { kind?: string } | undefined)?.kind;
  if (kind === 'service-limit') return '/installation#installation-limits';
  if (kind === 'test') return '/profile#notifications';
  const org = organization ? organizationPath(organization) : '';
  const settings = { credential: 'settings-agents', storage: 'settings-storage', compute: 'settings-plan' }[kind ?? ''];
  if (settings) return org ? `${org}/settings#${settings}` : '/inbox';
  if (!task || !project || !org) return '/inbox';
  return taskPath(task, project, organization);
}

/** How long a single webhook POST may take before it is treated as failed. */
export const WEBHOOK_DELIVERY_TIMEOUT_MS = 20_000;

export class WebhookDeliveryAdapter implements DeliveryAdapter {
  constructor(private url: string, private channel: 'email' | 'slack', private fetcher: typeof fetch = fetch,
    private timeoutMs = WEBHOOK_DELIVERY_TIMEOUT_MS) {}
  async deliver(envelope: DeliveryEnvelope): Promise<void> {
    // Node's fetch has NO default timeout, and `drain()` awaits this call while
    // holding `running = true` — so a black-holed delivery URL (a host that accepts
    // the connection and never answers) parked the ONE dispatcher forever. Every
    // later tick returned early on `if (this.running)`, and because all channels
    // share that loop, browser inbox delivery stopped too. The store's 60s claim
    // reclaim could not help: the only dispatcher was the stuck one.
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), this.timeoutMs);
    try {
      const response = await this.fetcher(this.url, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channel: this.channel, ...envelope }), signal: abort.signal });
      if (!response.ok) throw new Error(`${this.channel} delivery returned ${response.status}: ${(await response.text()).slice(0, 200)}`);
    } catch (error) {
      if (abort.signal.aborted) throw new Error(`${this.channel} delivery timed out after ${this.timeoutMs}ms`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Durable at-least-once delivery worker. Inbox rows are the truth; adapters are
 * retryable projections and can never create or suppress responsibility. */
export class DeliveryDispatcher {
  /** The picture of the question an ask is about, if it has one (set by main: it signs a URL). */
  askImage?: (inbox: InboxItem) => Promise<DeliveryEnvelope['image'] | undefined>;
  private timer?: NodeJS.Timeout;
  private active?: Promise<number>;
  private lastSweep = 0;
  constructor(private store: Store, private adapters: Partial<Record<DeliveryChannel, DeliveryAdapter>>,
    private user?: (id: string) => { id: string; name?: string; email?: string } | undefined | Promise<{ id: string; name?: string; email?: string } | undefined>, private intervalMs = 1_000,
    /** Runs after a drain, at most every `sweepMs`: closing the notifications of answered asks (PushDeliveryAdapter.sweepClears). */
    private sweep?: () => Promise<unknown>, private sweepMs = 5_000,
    /** The clock deliveries come due by (tests move it; a held ring waits on it). */
    private now: () => number = Date.now) {}

  start(): void {
    if (this.timer) return;
    // `drain()` CAN reject: `claimDelivery()` runs outside the per-item try (it is
    // the transaction that hands out the claim) and rethrows after its ROLLBACK.
    // A bare `void` there made a locked/corrupt database an unhandled rejection —
    // which, with the process-level backstop gone or in a strict Node, takes the
    // whole app down for a retryable projection failure. Every loop owns its own
    // errors; the interval keeps running and the next tick retries.
    this.timer = setInterval(() => this.drain().catch((e) => this.onDrainError(e)), this.intervalMs);
    this.timer.unref();
    this.drain().catch((e) => this.onDrainError(e));
  }

  private onDrainError(error: unknown): void {
    console.error('[delivery] drain failed:', error instanceof Error ? error.message : String(error));
  }
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.active?.catch(() => {});
  }

  drain(limit = 100): Promise<number> {
    if (this.active) return Promise.resolve(0);
    return this.active = this.drainOnce(limit).then(async (delivered) => {
      if (this.sweep && this.now() - this.lastSweep >= this.sweepMs) {
        this.lastSweep = this.now();
        await this.sweep().catch((error) => this.onDrainError(error));
      }
      return delivered;
    }).finally(() => { this.active = undefined; });
  }

  private async drainOnce(limit: number): Promise<number> {
    let delivered = 0;
    for (let i = 0; i < limit; i++) {
      const claim = (await this.store.claimDelivery(this.now()));
      if (!claim) break;
      try {
        const adapter = this.adapters[claim.channel];
        if (!adapter) throw new Error(`${claim.channel} delivery is enabled but no adapter is configured`);
        const task = (await this.store.taskHeaders([claim.inbox.taskId])).get(claim.inbox.taskId);
        const ask = (await this.store.inboxAsks([claim.inbox])).get(claim.inbox.id);
        const alert = claim.channel === 'push' ? (await this.store.inboxAlerts([claim.inbox])).get(claim.inbox.id) : undefined;
        const header = task ? { id: task.id, num: task.num, ...(task.attempt ? { attempt: task.attempt } : {}), title: task.title, projectId: task.projectId,
          ...(task.status ? { status: task.status } : {}) } : undefined;
        const organization = await this.store.getOrganization(claim.inbox.organizationId);
        const project = task ? await this.store.getProject(task.projectId) : undefined;
        // A person's question shows its picture in a push or an email (never Slack's webhook: a channel others read).
        const image = claim.inbox.kind === 'escalated' && (claim.channel === 'push' || claim.channel === 'email')
          ? await this.askImage?.(claim.inbox).catch(() => undefined) : undefined;
        await adapter.deliver({ inbox: claim.inbox, ...(ask ? { ask } : {}), ...(alert ? { alert } : {}), ...(image ? { image } : {}), queuedAt: claim.queuedAt, task: header,
          url: consoleOrigin() + inboxItemPath(claim.inbox, header, organization, project),
          user: (await this.user?.(claim.inbox.userId)) });
        (await this.store.completeDelivery(claim.id));
        delivered++;
      } catch (error) {
        if (error instanceof DeliveryHeld) (await this.store.deferDelivery(claim.id, error.until));
        else (await this.store.failDelivery(claim.id, error instanceof Error ? error.message : String(error), claim.attempts));
      }
    }
    return delivered;
  }
}
