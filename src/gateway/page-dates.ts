import crypto from 'node:crypto';

/**
 * The day each composed public page last changed (the landing and Pricing,
 * which the gateway builds from web/site.js, the plans and the launch
 * settings rather than from a dated Markdown file). The installation keeps a
 * fingerprint of each page's words and the day it first saw them, so the
 * sitemap's <lastmod> moves exactly when the words do, and IndexNow announces
 * the page on the deploy that changed it. Nobody has to remember to bump a date.
 */

const KEY = 'sitemap:content-days';

export interface PageDatesStore {
  kvGet(key: string): Promise<string | undefined>;
  kvSet(key: string, value: string): Promise<unknown>;
}

type Seen = Record<string, { hash: string; day: string }>;

/** Each page's last-changed day (YYYY-MM-DD): the day its `content` was first seen as it is now. */
export async function contentDays(store: PageDatesStore, pages: Array<{ path: string; content: string }>,
  today = new Date().toISOString().slice(0, 10)): Promise<Record<string, string>> {
  let seen: Seen = {};
  try { seen = JSON.parse((await store.kvGet(KEY)) ?? '{}') as Seen; } catch { /* a broken record starts over */ }
  let changed = false;
  const days: Record<string, string> = {};
  for (const page of pages) {
    const hash = crypto.createHash('sha256').update(page.content).digest('hex').slice(0, 32);
    if (seen[page.path]?.hash !== hash) {
      seen[page.path] = { hash, day: today };
      changed = true;
    }
    days[page.path] = seen[page.path]!.day;
  }
  if (changed) await store.kvSet(KEY, JSON.stringify(seen));
  return days;
}
