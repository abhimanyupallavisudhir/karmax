// tavya-error e009eba06ae68e7e: the gateway's event loop stood still 5.1 s in
// `process.report.getReport()`, called by the Claude Agent SDK on every query()
// (model discovery) to learn the C library. A report's network section names
// both ends of every socket with a blocking reverse-DNS lookup, and the gateway
// holds ~100 sockets behind Docker's resolver.
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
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

  it('both server processes quiet their reports, and only hostUsesMusl asks for one', () => {
    const root = path.resolve(import.meta.dirname, '..');
    expect(fs.readFileSync(path.join(root, 'src/main.ts'), 'utf8')).toMatch(/^\s*quietProcessReport\(\);/m);
    expect(fs.readFileSync(path.join(root, 'src/temporal/activity-worker-main.ts'), 'utf8')).toMatch(/^quietProcessReport\(\);/m);
    const callers: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (/\.(?:ts|mts|js|mjs)$/.test(entry.name) && /\bgetReport\s*\(/.test(fs.readFileSync(file, 'utf8'))) callers.push(path.relative(root, file));
      }
    };
    walk(path.join(root, 'src'));
    expect(callers).toEqual(['src/runtime/process-report.ts']);
  });
});
