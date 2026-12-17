import { DAV, DavXmlError, child, elements, emptyElement, escapeXml, type XmlElement } from './dav-xml.js';

/**
 * WebDAV's rules that need nothing but the request (RFC 4918): headers, the
 * If header and its evaluation, the names a desktop leaves behind, and the
 * shapes of answers. Wiki features/project-files § WebDAV. The gateway's
 * adapter (src/gateway/webdav.ts) applies them over Files' own routes.
 */

export const DAV_PREFIX = '/dav';
/** What "Shared with me" is called inside an organization's folder (as on the Files page). */
export const SHARED_FOLDER = 'Shared with me';

/** A project's folder name: its slug as the Files page and its URLs say it (web/app.js `slugify`, kept identical). */
export function projectFolder(name: string): string {
  return String(name || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'item';
}

export type Depth = '0' | '1' | 'infinity';

/** `Depth`, or `fallback` when absent; undefined when it is not one of the three. */
export function parseDepth(value: string | string[] | undefined, fallback: Depth): Depth | undefined {
  if (value === undefined) return fallback;
  const text = String(value).trim().toLowerCase();
  return text === '0' || text === '1' || text === 'infinity' ? text : undefined;
}

/** Lock timeouts: what a client asks (`Second-n`, `Infinite`) within these bounds (seconds). */
export const LOCK_TIMEOUT = { default: 600, max: 3600, min: 1 } as const;

export function parseTimeout(value: string | string[] | undefined): number {
  for (const part of String(value ?? '').split(',').map((one) => one.trim().toLowerCase())) {
    if (part === 'infinite') return LOCK_TIMEOUT.max;
    const seconds = /^second-(\d{1,10})$/.exec(part);
    if (seconds) return Math.max(LOCK_TIMEOUT.min, Math.min(LOCK_TIMEOUT.max, Number(seconds[1])));
  }
  return LOCK_TIMEOUT.default;
}

/** A path's segments under `/dav`, each decoded; undefined for anything else (or `..`, `.`, an empty segment inside). */
export function davSegments(pathname: string): string[] | undefined {
  if (pathname !== DAV_PREFIX && !pathname.startsWith(`${DAV_PREFIX}/`)) return undefined;
  const rest = pathname.slice(DAV_PREFIX.length).replace(/^\/+/, '').replace(/\/+$/, '');
  if (!rest) return [];
  const out: string[] = [];
  for (const raw of rest.split('/')) {
    let part: string;
    try { part = decodeURIComponent(raw); } catch { return undefined; }
    // A backslash is no part of a name: Files reads it as a folder separator, so `a\\b` would be `a/b` past its locks.
    if (!part || part === '.' || part === '..' || part.includes('/') || part.includes('\\') || part.includes('\0')) return undefined;
    out.push(part);
  }
  return out;
}

/** The href of `segments` (a folder ends in `/`). */
export function davHref(segments: readonly string[], folder: boolean): string {
  const path = segments.map((part) => encodeURIComponent(part).replace(/%40/g, '@').replace(/%2C/g, ',').replace(/%3A/g, ':')).join('/');
  return `${DAV_PREFIX}/${path}${folder && path ? '/' : ''}`;
}

/** `Destination` as segments under `/dav` on this host; undefined when it is elsewhere or not a path of ours. */
export function destinationSegments(value: string | string[] | undefined, host: string | undefined): string[] | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  let url: URL;
  try { url = new URL(value.trim(), `http://${host ?? 'localhost'}`); } catch { return undefined; }
  // A proxy in front may say https while this server hears http: the host decides.
  if (host && url.host.toLowerCase() !== host.toLowerCase()) return undefined;
  return davSegments(url.pathname);
}

// ── the If header (RFC 4918 §10.4) ────────────────────────────────────────

export interface IfCondition { not: boolean; token?: string; etag?: string }
export interface IfList { resource?: string; conditions: IfCondition[] }

