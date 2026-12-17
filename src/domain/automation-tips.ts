/**
 * Automation tips (wiki features/automation-tips): a one-line suggestion shown
 * at the moment a person does by hand what an agent could do — approving a
 * request, reviewing a task, answering a question — with links to make an agent
 * do it. Pure: what to count and when a tip may show. The server keeps one
 * person's state (kv `automation-tips:<userId>`, src/platform/automation-tips.ts);
 * "Don't show again" is a dismissed preference (`tip:<kind>`), so it holds on
 * every device and the console can skip asking.
 */

export const TIP_KINDS = ['approve', 'review', 'answer'] as const;
export type TipKind = (typeof TIP_KINDS)[number];
export const isTipKind = (value: unknown): value is TipKind => (TIP_KINDS as readonly unknown[]).includes(value);

/** Where a tip's link leads: this task's route, the project's or organization's
 *  Task defaults, or the Task store's Authorizer. */
export const TIP_LINKS = ['task', 'project', 'organization', 'store'] as const;
export type TipLink = (typeof TIP_LINKS)[number];
export const isTipLink = (value: unknown): value is TipLink => (TIP_LINKS as readonly unknown[]).includes(value);

/** What people do with a shown tip (telemetry, and the cap's input). */
export const TIP_EVENTS = ['clicked', 'dismissed', 'muted'] as const;
export type TipEvent = (typeof TIP_EVENTS)[number];
export const isTipEvent = (value: unknown): value is TipEvent => (TIP_EVENTS as readonly unknown[]).includes(value);

const DAY_MS = 86_400_000;
/** The cap ("from time to time"): a kind's first tip comes with its 3rd manual
 *  action, then at most once a week; no two tips of any kind on one day; three
 *  ✕ in a row without a click and that kind stops, as "Don't show again". */
export const TIP_CAP = {
  firstAfter: 3,
  everyMs: 7 * DAY_MS,
  anyKindEveryMs: DAY_MS,
  dismissalsToMute: 3,
  /** Actions on the same task or request count once; the newest are kept. */
  recentKept: 20,
} as const;

/** The preference key "Don't show again" sets (PATCH /api/user/preferences). */
export const tipMutedKey = (kind: TipKind) => `tip:${kind}`;

export interface TipKindState {
  /** Manual actions counted (each task or request once). */
  actions: number;
  /** The newest subjects counted: a task id, or `<kind>:<request id>`. */
  recent: string[];
  /** When it was last shown, and for what: the same subject shows it again until put away. */
  shownAt?: number;
  shownFor?: string;
  /** Put away (✕, a click, Don't show again) since it was last shown. */
  closed?: boolean;
  /** ✕ in a row with no click between. */
  dismissals: number;
}
export interface TipState {
  kinds: Partial<Record<TipKind, TipKindState>>;
  /** When any tip was last shown. */
  shownAt?: number;
}

export const emptyTipState = (): TipState => ({ kinds: {} });
const emptyKind = (): TipKindState => ({ actions: 0, recent: [], dismissals: 0 });

/** A stored state, read leniently (a missing or broken one is a fresh start). */
export function readTipState(raw: string | null | undefined): TipState {
  if (!raw) return emptyTipState();
  try {
    const parsed = JSON.parse(raw) as TipState;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.kinds !== 'object' || !parsed.kinds) return emptyTipState();
    const kinds: TipState['kinds'] = {};
    for (const kind of TIP_KINDS) {
      const value = parsed.kinds[kind];
      if (!value || typeof value !== 'object') continue;
      kinds[kind] = {
        actions: Number.isFinite(value.actions) ? Math.max(0, Math.floor(value.actions)) : 0,
        recent: Array.isArray(value.recent) ? value.recent.filter((id) => typeof id === 'string').slice(-TIP_CAP.recentKept) : [],
        dismissals: Number.isFinite(value.dismissals) ? Math.max(0, Math.floor(value.dismissals)) : 0,
        ...(Number.isFinite(value.shownAt) ? { shownAt: value.shownAt } : {}),
        ...(typeof value.shownFor === 'string' ? { shownFor: value.shownFor } : {}),
        ...(value.closed ? { closed: true } : {}),
      };
    }
    return { kinds, ...(Number.isFinite(parsed.shownAt) ? { shownAt: parsed.shownAt } : {}) };
  } catch { return emptyTipState(); }
}

export type TipVerdict =
  /** The tip shown for this subject before, still not put away: show it again (a reload, another tab). */
  | 'again'
  /** Due: show it, if the person can act on any of its links (then {@link markShown}). */
  | 'due'
  | 'not-yet';

/**
 * Count a manual action of `kind` on `subject` (each subject once) and say
 * whether its tip is due now. Returns the next state, which counts the action
 * whatever the verdict; a due tip is only marked shown by {@link markShown},
 * once the caller knows it has a link to show.
 */
export function countAction(state: TipState, kind: TipKind, subject: string, now: number): { state: TipState; verdict: TipVerdict } {
  const current = state.kinds[kind] ?? emptyKind();
  if (current.shownFor === subject && !current.closed && current.shownAt != null && now - current.shownAt < DAY_MS)
    return { state, verdict: 'again' };
  const fresh = !current.recent.includes(subject);
  const next: TipKindState = fresh
    ? { ...current, actions: current.actions + 1, recent: [...current.recent, subject].slice(-TIP_CAP.recentKept) }
    : current;
  const nextState: TipState = { ...state, kinds: { ...state.kinds, [kind]: next } };
  const due = fresh
    && next.actions >= TIP_CAP.firstAfter
    && (next.shownAt == null || now - next.shownAt >= TIP_CAP.everyMs)
    && (state.shownAt == null || now - state.shownAt >= TIP_CAP.anyKindEveryMs);
  return { state: nextState, verdict: due ? 'due' : 'not-yet' };
}

/** The tip of `kind` was shown now, for `subject`. */
export function markShown(state: TipState, kind: TipKind, subject: string, now: number): TipState {
  const current = state.kinds[kind] ?? emptyKind();
  return { ...state, shownAt: now, kinds: { ...state.kinds, [kind]: { ...current, shownAt: now, shownFor: subject, closed: false } } };
}

/**
 * What a person did with a shown tip. `muted` (Don't show again) is kept as a
 * preference by the caller; here it only puts the tip away. Answers whether
 * this ✕ was the one that stops the kind (three in a row).
 */
export function recordTipEvent(state: TipState, kind: TipKind, event: TipEvent): { state: TipState; muteNow: boolean } {
  const current = state.kinds[kind] ?? emptyKind();
  const dismissals = event === 'dismissed' ? current.dismissals + 1 : event === 'clicked' ? 0 : current.dismissals;
  const muteNow = event === 'dismissed' && dismissals >= TIP_CAP.dismissalsToMute;
  // Muted, the count starts again: brought back in Profile, it is a fresh start.
  const next: TipKindState = { ...current, closed: true, dismissals: muteNow || event === 'muted' ? 0 : dismissals };
  return { state: { ...state, kinds: { ...state.kinds, [kind]: next } }, muteNow };
}
