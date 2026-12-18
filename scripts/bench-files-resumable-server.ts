#!/usr/bin/env -S npx tsx
// The gateway a resumable-upload benchmark talks to (scripts/bench-files-resumable-upload.ts),
// in a process of its own so its memory is measured alone. It opens the installation under
// <dir>/home that scripts/bench-files-drive-writer.ts makes (the pramana-shaped corpus as the
// data resource `raw_data`), or makes a fresh one with an empty data resource. Prints one JSON
// line {url, projectId, attachmentId, token, files} once it listens.
//
//   npx tsx scripts/bench-files-resumable-server.ts --dir DIR
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { findFreePortFrom } from '../src/util/ports.js';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { Store } from '../src/store/db.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { WorldRegistry } from '../src/world/registry.js';
import { ObjectSnapshotEngine, ProjectResourceService } from '../src/world/resources.js';
import { DEFAULT_AUTHORIZATION_PROFILES } from '../src/platform/authorization.js';

const { values } = parseArgs({ options: { dir: { type: 'string' } } });
if (!values.dir) throw new Error('usage: bench-files-resumable-server.ts --dir DIR');
const home = path.join(path.resolve(values.dir), 'home');
fs.mkdirSync(home, { recursive: true });
process.env.KARMAX_RESTIC_NATIVE = '1';

const store = await Store.create(path.join(home, 'karmax.db'));
const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
const objects = new LocalObjectStore(path.join(home, 'objects'));
const resources = new ProjectResourceService(store, new WorldRegistry(), new ObjectSnapshotEngine(objects, broker), broker,
  undefined, undefined, { objects, cacheDir: path.join(home, 'restic-cache') });
let projectId = await store.kvGet('bench:project');
if (!projectId) { projectId = (await store.createProject('Files upload bench')).id; await store.kvSet('bench:project', projectId); }
const project = (await store.getProject(projectId))!;
let attachmentId = await store.kvGet('bench:attachment');
if (!attachmentId) {
  attachmentId = (await store.createResourceAttachment({ organizationId: project.organizationId!, projectId, name: 'raw_data', driver: 'volume@1',
    target: { kind: 'path', path: 'raw_data' }, access: 'write', isolation: 'fork', source: {}, credentialHandles: [], publish: 'review' })).id;
  await store.kvSet('bench:attachment', attachmentId);
  await resources.importFiles(attachmentId, [{ path: 'README.txt', data: Buffer.from('bench\n') }]);
}
const tokens = new TokenAuthority(store);
const client = { workflow: { getHandle: () => ({}) } } as never;
const worlds = new WorldRegistry();
const api = new KarmaxApi({ store, tokens, client, worlds, taskQueue: 'bench', resources });
const gateway = await Gateway.create({ api, store, tokens, client, worlds, taskQueue: 'bench', resources, broker, objects,
  bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(), staticDir: 'web',
  agentInfo: { provider: 'mock', reason: 'upload bench' } });
const server = await gateway.listen(await findFreePortFrom(51_800));
const capabilities = DEFAULT_AUTHORIZATION_PROFILES.find((profile) => profile.id === 'maintainer')!.capabilities as string[];
const token = (await tokens.mintPrincipal('user:bench', capabilities, projectId)).token;
const attachment = (await store.getResourceAttachment(attachmentId))!;
const target = attachment.target.kind === 'path' ? attachment.target.path : 'raw_data';
console.log(JSON.stringify({ url: server.url, projectId, attachmentId, token, files: target, objects: path.join(home, 'objects') }));
process.on('SIGTERM', () => { void server.close().finally(() => process.exit(0)); });
