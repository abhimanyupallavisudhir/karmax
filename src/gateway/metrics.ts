import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { authorityChangeCounts } from '../store/authorization-epoch.js';
import { STORE_BOUNDS, storeMetricsSnapshot, type StoreMetricsSnapshot } from '../store/transaction-metrics.js';
import { heapNow, type WorkerHeap } from '../temporal/worker-process.js';
import { deriveMetrics } from '../platform/derive-metrics.js';
import { repositoryPoolMetrics } from '../world/restic-native/pool.js';

/** The worker's heaps (`WorkerProcessManager.heap` / `WorkerManager.heap`),
 * and whether it is a separate child process rather than this one. */
export type MemorySource = () => { heap?: WorkerHeap; separate: boolean };

/** A child report older than a few heartbeats is unknown, not current. */
const STALE_MS = 60_000;

const BOUNDS = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 10];
/** A console build id, as the server stamps it (static-assets.ts consoleBuild). */
const CONSOLE_BUILD_ID = /^[0-9a-f]{16}$/;
/** Distinct builds remembered at once: a deploy adds one; anything else is unknown. */
const CONSOLE_BUILDS_KEPT = 32;

/** Whether a console tab runs the build this server serves (#1623). */
export type ConsoleBuildState = 'current' | 'outdated' | 'unknown';
/** A tab's build, from its `x-tavya-build` header or its socket's `build=`: valid or nothing. */
export function consoleBuildOf(value: unknown): string | undefined {
  const build = Array.isArray(value) ? value[0] : value;
  return typeof build === 'string' && CONSOLE_BUILD_ID.test(build) ? build : undefined;
}
export function consoleBuildState(build: string | undefined, current: string | undefined): ConsoleBuildState {
  return !build || !current ? 'unknown' : build === current ? 'current' : 'outdated';
}
type Sample = { count: number; sum: number; errors: number; buckets: number[] };

/** Why a live event socket (`/ws`) ended: its page closed it (`client`), the
 * gateway's ping went unanswered (`heartbeat`), it fell behind or could not be
 * routed (`behind`, 1013), its access ended or was refused (`refused`), or the
 * connection was lost with no close at all (`lost`). */
export type EventSocketEnd = 'client' | 'heartbeat' | 'behind' | 'refused' | 'lost';
/** Why an event socket's upgrade was refused before it opened: the gateway was
 * starting, stopping or holding too many upgrades (`busy`), deciding who asks
 * took too long (`timeout`), nobody it may admit (`unauthorized`), or that
 * person already has too many sockets open (`limit`). */
export type UpgradeRefusal = 'busy' | 'timeout' | 'unauthorized' | 'limit';
/** An event socket's end, by its close code: what its close frame said (sent by either side and echoed), or 1006, none. */
export function eventSocketEndOf(code: number): EventSocketEnd {
  return code === 1006 ? 'lost' : code === 1013 ? 'behind' : code === 4401 || code === 4403 ? 'refused' : 'client';
}
const EVENT_SOCKET_ENDS: readonly EventSocketEnd[] = ['client', 'heartbeat', 'behind', 'refused', 'lost'];
const UPGRADE_REFUSALS: readonly UpgradeRefusal[] = ['busy', 'timeout', 'unauthorized', 'limit'];

/** Fixed-cardinality, content-free operational measurements. Route IDs, query
 * strings, credentials, and message content never enter metric labels. */
export class GatewayMetrics {
  private readonly delay = monitorEventLoopDelay({ resolution: 20 });
  private readonly requests = new Map<string, Sample>();
  private active = 0;
  /** Console requests and open console sockets, by the build their tab runs; judged against the current build when read. */
  private readonly consoleRequests = new Map<string, number>();
  private readonly consoleTabs = new Map<string, number>();
  /** Event sockets opened, fresh or resuming after a drop (a reconnect), how they ended, and upgrades refused (#1666). */
  private readonly eventSocketOpens = { fresh: 0, resumed: 0 };
  private readonly eventSocketEnds = new Map<EventSocketEnd, number>(EVENT_SOCKET_ENDS.map((by) => [by, 0]));
  private readonly upgradeRefusals = new Map<UpgradeRefusal, number>(UPGRADE_REFUSALS.map((reason) => [reason, 0]));
  constructor(private readonly memory: MemorySource = () => ({ separate: false }),
    private readonly currentConsoleBuild: () => string | undefined = () => undefined) { this.delay.enable(); }

