import { ROUTE_WORDS } from './route-words.js';

/**
 * A request's route as a template with no ids, names, paths or query in it:
 * `GET /api/tasks/:id`, `POST /api/tasks/:id/review-action`. One template
 * names one route of the gateway, so error reports group by it, a world
 * access names its holder by it, and the latency rollups (wiki
 * ops/diagnostics § Route latency) count by it.
 *
 * The gateway routes with patterns, not a table, so the template is made from
 * the path: a segment is kept only when it is one of the routes' own literal
 * words (src/domain/route-words.ts, read from the routes in src/); any other
 * is `:id`. A person's own names (a repository, a skill, a secret, a file)
 * never survive, and the number of templates is bounded by the routes'.
 */
export type RouteKind = 'api' | 'transfer' | 'web' | 'preview' | 'page';
export interface RouteTemplate { route: string; kind: RouteKind }

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS',
  'PROPFIND', 'PROPPATCH', 'MKCOL', 'COPY', 'MOVE', 'LOCK', 'UNLOCK']);
/** Segments of an API path kept at most; deeper ones are `*`. */
const MAX_SEGMENTS = 8;
/** Routes that move a body of any size, or hold the request open by design
 * (a model's answer, an upload, a download, an export): their time to the
 * first byte is theirs, not the API's, so they are counted apart. */
const TRANSFER_WORDS = new Set(['artifact-content', 'attachments', 'attachment', 'raw', 'uploads', 'resource-uploads', 'export',
  'import', 'file', 'conversation.jsonl', 'model-gateway', 'desktop', 'release-asset']);
/** Paths outside /api that serve a protocol of their own: one template each, whatever follows. */
const PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ['/git/github/', '/git/github/*'], ['/git/', '/git/*'], ['/resource-repositories/', '/resource-repositories/*'],
  ['/dav/', '/dav/*'], ['/preview/', '/preview/*'], ['/share/', '/share/*'], ['/scim/v2/', '/scim/v2/*'], ['/brand/', '/brand/*'],
];

const methodOf = (method: string | undefined) => {
  const upper = (method ?? 'GET').toUpperCase();
  return METHODS.has(upper) ? upper : 'OTHER';
};

/** The template of a request for `pathname` (no query); `preview` when it came to a preview's own host. */
export function routeTemplate(method: string | undefined, pathname: string, options: { preview?: boolean } = {}): RouteTemplate {
  const verb = methodOf(method);
  if (options.preview) return { route: `${verb} (preview)`, kind: 'preview' };
  if (pathname.startsWith('/api/')) {
    const segments = pathname.slice('/api/'.length).split('/');
    const kept: string[] = [];
    let ids = 0;
    for (const raw of segments.slice(0, MAX_SEGMENTS)) {
      if (raw === '' && kept.length === segments.length - 1) break; // a trailing slash
      const word = ROUTE_WORDS.has(raw) ? raw : ':id';
      ids = word === ':id' ? ids + 1 : 0;
      // Two ids in a row is a path or a name of many parts (a profile, a file): it ends the template.
      if (ids > 2) { kept.push('*'); break; }
      kept.push(word);
    }
    if (segments.length > MAX_SEGMENTS && kept.at(-1) !== '*') kept.push('*');
    const route = `/api/${kept.join('/')}`;
    return { route: `${verb} ${route}`, kind: kept.some((word) => TRANSFER_WORDS.has(word)) ? 'transfer' : 'api' };
  }
  if (pathname === '/dav') return { route: `${verb} /dav/*`, kind: 'transfer' };
  for (const [prefix, route] of PREFIXES) if (pathname.startsWith(prefix)) {
    const transfer = prefix.startsWith('/git/') || prefix === '/resource-repositories/' || prefix === '/dav/';
    return { route: `${verb} ${route}`, kind: transfer ? 'transfer' : prefix === '/preview/' ? 'preview' : 'web' };
  }
  // The console's pages and the public site (`/<organization>/<project>/…`, `/pricing`), or a file it serves.
  const asset = /\.[A-Za-z0-9]{1,12}$/.test(pathname);
  return { route: `${verb} ${asset ? '(asset)' : '(page)'}`, kind: 'web' };
}
