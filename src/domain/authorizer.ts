/**
 * The words people and agents use for an Authorizer: a task others call in,
 * whose forks act with its authorization (wiki features/avatars). It was called
 * "Avatār" until task #1316 (2026-12-07), then "authorized agent" until task
 * #1364 (2026-12-09); the code, the API (`params.avatar`, `decides: 'avatar'`,
 * `/api/projects/:id/avatars`), kv keys, event types and token principals
 * (`avatar:<id>`) keep the first name, as the code keeps `judge`.
 *
 * What people type has a documented form and the old ones, all read forever:
 * a route `authorizer:<task id>` (also `authorized-agent:<task id>`; stored as
 * `avatar:<task id>`) and the search facet `is:authorizer` (also
 * `is:authorized-agent`, `is:avatar`). Renaming the word again is
 * `scripts/rename-term.mjs` for the prose and these constants for the forms.
 */
export const AUTHORIZER_ROUTE = 'authorizer:';
/** The stored, canonical route prefix, also the principal of an Authorizer's forks. */
export const AVATAR_ROUTE = 'avatar:';
/** Route prefixes of the old words, still read as `avatar:`. */
export const OLD_AUTHORIZER_ROUTES = ['authorized-agent:'] as const;
/** The documented search facet (`is:authorizer`). */
export const AUTHORIZER_FACET = 'authorizer';
/** The old words' facets, still matched. */
export const OLD_AUTHORIZER_FACETS = ['authorized-agent', 'avatar'] as const;

/** A route as tavya stores and checks it: `authorizer:<id>` (or an old form) → `avatar:<id>`. */
export function canonicalSelector(selector: string): string {
  const lower = selector.toLowerCase();
  const prefix = [AUTHORIZER_ROUTE, ...OLD_AUTHORIZER_ROUTES].find((candidate) => lower.startsWith(candidate));
  return prefix ? AVATAR_ROUTE + selector.slice(prefix.length) : selector;
}
export function canonicalSelectors<T extends string[] | undefined>(selectors: T): T {
  return (Array.isArray(selectors) ? selectors.map((selector) => typeof selector === 'string' ? canonicalSelector(selector) : selector) : selectors) as T;
}
/** A route as people and agents read it: `avatar:<id>` → `authorizer:<id>`. */
export function documentedSelector(selector: string): string {
  return selector.startsWith(AVATAR_ROUTE) ? AUTHORIZER_ROUTE + selector.slice(AVATAR_ROUTE.length) : selector;
}
/** Whether a selector names an Authorizer, in any form. */
export const isAuthorizerSelector = (selector: string): boolean => canonicalSelector(selector).startsWith(AVATAR_ROUTE);