  /** A request from a console tab running `build` (its `x-tavya-build` header). */
  consoleRequest(build: string | undefined): void {
    const key = build && (this.consoleRequests.has(build) || this.consoleRequests.size < CONSOLE_BUILDS_KEPT) ? build : '';
    this.consoleRequests.set(key, (this.consoleRequests.get(key) ?? 0) + 1);
  }

  /** A console tab's event socket opened; the returned function is called once as it closes. */
  consoleTab(build: string | undefined): () => void {
    const key = build && (this.consoleTabs.has(build) || this.consoleTabs.size < CONSOLE_BUILDS_KEPT) ? build : '';
    this.consoleTabs.set(key, (this.consoleTabs.get(key) ?? 0) + 1);
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      const left = (this.consoleTabs.get(key) ?? 1) - 1;
      if (left > 0) this.consoleTabs.set(key, left); else this.consoleTabs.delete(key);
    };
  }

  /** An event socket opened: `resumed` when its page came back after a drop with a cursor (a reconnect). */
  eventSocketOpened(resumed: boolean): void {
    this.eventSocketOpens[resumed ? 'resumed' : 'fresh']++;
  }
  eventSocketEnded(by: EventSocketEnd): void {
    this.eventSocketEnds.set(by, (this.eventSocketEnds.get(by) ?? 0) + 1);
  }
  upgradeRefused(reason: UpgradeRefusal): void {
    this.upgradeRefusals.set(reason, (this.upgradeRefusals.get(reason) ?? 0) + 1);
  }
  private eventSocketLines(): string[] {
    return [
      '# TYPE karmax_event_sockets_opened_total counter',
      `karmax_event_sockets_opened_total{resumed="false"} ${this.eventSocketOpens.fresh}`,
      `karmax_event_sockets_opened_total{resumed="true"} ${this.eventSocketOpens.resumed}`,
      '# TYPE karmax_event_sockets_ended_total counter',
      ...[...this.eventSocketEnds].map(([by, n]) => `karmax_event_sockets_ended_total{by="${by}"} ${n}`),
      '# TYPE karmax_event_socket_upgrades_refused_total counter',
      ...[...this.upgradeRefusals].map(([reason, n]) => `karmax_event_socket_upgrades_refused_total{reason="${reason}"} ${n}`),
    ];
  }

  /** Open console tabs and their requests: current, outdated (a build this server no longer serves) or unknown. */
  private consoleLines(): string[] {
    const current = this.currentConsoleBuild();
    const tally = (counts: Map<string, number>) => {
      const by: Record<ConsoleBuildState, number> = { current: 0, outdated: 0, unknown: 0 };
      for (const [build, count] of counts) by[consoleBuildState(build || undefined, current)] += count;
      return Object.entries(by);
    };
    return [
      '# TYPE karmax_console_tabs gauge', ...tally(this.consoleTabs).map(([state, n]) => `karmax_console_tabs{build="${state}"} ${n}`),
      '# TYPE karmax_console_requests_total counter', ...tally(this.consoleRequests).map(([state, n]) => `karmax_console_requests_total{build="${state}"} ${n}`),
    ];
  }
  close(): void { this.delay.disable(); }

  begin(url: string): (status: number) => void {
    const route = url.split('?')[0] ?? '';
    const category = /^\/api\/projects\/[^/]+\/tasks$/.test(route) ? 'task_list'
      : /^\/api\/projects\/[^/]+\/search$/.test(route) ? 'search'
      : /^\/api\/tasks\//.test(route) ? 'task'
      : /^\/api\/auth\//.test(route) ? 'auth'
      : route.startsWith('/api/') ? 'other_api' : 'other';
    const start = performance.now();
    this.active++;
    let finished = false;
    return status => {
      if (finished) return;
      finished = true;
      this.active--;
      const seconds = (performance.now() - start) / 1000;
      const sample = this.requests.get(category) ?? { count: 0, sum: 0, errors: 0, buckets: BOUNDS.map(() => 0) };
      sample.count++;
      sample.sum += seconds;
      if (status >= 500 || status === 499) sample.errors++;
      for (let i = 0; i < BOUNDS.length; i++) if (seconds <= BOUNDS[i]!) sample.buckets[i] = sample.buckets[i]! + 1;
      this.requests.set(category, sample);
    };
  }

  /** `worker` is the supervised activity child's latest Store snapshot. */
  prometheus(worker?: StoreMetricsSnapshot): string {
    const seconds = (n: number) => Number.isFinite(n) ? n / 1e9 : 0;
    const lines = [
      '# TYPE karmax_http_inflight gauge', `karmax_http_inflight ${this.active}`,
      ...this.memoryLines(),
      ...this.consoleLines(),
      ...this.eventSocketLines(),
      '# TYPE karmax_event_loop_delay_seconds gauge',
      `karmax_event_loop_delay_seconds{quantile="0.95"} ${seconds(this.delay.percentile(95))}`,
      `karmax_event_loop_delay_seconds{quantile="0.99"} ${seconds(this.delay.percentile(99))}`,
      '# TYPE karmax_event_loop_delay_max_seconds gauge',
      `karmax_event_loop_delay_max_seconds ${seconds(this.delay.max)}`,
      '# TYPE karmax_http_request_duration_seconds histogram',
      '# TYPE karmax_http_errors_total counter',
    ];
    for (const [route, sample] of this.requests) {
      for (let i = 0; i < BOUNDS.length; i++)
        lines.push(`karmax_http_request_duration_seconds_bucket{route="${route}",le="${BOUNDS[i]}"} ${sample.buckets[i]}`);
      lines.push(`karmax_http_request_duration_seconds_bucket{route="${route}",le="+Inf"} ${sample.count}`,
        `karmax_http_request_duration_seconds_count{route="${route}"} ${sample.count}`,
        `karmax_http_request_duration_seconds_sum{route="${route}"} ${sample.sum}`,
        `karmax_http_errors_total{route="${route}"} ${sample.errors}`);
    }
    lines.push(...storeLines({ gateway: storeMetricsSnapshot(), ...(worker ? { worker } : {}) }));
    const authority = authorityChangeCounts();
    lines.push('# TYPE karmax_authority_changes_total counter',
      `karmax_authority_changes_total{scope="all"} ${authority.all}`, `karmax_authority_changes_total{scope="scoped"} ${authority.scoped}`);
    // Derivation jobs' step times and the Git mirror cache: both live in this process (wiki ops/deriver).
    lines.push(...deriveMetrics.prometheus());
    // The native restic reader's open repositories in this process (src/world/restic-native/pool.ts, #1666).
    const pools = repositoryPoolMetrics();
    lines.push('# TYPE karmax_restic_pool_index_bytes gauge', `karmax_restic_pool_index_bytes ${pools.indexBytes}`,
      '# TYPE karmax_restic_pool_repositories gauge', `karmax_restic_pool_repositories ${pools.repositories}`,
      '# TYPE karmax_restic_pool_forced_evictions_total counter', `karmax_restic_pool_forced_evictions_total ${pools.forcedEvictions}`);
    return lines.join('\n') + '\n';
  }

  /** Heap used/limit per V8 heap (RT-35): what operator alerts compare.
   * `workflows` is the worker's workflow thread, an isolate with its own limit
   * that holds every cached workflow; `worker` is the worker child's main heap. */
  private memoryLines(): string[] {
    const { heap: reported, separate } = this.memory();
    const worker = reported && Date.now() - reported.at < STALE_MS ? reported : undefined;
    const gateway = heapNow();
    const heaps: [string, { usedBytes: number; limitBytes: number }][] = [['gateway', gateway],
      ...(separate && worker ? [['worker', worker] as [string, WorkerHeap]] : []),
      ...(worker?.workflows ? [['workflows', worker.workflows] as [string, WorkerHeap]] : [])];
    const processes: [string, number | undefined][] = [['gateway', gateway.rssBytes], ...(separate && worker ? [['worker', worker.rssBytes] as [string, number | undefined]] : [])];
    const cache = worker?.workflowCache;
    return [
      '# TYPE karmax_heap_used_bytes gauge', ...heaps.map(([name, h]) => `karmax_heap_used_bytes{heap="${name}"} ${h.usedBytes}`),
      '# TYPE karmax_heap_limit_bytes gauge', ...heaps.map(([name, h]) => `karmax_heap_limit_bytes{heap="${name}"} ${h.limitBytes}`),
      '# TYPE karmax_process_rss_bytes gauge', ...processes.filter(([, rss]) => rss !== undefined)
        .map(([name, rss]) => `karmax_process_rss_bytes{process="${name}"} ${rss}`),
      ...(cache ? ['# TYPE karmax_workflow_cache_workflows gauge', `karmax_workflow_cache_workflows ${cache.cached}`,
        '# TYPE karmax_workflow_cache_limit gauge', `karmax_workflow_cache_limit ${cache.limit}`,
        '# TYPE karmax_workflow_cache_shrinks_total counter', `karmax_workflow_cache_shrinks_total ${cache.shrinks}`] : []),
    ];
  }
}

