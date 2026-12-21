import crypto from 'node:crypto';
import { expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { enqueueDerivations } from '../src/store/derivatives.js';
import { DERIVE_PRIORITY, TEXT_DERIVER, derivedSource } from '../src/domain/derivatives.js';
import { bootSplitApp } from './helpers/split-app.js';

/**
 * Files' derive queue runs in the activity-worker child, never in the gateway
 * that serves requests (src/runtime/derive-worker.ts; wiki ops/deriver, #1666:
 * a job's restic index loads and parsing held every request for seconds).
 * The real app in process mode, as tavya.io runs it: with its worker child
 * stopped (SIGSTOP), queued jobs stay queued for several of the queue's
 * polls, so the gateway claims none; the child, let go, runs them all, and
 * its readers' numbers reach the gateway's `/api/metrics`. PostgreSQL only
 * (process mode requires it): KARMAX_TEST_POSTGRES_URL.
 */

const postgres = process.env.KARMAX_TEST_POSTGRES_URL;
const test = postgres && process.platform === 'linux' ? it : it.skip;

/** Longer than three of an idle queue loop's polls (2 s each, src/platform/derivations.ts). */
const PAUSED_MS = 7_000;

test('the gateway never claims a derive job: its worker child runs them all', async () => {
  const app = await bootSplitApp(postgres!);
  let store: Store | undefined;
  try {
    expect(app.workerPid, app.log().slice(-4000)).toBeDefined();
    store = await Store.create(app.database);
    const project = (await store.listProjects())[0]!;
    const organizationId = project.organizationId!;
    const states = async () => (await store!.db.prepare(`SELECT state, claimToken FROM derive_jobs WHERE organizationId = ?`).all(organizationId) as Array<{ state: string; claimToken: string | null }>);

    process.kill(app.workerPid!, 'SIGSTOP');
    try {
      // Plain text of a data place nobody has: the worker drops each once it claims it (nothing to read).
      const sightings = Array.from({ length: 12 }, (_, at) => ({ source: derivedSource('data', crypto.randomBytes(32).toString('hex'))!, projectId: project.id,
        place: 'no-such-place', path: `notes-${at}.txt`, version: 'r-none', name: `notes-${at}.txt`, size: 100 }));
      expect(await enqueueDerivations(store.db, organizationId, sightings, { priority: DERIVE_PRIORITY.write, registry: [TEXT_DERIVER] })).toBe(12);
      await new Promise((resolve) => setTimeout(resolve, PAUSED_MS));
      // The gateway served all along, and claimed nothing.
      expect((await fetch(`${app.base}/api/health/live`, { signal: AbortSignal.timeout(2000) })).status).toBe(200);
      const paused = await states();
      expect(paused).toHaveLength(12);
      expect(paused.every((job) => job.state === 'queued' && !job.claimToken), JSON.stringify(paused)).toBe(true);
    } finally { process.kill(app.workerPid!, 'SIGCONT'); }

    // The worker child claims and runs them.
    await expect.poll(async () => (await states()).length, { timeout: 30_000, interval: 250 }).toBe(0);

    // Its readers' numbers reach /api/metrics with its heartbeat (every 10 s), beside the gateway's own.
    const { token } = await new TokenAuthority(store).mint({ taskId: 'derive-worker-test', profileId: 'test', principal: 'system:test', bearer: 'system',
      projectId: project.id, organizationId, ceiling: ['diagnostic:read'], grantorCaps: ['diagnostic:read'] });
    const metrics = async () => (await fetch(`${app.base}/api/metrics`, { headers: { authorization: `Bearer ${token}` } })).text();
    await expect.poll(metrics, { timeout: 25_000, interval: 1_000 }).toContain('karmax_restic_pool_index_bytes{process="worker"}');
    const text = await metrics();
    expect(text).toContain('karmax_restic_pool_index_bytes{process="gateway"}');
    expect(text).toContain('# TYPE karmax_derive_jobs_total counter');
    expect(await app.stop()).toBe(0);
  } finally {
    await store?.close();
    await app.dispose();
  }
}, 150_000);
