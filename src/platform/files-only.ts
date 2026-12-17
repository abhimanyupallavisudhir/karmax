import type { Capability } from './capabilities.js';

/**
 * Files-only tokens (wiki features/project-files § WebDAV; shared with the
 * macOS File Provider, planned/files-drive P4-1 and P4-2): a personal token
 * whose grant says `files: true` acts as its person in Files and nowhere
 * else. An app password for a WebDAV mount is one; so is the token a desktop
 * app keeps in the keychain for one Finder domain.
 *
 * Two fences, both here so every caller reads one list:
 * - its capabilities are the person's attenuated to `FILES_CAPABILITIES`
 *   (what Files needs to read, write and reach shares), on top of any other
 *   limit the grant names (projects, organization, level);
 * - it opens only the routes Files and its clients use (`filesOnlyRoute`):
 *   everywhere else the gateway takes it as no credential at all (401), so a
 *   leaked app password cannot read tasks, secrets or settings, nor make
 *   another token.
 */

/**
 * What a Files-only token may hold at most. `project:settings:write` is what
 * changing a project's data takes (its top level, data folders, resumable
 * uploads into them: files/changes, files/uploads), so Files can't do without
 * it; what else it opens outside Files, the route fence above shuts, and the
 * one thing beyond files a Files route does with it — keeping an upload as a
 * project secret (files/changes `keep: secret`) — is refused to these tokens
 * (ApplyOptions.maySecret), as it is to share-holders.
 */
export const FILES_CAPABILITIES: Capability[] = [
  'organization:read', 'project:read', 'repository:read', 'project:settings:read', 'project:settings:write', 'merge-into:*',
];

/** Files' own routes (as `SHARED_FILES_ROUTE`, plus the sync feed), the lists a client needs to find its places, and the WebDAV tree. */
const FILES_ONLY_ROUTES: ReadonlyArray<{ methods?: readonly string[]; path: RegExp }> = [
  { path: /^\/api\/projects\/[^/]+\/(?:files(?:\/raw|\/read|\/manifest|\/changes|\/uploads(?:\/[^/]+)?|\/plan|\/activity|\/opens|\/recent|\/search|\/sync)?|bookmarks)$/ },
  { methods: ['GET', 'HEAD'], path: /^\/api\/(?:organizations|projects)$/ },
  { methods: ['GET', 'HEAD'], path: /^\/api\/organizations\/[^/]+\/storage-usage$/ },
  { methods: ['GET', 'HEAD'], path: /^\/api\/files\/shared-with-me(?:\/[^/]+)?$/ },
  { methods: ['GET', 'HEAD'], path: /^\/api\/user\/me$/ },
  { path: /^\/dav(?:\/.*)?$/ },
];

/** Whether a Files-only token opens `method path` (a pathname, no query). */
export function filesOnlyRoute(method: string, path: string): boolean {
  const verb = method.toUpperCase();
  return FILES_ONLY_ROUTES.some((route) => (!route.methods || route.methods.includes(verb)) && route.path.test(path));
}
