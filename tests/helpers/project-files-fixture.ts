import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findFreePortFrom } from '../../src/util/ports.js';
import { Gateway } from '../../src/gateway/server.js';
import { KarmaxApi } from '../../src/platform/api.js';
import { TokenAuthority } from '../../src/platform/tokens.js';
import { KarmaxBus } from '../../src/contrib/bus.js';
import { ContributionRegistry } from '../../src/contrib/registry.js';
import { Overlays } from '../../src/store/overlays.js';
import { Store } from '../../src/store/db.js';
import { LocalObjectStore } from '../../src/store/objects.js';
import { Vault } from '../../src/autonomy/vault.js';
import { CredentialBroker } from '../../src/autonomy/broker.js';
import { WorldRegistry } from '../../src/world/registry.js';
import { WorktreeProvider } from '../../src/world/worktree.js';
import { ObjectSnapshotEngine, ProjectResourceService } from '../../src/world/resources.js';
import { AuthorizationService, DEFAULT_AUTHORIZATION_PROFILES } from '../../src/platform/authorization.js';
import { Derivations } from '../../src/platform/derivations.js';
import type { FilesActivity } from '../../src/platform/files-activity.js';
import type { ProjectFiles } from '../../src/world/project-files.js';
import { GIT_TIMES } from '../../src/world/git-times.js';

// A project for the Files page (wiki features/project-files): two "GitHub"
// repositories that are bare repositories on disk (through url.insteadOf),
// data in a real restic resource repository mounted inside one of them, and a
// real gateway serving the console and the API.

export const capsOf = (level: string) => DEFAULT_AUTHORIZATION_PROFILES.find((profile) => profile.id === level)!.capabilities;

export function sh(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' } });
}

/** A bare "GitHub" remote at remotes/<owner>/<name>.git holding `files` on `branch`. */
function remote(cleanups: Array<() => Promise<void> | void>, remotes: string, owner: string, name: string, branch: string, files: Record<string, string | Buffer>, symlinks: Record<string, string> = {}) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-files-src-'));
  cleanups.push(() => fs.rmSync(work, { recursive: true, force: true }));
  sh(work, 'init', '-q', '-b', branch);
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
    fs.writeFileSync(path.join(work, file), content);
  }
  for (const [file, target] of Object.entries(symlinks)) fs.symlinkSync(target, path.join(work, file));
  sh(work, 'add', '-A');
  sh(work, 'commit', '-qm', 'initial');
  const bare = path.join(remotes, owner, `${name}.git`);
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  sh(path.dirname(bare), 'clone', '-q', '--bare', work, bare);
  return { work, bare };
}

