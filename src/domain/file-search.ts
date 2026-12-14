/**
 * Search in Files (wiki planned/files-drive D10 "Search inside files";
 * features/project-files § Search). Pure: how a name or path is keyed for the
 * name index, how a query ranks what it finds, which files have their text
 * indexed, and how a snippet's highlight is carried.
 *
 * The index itself is src/store/file-search.ts; the service that answers a
 * caller (permissions, places, the organization) is src/platform/files-search.ts.
 */

/** Characters of a name kept in its key (a B-tree holds it: PostgreSQL refuses keys over 2,704 bytes). */
export const NAME_KEY_MAX = 200;
/** Characters of a path kept in its B-tree key; longer paths are told apart by the full path, read with the row. */
export const PATH_KEY_MAX = 400;
/** A query longer than this is cut (nobody types more; the index never sees it). */
export const QUERY_MAX = 200;

/** How a result matched, best first: the order the results come in (then the most recently modified first). */
export const MATCH_TIERS = ['exact', 'prefix', 'substring', 'path', 'content'] as const;
export type MatchTier = typeof MATCH_TIERS[number];
export const tierRank = (tier: MatchTier): number => MATCH_TIERS.indexOf(tier);

/** A name or path as the index compares it: Unicode-normalized, case aside. */
export function foldCase(value: string): string {
  return value.normalize('NFC').toLowerCase();
}

/** A name's key: case aside, at most {@link NAME_KEY_MAX} characters (never splitting a surrogate pair). */
export function nameKeyOf(name: string): string {
  return cut(foldCase(name), NAME_KEY_MAX);
}

/** A path's B-tree key: the path itself (case kept), at most {@link PATH_KEY_MAX} characters. */
export function pathKeyOf(path: string): string {
  return cut(path, PATH_KEY_MAX);
}

function cut(value: string, max: number): string {
  if (value.length <= max) return value;
  const end = /[\uD800-\uDBFF]/.test(value[max - 1]!) ? max - 1 : max;
  return value.slice(0, end);
}

/**
 * The keys a folder's subtree spans in a B-tree of {@link pathKeyOf}: every
 * path strictly inside `folder` ('' = the whole place). `'/'` is 0x2F and
 * `'0'` 0x30, so `[folder/, folder0)` is exactly the paths under it in byte
 * order (PostgreSQL's "C" collation, SQLite's BINARY). A folder whose own key
 * is cut is matched on its cut key (`equal`), then by the full path.
 */
export function subtreeRange(folder: string): { from: string; to: string } | { equal: string } | undefined {
  if (folder === '') return undefined;
  const inside = `${folder}/`;
  if (inside.length >= PATH_KEY_MAX) return { equal: pathKeyOf(inside) };
  return { from: inside, to: `${folder}0` };
}

/** The keys of every name starting with `prefix` (already a key): `[prefix, the next prefix)`; none when it can't be told. */
export function prefixRange(prefix: string): { from: string; to: string } | undefined {
  if (!prefix) return undefined;
  const final = [...prefix].at(-1)!;
  const last = final.codePointAt(0)!;
  const size = final.length;
  // The next code point in UTF-8 byte order is the next code point; past the surrogates and U+10FFFF, give up (the caller filters).
  if (last === 0x10ffff || (last >= 0xd7ff && last < 0xe000)) return undefined;
  return { from: prefix, to: prefix.slice(0, prefix.length - size) + String.fromCodePoint(last + 1) };
}

/** A query as the index sees it: trimmed, spaces collapsed, case aside, at most {@link QUERY_MAX} characters. */
export function normalQuery(value: unknown): string {
  if (typeof value !== 'string') return '';
  return cut(foldCase(value).replace(/\s+/g, ' ').trim(), QUERY_MAX);
}

