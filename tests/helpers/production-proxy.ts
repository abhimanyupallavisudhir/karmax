import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

/**
 * The locked-down policy tavya.io's Caddy gives every answer the app sends
 * without one (`header ?Content-Security-Policy` in deploy/Caddyfile), read
 * from the Caddyfile so the two cannot drift.
 */
export function proxyFallbackPolicy(): string {
  const caddyfile = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'deploy', 'Caddyfile'), 'utf8');
  const policy = /header \?Content-Security-Policy "([^"]+)"/.exec(caddyfile)?.[1];
  if (!policy) throw new Error('deploy/Caddyfile no longer sets a fallback Content-Security-Policy');
  return policy;
}

/**
 * A stand-in for production's proxy in front of a test gateway: requests and
 * WebSockets pass through unchanged, and an answer without a
 * Content-Security-Policy gets the Caddyfile's fallback. Tests that pass only
 * against a bare gateway missed that the offline shell's service worker,
 * served without a policy, could fetch nothing on tavya.io (task #1079).
 * Returns the proxy's origin.
 */
export async function productionProxy(target: string, cleanups: Array<() => Promise<void> | void>): Promise<string> {
  const upstream = new URL(target);
  const policy = proxyFallbackPolicy();
  const sockets = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    const forward = http.request({ host: upstream.hostname, port: upstream.port, method: req.method, path: req.url, headers: req.headers }, (answer) => {
      const headers = { ...answer.headers };
      if (!headers['content-security-policy']) headers['content-security-policy'] = policy;
      res.writeHead(answer.statusCode ?? 502, headers);
      answer.pipe(res);
    });
    forward.on('error', () => res.destroy());
    req.pipe(forward);
  });
  server.on('upgrade', (req, socket, head) => {
    const up = net.connect(Number(upstream.port), upstream.hostname, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      up.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length) up.write(head);
      socket.pipe(up).pipe(socket);
    });
    for (const s of [socket as net.Socket, up]) { sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => { socket.destroy(); up.destroy(); }); }
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
}
