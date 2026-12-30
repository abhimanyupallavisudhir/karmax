import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import type http from 'node:http';
import { MIME } from '../store/artifact-mime.js';
import { artifactEdgeOrigin } from './artifact-urls.js';
import { REPORTING_ENDPOINTS } from '../platform/browser-crashes.js';

/**
 * The console has no build step, so the gateway itself is its asset server:
 * validators, compression and framing protection live here.
 */

const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);

type Encoding = 'br' | 'gzip';

/** Text formats worth compressing; fonts and images are compressed already. */
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.cjs', '.css', '.svg', '.json', '.txt', '.webmanifest', '.map', '.md']);
/** Below this, compression costs more than the bytes it saves. */
const MIN_COMPRESS_BYTES = 1024;
/** The console's own test suites live beside it (`web/*.test.cjs`) but are not part of it. */
const UNPUBLISHED = /\.test\.cjs$/;

/** The one third-party script source: the pinned MathJax release, whose every
 *  file web/markdown.js also integrity-checks. */
export const MATHJAX_SCRIPT_SOURCE = 'https://cdn.jsdelivr.net/npm/mathjax@3.2.2/es5/';

/** A shared snapshot of project files (/share/files/…, web/shared-files.js):
 *  no sign-in, its own reads only. A PDF is drawn by pdf.js, whose worker
 *  (/vendor/pdfjs) comes from this origin. */
export const SHARED_FILES_CONTENT_SECURITY_POLICY = `default-src 'none'; script-src 'self' ${MATHJAX_SCRIPT_SOURCE}; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' blob:; media-src 'self'; worker-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;

/** The console shell's policy for a request to `host`. Script runs only from
 *  this origin and the pinned MathJax path: no inline script, no eval.
 *  Agent-authored documents (review HTML, HTML artifacts) are separate responses
 *  with their own sandbox policy, because a srcdoc or blob: document would
 *  inherit this one. */
export function consoleContentSecurityPolicy(host?: string, edge = artifactEdgeOrigin()): string {
  // Older Safari does not match ws: or wss: against 'self', so the console's
  // own socket is named (ws: only ever loads from a plain-http install; https
  // pages refuse it as mixed content). The Host header is the requester's to
  // choose, so only a bare host[:port] is trusted into the policy.
  const socket = host && /^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i.test(host) ? ` wss://${host} ws://${host}` : '';
  // Saved Review files come from the artifact edge, another origin: the viewer
  // plays, frames and (for text) reads them from there.
  const files = edge ? ` ${edge}` : '';
  return [
    "default-src 'self'",
    // Without KARMAX_PREVIEW_ORIGIN, live previews are served under /preview/ on
    // this origin, so their scripts count as 'self'; set it to contain them.
    `script-src 'self' ${MATHJAX_SCRIPT_SOURCE}`,
    `connect-src 'self'${socket}${files}`,
    // The console and MathJax style elements directly; styles cannot run script.
    "style-src 'self' 'unsafe-inline'",
    // Profile pictures come from the sign-in provider; previews are blob: URLs.
    "img-src 'self' data: blob: https:",
    `media-src 'self' blob:${files}`,
    // A PDF artifact opens as a blob: document, which inherits this policy.
    'object-src blob:',
    // qr-scanner decodes in a worker built from a blob; older Safari reads
    // child-src for workers and ignores worker-src.
    "worker-src 'self' blob:",
    "child-src 'self' blob:",
    `frame-src 'self' blob:${files}`,
    "base-uri 'none'",
    // Creating the shared GitHub App posts its manifest to GitHub.
    "form-action 'self' https://github.com",
    // The console is a surface of one-click approvals (Review, spending,
    // credential grants): another site must never frame it (clickjacking).
    "frame-ancestors 'self'",
  ].join('; ');
}

/** The policy with no socket host named (every browser but older Safari). */
export const CONSOLE_CONTENT_SECURITY_POLICY = consoleContentSecurityPolicy();

const SERVICE_WORKER = 'service-worker.js';
/**
 * A service worker runs under its own script's policy. Without one, tavya.io's
 * proxy gives every answer that has none `default-src 'none'` (deploy/Caddyfile),
 * so the offline shell's fetches were all refused and the desktop app opened
 * its offline page from its second launch on (task #1079). Same origin only:
 * the console's own files, and the notification icon.
 */
