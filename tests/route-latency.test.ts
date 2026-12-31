import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Pool } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { routeTemplate } from '../src/domain/route-template.js';
import { ROUTE_WORDS } from '../src/domain/route-words.js';
import { Gateway, routeCapability } from '../src/gateway/server.js';
import { PLATFORM_API_CATALOG } from '../src/platform/catalog.js';
import { defaultStep, histogramQuantile, RouteLatency, routeLatencyReport, type RouteLatencyStore } from '../src/platform/route-latency.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { Store } from '../src/store/db.js';
import { Overlays } from '../src/store/overlays.js';
import { ROUTE_LATENCY_BUCKET_MS, ROUTE_LATENCY_HISTOGRAM_COLUMNS, type RouteLatencyRow } from '../src/store/route-latency.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { WorldRegistry } from '../src/world/registry.js';
// @ts-expect-error a plain script, without declarations
import { scanRouteWords } from '../scripts/route-words.mjs';

// The gateway's per-route latency history (wiki ops/diagnostics § Route
// latency): route templates with no ids or names in them, counted in memory
// and written once a minute, 30 days of 5-minute buckets, read with
// diagnostic:read. SQLite always; PostgreSQL too when KARMAX_TEST_POSTGRES_URL
// points at a disposable database.

const postgresUrl = process.env.KARMAX_TEST_POSTGRES_URL;
const admin = postgresUrl ? new Pool({ connectionString: postgresUrl }) : undefined;
afterAll(async () => { await admin?.end(); });

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);

describe('route templates', () => {
  it('keep the routes\' own words and nothing a person named', () => {
    const t = (method: string, pathname: string) => routeTemplate(method, pathname);
    expect(t('GET', '/api/tasks/task_mxwh6nu07fca481cd9')).toEqual({ route: 'GET /api/tasks/:id', kind: 'api' });
    expect(t('post', '/api/tasks/task_mxwh6nu07fca481cd9/review-action')).toEqual({ route: 'POST /api/tasks/:id/review-action', kind: 'api' });
    expect(t('GET', '/api/projects/proj_abc/tasks/by-num/1671').route).toBe('GET /api/projects/:id/tasks/by-num/:id');
    // A person's names: a secret, a skill, a repository, an organization's slug, an email.
    expect(t('DELETE', '/api/projects/proj_abc/secrets/OPENAI_API_KEY').route).toBe('DELETE /api/projects/:id/secrets/:id');
    expect(t('GET', '/api/organizations/acme-corp/members').route).toBe('GET /api/organizations/:id/members');
    expect(t('GET', '/api/users/someone%40example.com').route).toBe('GET /api/users/:id');
    // A path of many parts ends the template; depth is bounded either way.
    expect(t('DELETE', '/api/profiles/claude/work/my-laptop/home').route).toBe('DELETE /api/profiles/:id/:id/*');
    expect(t('GET', `/api/tasks/${'x/'.repeat(40)}`).route).toBe('GET /api/tasks/:id/:id/*');
    expect(t('GET', '/api/tasks/a/b/c/d/e/f/g/h/i/j').route.split('/').length).toBeLessThanOrEqual(10);
    expect(t('GET', '/api/tasks/').route).toBe('GET /api/tasks');
    // Downloads, uploads and a model's streamed answer are counted apart.
    expect(t('GET', '/api/artifact-content/eyJ0Ijo.sig/report.pdf')).toEqual({ route: 'GET /api/artifact-content/:id/:id', kind: 'transfer' });
    expect(t('GET', '/api/projects/proj_abc/files/raw').kind).toBe('transfer');
    expect(t('POST', '/api/model-gateway/v1/messages').kind).toBe('transfer');
    expect(t('PUT', '/dav/acme/web/notes.md')).toEqual({ route: 'PUT /dav/*', kind: 'transfer' });
    expect(t('POST', '/git/github/acme/web.git/git-upload-pack')).toEqual({ route: 'POST /git/github/*', kind: 'transfer' });
    // Outside the API: the console's pages and files, previews; never their paths.
    expect(t('GET', '/acme/web/tasks/12')).toEqual({ route: 'GET (page)', kind: 'web' });
    expect(t('GET', '/app.js')).toEqual({ route: 'GET (asset)', kind: 'web' });
    expect(t('GET', '/preview/lease_abc/index.html')).toEqual({ route: 'GET /preview/*', kind: 'preview' });
    expect(routeTemplate('GET', '/admin/secret-page', { preview: true })).toEqual({ route: 'GET (preview)', kind: 'preview' });
    expect(t('BREW', '/api/tasks').route).toBe('OTHER /api/tasks');
  });

  it('name every route of the API catalogue as the catalogue does', () => {
    const entries: string[] = [];
    const walk = (value: unknown): void => {
      if (typeof value === 'string') entries.push(value);
      else if (value && typeof value === 'object') Object.values(value).forEach(walk);
    };
    walk(PLATFORM_API_CATALOG);
    const routes = new Set<string>();
    for (const entry of entries) {
      const match = /^[A-Z|]+ (\/api\/[a-z0-9/:._|-]+)/i.exec(entry);
      if (!match || entry.includes('/...')) continue;
      const expand = (route: string): string[] => {
        const alternation = /^(.*?)([a-z0-9-]+(?:\|[a-z0-9-]+)+)(.*)$/.exec(route);
        return alternation ? alternation[2]!.split('|').flatMap((word) => expand(alternation[1]! + word + alternation[3]!)) : [route];
      };
      for (const route of expand(match[1]!.replace(/\/$/, ''))) routes.add(route);
    }
    expect(routes.size).toBeGreaterThan(400);
    const wrong = [...routes].filter((route) =>
      routeTemplate('GET', route.replace(/:[A-Za-z]+/g, 'id_mxwh6nu07f')).route !== `GET ${route.replace(/:[A-Za-z]+/g, ':id')}`);
    expect(wrong).toEqual([]);
  });

  it('read their words from the routes themselves (node scripts/route-words.mjs --write)', () => {
    // A new route's word missing here would make its template `:id`: coarser, never leaky.
    expect((scanRouteWords() as string[]).filter((word) => !ROUTE_WORDS.has(word))).toEqual([]);
  });
});

