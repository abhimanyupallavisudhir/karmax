/**
 * A hosted tavya gateway as its own process, for tests that kill it under a
 * running relay (`kill -9`, as a crashed or OOM-killed server) and start it
 * again on the same port with the same data, as a deploy does (task #1590).
 *
 *   node --import tsx tests/helpers/relay-gateway-process.ts <dir> <port> [--setup]
 *
 * Its databases are files in <dir>. `--setup` makes an owner with a personal
 * token first. It prints one JSON line when it listens: {ready, url, token?}.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Store } from '../../src/store/db.js';
import { Gateway } from '../../src/gateway/server.js';
import { KarmaxApi } from '../../src/platform/api.js';
import { TokenAuthority } from '../../src/platform/tokens.js';
import { AuthorizationService } from '../../src/platform/authorization.js';
import { KarmaxBus } from '../../src/contrib/bus.js';
import { ContributionRegistry } from '../../src/contrib/registry.js';
import { WorldRegistry } from '../../src/world/registry.js';
import { Overlays } from '../../src/store/overlays.js';
import { IdentityService } from '../../src/auth/identity.js';
import { CredentialBroker } from '../../src/autonomy/broker.js';
import { Vault } from '../../src/autonomy/vault.js';
import { AppGrants } from '../../src/auth/app-grants.js';
import { CliLatest } from '../../src/gateway/cli-latest.js';
import { hostedOnboardingKey } from '../../src/gateway/hosted-onboarding.js';

const [dir, portText, flag] = process.argv.slice(2);
const port = Number(portText);
const url = `http://127.0.0.1:${port}`;
fs.mkdirSync(dir!, { recursive: true });
const store = await Store.create(path.join(dir!, 'karmax.db'), { hosted: true });
const identity = await IdentityService.open(path.join(dir!, 'identity.db'), { baseURL: url });
identity.mailer = { configured: async () => true, send: async () => {} } as any;
identity.connectOrganizationNames(async () => store.organizationNameReservations());
store.connectUserNames(async () => identity.listUsers());
const tokens = new TokenAuthority(store), worlds = new WorldRegistry();
const broker = new CredentialBroker(new Vault(path.join(dir!, 'vault')));
const authorization = await AuthorizationService.create(store);
const client = { workflow: { getHandle: () => ({ query: async () => [] }) } } as any;
const api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: dir!, authorization, hosted: true });
const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, identity, hosted: true, hostLocal: true,
  broker, taskQueue: 'test', staticDir: path.resolve('web'), bus: new KarmaxBus(), contributions: new ContributionRegistry(),
  overlays: new Overlays(), agentInfo: { provider: 'mock', reason: 'relay restart test' }, cliLatest: new CliLatest({ fixed: '1.4.22' }) } as any);
let token: string | undefined;
if (flag === '--setup') {
  const user = await identity.createUser({ name: 'Ada', email: 'ada@example.test', password: 'long-fixture-password' });
  const organization = await store.createOrganization({ name: 'Acme', ownerUserId: user.id });
  await authorization.bootstrapOrganizationOwner('system:test', user.id, organization.id);
  await store.kvSet(hostedOnboardingKey(user.id, organization.id), JSON.stringify({ display: 'closed' }));
  const grants = new AppGrants(store);
  token = await grants.personalToken(await grants.create({ userId: user.id, kind: 'token', clientId: 'personal', name: 'relay test',
    expiresAt: Date.now() + 3_600_000 }));
}
const server = await gateway.listen(port);
process.stdout.write(`${JSON.stringify({ ready: true, url, ...(token ? { token } : {}) })}\n`);
// A graceful stop (SIGTERM) closes the relay hub as a deploy does; the tests also use SIGKILL, which closes nothing.
process.once('SIGTERM', () => { void server.close().finally(() => process.exit(0)); });