/** `value` for a SQL LIKE with `\` as its escape: `%`, `_` and `\` taken literally. */
export function likeEscape(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * How a file at `path` (inside its place, folder part `folder`, name `name`)
 * matches `query` (a {@link normalQuery}), or undefined. Names never hold '/',
 * so a query with one matches only by path.
 */
export function tierOf(query: string, name: string, path: string): Exclude<MatchTier, 'content'> | undefined {
  const full = foldCase(name);
  if (full === query) return 'exact';
  if (full.startsWith(query)) return 'prefix';
  if (full.includes(query)) return 'substring';
  return foldCase(path).includes(query) ? 'path' : undefined;
}

// ── contents ─────────────────────────────────────────────────────────────────

/** Files larger than this are not read for their text (phase one: plain text). */
export const TEXT_FILE_MAX = 4 * 1024 * 1024;
/** Characters of a file's text kept (and searched): PostgreSQL's tsvector stays far below its 1 MB limit. */
export const TEXT_KEPT_MAX = 512 * 1024;
/**
 * Data resources whose current version holds more than this are names-only
 * unless the project turns contents on for everything (pramana's 200 GB of
 * data is names-only by default): extracting their text would cost CPU at
 * every write and an index ~10–30% of the text's size.
 */
export const DATA_CONTENTS_AUTO_MAX = 10 * 1024 ** 3;

/** What a project indexes the text of: Automatic (repositories, the wiki, data up to the size above), Everything, or names only. */
export type ContentIndexing = 'auto' | 'on' | 'off';
export const CONTENT_INDEXING: readonly ContentIndexing[] = ['auto', 'on', 'off'];

const TEXT_EXTENSIONS = new Set([
  // prose and notes
  'txt', 'text', 'md', 'markdown', 'mdx', 'rst', 'adoc', 'org', 'tex', 'bib', 'log',
  // data
  'csv', 'tsv', 'json', 'jsonl', 'ndjson', 'geojson', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env', 'xml', 'svg', 'html', 'htm', 'sql', 'graphql', 'proto',
  // code
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'vue', 'svelte', 'css', 'scss', 'sass', 'less',
  'py', 'pyi', 'ipynb', 'rb', 'php', 'pl', 'pm', 'lua', 'r', 'jl', 'go', 'rs', 'java', 'kt', 'kts', 'scala', 'groovy', 'gradle', 'swift', 'm', 'mm',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'cs', 'fs', 'fsx', 'vb', 'dart', 'ex', 'exs', 'erl', 'hrl', 'clj', 'cljs', 'edn', 'hs', 'elm', 'ml', 'mli',
  'nim', 'zig', 'v', 'sv', 'vhd', 'lean', 'agda', 'idr', 'coq', 'sol', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd', 'mk', 'cmake', 'nix', 'tf', 'hcl',
  'dockerfile', 'gitignore', 'gitattributes', 'editorconfig', 'properties', 'lock',
]);
const TEXT_NAMES = new Set(['readme', 'license', 'licence', 'copying', 'changelog', 'makefile', 'dockerfile', 'procfile', 'gemfile', 'rakefile', 'notice', 'authors', 'todo']);

/** Whether a file is plain text worth reading for search, by its name and size alone (cheap: decided at write time). */
export function textIndexable(name: string, size: number | undefined): boolean {
  if (size !== undefined && (size <= 0 || size > TEXT_FILE_MAX)) return false;
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot <= 0) return TEXT_NAMES.has(lower) || (dot === 0 && TEXT_EXTENSIONS.has(lower.slice(1)));
  return TEXT_EXTENSIONS.has(lower.slice(dot + 1)) || TEXT_NAMES.has(lower.slice(0, dot));
}

/**
 * Bytes as indexable text, or undefined when they are not text (a NUL in the
 * first 8 KB, or invalid UTF-8). Kept to {@link TEXT_KEPT_MAX} characters.
 */
export function textOf(bytes: Uint8Array): { text: string; truncated: boolean } | undefined {
  const head = bytes.subarray(0, 8192);
  if (head.includes(0)) return undefined;
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch {
    // A cut multi-byte character at the very end of a kept prefix is still text.
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, Math.max(0, bytes.length - 3))); } catch { return undefined; }
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (text.length <= TEXT_KEPT_MAX) return { text, truncated: false };
  return { text: cut(text, TEXT_KEPT_MAX), truncated: true };
}

/**
 * The derivation source of a file's bytes, as C4's derive_jobs names it
 * (src/domain/derivatives.ts `derivedSource`, the same rule): `d-<data content
 * identity>` | `g-<Git blob id>`, hex; undefined for anything else.
 */
export function contentSource(kind: 'data' | 'git', contentId: string | undefined): string | undefined {
  return contentId && /^[0-9a-f]{16,64}$/.test(contentId) ? `${kind === 'data' ? 'd' : 'g'}-${contentId}` : undefined;
}

// ── snippets ─────────────────────────────────────────────────────────────────

/** The marks the databases put around a match in a snippet (never in text: control characters). */
export const SNIPPET_OPEN = '\u0002', SNIPPET_CLOSE = '\u0003';

/** A snippet as the API answers it: pieces of text, the matches marked. */
export type SnippetPart = { text: string; match?: true };

export function snippetParts(marked: string): SnippetPart[] {
  const out: SnippetPart[] = [];
  let at = 0;
  while (at < marked.length) {
    const open = marked.indexOf(SNIPPET_OPEN, at);
    if (open < 0) { push(out, marked.slice(at)); break; }
    push(out, marked.slice(at, open));
    const close = marked.indexOf(SNIPPET_CLOSE, open + 1);
    const end = close < 0 ? marked.length : close;
    push(out, marked.slice(open + 1, end), true);
    at = end + 1;
  }
  return out;
}

function push(out: SnippetPart[], text: string, match?: true) {
  const clean = text.replace(/[\u0000-\u0008\u000b-\u001f]/g, '').replace(/\s+/g, ' ');
  if (!clean) return;
  const last = out.at(-1);
  if (last && !last.match === !match) last.text += clean;
  else out.push(match ? { text: clean, match } : { text: clean });
}

/** The words of a content query, for the databases' full-text search: runs of letters and digits (every sign splits, as in the index), each at most 64 characters. */
export function contentWords(query: string): string[] {
  return [...new Set((query.match(/[\p{L}\p{N}]+/gu) ?? []).map((word) => word.slice(0, 64)))].slice(0, 12);
}

/** The search term naming an organization in its texts' index: its postings are intersected with the query's (task-history's scope token). */
export const organizationToken = (organizationId: string): string => `o${organizationId.toLowerCase().replace(/[^a-z0-9]/g, '')}`;

// ── paths ────────────────────────────────────────────────────────────────────

/** Segment-wise order of two paths: the order a depth-first walk of sorted folders visits them. */
export function comparePaths(a: string, b: string): number {
  const left = a ? a.split('/') : [], right = b ? b.split('/') : [];
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] !== right[i]) return left[i]! < right[i]! ? -1 : 1;
  }
  return left.length - right.length;
}

/** Whether `inner` is `outer` or inside it ('' holds everything). */
export function within(inner: string, outer: string): boolean {
  return outer === '' || inner === outer || inner.startsWith(`${outer}/`);
}

export const parentOf = (path: string): string => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
export const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);