/** A store that records what it is asked to write. */
function spyStore(write: (rows: readonly RouteLatencyRow[]) => Promise<void> = async () => {}) {
  const writes: RouteLatencyRow[][] = [];
  const prunes: number[] = [];
  const store: RouteLatencyStore = {
    addRouteLatency: async (rows) => { writes.push(rows.map((row) => structuredClone(row))); await write(rows); },
    pruneRouteLatency: async (before) => { prunes.push(before); },
  };
  return { store, writes, prunes };
}

describe('counting', () => {
  it('counts in memory per 5-minute bucket and writes once per flush', async () => {
    let now = NOW + 30_000;
    let clock = 0;
    const { store, writes, prunes } = spyStore();
    const latency = new RouteLatency(store, { now: () => now, clock: () => clock });
    const request = (pathname: string, ms: number, status: number, head = true) => {
      const timing = latency.begin('GET', pathname);
      clock += ms;
      if (head) timing.firstByte();
      clock += 1000; // the body: not what is timed
      timing.end(status);
      timing.end(500); // once only
    };
    request('/api/tasks/task_aaaaaaaa1', 4, 200);
    request('/api/tasks/task_bbbbbbbb2', 40, 200);
    request('/api/tasks/task_cccccccc3', 400, 503);
    request('/api/tasks/task_dddddddd4', 7, 404);
    request('/api/tasks/task_eeeeeeee5', 50_000, 499, false); // closed unanswered: timed to its close
    now += ROUTE_LATENCY_BUCKET_MS;
    request('/api/tasks/task_ffffffff6', 3, 200);
    expect(writes).toEqual([]);
    await latency.flush();
    expect(writes).toHaveLength(1);
    expect(prunes).toEqual([now - 30 * 86_400_000]);
    const [first, second] = writes[0]!;
    expect(first).toMatchObject({ bucket: NOW, route: 'GET /api/tasks/:id', kind: 'api', count: 5, errors: 1, aborted: 1, rejected: 1,
      totalMs: 4 + 40 + 400 + 7 + 51_000, maxMs: 51_000 });
    expect(first!.histogram).toEqual([1, 1, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 1]);
    expect(second).toMatchObject({ bucket: NOW + ROUTE_LATENCY_BUCKET_MS, count: 1 });
    // Nothing new: no write; the hourly prune waits its hour.
    await latency.flush();
    expect(writes).toHaveLength(1);
    expect(prunes).toHaveLength(1);
  });

  it('keeps a batch the database refused for the next flush', async () => {
    let fail = true;
    const { store, writes } = spyStore(async () => { if (fail) throw new Error('database away'); });
    const latency = new RouteLatency(store, { now: () => NOW, clock: () => 0 });
    latency.record('GET /api/tasks/:id', 'api', 200, 10);
    await latency.flush();
    latency.record('GET /api/tasks/:id', 'api', 200, 20);
    fail = false;
    await latency.flush();
    expect(writes.at(-1)).toEqual([expect.objectContaining({ count: 2, totalMs: 30, maxMs: 20 })]);
  });

  it('holds a bounded number of rows between flushes', async () => {
    const { store, writes } = spyStore();
    const latency = new RouteLatency(store, { now: () => NOW, clock: () => 0 });
    for (let i = 0; i < 5000; i++) latency.record(`GET /api/r${i}`, 'api', 200, 1);
    await latency.flush();
    expect(writes[0]).toHaveLength(4001);
    expect(writes[0]!.find((row) => row.route === '(other api)')).toMatchObject({ count: 1000 });
  });

  it('estimates percentiles within the histogram\'s buckets', () => {
    const histogram = ROUTE_LATENCY_HISTOGRAM_COLUMNS.map(() => 0);
    histogram[0] = 50; histogram[4] = 50; // 50 at ≤5 ms, 50 in (50, 100]
    expect(histogramQuantile(histogram, 0.5, 90)).toBe(5);
    expect(histogramQuantile(histogram, 0.75, 90)).toBe(70); // halfway into (50, 90]: the slowest was 90
    expect(histogramQuantile(histogram.map(() => 0), 0.5, 0)).toBeNull();
    expect(defaultStep(86_400_000)).toBe(ROUTE_LATENCY_BUCKET_MS);
    expect(defaultStep(7 * 86_400_000)).toBe(3_600_000);
  });
});

