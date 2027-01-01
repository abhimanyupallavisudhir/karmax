// tavya-error e009eba06ae68e7e: the gateway's event loop stood still 5.1 s in
// `process.report.getReport()`, called by the Claude Agent SDK on every query()
// (model discovery) to learn the C library. A report's network section names
// both ends of every socket with a blocking reverse-DNS lookup, and the gateway
// holds ~100 sockets behind Docker's resolver.
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { claudeModels } from '../src/agent/models.js';
import { claudeCodeExecutable, localProviderCli } from '../src/agent/provider-cli.js';
import { hostUsesMusl, quietProcessReport } from '../src/runtime/process-report.js';

const report = process.report as unknown as { excludeNetwork: boolean; getReport: () => any };

describe('process reports on a server loop', () => {
  const excluded = report.excludeNetwork;
  afterEach(() => {
    report.excludeNetwork = excluded;
    vi.restoreAllMocks();
  });

  it('the real Agent SDK never asks process.report which binary to run', async () => {
    claudeCodeExecutable(); // our own one read of the C library, before watching
    const getReport = vi.spyOn(report, 'getReport');
    const apiKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-not-a-key';
    try {
      // The real SDK, the real Claude Code binary; the probe gives up quickly.
      await claudeModels(undefined, 300, { apiModels: async () => [{ id: 'claude-test' }] });
    } finally {
      if (apiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = apiKey;
    }
    expect(getReport.mock.calls.length, 'the SDK looked up the C library on the event loop').toBe(0);
  });

  it('names the resolved Claude Code binary in every model-discovery query', async () => {
    let options: any;
    const apiKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-not-a-key';
    try {
      await claudeModels(undefined, 1_000, {
        query: (input: any) => {
          options = input.options;
          return { supportedModels: async () => [{ value: 'sonnet' }], close() {} };
        },
        apiModels: async () => [],
      });
    } finally {
      if (apiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = apiKey;
    }
    expect(claudeCodeExecutable()).toBe(localProviderCli('claude'));
    expect(fs.existsSync(claudeCodeExecutable()!)).toBe(true);
    expect(options.pathToClaudeCodeExecutable).toBe(claudeCodeExecutable());
  });

  // CI #5018: Claude Code still wrote into the probe's home as it was removed
  // (ENOTEMPTY), and the model list failed with it.
  it('lists the models even when the probe\'s scratch home cannot be removed at once', async () => {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-not-a-key';
    const rm = fs.rmSync;
    // Removed asynchronously (fs.rmSync's retries slept the gateway's loop, #1897).
    const removals = vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(
      Object.assign(new Error('ENOTEMPTY: directory not empty, rmdir'), { code: 'ENOTEMPTY' }),
    );
    let home: string | undefined;
    try {
      const models = await claudeModels(undefined, 1_000, {
        query: (input: any) => {
          home = Object.values(input.options.env as Record<string, string>).find((value) => value.includes('karmax-claude-models-'));
          return { supportedModels: async () => [{ value: 'sonnet' }], close() {} };
        },
        apiModels: async () => [],
      });
      expect(models.map((model) => model.id)).toContain('sonnet');
      expect(removals).toHaveBeenCalled();
    } finally {
      if (apiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = apiKey;
      removals.mockRestore();
      if (home) rm(home, { recursive: true, force: true });
    }
  });

  it('a quieted process resolves no socket name for its report', async () => {
    const server = net.createServer(() => undefined).listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const port = (server.address() as net.AddressInfo).port;
    const client = net.connect(port, '127.0.0.1');
    await new Promise<void>((resolve) => client.once('connect', () => resolve()));
    try {
      // Each endpoint's `host` is a reverse-DNS answer (127.0.0.1 → localhost),
      // looked up synchronously; excluded, it is the address itself.
      const hosts = () => (report.getReport().libuv as any[])
        .filter((handle) => handle.type === 'tcp')
        .flatMap((handle) => [handle.localEndpoint, handle.remoteEndpoint])
        .filter((endpoint) => endpoint && (endpoint.ip4 ?? endpoint.ip6) === '127.0.0.1')
        .map((endpoint) => endpoint.host);
      report.excludeNetwork = false;
      expect(hosts(), 'a report resolves socket names by default (the slow part)').toContain('localhost');
      quietProcessReport();
      expect(report.excludeNetwork).toBe(true);
      const quiet = hosts();
      expect(quiet.length).toBeGreaterThanOrEqual(2);
      expect(new Set(quiet)).toEqual(new Set(['127.0.0.1']));
    } finally {
      client.destroy();
      server.close();
    }
  });

  it('reads the C library once per process, quietly', () => {
    report.excludeNetwork = false;
    const first = hostUsesMusl();
    const getReport = vi.spyOn(report, 'getReport');
    expect(hostUsesMusl()).toBe(first);
    expect(getReport).not.toHaveBeenCalled();
    expect(first).toBe(false); // this test machine is glibc
  });

  it('a process that resolves the Claude binary, as every SDK call does first, makes no report resolve names', () => {
    // A fresh process: this one's report setting is already changed by the tests above.
    const script = [
      "const { claudeCodeExecutableOption } = await import('./src/agent/provider-cli.ts');",
      'const before = process.report.excludeNetwork;',
      'const option = claudeCodeExecutableOption();',
      'console.log(JSON.stringify({ before, after: process.report.excludeNetwork, named: !!option.pathToClaudeCodeExecutable }));',
    ].join('\n');
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script],
      { cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8', timeout: 60_000 });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout.trim().split('\n').pop()!)).toEqual({ before: false, after: true, named: true });
  });
});
