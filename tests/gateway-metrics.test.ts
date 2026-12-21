import { expect, it } from 'vitest';
import { GatewayMetrics } from '../src/gateway/metrics.js';
import { Store } from '../src/store/db.js';
import { countStoreFailure, storeMetricsSnapshot } from '../src/store/transaction-metrics.js';

it('bounds labels, omits sensitive URL values, and counts completion/abort only once', () => {
  const metrics = new GatewayMetrics();
  try {
    const before = metrics.prometheus().length;
    for (let i = 0; i < 500; i++) {
      const end = metrics.begin(`/api/tasks/private-${i}?token=secret-${i}`);
      end(i % 2 ? 200 : 499); end(500);
    }
    const output = metrics.prometheus();
    expect(output).toContain('karmax_http_inflight 0');
    expect(output).toContain('karmax_http_request_duration_seconds_count{route="task"} 500');
    expect(output).toContain('karmax_http_errors_total{route="task"} 250');
    expect(output).not.toMatch(/private-|secret-|NaN|Infinity/);
    // 500 distinct paths add one route's series (about 1.3 KB), not 500. Measured
    // against this process's own output before them: the Store and derivation
    // blocks hold whatever earlier test files in the same process recorded.
    expect(output.length - before).toBeLessThan(2_500);
  } finally { metrics.close(); }
});

it('times Store transactions and lock waits per process without naming what was locked', async () => {
  const metrics = new GatewayMetrics();
  const store = await Store.create(':memory:');
  try {
    const before = storeMetricsSnapshot();
    await store.transaction(async () => { await store.lock('org:secret-tenant'); await store.kvSet('k', 'v'); });
    countStoreFailure(Object.assign(new Error('deadlock detected'), { code: '40P01' }));
    countStoreFailure(new Error('an application refusal is not a database failure'));
    const after = storeMetricsSnapshot();
    expect(after.timings.duration.count).toBeGreaterThan(before.timings.duration.count);
    expect(after.timings.admission.count).toBeGreaterThan(before.timings.admission.count);
    expect(after.failures.deadlock).toBe(before.failures.deadlock + 1);
    expect(after.failures.other).toBe(before.failures.other);
    const worker = structuredClone(after);
    worker.timings.globalLock.count = 7;
    const output = metrics.prometheus(worker);
    expect(output).toContain(`karmax_store_transaction_seconds_count{process="gateway"} ${after.timings.duration.count}`);
    expect(output).toContain('karmax_store_global_lock_wait_seconds_count{process="worker"} 7');
    expect(output).toMatch(/karmax_store_entity_lock_wait_seconds_bucket\{process="gateway",le="0\.001"\} \d+/);
    expect(output).toContain(`karmax_store_transaction_failures_total{process="gateway",reason="deadlock"} ${after.failures.deadlock}`);
    expect(output).toContain(`karmax_store_transaction_retries_total{process="gateway"} ${after.retries.retried}`);
    expect(output).toContain(`karmax_store_transaction_retries_exhausted_total{process="gateway"} ${after.retries.exhausted}`);
    expect(output).toContain(`karmax_store_transaction_retries_refused_total{process="gateway"} ${after.retries.unsafe}`);
    expect(output).not.toMatch(/secret-tenant|NaN|Infinity/);
  } finally { await store.close(); metrics.close(); }
});

