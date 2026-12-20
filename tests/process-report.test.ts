import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { keepProcessReportsLocal, processReport } from '../src/runtime/process-report.js';

// process.report.getReport() looked up every socket's host name on the main
// thread; the Claude Agent SDK calls it at every query(), and it held tavya.io's
// gateway 3.9–5.1 s each time (#1666). The gateway and the worker turn the
// network part of the report off at start (src/main.ts, src/runtime/activity-worker.ts).

describe('keepProcessReportsLocal', () => {
  const report = processReport()!;
  const before = report.excludeNetwork;
  afterEach(() => { report.excludeNetwork = before; });

  it('turns the network part of diagnostic reports off', () => {
    const options = { excludeNetwork: false };
    keepProcessReportsLocal(options);
    expect(options.excludeNetwork).toBe(true);
    expect(() => keepProcessReportsLocal(undefined)).not.toThrow();
  });

  it('leaves no network interfaces or endpoint names in a report with sockets open', async () => {
    const server = net.createServer((socket) => socket.on('error', () => undefined));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    const clients = await Promise.all(Array.from({ length: 20 }, () => new Promise<net.Socket>((resolve) => {
      const client = net.connect(port, '127.0.0.1', () => resolve(client));
    })));
    try {
      report.excludeNetwork = false;
      expect((process.report.getReport() as { header: Record<string, unknown> }).header.networkInterfaces).toBeDefined();
      keepProcessReportsLocal();
      const after = process.report.getReport() as { header: Record<string, unknown>; libuv: Array<Record<string, unknown>> };
      expect(after.header.networkInterfaces).toBeUndefined();
      const tcp = after.libuv.filter((handle) => handle.type === 'tcp');
      expect(tcp.length).toBeGreaterThanOrEqual(20);
      // No name was looked up: each endpoint's host is its address as it is.
      const endpoints = tcp.flatMap((handle) => [handle.localEndpoint, handle.remoteEndpoint])
        .filter((endpoint): endpoint is { host: string; ip4?: string; ip6?: string } => !!endpoint);
      expect(endpoints.length).toBeGreaterThanOrEqual(20);
      for (const endpoint of endpoints) expect(endpoint.host).toBe(endpoint.ip4 ?? endpoint.ip6);
    } finally {
      for (const client of clients) client.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