/** Parse an If header into its lists (a tagged list names its resource's path). Throws DavXmlError when malformed (→ 400). */
export function parseIf(value: string): IfList[] {
  const lists: IfList[] = [];
  let i = 0;
  let resource: string | undefined;
  let tagged: boolean | undefined;
  const space = () => { while (i < value.length && /\s/.test(value[i]!)) i++; };
  for (;;) {
    space();
    if (i >= value.length) break;
    if (value[i] === '<') {
      const end = value.indexOf('>', i);
      if (end < 0) throw new DavXmlError('If: unterminated resource tag');
      if (tagged === false) throw new DavXmlError('If: tagged and untagged lists mixed');
      tagged = true;
      const ref = value.slice(i + 1, end);
      try { resource = new URL(ref, 'http://localhost').pathname; } catch { throw new DavXmlError('If: bad resource tag'); }
      i = end + 1;
      continue;
    }
    if (value[i] !== '(') throw new DavXmlError('If: expected a list');
    if (tagged === undefined) tagged = false;
    i++;
    const conditions: IfCondition[] = [];
    for (;;) {
      space();
      if (value[i] === ')') { i++; break; }
      let not = false;
      if (/^not\b/i.test(value.slice(i, i + 4)) && /\s|<|\[/.test(value[i + 3] ?? '')) { not = true; i += 3; space(); }
      if (value[i] === '<') {
        const end = value.indexOf('>', i);
        if (end < 0) throw new DavXmlError('If: unterminated state token');
        conditions.push({ not, token: value.slice(i + 1, end).trim() });
        i = end + 1;
      } else if (value[i] === '[') {
        const end = value.indexOf(']', i);
        if (end < 0) throw new DavXmlError('If: unterminated entity tag');
        conditions.push({ not, etag: value.slice(i + 1, end).trim().replace(/^W\//, '') });
        i = end + 1;
      } else throw new DavXmlError('If: expected a state token or an entity tag');
    }
    if (!conditions.length) throw new DavXmlError('If: an empty list');
    lists.push({ ...(resource !== undefined ? { resource } : {}), conditions });
  }
  if (!lists.length) throw new DavXmlError('If: no lists');
  return lists;
}

/** Every lock token an If header names: each counts as submitted (RFC 4918 §10.4.1), `Not` or not. */
export function submittedTokens(lists: readonly IfList[]): string[] {
  return [...new Set(lists.flatMap((list) => list.conditions.flatMap((condition) => condition.token ? [condition.token] : [])))];
}

/** What a list is evaluated against: a resource's entity tag (quoted) and the lock tokens covering it. */
export interface IfState { etag?: string; tokens: readonly string[] }

/**
 * Whether the header holds: some list is true for its resource (untagged
 * lists: the request's). A list is true when every condition is.
 */
export async function evaluateIf(lists: readonly IfList[], requestPath: string, state: (path: string) => Promise<IfState>): Promise<boolean> {
  const known = new Map<string, Promise<IfState>>();
  const of = (path: string) => known.get(path) ?? known.set(path, state(path)).get(path)!;
  for (const list of lists) {
    const target = list.resource ?? requestPath;
    const current = await of(target);
    let holds = true;
    for (const condition of list.conditions) {
      const matched = condition.token !== undefined ? current.tokens.includes(condition.token)
        : current.etag !== undefined && condition.etag === current.etag;
      if (matched === condition.not) { holds = false; break; }
    }
    if (holds) return true;
  }
  return false;
}

// ── what desktops leave behind ───────────────────────────────────────────

/**
 * Names Finder and Explorer write for themselves: view settings
 * (`.DS_Store`, `desktop.ini`), AppleDouble metadata (`._name`), thumbnail
 * caches (`Thumbs.db`) and Office's owner files (`~$name`). WebDAV takes them
 * and keeps nothing (wiki features/project-files § WebDAV, trade-offs): a
 * write answers as done, a read answers that nothing is there, and nothing
 * reaches Files, Git or a task.
 */
export function desktopJunk(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === '.ds_store' || lower === 'thumbs.db' || lower === 'desktop.ini' || lower === '.localized'
    || name.startsWith('._') || name.startsWith('~$');
}

// ── answers ──────────────────────────────────────────────────────────────

export const XML_HEAD = '<?xml version="1.0" encoding="utf-8"?>\n';

export function httpDate(epochMs: number): string { return new Date(epochMs).toUTCString(); }

/** RFC 3339, for creationdate. */
export function isoDate(epochMs: number): string { return new Date(epochMs).toISOString().replace(/\.\d{3}Z$/, 'Z'); }

/** An error body with one precondition element (e.g. `propfind-finite-depth`, `lock-token-submitted`). */
export function davError(condition: string, inner = ''): string {
  return `${XML_HEAD}<D:error xmlns:D="DAV:"><D:${condition}>${inner}</D:${condition}></D:error>`;
}

/** A propstat group: properties (each a whole element, as `propXml` or a stored dead property writes it) of one status. */
export function propstat(status: string, props: readonly string[]): string {
  if (!props.length) return '';
  return `<D:propstat><D:prop>${props.join('')}</D:prop><D:status>HTTP/1.1 ${status}</D:status></D:propstat>`;
}

/** A property's name alone (propname answers, and those not found). */
export function propName(ns: string, name: string): string {
  return ns === DAV ? `<D:${name}/>` : emptyElement(ns, name);
}

/** `<name>value</name>` in its namespace; DAV: properties use the answer's `D:` prefix. */
export function propXml(ns: string, name: string, xml: string): string {
  if (ns === DAV) return `<D:${name}>${xml}</D:${name}>`;
  return ns ? `<x:${name} xmlns:x="${escapeXml(ns)}">${xml}</x:${name}>` : `<${name} xmlns="">${xml}</${name}>`;
}

export const MULTISTATUS_OPEN = `${XML_HEAD}<D:multistatus xmlns:D="DAV:">`;
export const MULTISTATUS_CLOSE = '</D:multistatus>';

export function response(href: string, body: string): string {
  return `<D:response><D:href>${escapeXml(href)}</D:href>${body}</D:response>`;
}

export function statusResponse(href: string, status: string, extra = ''): string {
  return `<D:response><D:href>${escapeXml(href)}</D:href><D:status>HTTP/1.1 ${status}</D:status>${extra}</D:response>`;
}

/** What a PROPFIND asks for. */
export type PropfindRequest = { kind: 'allprop'; include: Array<{ ns: string; name: string }> } | { kind: 'propname' }
  | { kind: 'prop'; props: Array<{ ns: string; name: string }> };

export function propfindRequest(root: XmlElement | undefined): PropfindRequest {
  if (!root) return { kind: 'allprop', include: [] };
  if (root.ns !== DAV || root.name !== 'propfind') throw new DavXmlError('Expected a DAV:propfind');
  const items = elements(root).filter((el) => el.ns === DAV);
  if (items.some((el) => el.name === 'propname')) return { kind: 'propname' };
  const prop = items.find((el) => el.name === 'prop');
  if (items.some((el) => el.name === 'allprop')) {
    const include = child(root, DAV, 'include');
    return { kind: 'allprop', include: include ? elements(include).map((el) => ({ ns: el.ns, name: el.name })) : [] };
  }
  if (prop) return { kind: 'prop', props: elements(prop).map((el) => ({ ns: el.ns, name: el.name })) };
  throw new DavXmlError('A propfind asks for allprop, propname or prop');
}

/** A PROPPATCH's instructions in document order. */
export type PropertyUpdate = Array<{ op: 'set'; ns: string; name: string; value: XmlElement } | { op: 'remove'; ns: string; name: string }>;

export function propertyUpdate(root: XmlElement): PropertyUpdate {
  if (root.ns !== DAV || root.name !== 'propertyupdate') throw new DavXmlError('Expected a DAV:propertyupdate');
  const out: PropertyUpdate = [];
  for (const instruction of elements(root)) {
    if (instruction.ns !== DAV || (instruction.name !== 'set' && instruction.name !== 'remove')) continue;
    const prop = child(instruction, DAV, 'prop');
    if (!prop) throw new DavXmlError(`${instruction.name} without a prop`);
    for (const el of elements(prop))
      out.push(instruction.name === 'set' ? { op: 'set', ns: el.ns, name: el.name, value: el } : { op: 'remove', ns: el.ns, name: el.name });
  }
  if (!out.length) throw new DavXmlError('A propertyupdate changes nothing');
  return out;
}

/** A LOCK's body: scope, and the owner as the client wrote it (XML, echoed back in lockdiscovery). */
export function lockRequest(root: XmlElement): { scope: 'exclusive' | 'shared'; owner?: string } {
  if (root.ns !== DAV || root.name !== 'lockinfo') throw new DavXmlError('Expected a DAV:lockinfo');
  const scope = child(root, DAV, 'lockscope');
  const type = child(root, DAV, 'locktype');
  if (!scope || !type || !child(type, DAV, 'write')) throw new DavXmlError('A lock is a write lock with a scope');
  const shared = !!child(scope, DAV, 'shared');
  if (!shared && !child(scope, DAV, 'exclusive')) throw new DavXmlError('lockscope is exclusive or shared');
  const owner = child(root, DAV, 'owner');
  return { scope: shared ? 'shared' : 'exclusive', ...(owner ? { owner: ownerXml(owner) } : {}) };
}

function ownerXml(owner: XmlElement): string {
  // Kept as the client wrote it: text, or an href.
  return owner.children.map((node) => typeof node === 'string' ? escapeXml(node)
    : node.ns === DAV && node.name === 'href' ? `<D:href>${escapeXml(node.children.filter((c) => typeof c === 'string').join(''))}</D:href>` : '').join('');
}

/** Content types by extension for GET (a mount opens files in their own applications). */
const TYPES: Record<string, string> = {
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', tsv: 'text/tab-separated-values', html: 'text/html', htm: 'text/html', css: 'text/css',
  js: 'text/javascript', mjs: 'text/javascript', json: 'application/json', xml: 'application/xml', yaml: 'application/yaml', yml: 'application/yaml',
  pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip', tar: 'application/x-tar', '7z': 'application/x-7z-compressed',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', heic: 'image/heic', tif: 'image/tiff', tiff: 'image/tiff',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', flac: 'audio/flac',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet',
};

/** PROPFIND's `getcontenttype`: what a file is, by its extension (rclone's MimeType). Only a description: GET serves the
 * bytes with Files' own type and safety headers (an active document sandboxed), never this. */
export function contentType(name: string): string {
  const dot = name.lastIndexOf('.');
  return (dot > 0 ? TYPES[name.slice(dot + 1).toLowerCase()] : undefined) ?? 'application/octet-stream';
}