export const SERVICE_WORKER_CONTENT_SECURITY_POLICY =
  "default-src 'none'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/**
 * pdf.js parses a PDF in a module worker (web/pdf-view.js), which runs under
 * its own script's policy where the browser follows CSP3, and tavya.io's proxy
 * gives an answer without one `default-src 'none'`. The worker loads its image
 * decoders' JS fallbacks from this origin and compiles their WASM; everything
 * else it needs (the PDF, CMaps, fonts, the WASM bytes) the page fetches for it.
 */
export const PDF_WORKER = 'vendor/pdfjs/pdf.worker.min.mjs';
export const PDF_WORKER_CONTENT_SECURITY_POLICY =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/** `host` is the request's Host header, for the console shell's policy. */
export function staticAssetHeaders(file: string, host?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
    // The console has no build step or content-hashed asset names, so a cached
    // app.js can keep running old UI code after a deploy. Force revalidation
    // (cheap: every response carries an ETag), except at an address naming the
    // content, as the shell's are, and of fonts and media (cacheControl); the
    // service worker deliberately follows the network response instead of
    // maintaining a second application cache.
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
  };
  if (path.extname(file) === '.html') {
    headers['content-security-policy'] = path.basename(file) === 'paddle-checkout.html'
      ? "default-src 'none'; script-src 'self' https://cdn.paddle.com; connect-src 'self' https://*.paddle.com; frame-src https://*.paddle.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://*.paddle.com; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
      : consoleContentSecurityPolicy(host);
    headers['x-frame-options'] = 'SAMEORIGIN';
    // Where the browser reports this page crashing ("Aw, Snap!"): src/platform/browser-crashes.ts.
    headers['reporting-endpoints'] = REPORTING_ENDPOINTS;
  } else if (path.basename(file) === SERVICE_WORKER) {
    headers['content-security-policy'] = SERVICE_WORKER_CONTENT_SECURITY_POLICY;
  } else if (file.split(path.sep).join('/').endsWith(`/${PDF_WORKER}`)) {
    headers['content-security-policy'] = PDF_WORKER_CONTENT_SECURITY_POLICY;
  }
  return headers;
}

/** The best encoding the client accepts, by its `Accept-Encoding` q-values. */
export function preferredEncoding(acceptEncoding: string | undefined): Encoding | undefined {
  const quality = new Map<string, number>();
  for (const part of (acceptEncoding ?? '').toLowerCase().split(',')) {
    const [name, ...params] = part.split(';').map((token) => token.trim());
    if (!name) continue;
    const q = params.find((param) => param.startsWith('q='));
    quality.set(name, q ? Number(q.slice(2)) : 1);
  }
  const accepts = (name: Encoding) => (quality.get(name) ?? quality.get('*') ?? 0) > 0;
  return accepts('br') ? 'br' : accepts('gzip') ? 'gzip' : undefined;
}

interface StaticFile { mtimeMs: number; size: number; data: Buffer; revision: string }
const files = new Map<string, StaticFile>();
const encoded = new Map<string, Promise<Buffer>>();
/** A deploy restarts the process; this only bounds `npm run dev` edit churn. */
const MAX_ENCODED = 400;

function revisionOf(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

async function readFile(file: string): Promise<StaticFile> {
  const stat = await fs.promises.stat(file);
  const cached = files.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
  const data = await fs.promises.readFile(file);
  const entry = { mtimeMs: stat.mtimeMs, size: stat.size, data, revision: revisionOf(data) };
  files.set(file, entry);
  return entry;
}

function encode(data: Buffer, revision: string, encoding: Encoding): Promise<Buffer> {
  const key = `${revision}:${encoding}`;
  let pending = encoded.get(key);
  if (!pending) {
    if (encoded.size >= MAX_ENCODED) encoded.clear();
    pending = encoding === 'br'
      ? brotli(data, { params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 9,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length,
      } })
      : gzip(data, { level: 9 });
    // A failed compression is retried on the next request, not cached.
    pending.catch(() => encoded.delete(key));
    encoded.set(key, pending);
  }
  return pending;
}

/** A content revision for the no-build console, used by already-open tabs to
 * notice that a deploy replaced the JavaScript they are currently executing. */
export function staticAssetRevision(file: string): string | undefined {
  try {
    const stat = fs.statSync(file);
    const cached = files.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.revision;
    const data = fs.readFileSync(file);
    const entry = { mtimeMs: stat.mtimeMs, size: stat.size, data, revision: revisionOf(data) };
    files.set(file, entry);
    return entry.revision;
  } catch {
    // Minimal/test gateways may intentionally have no console static directory.
    return undefined;
  }
}

