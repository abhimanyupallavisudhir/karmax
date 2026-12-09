import { describe, expect, it } from 'vitest';
import { ARTIFACT_EDGE_MARKER, EDGE_MARKER } from '../src/edge/markers.js';
import { bundleArtifactEdge } from '../src/ops/artifact-edge-deploy.js';
import { bundleMailEdge, MAIL_EDGE_SCRIPT } from '../src/ops/agent-mail-edge-deploy.js';
import { describeSync, installedEdgeWorkers, syncEdgeWorker, type EdgeWorker } from '../src/ops/edge-sync.js';
import { bundleRepositoryEdge, edgeBuild, EDGE_SCRIPT, type WorkerBinding } from '../src/ops/repository-edge-deploy.js';
import { serveWorkerd } from './helpers/workerd.js';

/**
 * Deploy's edge step (src/ops/edge-sync.ts, `deploy/karmax deploy-edge`): each
 * Worker the installation runs is uploaded only when its build differs from
 * the live one's, so an unchanged release costs one API read (and one GET of
 * an HTTP Worker's `/`), and a missed deploy is caught by the next.
 */

const ACCOUNT = '35e42bcea7b0b9f09dce2860d587d418';
const API = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers`;
const KEYS = { artifact: () => 'k'.repeat(43), mail: () => 'm'.repeat(43) };
const ENV = {
  KARMAX_PUBLIC_URL: 'https://tavya.io/', KARMAX_OBJECT_STORE: 's3', KARMAX_S3_BUCKET: 'tavya-storage',
  KARMAX_S3_ENDPOINT: `https://${ACCOUNT}.eu.r2.cloudflarestorage.com`,
  KARMAX_ARTIFACT_EDGE_URL: 'https://tavya-review-artifacts.tavya.workers.dev',
  KARMAX_RESOURCE_EDGE_URL: 'https://tavya-resource-repositories.tavya.workers.dev/',
  KARMAX_AGENT_MAIL_DOMAIN: 'mail.tavyausercontent.com',
};

/** Cloudflare and the Workers' URLs, as far as a sync touches them. */
function cloudflare(state: { builds: Record<string, string | undefined>; serving?: Record<string, string>; routeLag?: number }) {
  const calls: string[] = [];
  const uploads: Array<{ script: string; bindings: Array<WorkerBinding & { text?: string }>; module: string }> = [];
  const fake: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('.workers.dev/')) {
      calls.push(`GET ${new URL(url).host} /`);
      const script = new URL(url).host.split('.')[0]!;
      if (state.routeLag) { state.routeLag--; return new Response('nothing here yet', { status: 404 }); }
      return new Response(state.serving?.[script] ?? 'not found', { status: state.serving?.[script] ? 200 : 404 });
    }
    const path = url.slice(API.length);
    calls.push(`${method} ${path}`);
    const script = /^\/scripts\/([^/]+)/.exec(path)?.[1] ?? '';
    if (method === 'GET' && path.endsWith('/settings')) {
      if (!(script in state.builds)) return Response.json({ success: false, errors: [{ code: 10007, message: 'This Worker does not exist on your account.' }] }, { status: 404 });
      const build = state.builds[script];
      return Response.json({ success: true, result: { bindings: [{ type: 'plain_text', name: 'ORIGIN', text: 'https://tavya.io' },
        ...(build ? [{ type: 'plain_text', name: 'BUILD', text: build }] : [])] } });
    }
    if (method === 'PUT') {
      const form = init!.body as FormData;
      const metadata = JSON.parse(await (form.get('metadata') as Blob).text());
      const module = await (form.get('worker.js') as Blob).text();
      uploads.push({ script, bindings: metadata.bindings, module });
      const build = metadata.bindings.find((binding: { name: string }) => binding.name === 'BUILD').text;
      state.builds[script] = build;
      const marker = script === EDGE_SCRIPT ? EDGE_MARKER : ARTIFACT_EDGE_MARKER;
      state.serving = { ...state.serving, [script]: `${marker}\nbuild ${build}\n` };
      return Response.json({ success: true, result: {} });
    }
    if (path === '/subdomain') return Response.json({ success: true, result: { subdomain: 'tavya' } });
    return Response.json({ success: true, result: {} });
  };
  return { fake, calls, uploads, state };
}

const sync = (worker: EdgeWorker, fake: typeof fetch) => syncEdgeWorker(worker, { apiToken: 't', accountId: ACCOUNT, fetch: fake, readyIntervalMs: 1 });

