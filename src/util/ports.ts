import net from 'node:net';

/**
 * Port allocation policy. Each karmax service has a conventional *default*
 * port and, at boot, claims the lowest free port at or above it (see
 * findFreePortFrom). So a service's URL is stable run-to-run — restarting
 * karmax (e.g. after editing its own code) reclaims the same port instead of
 * jumping to a fresh OS-assigned one — while a leftover or second instance
 * still starts cleanly on the next port up.
 *
 * findFreePort/findFreePorts (:0, arbitrary OS-chosen ports) remain for tests
 * and ephemeral servers that just need *some* free port and don't care which.
 * Their ports are left reserved (see releaseReserved) for whoever binds them.
 */

/**
 * Find the lowest free TCP port at or above `start`, skipping any in `avoid`.
 * This is the default allocation strategy for karmax's long-lived services.
 */
export async function findFreePortFrom(
  start: number,
  { host = '127.0.0.1', maxTries = 512, avoid }: { host?: string; maxTries?: number; avoid?: Iterable<number> } = {},
): Promise<number> {
  const taken = new Set(avoid ?? []);
  const limit = Math.min(start + maxTries, 65536);
  for (let port = start; port < limit; port++) {
    if (taken.has(port)) continue;
    if (await isPortFree(port, host)) return port;
  }
  throw new Error(`no free port found at or above ${start} (tried up to ${limit - 1})`);
}

/**
 * Close a port-0 listener so that its port stays out of the kernel's later
 * port-0 picks while an explicit bind (SO_REUSEADDR, which Node and Go set)
 * still succeeds: connect to it and close the accepted side first, leaving a
 * TIME_WAIT socket on the port for ~60 s. Temporal's dev server picks its own
 * internal ports the same way (cli internal/devserver/freeport.go) before it
 * binds the one we give it; a plainly released port was among those picks
 * about once in 400 starts, so the test server answered on our port for a
 * moment and then died (ops/ci, "Temporal dev server gone"). Best effort: a
 * failed reservation still releases the port.
 */
async function releaseReserved(srv: net.Server, port: number, host: string): Promise<void> {
  const target = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('reservation timed out')), 2000);
      srv.once('connection', (accepted) => {
        accepted.on('error', () => {});
        accepted.destroy(); // the accepting side closes first: it holds the TIME_WAIT
        client.once('close', () => { clearTimeout(timer); resolve(); });
        client.end();
      });
      const client = net.connect({ port, host: target });
      client.on('error', (error) => { clearTimeout(timer); reject(error); });
    });
  } catch {
    /* the port is still released below, merely unreserved */
  }
  await new Promise<void>((resolve) => srv.close(() => resolve()));
}

function listenOnAnyPort(host: string): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', (error) => {
      srv.close(() => reject(error));
    });
    srv.listen(0, host, () => {
      const addr = srv.address();
      if (addr && typeof addr === 'object') resolve({ server: srv, port: addr.port });
      else srv.close(() => reject(new Error('could not determine free port')));
    });
  });
}

/** Ask the OS for a free TCP port by binding to :0 and reading it back; the
 *  port is released reserved (releaseReserved) for the caller to bind.
 *
 *  The `error` path closes the server too. It used to reject and walk away,
 *  leaking a listening (or half-open) socket per failure — and `srv.unref()` only
 *  stops it holding the event loop open, it does not release the handle. A caller
 *  that retries in a loop (boot allocating several service ports) leaked one each
 *  time round. */
export async function findFreePort(host = '127.0.0.1'): Promise<number> {
  const { server, port } = await listenOnAnyPort(host);
  await releaseReserved(server, port, host);
  return port;
}

/**
 * Find `n` distinct free ports. We hold each socket open until all are found
 * so the OS does not hand us the same port twice, then release them reserved.
 */
export async function findFreePorts(n: number, host = '127.0.0.1'): Promise<number[]> {
  const found: { server: net.Server; port: number }[] = [];
  try {
    for (let i = 0; i < n; i++) found.push(await listenOnAnyPort(host));
  } catch (error) {
    await Promise.all(found.map(({ server }) => new Promise<void>((r) => server.close(() => r()))));
    throw error;
  }
  await Promise.all(found.map(({ server, port }) => releaseReserved(server, port, host)));
  return found.map(({ port }) => port);
}

/** True if `port` is currently bindable on `host`. */
export function isPortFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.listen(port, host, () => srv.close(() => resolve(true)));
  });
}

/** Poll until a TCP port is accepting connections (a service has come up). */
export async function waitForPort(
  port: number,
  { host = '127.0.0.1', timeoutMs = 30_000, intervalMs = 200 } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const ok = await new Promise<boolean>((resolve) => {
      const sock = net.connect({ port, host });
      sock.setTimeout(intervalMs);
      sock.once('connect', () => {
        sock.destroy();
        resolve(true);
      });
      sock.once('error', () => {
        sock.destroy();
        resolve(false);
      });
      sock.once('timeout', () => {
        sock.destroy();
        resolve(false);
      });
    });
    if (ok) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for port ${port} on ${host}`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
