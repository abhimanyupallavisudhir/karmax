/**
 * Alert receipts (#1596, wiki features/push-and-voice § Alerts reach the person, once): what
 * each urgent ask did on each surface, so "it never showed" is measured
 * instead of guessed. The server records that an ask was asked (`inbox`
 * `asked`); the console records that it drew it (`in-app`), sounded it
 * (`sound`) and put up a system notification (`popup`); the service worker
 * records each notification it showed for a push (`push`), and when either
 * kind closed (`closed`, with how long it stood), was tapped (`opened`) or
 * answered from one of its buttons (`answered`: the server records it as the answer is made).
 *
 * Minimal by design: the ask's id, the surface, the outcome, whether the page
 * was visible and focused, how long until close, and how many answer buttons
 * it put up (#1883). No ask text, no
 * addresses; kept 30 days and erased with the person.
 *
 * On Linux, Chrome reports every close by the desktop's notification server
 * (expired, replaced, refused) as a close "by the user" (Chromium's
 * NotificationPlatformBridgeLinux::OnNotificationClosed), so a close within a
 * few seconds that nobody tapped is the device's, not the person's.
 */
export const ALERT_SURFACES = ['inbox', 'in-app', 'sound', 'popup', 'push'] as const;
export type AlertSurface = typeof ALERT_SURFACES[number];
/** `answered`: one of a notification's buttons answered the ask (src/domain/ask-answers.ts, #1852). */
export const ALERT_OUTCOMES = ['asked', 'shown', 'closed', 'opened', 'answered', 'failed'] as const;
export type AlertOutcome = typeof ALERT_OUTCOMES[number];

/** What a page or service worker reports (POST /api/inbox/receipts). */
export interface AlertReceiptInput {
  inboxId: string;
  surface: Exclude<AlertSurface, 'inbox'>;
  outcome: Exclude<AlertOutcome, 'asked'>;
  visible?: boolean;
  focused?: boolean;
  /** How long a notification stood before it closed (outcome `closed`). */
  closeMs?: number;
  /** How many answer buttons it put up (outcome `shown`; src/domain/ask-answers.ts): 0, it only opens the ask. */
  buttons?: number;
}

/** A stored receipt: what a page or worker reported, or the server's own `inbox` `asked`. */
export interface AlertReceipt extends Omit<AlertReceiptInput, 'surface' | 'outcome'> {
  surface: AlertSurface;
  outcome: AlertOutcome;
  id: string;
  userId: string;
  organizationId?: string;
  urgency?: string;
  at: number;
}

/** Kept this long (the CEO's limit, #1596). */
export const ALERT_RECEIPTS_MS = 30 * 86_400_000;
/** A notification closed sooner than this, never tapped, was closed by the device (see above). */
export const DEVICE_CLOSE_MS = 3_000;
/** At most this many receipts in one report. */
export const RECEIPTS_PER_REPORT = 20;

/** The receipts a request may record, cleaned; anything else is dropped. */
export function parseAlertReceipts(body: unknown): AlertReceiptInput[] {
  const list = Array.isArray((body as { receipts?: unknown })?.receipts) ? (body as { receipts: unknown[] }).receipts : [];
  const out: AlertReceiptInput[] = [];
  for (const raw of list.slice(0, RECEIPTS_PER_REPORT)) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.inboxId !== 'string' || !/^[A-Za-z0-9_:-]{1,80}$/.test(r.inboxId)) continue;
    if (!(ALERT_SURFACES as readonly string[]).includes(String(r.surface)) || r.surface === 'inbox') continue;
    // `asked` and `answered` are the server's own: it records them as it asks and as an answer is made.
    if (!(ALERT_OUTCOMES as readonly string[]).includes(String(r.outcome)) || r.outcome === 'asked' || r.outcome === 'answered') continue;
    const closeMs = Number(r.closeMs);
    out.push({ inboxId: r.inboxId, surface: r.surface as AlertReceiptInput['surface'], outcome: r.outcome as AlertReceiptInput['outcome'],
      ...(typeof r.visible === 'boolean' ? { visible: r.visible } : {}),
      ...(typeof r.focused === 'boolean' ? { focused: r.focused } : {}),
      ...(r.outcome === 'closed' && Number.isFinite(closeMs) && closeMs >= 0 ? { closeMs: Math.min(Math.round(closeMs), 86_400_000) } : {}),
      ...(r.outcome === 'shown' && Number.isInteger(r.buttons) && Number(r.buttons) >= 0 && Number(r.buttons) <= 6 ? { buttons: Number(r.buttons) } : {}) });
  }
  return out;
}