describe('which Workers an installation runs', () => {
  it('reads them from its settings: a URL or domain recorded by its deploy-*-edge command', async () => {
    const workers = await installedEdgeWorkers(ENV, KEYS);
    expect(workers.map((worker) => [worker.script, worker.serve?.url ?? null])).toEqual([
      ['tavya-review-artifacts', 'https://tavya-review-artifacts.tavya.workers.dev'],
      ['tavya-resource-repositories', 'https://tavya-resource-repositories.tavya.workers.dev/'],
      [MAIL_EDGE_SCRIPT, null]]);
    // The bindings each deploy-*-edge command uploads, the bucket in its jurisdiction.
    expect(workers[0]!.bindings).toEqual([{ type: 'r2_bucket', name: 'BUCKET', bucket_name: 'tavya-storage', jurisdiction: 'eu' },
      { type: 'plain_text', name: 'ORIGIN', text: 'https://tavya.io' }, { type: 'secret_text', name: 'URL_KEY', text: KEYS.artifact() }]);
    expect(workers[2]!.bindings).toEqual([{ type: 'plain_text', name: 'INGEST_URL', text: 'https://tavya.io/api/agent-mail/ingest' },
      { type: 'plain_text', name: 'MAIL_DOMAIN', text: 'mail.tavyausercontent.com' }, { type: 'secret_text', name: 'INGEST_SECRET', text: KEYS.mail() }]);
    expect(await installedEdgeWorkers({ KARMAX_PUBLIC_URL: 'https://tavya.io', KARMAX_RESOURCE_EDGE_URL: ' ' }, KEYS)).toEqual([]);
  });

  it('refuses settings it cannot deploy from, rather than skip a Worker', async () => {
    await expect(installedEdgeWorkers({ ...ENV, KARMAX_PUBLIC_URL: '' }, KEYS)).rejects.toThrow(/KARMAX_PUBLIC_URL/);
    await expect(installedEdgeWorkers({ ...ENV, KARMAX_OBJECT_STORE: 'local' }, KEYS)).rejects.toThrow(/KARMAX_OBJECT_STORE=s3/);
    await expect(installedEdgeWorkers(ENV, { ...KEYS, artifact: () => '' })).rejects.toThrow(/auth secret/);
  });
});

describe('the build', () => {
  const bindings: WorkerBinding[] = [{ type: 'plain_text', name: 'ORIGIN', text: 'https://tavya.io' }, { type: 'secret_text', name: 'KEY', text: 'secret-value-1' }];
  it('changes with the code, a binding or a secret, and with nothing else', () => {
    const build = edgeBuild('code', bindings);
    expect(build).toMatch(/^[0-9a-f]{64}$/);
    expect(edgeBuild('code', [...bindings].reverse())).toBe(build);
    expect(edgeBuild('code', [...bindings, { type: 'plain_text', name: 'BUILD', text: 'old' }])).toBe(build);
    expect(edgeBuild('code2', bindings)).not.toBe(build);
    expect(edgeBuild('code', [{ ...bindings[0]!, text: 'https://tavya.dev' } as WorkerBinding, bindings[1]!])).not.toBe(build);
    // A rotated auth secret changes the Worker's key: a new build, so it is uploaded.
    expect(edgeBuild('code', [bindings[0]!, { ...bindings[1]!, text: 'secret-value-2' } as WorkerBinding])).not.toBe(build);
  });
});

