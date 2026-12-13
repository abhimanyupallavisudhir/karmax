import { afterEach, describe, expect, it } from 'vitest';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { routedUrl, serverWithRequestDeadline } from '../src/gateway/request-deadline.js';
import { GITHUB_GIT_ROUTE } from '../src/gateway/github-git-gateway.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

/** A request whose body trickles in for `ms`: what came back, and when. */
function slowBody(port: number, path: string, ms: number): Promise<{ answer: string; after: number }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.connect(port, '127.0.0.1');
    let answer = '';
    socket.on('data', (chunk) => { answer += chunk.toString(); });
    socket.on('close', () => { clearInterval(drip); resolve({ answer, after: Date.now() - started }); });
    socket.on('error', () => undefined);
    socket.write(`POST ${path} HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n`);
    const drip = setInterval(() => { if (!socket.destroyed) socket.write('1\r\nx\r\n'); }, 50);
    setTimeout(() => { clearInterval(drip); if (!socket.destroyed) socket.write('0\r\n\r\n'); }, ms);
  });
}

/** A server like the gateway's: exempt are the paths the router sends to the Git gateway. */
async function gatewayLike(requestTimeoutMs: number): Promise<number> {
  const server = serverWithRequestDeadline((req, res) => {
    let bytes = 0;
    req.on('data', (chunk: Buffer) => { bytes += chunk.length; });
    req.on('end', () => { res.writeHead(200, { connection: 'close' }); res.end(`got ${bytes} for ${routedUrl(req.url)?.pathname}`); });
  }, { exempt: (path) => path.startsWith(GITHUB_GIT_ROUTE), requestTimeoutMs });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}

describe('the deadline on a request\'s body', () => {
  it('decides the exemption on the path the request is routed on, not on its raw target', async () => {
    const port = await gatewayLike(400);
    // Each of these is routed outside the Git gateway (`/git/github/../api/x` is
    // `/git/api/x`, the others `/api/x`), so none escapes the deadline.
    const escapes = [`${GITHUB_GIT_ROUTE}../api/x`, `${GITHUB_GIT_ROUTE}../../api/x`, `${GITHUB_GIT_ROUTE}%2e%2e/%2E%2E/api/x`,
      `${GITHUB_GIT_ROUTE}acme/../../../api/x`, `/git/github\\..\\..\\api/x`];
    expect(escapes.map((target) => routedUrl(target)?.pathname)).toEqual(['/git/api/x', '/api/x', '/api/x', '/api/x', '/api/x']);
    expect(routedUrl('//x/git/github/acme/app.git')).toBeUndefined();
    const answers = await Promise.all([...escapes, '//x/git/github/acme/app.git/git-receive-pack'].map((target) => slowBody(port, target, 1500)));
    for (const { answer, after } of answers) {
      expect(answer).toContain('408 Request Timeout');
      expect(after).toBeLessThan(1200);
    }
    // A target that resolves into the Git gateway's route stays exempt.
    const git = await slowBody(port, `/api/../${GITHUB_GIT_ROUTE.slice(1)}acme/app.git/git-receive-pack`, 1000);
    expect(git.answer).toContain('200 OK');
    expect(git.answer).toContain(`for ${GITHUB_GIT_ROUTE}acme/app.git/git-receive-pack`);
  });

  it('ends a request whose body has not arrived in time on every route but the Git gateway\'s', async () => {
    const server = serverWithRequestDeadline((req, res) => {
      let bytes = 0;
      req.on('data', (chunk: Buffer) => { bytes += chunk.length; });
      req.on('end', () => { res.writeHead(200, { connection: 'close' }); res.end(`got ${bytes}`); });
    }, { exempt: (url) => url.startsWith(GITHUB_GIT_ROUTE), requestTimeoutMs: 400 });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
    expect(server.requestTimeout).toBe(0);
    const { port } = server.address() as AddressInfo;
    const [api, git, quick] = await Promise.all([slowBody(port, '/api/tasks', 1500), slowBody(port, `${GITHUB_GIT_ROUTE}acme/app.git/git-receive-pack`, 1500),
      slowBody(port, '/api/tasks', 100)]);
    expect(api.answer).toContain('408 Request Timeout');
    expect(api.after).toBeLessThan(1200);
    expect(git.answer).toContain('200 OK');
    expect(git.answer).toMatch(/got \d{2}/);
    expect(git.after).toBeGreaterThanOrEqual(1400);
    expect(quick.answer).toContain('200 OK');
  });
});
