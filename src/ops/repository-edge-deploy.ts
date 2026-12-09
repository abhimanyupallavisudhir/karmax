import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { EDGE_MARKER } from '../edge/markers.js';

/**
 * Deploys the resource repositories' edge (src/edge/resource-repository-worker.ts)
 * as a Cloudflare Worker with Cloudflare's API alone: no wrangler, no state
 * outside the account. The Worker knows only tavya's URL. Repeatable; each run
 * replaces the script. `deploy/karmax deploy-repository-edge`.
 */

export const EDGE_SCRIPT = 'tavya-resource-repositories';
/** The workerd behaviour the Worker is written against. */
export const COMPATIBILITY_DATE = '2026-09-01';
const API = 'https://api.cloudflare.com/client/v4';
const READY_ANSWERS = 5;
const SOURCE = path.join(path.dirname(fileURLToPath(import.meta.url)), '../edge/resource-repository-worker.ts');

/** The Cloudflare account to deploy to: `CLOUDFLARE_ACCOUNT_ID`, else the one
 * whose R2 bucket is the managed store (`https://<account>[.eu].r2.cloudflarestorage.com`). */
export function cloudflareAccount(env: NodeJS.ProcessEnv): string {
  const explicit = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  if (explicit) return explicit;
  const match = /^https:\/\/([0-9a-f]{32})(?:\.[a-z]+)?\.r2\.cloudflarestorage\.com\/?$/.exec(env.KARMAX_S3_ENDPOINT?.trim() ?? '');
  if (!match) throw new Error('set CLOUDFLARE_ACCOUNT_ID (the managed store is not an R2 bucket that names one)');
  return match[1]!;
}

/** One web-standard ES module, as Cloudflare runs it. */
export async function bundleWorker(source: string): Promise<string> {
  const result = await build({ entryPoints: [source], bundle: true, format: 'esm', platform: 'neutral', target: 'es2022',
    write: false, minify: false, logLevel: 'silent' });
  return result.outputFiles[0]!.text;
}

export function bundleRepositoryEdge(): Promise<string> {
  return bundleWorker(SOURCE);
}

/** The resource edge as uploaded: it knows only tavya's URL. */
export async function repositoryEdgeWorker(origin: string, script = EDGE_SCRIPT): Promise<EdgeWorkerUpload> {
  return { script, module: await bundleRepositoryEdge(), bindings: [{ type: 'plain_text', name: 'ORIGIN', text: origin.replace(/\/+$/, '') }] };
}

/** What `/` answers once this build is live: the Worker's marker, then its build. */
export function edgeAnswer(marker: string, build: string): string {
  return `${marker}\nbuild ${build}\n`;
}

export type WorkerBinding = { type: 'plain_text' | 'secret_text'; name: string; text: string }
  | { type: 'r2_bucket'; name: string; bucket_name: string; jurisdiction?: string };

