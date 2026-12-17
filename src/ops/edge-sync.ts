import { ARTIFACT_EDGE_MARKER, EDGE_MARKER } from '../edge/markers.js';
import { artifactEdgeWorker, r2Jurisdiction } from './artifact-edge-deploy.js';
import { mailEdgeWorker } from './agent-mail-edge-deploy.js';
import { edgeAnswer, edgeBuild, repositoryEdgeWorker, serveOnWorkersDev, workersApi, type EdgeWorkerUpload } from './repository-edge-deploy.js';

/**
 * Keeps the Cloudflare edge Workers on the release that runs (wiki
 * features/edge-worker-deploy). After every production update Deploy runs
 * `deploy/karmax deploy-edge`, which calls this for each Worker the
 * installation has turned on: the Worker is bundled from the release's own
 * code, its build (edgeBuild) is compared with the live Worker's, and it is
 * uploaded only when they differ. So a missed or failed deploy is caught by
 * the next one, which a check of whether src/edge changed would not do.
 *
 * It never edits the installation's settings or restarts the app: a Worker
 * whose URL is not the one the app uses is an error, for its own
 * `deploy-*-edge` command to fix.
 */

/** A Worker as this installation runs it. `serve`: an HTTP Worker on
 * workers.dev, its marker and the URL the app uses; absent for the mail Worker,
 * which Email Routing calls and which has no route. */
export interface EdgeWorker extends EdgeWorkerUpload {
  serve?: { marker: string; url: string };
}

export interface EdgeSyncOptions {
  apiToken: string;
  accountId: string;
  fetch?: typeof fetch;
  readyTimeoutMs?: number;
  readyIntervalMs?: number;
}

export interface EdgeSyncResult {
  script: string;
  build: string;
  /** The live Worker's build before; undefined when it had none (or did not exist). */
  live?: string;
  uploaded: boolean;
  ms: number;
}

/** The Workers this installation runs, as its settings say: the artifact edge
 * when KARMAX_ARTIFACT_EDGE_URL is set, the resource edge when
 * KARMAX_RESOURCE_EDGE_URL is, agent mail when KARMAX_AGENT_MAIL_DOMAIN is. */
export async function installedEdgeWorkers(env: NodeJS.ProcessEnv,
  keys: { artifact: () => string; mail: () => string }): Promise<EdgeWorker[]> {
  const value = (name: string) => env[name]?.trim() || undefined;
  const artifactUrl = value('KARMAX_ARTIFACT_EDGE_URL');
  const resourceUrl = value('KARMAX_RESOURCE_EDGE_URL');
  const mailDomain = value('KARMAX_AGENT_MAIL_DOMAIN');
  if (!artifactUrl && !resourceUrl && !mailDomain) return [];
  const origin = value('KARMAX_PUBLIC_URL');
  if (!origin) throw new Error('KARMAX_PUBLIC_URL is not set');
  const workers: EdgeWorker[] = [];
  if (artifactUrl) {
    if (value('KARMAX_OBJECT_STORE') !== 's3') throw new Error('KARMAX_ARTIFACT_EDGE_URL is set but the managed store is not an R2 bucket (KARMAX_OBJECT_STORE=s3)');
    workers.push({ ...(await artifactEdgeWorker({ origin, bucket: env.KARMAX_S3_BUCKET ?? '', jurisdiction: r2Jurisdiction(env.KARMAX_S3_ENDPOINT),
      secret: keys.artifact() })), serve: { marker: ARTIFACT_EDGE_MARKER, url: artifactUrl } });
  }
  if (resourceUrl) workers.push({ ...(await repositoryEdgeWorker(origin)), serve: { marker: EDGE_MARKER, url: resourceUrl } });
  if (mailDomain) workers.push(await mailEdgeWorker({ origin, domain: mailDomain, secret: keys.mail() }));
  return workers;
}

/** Bring one Worker to this release: nothing when the live one already runs
 * its build (and, for an HTTP Worker, its URL says so); else upload it and, for
 * an HTTP Worker, wait until its URL serves the new build. */
export async function syncEdgeWorker(worker: EdgeWorker, options: EdgeSyncOptions): Promise<EdgeSyncResult> {
  const started = Date.now();
  const fetcher = options.fetch ?? fetch;
  const api = workersApi(options.apiToken, options.accountId, fetcher);
  const build = edgeBuild(worker.module, worker.bindings);
  const live = await api.liveBuild(worker.script);
  const url = worker.serve?.url.replace(/\/+$/, '');
  const answer = worker.serve ? edgeAnswer(worker.serve.marker, build) : undefined;
  // Cloudflare's record says which build was uploaded last; the URL says
  // whether it is what serves (a route turned off, an upload that never took).
  const serving = live === build && (!url || await fetcher(`${url}/`, { signal: AbortSignal.timeout(10_000) })
    .then((response) => response.text()).then((text) => text.startsWith(answer!)).catch(() => false));
  if (serving) return { script: worker.script, build, live, uploaded: false, ms: Date.now() - started };
  await api.upload(worker.script, worker.module, worker.bindings);
  if (worker.serve) {
    const served = await serveOnWorkersDev(options.apiToken, options.accountId, worker.script, answer!, options, fetcher);
    if (served !== url) throw new Error(`${worker.script} is uploaded and serves at ${served}, but this installation uses ${url}: run its deploy-*-edge command`);
  } else {
    await api.call('POST', `${api.account}/scripts/${worker.script}/subdomain`, { enabled: false, previews_enabled: false });
  }
  return { script: worker.script, build, live, uploaded: true, ms: Date.now() - started };
}

/** One line per Worker for the deploy log. */
export function describeSync(result: EdgeSyncResult): string {
  const short = (build: string | undefined) => build ? build.slice(0, 12) : 'none';
  return result.uploaded
    ? `${result.script}: uploaded build ${short(result.build)} (live was ${short(result.live)}) in ${(result.ms / 1000).toFixed(1)} s`
    : `${result.script}: unchanged, build ${short(result.build)} (checked in ${(result.ms / 1000).toFixed(1)} s)`;
}