export async function projectFilesFixture(cleanups: Array<() => Promise<void> | void>, extra: { files?: Record<string, string | Buffer>;
  /** The database (default: SQLite in memory), e.g. a PostgreSQL URL. */
  store?: string;
  /** More of the gateway's dependencies (an email service, say). */
  gateway?: Record<string, unknown>;
  /**
   * A derivation worker beside the gateway, as main.ts runs one (C5b: plain
   * text for search is read on its queue; no converter host here, so nothing
   * else runs): `background` started as on a server, `drain` for the test to
   * run (`derivations.runOnce()`).
   */
  derive?: 'background' | 'drain';
  /** The authorization service a server runs with (who holds what now: grants, memberships), as `authorization` (none by default). */
  authorization?: boolean;
  /** More development repositories, each with a README (with two or more, the project's top level may hold data of its own). */
  repositories?: string[];
  /** Where the data is mounted (default `data/raw`, inside the one repository; `.` = the project's top level, with two or more repositories). */
  dataPath?: string;
  /** The data's files (default: a small text file, a CSV and a 300 KB binary). */
  corpus?: Array<{ path: string; data: Buffer }> } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-project-files-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  // A listing's dating walk may go on after its answer, holding its mirror (in
  // KARMAX_HOME, which goes with the file): it ends before the test does.
  cleanups.push(() => GIT_TIMES.settled());
  // `git@github.com:acme/x.git` is the bare repository under `remotes/`.
  const remotes = path.join(dir, 'remotes');
  const gitconfig = path.join(dir, 'gitconfig');
  // A file URL (file:///C:/… on Windows, where a bare path's backslashes are lost in Git's config).
  fs.writeFileSync(gitconfig, `[url "${pathToFileURL(remotes).href}/"]\n\tinsteadOf = git@github.com:\n`);
  const previous = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = gitconfig;
  cleanups.push(() => { if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = previous; });
  // Host mirrors are shared by URL, so each fixture's "GitHub" owner is its own.
  const owner = `acme-${crypto.randomBytes(4).toString('hex')}`;
  const binary = crypto.randomBytes(4096);
  binary[10] = 0;
  const site = remote(cleanups, remotes, owner, 'site', 'main', {
    'README.md': '# Site\n\nSee [the guide](docs/guide.md).\n',
    'src/app.ts': 'export const answer = 42;\n',
    'src/weird name #1.txt': 'spaces and a hash\n',
    'docs/guide.md': '## Guide\n',
    'logo.bin': binary,
    ...extra.files,
  }, { 'link-to-app': 'src/app.ts' });
  remote(cleanups, remotes, owner, 'site-wiki', 'main', { 'SPEC.md': '# Spec\n' });

  const store = await Store.create(extra.store ?? ':memory:');
  cleanups.push(() => store.close());
  const project = await store.createProject('Site Builder');
  const repository = await store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
    providerId: '1', owner, name: 'site', sshUrl: `git@github.com:${owner}/site.git`, defaultBranch: 'main', private: true });
  await store.attachProjectRepository({ projectId: project.id, repositoryId: repository.id });
  for (const [i, name] of (extra.repositories ?? []).entries()) {
    remote(cleanups, remotes, owner, name, 'main', { 'README.md': `# ${name}\n` });
    const more = await store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: String(10 + i), owner, name, sshUrl: `git@github.com:${owner}/${name}.git`, defaultBranch: 'main', private: true });
    await store.attachProjectRepository({ projectId: project.id, repositoryId: more.id });
  }
  const wiki = await store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
    providerId: '2', owner, name: 'site-wiki', sshUrl: `git@github.com:${owner}/site-wiki.git`, defaultBranch: 'main', private: true });
  await store.setProjectWikiRepository(project.id, wiki.id);
  const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
  const objects = new LocalObjectStore(path.join(dir, 'objects'));
  const worlds = new WorldRegistry();
  worlds.register(new WorktreeProvider(path.join(dir, 'worlds')));
  const resources = new ProjectResourceService(store, worlds, new ObjectSnapshotEngine(objects, broker), broker);
  const tokens = new TokenAuthority(store);
  const client = { workflow: { getHandle: () => ({}) } } as any;
  const authorization = extra.authorization ? await AuthorizationService.create(store) : undefined;
  const api = new KarmaxApi({ store, tokens, client, worlds, taskQueue: 'test', resources, ...(authorization ? { authorization } : {}) });
  const gateway = await Gateway.create({ api, store, tokens, client, worlds, taskQueue: 'test', resources, broker, objects, ...(authorization ? { authorization } : {}),
    bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(), staticDir: 'web',
    agentInfo: { provider: 'mock', reason: 'project files test' }, ...extra.gateway });
  // Closing the gateway drops its connections, not the requests it is still
  // answering (a listing holding its Git mirror in KARMAX_HOME, which goes with
  // the file): the test waits for them too.
  const answering = new Set<Promise<unknown>>();
  const handled = gateway as unknown as { handle(req: unknown, res: unknown): Promise<unknown> };
  const handle = handled.handle.bind(gateway);
  handled.handle = (req, res) => {
    const answer = handle(req, res);
    answering.add(answer);
    answer.finally(() => answering.delete(answer)).catch(() => undefined);
    return answer;
  };
  const server = await gateway.listen(await findFreePortFrom(49_800));
  cleanups.push(async () => {
    await server.close();
    while (answering.size) await Promise.allSettled(answering);
  });
  let derivations: Derivations | undefined;
  if (extra.derive) {
    const reach = gateway as unknown as { projectFiles(): ProjectFiles; filesActivity(): FilesActivity; derivationsService?: Derivations };
    derivations = new Derivations({ store, objects, files: reach.projectFiles(), activity: reach.filesActivity(), pollMs: 100 });
    reach.derivationsService = derivations;
    resources.derivedFiles = derivations;
    if (extra.derive === 'background') { derivations.start(); cleanups.push(() => derivations!.stop()); }
  }
  // Data mounted inside the repository, at site/data/raw (no data/ in Git).
  const data = await store.createResourceAttachment({ organizationId: project.organizationId!, projectId: project.id,
    name: 'raw_data', driver: 'volume@1', target: { kind: 'path', path: extra.dataPath ?? 'data/raw' }, access: 'write', isolation: 'fork',
    source: extra.dataPath === '.' ? { topLevel: true } : {}, credentialHandles: [], publish: 'review' });
  const corpus = extra.corpus ?? [
    { path: 'pages/a.txt', data: Buffer.from('alpha\n') },
    { path: 'pages/b.csv', data: Buffer.from('x,y\n1,2\n') },
    { path: 'big.bin', data: crypto.randomBytes(300_000) },
  ];
  await resources.importFiles(data.id, corpus);
  const tokenFor = async (capabilities: string[]) => (await tokens.mintPrincipal('user:alice', capabilities, project.id)).token;
  const get = (query: string, token: string, raw = false, headers: Record<string, string> = {}): Promise<{ status: number; headers: Headers;
    json(): Promise<any>; text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer> }> =>
    fetch(`${server.url}/api/projects/${project.id}/files${raw ? '/raw' : ''}?path=${encodeURIComponent(query)}`,
      { headers: { authorization: `Bearer ${token}`, ...headers } });
  return { tokens, owner, objects, remotes, resources, dir, store, project, gateway, data, corpus, site, binary, server, get, tokenFor, derivations, authorization,
    viewer: await tokenFor(capsOf('viewer') as string[]) };
}