describe.each(['sqlite', ...(postgresUrl ? ['postgres'] : [])])('the rollups on %s', (backend) => {
  async function open() {
    if (backend === 'postgres') await admin!.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    return Store.create(backend === 'postgres' ? postgresUrl! : ':memory:', { hosted: backend === 'postgres' });
  }

  it('add up across flushes and processes, read per route and per step, and age out', async () => {
    const store = await open();
    try {
      const at = (minutes: number) => NOW + minutes * MIN;
      const one = (now: number) => new RouteLatency(store, { now: () => now, clock: () => 0 });
      // Two processes, the same bucket: their counts add, the slowest stays.
      const a = one(at(1)), b = one(at(2));
      a.record('GET /api/tasks/:id', 'api', 200, 12);
      a.record('GET /api/tasks/:id', 'api', 500, 300);
      b.record('GET /api/tasks/:id', 'api', 200, 8);
      b.record('GET /api/artifact-content/:id/:id', 'transfer', 200, 2000);
      await a.flush();
      await b.flush();
      const c = one(at(65));
      c.record('GET /api/tasks/:id', 'api', 200, 30);
      await c.flush();

      const routes = await store.routeLatency({ from: NOW, to: at(120) });
      expect(routes.map((row) => [row.route, row.kind, row.count, row.errors, row.totalMs, row.maxMs])).toEqual([
        ['GET /api/artifact-content/:id/:id', 'transfer', 1, 0, 2000, 2000],
        ['GET /api/tasks/:id', 'api', 4, 1, 350, 300],
      ]);
      expect(routes[1]!.histogram).toEqual([0, 1, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
      const hourly = await store.routeLatency({ from: NOW, to: at(120), step: 60 * MIN, kind: 'api' });
      expect(hourly.map((row) => [row.bucket, row.count])).toEqual([[NOW, 3], [at(60), 1]]);

      const report = await routeLatencyReport(store, { from: NOW, to: at(120), kind: 'api' });
      expect(report.routes).toEqual([expect.objectContaining({ route: 'GET /api/tasks/:id', count: 4, errors: 1, meanMs: 87.5, maxMs: 300 })]);
      expect(report.series.map((point) => point.count)).toEqual([3, 1]);
      expect(report.total).toMatchObject({ count: 4, errors: 1, maxMs: 300, p50Ms: expect.any(Number) });
      expect(report.stepMs).toBe(ROUTE_LATENCY_BUCKET_MS);

      // 30 days later the first hour is gone; the next flush deletes it.
      const later = one(at(30 * 24 * 60 + 61));
      await later.flush();
      expect((await store.routeLatency({ from: NOW, to: at(120) })).map((row) => row.count)).toEqual([1]);
    } finally { await store.close(); }
  });
});

describe('through the gateway', () => {
  it('times every request off its path, keeps no ids, and answers diagnostic:read', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-route-latency-'));
    fs.copyFileSync(new URL('../web/index.html', import.meta.url), path.join(home, 'index.html'));
    const store = await Store.create(':memory:');
    // A database that never answers: requests must not notice.
    let calls = 0;
    const stuck: RouteLatencyStore = {
      addRouteLatency: () => { calls++; return new Promise(() => {}); },
      pruneRouteLatency: async () => {},
    };
    const counted = new RouteLatency({ addRouteLatency: (rows) => store.addRouteLatency(rows), pruneRouteLatency: (before) => store.pruneRouteLatency(before) },
      { flushEveryMs: 3_600_000 });
    const tokens = new TokenAuthority();
    const api = new Proxy({ engine: undefined }, { get: (target, key) => key in target ? (target as any)[key] : async () => ({}) });
    const start = async (routeLatency: RouteLatency) => (await Gateway.create({
      store, bus: new KarmaxBus(), tokens, contributions: new ContributionRegistry(), overlays: new Overlays(),
      client: {} as any, api, taskQueue: 'test', staticDir: home, routeLatency,
      agentInfo: { provider: 'mock', reason: 'route latency test' }, worlds: new WorldRegistry(),
    } as any)).listen(await findFreePortFrom(48_700));
    const operator = (await tokens.mintPrincipal('user:op', ['*'])).token;
    const reader = (await tokens.mintPrincipal('user:reader', ['diagnostic:read'])).token;
    const other = (await tokens.mintPrincipal('user:other', ['settings:read'])).token;
    try {
      const blocked = await start(new RouteLatency(stuck, { flushEveryMs: 5 }));
      try {
        for (let i = 0; i < 20; i++) {
          const began = Date.now();
          expect((await fetch(`${blocked.url}/api/meta`)).status).toBe(200);
          expect(Date.now() - began).toBeLessThan(2000);
        }
        expect(calls).toBeGreaterThan(0); // its flushes ran, hung, and held nothing up
      } finally {
        // Closing waits for the last write a bounded while, not for ever.
        const began = Date.now();
        await blocked.close();
        expect(Date.now() - began).toBeLessThan(10_000);
      }

      const running = await start(counted);
      try {
        const call = (token: string, route: string) => fetch(`${running.url}${route}`, { headers: { authorization: `Bearer ${token}` } });
        await call(operator, '/api/tasks/task_mxwh6nu07fca481cd9/follow-up-triggers?secret=hunter2');
        await call(operator, '/api/projects/proj_mslcziw9448362c77d/secrets/OPENAI_API_KEY');
        await fetch(`${running.url}/acme/web/tasks/12`);
        expect(routeCapability('GET', '/api/metrics/latency')).toBe('diagnostic:read');
        expect(PLATFORM_API_CATALOG.operations.some((entry: string) => entry.startsWith('GET /api/metrics/latency'))).toBe(true);
        // Nothing is written until the flush, which is a timer's, not a request's.
        expect(await store.routeLatency({ from: 0, to: Date.now() + ROUTE_LATENCY_BUCKET_MS })).toEqual([]);
        await counted.flush();
        const stored = await store.routeLatency({ from: 0, to: Date.now() + ROUTE_LATENCY_BUCKET_MS });
        const routes = stored.map((row) => row.route);
        expect(routes).toEqual(expect.arrayContaining(['GET /api/tasks/:id/follow-up-triggers', 'GET /api/projects/:id/secrets/:id', 'GET (page)']));
        expect(JSON.stringify(stored)).not.toMatch(/task_mxwh|proj_msl|OPENAI|hunter2|acme/);

        expect((await call(other, '/api/metrics/latency')).status).toBe(403);
        const read = await call(reader, `/api/metrics/latency?route=${encodeURIComponent('GET /api/tasks/:id/follow-up-triggers')}&step=1h`);
        expect(read.status).toBe(200);
        const report = await read.json() as { series: Array<{ count: number }> };
        expect(report).toMatchObject({ bucketMs: ROUTE_LATENCY_BUCKET_MS, stepMs: 3_600_000,
          routes: [{ route: 'GET /api/tasks/:id/follow-up-triggers', kind: 'api', count: 1 }] });
        expect(report.series.reduce((sum: number, point: { count: number }) => sum + point.count, 0)).toBe(1);
        expect((await call(reader, '/api/metrics/latency?step=soon')).status).toBe(400);
        expect((await call(reader, `/api/metrics/latency?from=0&to=${Date.now()}`)).status).toBe(400);

        // How long a page took to draw in a browser (src/domain/page-timings.ts, pramana#335): kind `page`.
        const timings = (body: unknown) => fetch(`${running.url}/api/console/timings`, { method: 'POST',
          headers: { authorization: `Bearer ${other}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
        expect(routeCapability('POST', '/api/console/timings')).toBe('none');
        expect(JSON.stringify(PLATFORM_API_CATALOG)).toContain('POST /api/console/timings {phases');
        expect((await timings({ phases: { shell: 180, task: 640, conversation: 655 } })).status).toBe(204);
        expect((await timings({ phases: { shell: 300, task: 9_000 }, failed: 'task' })).status).toBe(204);
        expect((await timings({ phases: { shell: 30_000 }, left: 'shell' })).status).toBe(204);
        expect((await fetch(`${running.url}/api/console/timings`, { method: 'POST', headers: { authorization: `Bearer ${other}`,
          'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) Mobile/15E148 Safari/604.1' },
          body: JSON.stringify({ phases: { shell: 8_500, task: 9_300 } }) })).status).toBe(204);
        expect((await timings({ phases: { shell: 'soon' } })).status).toBe(400);
        expect((await timings({ phases: { secrets: 5 } })).status).toBe(400);
        expect((await fetch(`${running.url}/api/console/timings`, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ phases: { shell: 5 } }) })).status).toBe(401);
        await counted.flush();
        const loads = await call(reader, `/api/metrics/latency?kind=page&from=${Date.now() - 3_600_000}`);
        expect(loads.status).toBe(200);
        const byRoute = Object.fromEntries(((await loads.json()) as { routes: Array<{ route: string; count: number; errors: number; aborted: number; kind: string }> })
          .routes.map((row) => [row.route, row]));
        expect(byRoute['load shell']).toMatchObject({ kind: 'page', count: 3, errors: 0, aborted: 1 });
        expect(byRoute['load task']).toMatchObject({ count: 2, errors: 1 });
        expect(byRoute['load task conversation']).toMatchObject({ count: 1, errors: 0 });
        // A phone's load is counted apart (by its User-Agent), not with the laptops'.
        expect(byRoute['load shell · phone']).toMatchObject({ kind: 'page', count: 1, errors: 0, aborted: 0 });
        expect(byRoute['load task · phone']).toMatchObject({ kind: 'page', count: 1 });
        expect((await call(reader, '/api/metrics/latency?kind=pages')).status).toBe(400);
      } finally { await running.close(); }
    } finally {
      await store.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});