describe('a sync', () => {
  it('skips a Worker whose live build is this release\'s, with one API read and one look at its URL', async () => {
    const [artifact] = await installedEdgeWorkers(ENV, KEYS);
    const build = edgeBuild(artifact!.module, artifact!.bindings);
    const cf = cloudflare({ builds: { 'tavya-review-artifacts': build }, serving: { 'tavya-review-artifacts': `${ARTIFACT_EDGE_MARKER}\nbuild ${build}\n` } });
    const result = await sync(artifact!, cf.fake);
    expect(result).toMatchObject({ script: 'tavya-review-artifacts', build, live: build, uploaded: false });
    expect(cf.calls).toEqual(['GET /scripts/tavya-review-artifacts/settings', 'GET tavya-review-artifacts.tavya.workers.dev /']);
    expect(describeSync(result)).toMatch(/^tavya-review-artifacts: unchanged, build [0-9a-f]{12} \(checked in \d+\.\d s\)$/);
  });

  it('uploads a Worker whose build differs (or that has none yet), and waits until its URL serves the new build', async () => {
    const [, resource] = await installedEdgeWorkers(ENV, KEYS);
    const cf = cloudflare({ builds: { [EDGE_SCRIPT]: undefined }, serving: { [EDGE_SCRIPT]: `${EDGE_MARKER}\n` }, routeLag: 0 });
    const result = await sync(resource!, cf.fake);
    expect(result).toMatchObject({ script: EDGE_SCRIPT, live: undefined, uploaded: true });
    expect(cf.uploads).toHaveLength(1);
    // The build goes up with it, beside the Worker's own bindings.
    expect(cf.uploads[0]!.bindings).toEqual([{ type: 'plain_text', name: 'ORIGIN', text: 'https://tavya.io' },
      { type: 'plain_text', name: 'BUILD', text: result.build }]);
    expect(cf.calls.slice(0, 4)).toEqual([`GET /scripts/${EDGE_SCRIPT}/settings`, `PUT /scripts/${EDGE_SCRIPT}`, 'GET /subdomain',
      `POST /scripts/${EDGE_SCRIPT}/subdomain`]);
    expect(describeSync(result)).toMatch(new RegExp(`^${EDGE_SCRIPT}: uploaded build [0-9a-f]{12} \\(live was none\\) in \\d+\\.\\d s$`));
    // The next deploy of the same release uploads nothing.
    cf.calls.length = 0;
    expect(await sync(resource!, cf.fake)).toMatchObject({ uploaded: false, live: result.build });
    expect(cf.uploads).toHaveLength(1);
  });

  it('uploads again when Cloudflare records this build but its URL does not serve it', async () => {
    const [artifact] = await installedEdgeWorkers(ENV, KEYS);
    const build = edgeBuild(artifact!.module, artifact!.bindings);
    const cf = cloudflare({ builds: { 'tavya-review-artifacts': build }, serving: {} });
    expect(await sync(artifact!, cf.fake)).toMatchObject({ uploaded: true });
    expect(cf.calls).toContain('POST /scripts/tavya-review-artifacts/subdomain');
  });

  it('fails, after uploading, when the Worker serves at another URL than the app uses, leaving the settings to deploy-*-edge', async () => {
    const [artifact] = await installedEdgeWorkers({ ...ENV, KARMAX_ARTIFACT_EDGE_URL: 'https://tavya-review-artifacts.old.workers.dev' }, KEYS);
    const cf = cloudflare({ builds: {} });
    await expect(sync(artifact!, cf.fake)).rejects.toThrow(/serves at https:\/\/tavya-review-artifacts\.tavya\.workers\.dev, but this installation uses https:\/\/tavya-review-artifacts\.old\.workers\.dev: run its deploy-\*-edge command/);
  });

  it('keeps the mail Worker off workers.dev and compares builds through the API alone', async () => {
    const [, , mail] = await installedEdgeWorkers(ENV, KEYS);
    const cf = cloudflare({ builds: { [MAIL_EDGE_SCRIPT]: 'old' } });
    const result = await sync(mail!, cf.fake);
    expect(result).toMatchObject({ uploaded: true, live: 'old' });
    expect(cf.calls).toEqual([`GET /scripts/${MAIL_EDGE_SCRIPT}/settings`, `PUT /scripts/${MAIL_EDGE_SCRIPT}`, `POST /scripts/${MAIL_EDGE_SCRIPT}/subdomain`]);
    cf.calls.length = 0;
    expect(await sync(mail!, cf.fake)).toMatchObject({ uploaded: false });
    expect(cf.calls).toEqual([`GET /scripts/${MAIL_EDGE_SCRIPT}/settings`]);
    // A secret never reaches what is compared or shown: only its digest is in the build.
    expect(JSON.stringify(result)).not.toContain(KEYS.mail());
  });

  it('says which permission a refused token lacks, and does not upload', async () => {
    const [artifact] = await installedEdgeWorkers(ENV, KEYS);
    let uploaded = false;
    const refused: typeof fetch = async (_input, init) => {
      if (init?.method === 'PUT') uploaded = true;
      return Response.json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, { status: 403 });
    };
    await expect(sync(artifact!, refused)).rejects.toThrow(/Authentication error \(10000\).*Workers Scripts: Edit/);
    expect(uploaded).toBe(false);
  });
});

// workerd refuses a main module with any export but its handlers ("Incorrect
// type for map entry"), which the resource Worker's exported marker was until
// 2026-12-09; Cloudflare's runtime may as well, and the upload would fail.
it('bundles every Worker as a module workerd loads as its main module', async () => {
  for (const bundle of [bundleRepositoryEdge, bundleArtifactEdge, bundleMailEdge]) {
    const code = await bundle();
    const server = await serveWorkerd({ modules: [{ name: 'worker.js', esModule: code }], bindings: { ORIGIN: 'https://tavya.io' } });
    server.close();
  }
}, 60_000);