const STORE_HISTOGRAMS = {
  admission: 'karmax_store_transaction_admission_seconds',
  globalLock: 'karmax_store_global_lock_wait_seconds',
  entityLock: 'karmax_store_entity_lock_wait_seconds',
  duration: 'karmax_store_transaction_seconds',
} as const;

/** Store transaction timings per process (`gateway`, `worker`). */
function storeLines(processes: Record<string, StoreMetricsSnapshot>): string[] {
  const lines: string[] = [];
  for (const [timing, name] of Object.entries(STORE_HISTOGRAMS) as Array<[keyof typeof STORE_HISTOGRAMS, string]>) {
    lines.push(`# TYPE ${name} histogram`);
    for (const [process, snapshot] of Object.entries(processes)) {
      const sample = snapshot.timings[timing];
      for (let i = 0; i < STORE_BOUNDS.length; i++)
        lines.push(`${name}_bucket{process="${process}",le="${STORE_BOUNDS[i]}"} ${sample.buckets[i]}`);
      lines.push(`${name}_bucket{process="${process}",le="+Inf"} ${sample.count}`,
        `${name}_count{process="${process}"} ${sample.count}`, `${name}_sum{process="${process}"} ${sample.sum}`);
    }
  }
  lines.push('# TYPE karmax_store_transaction_failures_total counter');
  for (const [process, snapshot] of Object.entries(processes))
    for (const [reason, count] of Object.entries(snapshot.failures))
      lines.push(`karmax_store_transaction_failures_total{process="${process}",reason="${reason}"} ${count}`);
  for (const [outcome, name] of [['retried', 'karmax_store_transaction_retries_total'],
    ['exhausted', 'karmax_store_transaction_retries_exhausted_total'],
    ['unsafe', 'karmax_store_transaction_retries_refused_total']] as const) {
    lines.push(`# TYPE ${name} counter`);
    // A worker child on an older build reports no retries.
    for (const [process, snapshot] of Object.entries(processes))
      lines.push(`${name}{process="${process}"} ${snapshot.retries?.[outcome] ?? 0}`);
  }
  return lines;
}