it('reports heap used and limit for the gateway, the worker child and its workflow thread (RT-35)', () => {
  const metrics = new GatewayMetrics(() => ({ separate: true, heap: { usedBytes: 300, limitBytes: 2048, at: Date.now(), rssBytes: 900,
    workflows: { usedBytes: 40, limitBytes: 1024 }, workflowCache: { cached: 120, limit: 125, shrinks: 1 } } }));
  try {
    const output = metrics.prometheus();
    expect(output).toMatch(/^karmax_heap_used_bytes\{heap="gateway"\} [1-9]\d+$/m);
    expect(output).toMatch(/^karmax_heap_limit_bytes\{heap="gateway"\} [1-9]\d+$/m);
    expect(output).toMatch(/^karmax_process_rss_bytes\{process="gateway"\} [1-9]\d+$/m);
    expect(output).toContain('karmax_heap_used_bytes{heap="worker"} 300\n');
    expect(output).toContain('karmax_heap_limit_bytes{heap="worker"} 2048\n');
    expect(output).toContain('karmax_heap_used_bytes{heap="workflows"} 40\n');
    expect(output).toContain('karmax_heap_limit_bytes{heap="workflows"} 1024\n');
    expect(output).toContain('karmax_process_rss_bytes{process="worker"} 900\n');
    expect(output).toContain('karmax_workflow_cache_workflows 120\n');
    expect(output).toContain('karmax_workflow_cache_limit 125\n');
    expect(output).toContain('karmax_workflow_cache_shrinks_total 1\n');
    // One TYPE line per family, however many heaps report.
    expect(output.match(/# TYPE karmax_heap_used_bytes gauge/g)).toHaveLength(1);
  } finally { metrics.close(); }
});

it('reports an in-process worker as the gateway\'s workflow thread', () => {
  const metrics = new GatewayMetrics(() => ({ separate: false, heap: { usedBytes: 1, limitBytes: 2, at: Date.now(),
    workflows: { usedBytes: 5, limitBytes: 6 }, workflowCache: { cached: 2, limit: 20, shrinks: 0 } } }));
  try {
    const output = metrics.prometheus();
    expect(output).toContain('karmax_heap_used_bytes{heap="workflows"} 5\n');
    expect(output).toContain('karmax_workflow_cache_limit 20\n');
    expect(output).not.toContain('heap="worker"');
  } finally { metrics.close(); }
});

it('omits the worker series when the child has not reported recently', () => {
  const metrics = new GatewayMetrics(() => ({ separate: true, heap: { usedBytes: 300, limitBytes: 2048, at: Date.now() - 120_000,
    workflows: { usedBytes: 40, limitBytes: 1024 } } }));
  try {
    const output = metrics.prometheus();
    expect(output).toContain('karmax_heap_used_bytes{heap="gateway"}');
    expect(output).not.toMatch(/heap="worker"|heap="workflows"|process="worker"/);
    expect(output).not.toContain('karmax_workflow_cache_workflows');
  } finally { metrics.close(); }
});

it('counts console tabs and requests as current, outdated or unknown, with bounded memory and no build ids in labels (#1623)', () => {
  let current = 'aaaaaaaaaaaaaaaa';
  const metrics = new GatewayMetrics(undefined, () => current);
  try {
    const closeOld = metrics.consoleTab('bbbbbbbbbbbbbbbb');
    const closeNow = metrics.consoleTab(current);
    metrics.consoleTab(undefined);
    metrics.consoleRequest(current);
    for (let i = 0; i < 100; i++) metrics.consoleRequest(i.toString(16).padStart(16, 'c'));
    let output = metrics.prometheus();
    expect(output).toContain('karmax_console_tabs{build="current"} 1\n');
    expect(output).toContain('karmax_console_tabs{build="outdated"} 1\n');
    expect(output).toContain('karmax_console_tabs{build="unknown"} 1\n');
    // Past the builds it remembers, a request still counts, as unknown.
    expect(output).toMatch(/^karmax_console_requests_total\{build="outdated"\} 31$/m);
    expect(output).toMatch(/^karmax_console_requests_total\{build="unknown"\} 69$/m);
    expect(output).toMatch(/^karmax_console_requests_total\{build="current"\} 1$/m);
    expect(output).not.toMatch(/[a-c]{16}/);
    closeOld(); closeOld(); closeNow();
    // A deploy: the tabs still open on the old current build are outdated now.
    metrics.consoleTab(current);
    current = 'dddddddddddddddd';
    output = metrics.prometheus();
    expect(output).toContain('karmax_console_tabs{build="outdated"} 1\n');
    expect(output).toContain('karmax_console_tabs{build="current"} 0\n');
  } finally { metrics.close(); }
});

it('reports derivation jobs from the worker child that runs the queue, and each process\'s readers (wiki ops/deriver)', async () => {
  const { DeriveMetrics, deriveProcessSnapshot, deriveProcessSnapshotFrom } = await import('../src/platform/derive-metrics.js');
  // A deriver name only this child has: the suite shares one process, whose own totals hold earlier files' jobs.
  const child = new DeriveMetrics();
  child.record('child-ocr', { open: 200, extract: 1_500, write: 20 }, true);
  child.record('child-ocr', { open: 300 }, false);
  // What the child sends with its heartbeat, through IPC (JSON) and the supervisor's check.
  const sent = deriveProcessSnapshotFrom(JSON.parse(JSON.stringify({ ...deriveProcessSnapshot(child), pools: { indexBytes: 4096, repositories: 2, forcedEvictions: 1 } })))!;
  expect(sent.jobs.derivers['child-ocr']?.jobs).toBe(2);
  const split = new GatewayMetrics(() => ({ separate: true }));
  const combined = new GatewayMetrics(() => ({ separate: false }));
  try {
    const output = split.prometheus(undefined, sent);
    expect(output).toContain('karmax_derive_jobs_total{deriver="child-ocr",outcome="ok"} 1');
    expect(output).toContain('karmax_derive_jobs_total{deriver="child-ocr",outcome="failed"} 1');
    expect(output).toContain('karmax_derive_step_seconds_count{deriver="child-ocr",step="open"} 2');
    expect(output).toContain('karmax_derive_step_seconds_bucket{deriver="child-ocr",step="extract",le="2.5"} 1');
    expect(output).toContain('karmax_restic_pool_index_bytes{process="worker"} 4096');
    expect(output).toContain('karmax_restic_pool_forced_evictions_total{process="worker"} 1');
    expect(output).toMatch(/^karmax_restic_pool_index_bytes\{process="gateway"\} \d+$/m);
    expect(output).toMatch(/^karmax_git_mirror_clones_total\{process="worker"\} \d+$/m);
    expect(output.match(/^# TYPE karmax_git_mirrors gauge$/gm)).toHaveLength(1);
    // Before the child's first heartbeat: no job series, nothing invented.
    expect(split.prometheus()).not.toMatch(/^karmax_derive_jobs_total/m);
    expect(split.prometheus()).not.toContain('process="worker"');
    // One combined process runs the queue itself: its own jobs, the child's numbers (stale, from some earlier mode) never.
    expect(combined.prometheus(undefined, sent)).not.toContain('deriver="child-ocr"');
    expect(combined.prometheus(undefined, sent)).not.toContain('process="worker"');
  } finally { split.close(); combined.close(); }
  // A malformed report reads as nothing, and odd labels never reach the output.
  expect(deriveProcessSnapshotFrom({ jobs: { derivers: {} }, mirrors: { clones: -1 }, pools: {} })).toBeUndefined();
  expect(deriveProcessSnapshotFrom('x')).toBeUndefined();
  const odd = deriveProcessSnapshotFrom({ ...sent, jobs: { derivers: { 'a"}x': sent.jobs.derivers['child-ocr'] } }, mirrors: { ...sent.mirrors, evictions: { 'b"': 3, size: 2 } } })!;
  expect(Object.keys(odd.jobs.derivers)).toEqual([]);
  expect(odd.mirrors.evictions).toEqual({ size: 2 });
});
