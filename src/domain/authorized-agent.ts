/**
 * The words people and agents use for an authorized agent: a task others call
 * in, whose forks act with its authorization (wiki features/avatars). It was
 * called "Avatār" until task #1316 (2026-12-07); the code, the API (`params.avatar`,
 * `decides: 'avatar'`, `/api/projects/:id/avatars`), kv keys, event types and
 * token principals (`avatar:<id>`) keep that name, as the code keeps `judge`.
 *
 * What people type has a documented form and the old one, both read forever:
 * a route `authorized-agent:<task id>` (stored as `avatar:<task id>`) and the
 * search facet `is:authorized-agent` (also `is:avatar`). Renaming the word again
 * is `scripts/rename-term.mjs` for the prose and these constants for the forms.
 */
export const AUTHORIZED_AGENT_ROUTE = 'authorized-agent:';
/** The stored, canonical route prefix, also the principal of an authorized agent's forks. */
export const AVATAR_ROUTE = 'avatar:';
/** The documented search facet (`is:authorized-agent`); `avatar` stays an alias. */
export const AUTHORIZED_AGENT_FACET = 'authorized-agent';
export const AVATAR_FACET = 'avatar';

/** A route as tavya stores and checks it: `authorized-agent:<id>` → `avatar:<id>`. */
export function canonicalSelector(selector: string): string {
  return selector.toLowerCase().startsWith(AUTHORIZED_AGENT_ROUTE)
    ? AVATAR_ROUTE + selector.slice(AUTHORIZED_AGENT_ROUTE.length) : selector;
}
export function canonicalSelectors<T extends string[] | undefined>(selectors: T): T {
  return (Array.isArray(selectors) ? selectors.map((selector) => typeof selector === 'string' ? canonicalSelector(selector) : selector) : selectors) as T;
}
/** A route as people and agents read it: `avatar:<id>` → `authorized-agent:<id>`. */
export function documentedSelector(selector: string): string {
  return selector.startsWith(AVATAR_ROUTE) ? AUTHORIZED_AGENT_ROUTE + selector.slice(AVATAR_ROUTE.length) : selector;
}
/** Whether a selector names an authorized agent, in either form. */
export const isAuthorizedAgentSelector = (selector: string): boolean => canonicalSelector(selector).startsWith(AVATAR_ROUTE);