/** How much of a file's revision its versioned address (`?v=`) carries. */
const VERSION_LENGTH = 16;

/**
 * The console's script and its stylesheet are one build (task #1312). A page
 * running app.js with any other stylesheet — one a browser kept from an older
 * release, or none — draws every newer feature as grey browser buttons, and
 * nothing on the page could tell. So both files are served stamped with the
 * build they belong to, a hash of the two together: app.js's
 * `'__CONSOLE_BUILD__'` becomes the build, styles.css's `--tavya-build`
 * names it, and both are addressed by it (`/app.js?v=<build>`,
 * `/styles.css?v=<build>`). The script compares the two as it starts and
 * heals the page (web/app.js `// ── One build`). A server stamps whatever it
 * serves; a fixture serving the raw files leaves both unstamped, and the
 * script then checks nothing.
 */
export const CONSOLE_BUILD_FILES = ['app.js', 'styles.css'] as const;
export const CONSOLE_BUILD_PLACEHOLDER = '__CONSOLE_BUILD__';
interface ConsoleBuild { key: string; id: string; files: Map<string, StaticFile> }
const builds = new Map<string, ConsoleBuild>();

/** The build `root`'s console files make, with each file as served (stamped). */
export function consoleBuild(root: string): { id: string; files: ReadonlyMap<string, StaticFile> } | undefined {
  const sources: StaticFile[] = [];
  for (const name of CONSOLE_BUILD_FILES) {
    const file = path.join(root, name);
    if (!staticAssetRevision(file)) return undefined;
    sources.push(files.get(file)!);
  }
  const key = sources.map((source) => source.revision).join(':');
  const known = builds.get(root);
  if (known?.key === key) return known;
  const id = crypto.createHash('sha256').update(key).digest('hex').slice(0, VERSION_LENGTH);
  const stamped = new Map(CONSOLE_BUILD_FILES.map((name, i) => {
    const data = Buffer.from(sources[i]!.data.toString('utf8').replaceAll(CONSOLE_BUILD_PLACEHOLDER, id));
    return [name, { mtimeMs: sources[i]!.mtimeMs, size: sources[i]!.size, data, revision: revisionOf(data) }] as const;
  }));
  const build = { key, id, files: stamped };
  builds.set(root, build);
  return build;
}

/** `file` as `root` serves it, and the version its address must name. */
function servedAsset(root: string | undefined, file: string, source: StaticFile): { file: StaticFile; version: string } {
  const name = root ? path.relative(root, file) : '';
  const build = (CONSOLE_BUILD_FILES as readonly string[]).includes(name) ? consoleBuild(root!) : undefined;
  const stamped = build?.files.get(name);
  return stamped && stamped.mtimeMs === source.mtimeMs && stamped.size === source.size
    ? { file: stamped, version: build!.id }
    : { file: source, version: source.revision.slice(0, VERSION_LENGTH) };
}
/** The shell's guard (web/release-check.js) reloads a page whose files are not
 *  all of one release. It must run whatever page names it, so any version of
 *  its address answers with the current file; it does the same in every release. */
const ANY_RELEASE = new Set(['release-check.js']);
/** The shell's own scripts and styles, at addresses naming their content, so a
 *  browser keeps them until a release changes them (serveStaticAsset). */
