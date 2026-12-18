/**
 * Accounts one person holds, linked for alerts (#1596, wiki features/push-and-voice
 * § Alerts reach the person, once). Linking needs a sign-in to each account made within
 * FRESH_SIGN_IN_MS: tavya's own sign-in, no new kind of token. Only high and
 * critical asks cross over, and only what to do, whose ask it is and the task's
 * link; either account unlinks.
 */
export const FRESH_SIGN_IN_MS = 10 * 60_000;

/** A same-origin path with `as=<user>` added to its query (before any #fragment): whose ask a link opens (#1596). */
export function withAccount(path: string, userId: string): string {
  const hashAt = path.indexOf('#');
  const [before, hash] = hashAt < 0 ? [path, ''] : [path.slice(0, hashAt), path.slice(hashAt)];
  const [base, query = ''] = before.split('?', 2);
  const params = new URLSearchParams(query);
  params.set('as', userId);
  return `${base}?${params}${hash}`;
}
