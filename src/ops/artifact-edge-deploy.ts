import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ARTIFACT_EDGE_MARKER } from '../edge/markers.js';
import { bundleWorker, edgeAnswer, serveOnWorkersDev, workersApi, type EdgeWorkerUpload } from './repository-edge-deploy.js';

/**
 * Deploys the Review artifact edge (src/edge/artifact-worker.ts) as a
 * Cloudflare Worker with Cloudflare's API alone: bound to the managed R2
 * bucket, holding the key tavya signs its URLs with as a secret, served on the
 * account's workers.dev subdomain (an origin of its own, apart from tavya's).
 * Repeatable; each run replaces the script. `deploy/karmax deploy-artifact-edge`.
 */

export const ARTIFACT_EDGE_SCRIPT = 'tavya-review-artifacts';
const SOURCE = path.join(path.dirname(fileURLToPath(import.meta.url)), '../edge/artifact-worker.ts');

export interface ArtifactEdgeSettings {
  /** tavya's public URL (the console reads text artifacts from the edge). */
  origin: string;
  /** The managed R2 bucket, and its jurisdiction (`eu`) if it has one. */
  bucket: string;
  jurisdiction?: string;
  /** The signing key (artifactEdgeKey). */
  secret: string;
  script?: string;
}

export interface ArtifactEdgeDeployment extends ArtifactEdgeSettings {
  apiToken: string;
  accountId: string;
  fetch?: typeof fetch;
  readyTimeoutMs?: number;
  readyIntervalMs?: number;
}

/** The jurisdiction an R2 endpoint names (`https://<account>.eu.r2.cloudflarestorage.com` → `eu`). */
export function r2Jurisdiction(endpoint: string | undefined): string | undefined {
  return /^https:\/\/[0-9a-f]{32}\.([a-z]+)\.r2\.cloudflarestorage\.com\/?$/.exec(endpoint?.trim() ?? '')?.[1];
}

export function bundleArtifactEdge(): Promise<string> {
  return bundleWorker(SOURCE);
}

/** The artifact edge as uploaded: the bucket, tavya's URL and the signing key. */
export async function artifactEdgeWorker(options: ArtifactEdgeSettings): Promise<EdgeWorkerUpload> {
  if (options.secret.length < 32) throw new Error('the artifact edge key is missing: the installation has no auth secret');
  if (!options.bucket.trim()) throw new Error('the managed store has no bucket (KARMAX_S3_BUCKET)');
  return { script: options.script ?? ARTIFACT_EDGE_SCRIPT, module: await bundleArtifactEdge(), bindings: [
    { type: 'r2_bucket', name: 'BUCKET', bucket_name: options.bucket.trim(), ...(options.jurisdiction ? { jurisdiction: options.jurisdiction } : {}) },
    { type: 'plain_text', name: 'ORIGIN', text: options.origin.replace(/\/+$/, '') },
    { type: 'secret_text', name: 'URL_KEY', text: options.secret },
  ] };
}

/** Upload the Worker and serve it on workers.dev; returns its URL. */
export async function deployArtifactEdge(options: ArtifactEdgeDeployment): Promise<string> {
  const fetcher = options.fetch ?? fetch;
  const worker = await artifactEdgeWorker(options);
  const build = await workersApi(options.apiToken, options.accountId, fetcher).upload(worker.script, worker.module, worker.bindings);
  return serveOnWorkersDev(options.apiToken, options.accountId, worker.script, edgeAnswer(ARTIFACT_EDGE_MARKER, build), options, fetcher);
}
