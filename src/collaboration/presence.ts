import { PRESENCE_IDLE_MS } from '../domain/ring-policy.js';

/**
 * Who is at a tavya page right now (wiki features/push-and-voice § What rings;
 * task #1546): a person whose page is visible and was used in the last
 * {@link PRESENCE_IDLE_MS} sees an ask on that page, so their devices do not
 * ring for it (a held ring goes once they leave, if the ask is still unread).
 *
 * Every console page reports over its `/ws` connection: `{type: 'presence',
 * visible, active}` when it is shown or hidden and, while shown, when it is
 * used (at most every 30 s). A page counts from the moment it says it was used;
 * hidden, closed or quiet for two minutes, it stops counting. In-process, like
 * the desktop app's sockets: one gateway sees every page of its people.
 */
export class PresenceBoard {
  private pages = new Map<string, { userId: string; visible: boolean; usedAt: number }>();
  /** When each person last used a visible page, kept after it closes (ring-policy.ts AWAKE_MS: they are up). */
  private lastUsed = new Map<string, number>();
  constructor(private now: () => number = Date.now) {}

  /** A page of `userId` (one per socket) reports: shown or hidden, and whether it was just used. */
  report(pageId: string, userId: string, report: { visible: boolean; active?: boolean }): void {
    const page = this.pages.get(pageId);
    const usedAt = report.visible && report.active ? this.now() : report.visible ? page?.usedAt ?? 0 : 0;
    this.pages.set(pageId, { userId, visible: report.visible, usedAt });
    if (report.visible && report.active) this.lastUsed.set(userId, usedAt);
  }

  /** The page went away (its socket closed). */
  leave(pageId: string): void { this.pages.delete(pageId); }

  /** When `userId` last used a visible tavya page (undefined: not since this process started). */
  lastActive(userId: string): number | undefined {
    return this.lastUsed.get(userId);
  }

  /** Until when `userId` counts as at a page (undefined: they are not). */
  activeUntil(userId: string): number | undefined {
    let until = 0;
    for (const page of this.pages.values())
      if (page.userId === userId && page.visible && page.usedAt) until = Math.max(until, page.usedAt + PRESENCE_IDLE_MS);
    return until > this.now() ? until : undefined;
  }
}