/** One Worker as it is uploaded: its script name, its module and its bindings. */
export interface EdgeWorkerUpload {
  script: string;
  module: string;
  bindings: WorkerBinding[];
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/**
 * The Worker's build: a SHA-256 of everything an upload sets — module,
 * compatibility date and bindings. A secret takes part only as a digest of its
 * value, so a changed key (a rotated auth secret) is a new build while the
 * build, which `/` shows anyone, reveals nothing of it. Uploaded as the
 * Worker's `BUILD` text binding; a deploy compares it with the live one's
 * (src/ops/edge-sync.ts).
 */
export function edgeBuild(module: string, bindings: WorkerBinding[]): string {
  const canonical = bindings.filter((binding) => binding.name !== 'BUILD')
    .map((binding) => binding.type === 'secret_text' ? { type: binding.type, name: binding.name, sha256: sha256(binding.text) } : binding)
    .map((binding) => Object.fromEntries(Object.entries(binding).sort(([a], [b]) => a.localeCompare(b))))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return sha256(JSON.stringify({ compatibility_date: COMPATIBILITY_DATE, module, bindings: canonical }));
}

/** Cloudflare's Workers API for one account, with errors that say which
 * permission a refused token lacks. */
export function workersApi(apiToken: string, accountId: string, fetcher: typeof fetch = fetch) {
  const account = `${API}/accounts/${accountId}/workers`;
  const call = async <T>(method: string, url: string, body?: FormData | object): Promise<T> => {
    const json = body !== undefined && !(body instanceof FormData);
    const response = await fetcher(url, { method, headers: { authorization: `Bearer ${apiToken}`,
      ...(json ? { 'content-type': 'application/json' } : {}) }, ...(body === undefined ? {} : { body: json ? JSON.stringify(body) : body as FormData }) });
    const reply = await response.json().catch(() => ({})) as { success?: boolean; result?: T; errors?: Array<{ code?: number; message?: string }> };
    if (!response.ok || reply.success === false) {
      const reason = reply.errors?.map((error) => `${error.message ?? 'error'}${error.code ? ` (${error.code})` : ''}`).join('; ') || `HTTP ${response.status}`;
      throw new Error(`Cloudflare refused ${method} ${url.slice(API.length)}: ${reason}${response.status === 403
        ? '. The API token needs Workers Scripts: Edit on this account' : ''}`);
    }
    return reply.result as T;
  };
  return {
    account, call,
    /** Replace the script `name` with this module and these bindings
     * (secrets included), adding its `BUILD`; returns the build. */
    upload: async (name: string, module: string, bindings: WorkerBinding[]): Promise<string> => {
      const build = edgeBuild(module, bindings);
      const form = new FormData();
      form.set('metadata', new Blob([JSON.stringify({ main_module: 'worker.js', compatibility_date: COMPATIBILITY_DATE,
        bindings: [...bindings.filter((binding) => binding.name !== 'BUILD'), { type: 'plain_text', name: 'BUILD', text: build }] })],
      { type: 'application/json' }));
      form.set('worker.js', new Blob([module], { type: 'application/javascript+module' }), 'worker.js');
      await call('PUT', `${account}/scripts/${name}`, form);
      return build;
    },
    /** The `BUILD` the script `name` was last uploaded with, from its settings
     * (secrets are never readable); undefined for a script that does not
     * exist or predates builds. */
    liveBuild: async (name: string): Promise<string | undefined> => {
      const settings = await call<{ bindings?: Array<{ name?: string; type?: string; text?: string }> }>('GET', `${account}/scripts/${name}/settings`)
        .catch((error: Error) => {
          if (/\(10007\)/.test(error.message)) return undefined;
          throw error;
        });
      return settings?.bindings?.find((binding) => binding.name === 'BUILD' && binding.type === 'plain_text')?.text;
    },
  };
}

export interface EdgeDeployment {
  apiToken: string;
  accountId: string;
  /** tavya's public URL. */
  origin: string;
  script?: string;
  fetch?: typeof fetch;
  /** How long to wait for the new URL to serve the Worker (default 2 minutes). */
  readyTimeoutMs?: number;
  /** Between readiness checks (default 2 s). */
  readyIntervalMs?: number;
}

/** Upload the Worker and serve it on the account's workers.dev subdomain; returns its URL. */
export async function deployRepositoryEdge(options: EdgeDeployment): Promise<string> {
  const fetcher = options.fetch ?? fetch;
  const worker = await repositoryEdgeWorker(options.origin, options.script);
  const build = await workersApi(options.apiToken, options.accountId, fetcher).upload(worker.script, worker.module, worker.bindings);
  return serveOnWorkersDev(options.apiToken, options.accountId, worker.script, edgeAnswer(EDGE_MARKER, build), options, fetcher);
}

/** Serve the uploaded script `script` on the account's workers.dev subdomain
 * and wait until its URL answers with `marker` (its marker and build: the
 * upload, not an earlier version, is what serves); returns the URL. */
export async function serveOnWorkersDev(apiToken: string, accountId: string, script: string, marker: string,
  options: { readyTimeoutMs?: number; readyIntervalMs?: number }, fetcher: typeof fetch = fetch): Promise<string> {
  const { account, call } = workersApi(apiToken, accountId, fetcher);
  const subdomain = (await call<{ subdomain?: string } | null>('GET', `${account}/subdomain`).catch((error: Error) => {
    if (/subdomain|10007/i.test(error.message)) return null;
    throw error;
  }))?.subdomain;
  if (!subdomain) throw new Error('this Cloudflare account has no workers.dev subdomain yet: choose one under Workers & Pages, then run this again');
  await call('POST', `${account}/scripts/${script}/subdomain`, { enabled: true, previews_enabled: false });
  const url = `https://${script}.${subdomain}.workers.dev`;
  // A new workers.dev route takes a while to reach every location: until then
  // Cloudflare answers 404 (which restic would take for a missing repository),
  // and for a few seconds after the first answer it still alternates. Ready is
  // five answers in a row.
  const deadline = Date.now() + (options.readyTimeoutMs ?? 120_000);
  for (let served = 0; served < READY_ANSWERS;) {
    const answer = await fetcher(`${url}/`, { signal: AbortSignal.timeout(10_000) }).then((r) => r.text()).catch(() => '');
    served = answer.startsWith(marker) ? served + 1 : 0;
    if (served < READY_ANSWERS && Date.now() > deadline)
      throw new Error(`deployed, but ${url} does not serve the Worker reliably yet; run this again in a few minutes`);
    if (served < READY_ANSWERS) await new Promise((resolve) => setTimeout(resolve, options.readyIntervalMs ?? 2_000));
  }
  return url;
}
