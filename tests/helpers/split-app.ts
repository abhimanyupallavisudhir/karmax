import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { startDevServer } from '../../src/temporal/dev-server.js';
import { findFreePort } from '../../src/util/ports.js';

/**
 * The real app (`src/main.ts`) on a PostgreSQL schema of its own and a Temporal
 * dev server, as tests/split-main.test.ts boots it: process mode by default
 * (a gateway and its supervised activity-worker child, as tavya.io runs).
 * Used by tests/derive-worker.test.ts and benchmarks/derive-worker-event-loop.ts.
 */
export interface SplitApp {
  base: string;
  home: string;
  /** The database URL (its own schema). */
  database: string;
  /** The gateway's pid, and its activity-worker child's (process mode). */
  pid: number;
  workerPid?: number;
  log(): string;
  stop(): Promise<number | null>;
  /** Everything it made: the schema, its home, the Temporal server. */
  dispose(): Promise<void>;
}

export async function bootSplitApp(postgres: string, options: { mode?: 'process' | 'combined'; env?: NodeJS.ProcessEnv; heapMb?: number } = {}): Promise<SplitApp> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-split-app-'));
  const schema = `app_${crypto.randomUUID().replaceAll('-', '')}`;
  const target = new URL(postgres);
  target.searchParams.set('options', `-csearch_path=${schema}`);
  const admin = new Pool({ connectionString: postgres });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const server = await startDevServer({ headless: true, logLevel: 'never' });
  const port = await findFreePort();
  const base = `http://127.0.0.1:${port}`;
  const logFile = path.join(home, 'main.log');
  const log = fs.openSync(logFile, 'a');
  const app: ChildProcess = spawn(process.execPath, ['--import', 'tsx', `--max-old-space-size=${options.heapMb ?? 512}`, 'src/main.ts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['ignore', log, log],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, KARMAX_HOME: home,
      KARMAX_HOST: '127.0.0.1', KARMAX_PORT: String(port), KARMAX_HOST_LOCAL: '0',
      KARMAX_DATABASE_URL: target.href, KARMAX_TEMPORAL_ADDRESS: server.address,
      KARMAX_TEMPORAL_NAMESPACE: server.namespace, KARMAX_TASK_QUEUE: `split-app-${crypto.randomUUID()}`,
      KARMAX_AGENT_PROVIDER: 'mock', KARMAX_WORKER_MODE: options.mode ?? 'process', ...options.env },
  });
  const exit = new Promise<number | null>(resolve => app.once('exit', code => resolve(code)));
  const readLog = () => fs.readFileSync(logFile, 'utf8');
  const dispose = async () => {
    if (app.exitCode === null && app.signalCode === null) app.kill('SIGKILL');
    await exit;
    await server.stop();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    await admin.end();
    fs.closeSync(log);
    fs.rmSync(home, { recursive: true, force: true });
  };
  try {
    const deadline = Date.now() + 60_000;
    for (;;) {
      if (app.exitCode !== null || app.signalCode !== null) throw new Error(readLog().slice(-8000));
      const status = await fetch(`${base}/api/health/ready`, { signal: AbortSignal.timeout(1000) }).then((r) => r.status, () => 0);
      if (status === 200) break;
      if (Date.now() > deadline) throw new Error(`the app did not become ready:\n${readLog().slice(-8000)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const children = fs.readFileSync(`/proc/${app.pid}/task/${app.pid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number);
    const workerPid = children.find(pid => {
      try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('activity-worker-main.ts'); } catch { return false; }
    });
    return { base, home, database: target.href, pid: app.pid!, ...(workerPid ? { workerPid } : {}), log: readLog,
      stop: async () => { app.kill('SIGTERM'); return exit; }, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
