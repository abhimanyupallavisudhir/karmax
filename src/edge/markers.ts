/**
 * What an edge Worker's `/` answers first, then `build <BUILD>`: tells a deploy
 * the Worker is live (not Cloudflare's 404 for a route still propagating) and
 * which build serves (src/ops/edge-sync.ts). Kept out of the Workers' entry
 * modules, which must export only their handler: workerd refuses a main module
 * with any other export ("Incorrect type for map entry").
 */
export const EDGE_MARKER = 'tavya resource repositories edge';
export const ARTIFACT_EDGE_MARKER = 'tavya review artifact edge';
