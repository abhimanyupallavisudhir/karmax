/**
 * The permission engine (engine.ts) with every rule registered, one per
 * service graph: the gateway, the API and the activities share it, so its
 * measured cost and shadow counts are the whole process's.
 */
import type { Store } from '../../store/db.js';
import type { AuthorizationService } from '../authorization.js';
import type { TokenAuthority } from '../tokens.js';
import { AuthorizationEngine } from './engine.js';
import { registerRules } from './rules/index.js';

export { AuthorizationEngine, refusalText, describePrincipal, shadowEnabled, type Scope, type CapabilityCheck } from './engine.js';
export type { Decision, Reason } from './decision.js';
export { explainText } from './decision.js';
export type { Principal, PrincipalKind, PublicPrincipal, AnyPrincipal } from './principal.js';
export { PUBLIC_PRINCIPAL, isPublicPrincipal } from './principal.js';
export { PUBLIC_READ, type PublicReadAction } from './rules/public.js';

const engines = new WeakMap<TokenAuthority, WeakMap<object, AuthorizationEngine>>();
const NO_STORE = {};

/** The engine for these services (made once, then shared). */
export function engineFor(deps: { store?: Store; tokens: TokenAuthority; authorization?: AuthorizationService }): AuthorizationEngine {
  let byStore = engines.get(deps.tokens);
  if (!byStore) engines.set(deps.tokens, byStore = new WeakMap());
  const key = deps.store ?? NO_STORE;
  let engine = byStore.get(key);
  if (!engine || (deps.authorization && engine.deps.authorization !== deps.authorization)) {
    engine = registerRules(new AuthorizationEngine({ store: deps.store, tokens: deps.tokens, authorization: deps.authorization }));
    byStore.set(key, engine);
  }
  return engine;
}