/** What urgent asks did over a period (metrics_report `alerts`): each ask once per measure. */
export interface AlertSummary {
  /** Asks raised at this level (the server's `asked` receipts). */
  asked: number;
  /** Drawn in a tavya page (in-app box). */
  inApp: number;
  /** Sounded by a page. */
  sounded: number;
  /** A system notification stood on some device (page popup or push). */
  notified: number;
  /** Every system notification of the ask was closed within DEVICE_CLOSE_MS and none tapped: the device closed it. */
  closedByDevice: number;
  /** A notification was tapped. */
  opened: number;
  /** Answered from a notification's button, without opening the task. */
  answered: number;
  /** Asked, and nothing at all reported showing it. */
  unseen: number;
}

export function summarizeAlertReceipts(rows: ReadonlyArray<Pick<AlertReceipt, 'inboxId' | 'surface' | 'outcome' | 'closeMs' | 'urgency'>>):
  Record<'high' | 'critical', AlertSummary> {
  const levels = { high: new Map<string, Set<string>>(), critical: new Map<string, Set<string>>() };
  const closes = new Map<string, number[]>();
  const shows = new Map<string, number>();
  const level = new Map<string, 'high' | 'critical'>();
  for (const row of rows) if (row.urgency === 'high' || row.urgency === 'critical') level.set(row.inboxId, row.urgency);
  for (const row of rows) {
    const at = level.get(row.inboxId);
    if (!at) continue;
    const marks = levels[at].get(row.inboxId) ?? levels[at].set(row.inboxId, new Set()).get(row.inboxId)!;
    marks.add(`${row.surface}:${row.outcome}`);
    if (row.surface !== 'popup' && row.surface !== 'push') continue;
    if (row.outcome === 'shown') shows.set(row.inboxId, (shows.get(row.inboxId) ?? 0) + 1);
    if (row.outcome === 'closed') (closes.get(row.inboxId) ?? closes.set(row.inboxId, []).get(row.inboxId)!).push(row.closeMs ?? Infinity);
  }
  const summary = (asks: Map<string, Set<string>>): AlertSummary => {
    const out: AlertSummary = { asked: 0, inApp: 0, sounded: 0, notified: 0, closedByDevice: 0, opened: 0, answered: 0, unseen: 0 };
    for (const [inboxId, marks] of asks) {
      if (!marks.has('inbox:asked')) continue;
      out.asked++;
      const inApp = marks.has('in-app:shown'), sounded = marks.has('sound:shown');
      const notified = marks.has('popup:shown') || marks.has('push:shown');
      const opened = marks.has('popup:opened') || marks.has('push:opened');
      if (inApp) out.inApp++;
      if (sounded) out.sounded++;
      if (notified) out.notified++;
      if (opened) out.opened++;
      const answered = marks.has('popup:answered') || marks.has('push:answered');
      if (answered) out.answered++;
      const closed = closes.get(inboxId) ?? [];
      // Every notification shown was closed, each within DEVICE_CLOSE_MS: nobody had time to read it.
      if (notified && !opened && !answered && closed.length >= (shows.get(inboxId) ?? 0) && closed.every((ms) => ms < DEVICE_CLOSE_MS)) out.closedByDevice++;
      if (!inApp && !sounded && !notified && !opened && !answered) out.unseen++;
    }
    return out;
  };
  return { high: summary(levels.high), critical: summary(levels.critical) };
}
