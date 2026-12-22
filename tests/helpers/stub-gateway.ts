import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Gateway, type GatewayDeps } from '../../src/gateway/server.js';
import { Store } from '../../src/store/db.js';
import { TokenAuthority } from '../../src/platform/tokens.js';
import { KarmaxBus } from '../../src/contrib/bus.js';
import { ContributionRegistry } from '../../src/contrib/registry.js';
import { Overlays } from '../../src/store/overlays.js';
import { WorldRegistry } from '../../src/world/registry.js';

// Below Linux's ephemeral range (32768–60999): the kernel hands those ports
// to outgoing connections (the Postgres client's) and port-0 listeners, so one
// could take a port between findFreePortFrom's probe and the bind (EADDRINUSE
// in CI run 51026835349). Clear of tavya's own defaults (4505, 7233–9233, 18233, 19222).
let nextPort = 24300;

/** Real HTTP boundary, with no Temporal or paid providers. */
export async function stubGateway(overrides: Partial<GatewayDeps> = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-gateway-regression-'));
  const store = overrides.store ?? await Store.create(':memory:');
  const tokens = overrides.tokens ?? new TokenAuthority(store);
  const gateway = await Gateway.create({ store, tokens, bus: new KarmaxBus(),
    contributions: new ContributionRegistry(), overlays: new Overlays(),
    client: {} as any, api: {} as any, taskQueue: 'test', staticDir: home,
    agentInfo: { provider: 'mock', reason: 'regression test' }, worlds: new WorldRegistry(),
    ...overrides });
  const running = await gateway.listen(nextPort);
  // Never reuse an origin: listen may skip a busy port, and fetch pools
  // keep-alive sockets per origin, so a socket to an earlier closed gateway on
  // the same port fails the next request with "other side closed".
  nextPort = running.port + 1;
  return { gateway, store, tokens, base: running.internalUrl, async close() {
    await running.close(); await store.close(); fs.rmSync(home, { recursive: true, force: true });
  } };
}