export function versionedAssets(root: string, html: string): string {
  return html.replace(/(<(?:script|link rel="stylesheet")[^>]*? (?:src|href)=")(\/[\w.-]+\.(?:js|css))"/g, (tag, open: string, asset: string) => {
    const file = path.join(root, asset);
    if (!staticAssetRevision(file)) return tag;
    return `${open}${asset}?v=${servedAsset(root, file, files.get(file)!).version}"`;
  });
}

/** Files at unversioned addresses that rarely change and break nothing when a day
 *  old. Not brand/: an installation changes its icon at the same address. */
const STEADY = /^(?:fonts|media)\//;
function cacheControl(root: string | undefined, file: string, version: string | null, current: string): string | undefined {
  // Only the very content the address names: a page from before a release
  // never fixes new content under its old address, or the reverse.
  if (version) return version === current ? 'public, max-age=31536000, immutable' : undefined;
  return root && STEADY.test(path.relative(root, file).split(path.sep).join('/')) ? 'public, max-age=86400, stale-while-revalidate=604800' : undefined;
}

/** Whether `file` is a real file inside `root` (anything else gets the SPA shell). */
export async function assetExists(root: string, file: string): Promise<boolean> {
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  return fs.promises.stat(file).then((stat) => stat.isFile(), () => false);
}

/** Files under the console directory that are not part of the console. */
export function unpublishedAsset(file: string): boolean {
  return UNPUBLISHED.test(file);
}

/**
 * Serve one console asset. `transform` rewrites the body per request (the
 * installation's name in the HTML shell); validators always describe the bytes
 * actually sent, and each encoding has its own (RFC 9110 §8.8.3). `status`
 * and `headers` answer for the URL rather than the file (a public page that
 * does not exist, its canonical URL, whether to index it).
 */
export async function serveStaticAsset(
  req: http.IncomingMessage | undefined,
  res: http.ServerResponse,
  file: string,
  transform?: (data: Buffer) => Buffer | Promise<Buffer>,
  { status = 200, headers: extra = {}, root }: { status?: number; headers?: Record<string, string>; root?: string } = {},
): Promise<void> {
  const served = servedAsset(root, file, await readFile(file));
  const source = served.file;
  const data = transform ? await transform(source.data) : source.data;
  const revision = transform ? revisionOf(data) : source.revision;
  const headers = { ...staticAssetHeaders(file, req?.headers.host), ...extra };
  const extension = path.extname(file);
  if (root && status === 200 && !transform && extension !== '.html' && path.basename(file) !== SERVICE_WORKER) {
    const version = new URLSearchParams((req?.url ?? '').split('?')[1] ?? '').get('v');
    const versioned = (extension === '.js' || extension === '.css') && !!version;
    // An address naming content this release does not have is not answered
    // with what it has: a page from an earlier release (Back, a restored tab,
    // the apps' offline shell) would run this release's script with its own
    // release's stylesheet, or the reverse — new features drawn as bare grey
    // buttons (task #1275). The page's guard reloads it instead.
    if (versioned && version !== served.version && !ANY_RELEASE.has(path.basename(file))) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      return void res.end(req?.method === 'HEAD' ? undefined : 'Not in this release: reload the page.\n');
    }
    headers['cache-control'] = cacheControl(root, file, versioned ? version : null, served.version) ?? headers['cache-control']!;
  }
  const compressible = COMPRESSIBLE.has(path.extname(file)) && data.length >= MIN_COMPRESS_BYTES;
  const encoding = compressible ? preferredEncoding(req?.headers['accept-encoding']) : undefined;
  if (compressible) headers.vary = 'accept-encoding';
  const etag = `"${revision.slice(0, 32)}${encoding ? `-${encoding}` : ''}"`;
  headers.etag = etag;
  const matches = String(req?.headers['if-none-match'] ?? '')
    .split(',').map((tag) => tag.trim().replace(/^W\//, ''))
    .some((tag) => tag === etag || tag === '*');
  if (matches && status === 200) {
    res.writeHead(304, headers);
    return void res.end();
  }
  // Media and other uncompressed files answer byte ranges: Safari plays a
  // <video> only from a server that does, and every browser seeks with them.
  // One range per request (what players ask for); a changed file (If-Range)
  // is sent whole.
  if (!compressible && status === 200) {
    headers['accept-ranges'] = 'bytes';
    const ifRange = String(req?.headers['if-range'] ?? '');
    const range = req?.headers.range && (!ifRange || ifRange.replace(/^W\//, '') === etag) ? byteRange(req.headers.range, data.length) : undefined;
    if (range === 'unsatisfiable') {
      res.writeHead(416, { ...headers, 'content-range': `bytes */${data.length}`, 'content-length': '0' });
      return void res.end();
    }
    if (range) {
      const [start, end] = range;
      res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${data.length}`, 'content-length': String(end - start + 1) });
      return void res.end(req?.method === 'HEAD' ? undefined : data.subarray(start, end + 1));
    }
  }
  const body = encoding ? await encode(data, revision, encoding) : data;
  if (encoding) headers['content-encoding'] = encoding;
  headers['content-length'] = String(body.length);
  res.writeHead(status, headers);
  res.end(req?.method === 'HEAD' ? undefined : body);
}

/** A `Range: bytes=…` header's one range, as inclusive [start, end] within `size`;
 *  undefined to send the whole file (no range, several, or not bytes). */
function byteRange(header: string, size: number): [number, number] | 'unsatisfiable' | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return undefined;
  if (!match[1]) {
    const length = Number(match[2]);
    return length > 0 && size > 0 ? [Math.max(0, size - length), size - 1] : 'unsatisfiable';
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start < size && start <= end ? [start, end] : 'unsatisfiable';
}
