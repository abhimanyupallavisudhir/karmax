import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { startDevServer, DevServer } from '../src/temporal/dev-server.js';
import { makeClient } from '../src/temporal/client.js';
import { makeWorker, WorkerHandle } from '../src/temporal/worker.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { pingWorkflow, bump, finish, countQuery } from '../src/workflows/ping.js';
import type { Client } from '@temporalio/client';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('Temporal durable substrate (real dev server)', () => {
  let server: DevServer;
  let worker: WorkerHandle;
  let workerRun: Promise<void>;
  let client: Client;
  let closeClient: () => Promise<void>;

  beforeAll(async () => {
    server = await startDevServer({ headless: true, logLevel: 'never' });
    const conn = { address: server.address, namespace: server.namespace };
    worker = await makeWorker(conn);
    workerRun = worker.run();
    const c = await makeClient(conn);
    client = c.client;
    closeClient = c.close;
  }, 60_000);

  afterAll(async () => {
    worker?.shutdown();
    await workerRun?.catch(() => {});
    await closeClient?.();
    await server?.stop();
  });

  it('runs a workflow exercising activity + signal + query + durable wait', async () => {
    const handle = await client.workflow.start(pingWorkflow, {
      taskQueue: TASK_QUEUE,
      workflowId: `ping-${Date.now()}`,
      args: ['hello'],
    });

    // query (read-only re-run) before any signal
    expect(await handle.query(countQuery)).toBe(0);

    // signals (async events delivered into the running workflow)
    await handle.signal(bump, 3);
    await handle.signal(bump, 4);

    // query reflects accumulated signal state
    await expect.poll(async () => handle.query(countQuery), { timeout: 5000 }).toBe(7);

    // release the durable wait and collect the result
    await handle.signal(finish);
    const result = await handle.result();
    expect(result.started).toBe('hello');
    expect(result.count).toBe(7);
    expect(typeof result.at).toBe('number');
  });

  it('retries a transient Temporal startup failure with a fresh process', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-temporal-retry-'));
    const marker = path.join(root, 'failed-once');
    const wrapper = path.join(root, 'temporal-once');
    const temporal = process.env.TEMPORAL_CLI ?? path.join(os.homedir(), '.temporalio', 'bin', 'temporal');
    const quote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;
    fs.writeFileSync(wrapper, [
      '#!/bin/sh',
      'set -eu',
      `if [ ! -e ${quote(marker)} ]; then`,
      `  : > ${quote(marker)}`,
      "  echo 'intentional transient startup failure' >&2",
      '  exit 2',
      'fi',
      `exec ${quote(temporal)} "$@"`,
      '',
    ].join('\n'), { mode: 0o700 });
    let recovered: DevServer | undefined;
    try {
      recovered = await startDevServer({ headless: true, logLevel: 'never', cliPath: wrapper });
      expect(recovered.address).toMatch(/^127\.0\.0\.1:\d+$/);
      expect(fs.existsSync(marker)).toBe(true);
    } finally {
      await recovered?.stop();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
  // The CI flake (ops/ci, "Temporal dev server gone"): something answered on
  // the server's port for a moment, so startup returned, and then the port
  // refused every connection. An open port is not a ready server: startup
  // waits for the namespace to answer, and a process that dies first is
  // replaced by a fresh one.
  it('does not take an open port for a ready server, and replaces one that dies during startup', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-temporal-impostor-'));
    const marker = path.join(root, 'impersonated-once');
    const wrapper = path.join(root, 'temporal-impostor');
    const temporal = process.env.TEMPORAL_CLI ?? path.join(os.homedir(), '.temporalio', 'bin', 'temporal');
    const quote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;
    // First start: listen on the requested --port without serving Temporal, then die.
    const impostor = "const a=process.argv;const p=Number(a[a.indexOf('--port')+1]);"
      + "require('net').createServer(s=>s.destroy()).listen(p,'127.0.0.1',()=>setTimeout(()=>process.exit(1),1500))";
    fs.writeFileSync(wrapper, [
      '#!/bin/sh',
      'set -eu',
      `if [ ! -e ${quote(marker)} ]; then`,
      `  : > ${quote(marker)}`,
      `  exec ${quote(process.execPath)} -e ${quote(impostor)} -- "$@"`,
      'fi',
      `exec ${quote(temporal)} "$@"`,
      '',
    ].join('\n'), { mode: 0o700 });
    let started: DevServer | undefined;
    let closeProbe: (() => Promise<void>) | undefined;
    try {
      started = await startDevServer({ headless: true, logLevel: 'never', cliPath: wrapper });
      expect(fs.existsSync(marker)).toBe(true);
      const c = await makeClient({ address: started.address, namespace: started.namespace });
      closeProbe = c.close;
      const described = await c.client.workflowService.describeNamespace({ namespace: started.namespace });
      expect(described.namespaceInfo?.name).toBe(started.namespace);
    } finally {
      await closeProbe?.();
      await started?.stop();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  // When a test's server does die after startup, its exit and last stderr are
  // printed, so the failure names a cause instead of only "Connection refused".
  it('reports a test server that exits after startup, with its exit status', async () => {
    const started = await startDevServer({ headless: true, logLevel: 'never' });
    const port = started.address.split(':').at(-1)!;
    const reported: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { reported.push(args.join(' ')); });
    try {
      const pid = execFileSync('pgrep', ['-f', `temporal server start-dev .*--port ${port} `]).toString().trim().split('\n')[0]!;
      process.kill(Number(pid), 'SIGKILL');
      await expect.poll(() => reported.join('\n'), { timeout: 10_000 })
        .toMatch(new RegExp(`Temporal dev server ${started.address.replace(/\./g, '\\.')} exited unexpectedly \\(signal SIGKILL\\)`));
    } finally {
      spy.mockRestore();
      await started.stop();
    }
  }, 60_000);
});
