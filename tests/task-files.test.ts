import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Store } from '../src/store/db.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { StorageLocationService } from '../src/store/storage-locations.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { WorldRegistry } from '../src/world/registry.js';
import { WorktreeProvider } from '../src/world/worktree.js';
import { WorldCheckpointService } from '../src/world/checkpoint.js';
import { ObjectSnapshotEngine, ProjectResourceService } from '../src/world/resources.js';
import { ProjectFiles } from '../src/world/project-files.js';
import { ensureIdentity, git, gitOrThrow } from '../src/world/git.js';
import { WorldNotRunningError, type WorldHandle } from '../src/world/types.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxApi } from '../src/platform/api.js';
import { apiOps, createPlatformMcpServer } from '../src/platform/mcp.js';
import { platformToolHandlers } from '../src/agent/tools.js';
import { hiddenTaskFile, taskFileToolAnswer, TASK_FILE_LIMITS } from '../src/domain/task-files.js';
import { CapabilityError, NotFoundError } from '../src/platform/errors.js';

// Another task's files, read by an agent or a person (wiki features/task-files):
// nonvf #3's reviewer could not check #5's Lean proof — its branch was not
// published, its machine could not reach GitHub. Read from the task's latest
// state without waking it, with secrets, Git-ignored files and tavya's own
// folders left out. A real worktree world, a real chunked checkpoint, real Git.

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-files-')); dirs.push(dir);
  const repo = path.join(dir, 'proofs');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  await gitOrThrow(repo, ['init', '-qb', 'main']); await ensureIdentity(repo);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'build/\n*.log\n');
  fs.writeFileSync(path.join(repo, 'README.md'), '# Proofs\n');
  fs.writeFileSync(path.join(repo, 'src/old.lean'), 'theorem old : True := trivial\n');
  fs.writeFileSync(path.join(repo, 'src/tokens.ts'), 'export const TOKENS = ["a"];\n');
  await gitOrThrow(repo, ['add', '.']); await gitOrThrow(repo, ['commit', '-qm', 'init']);
  const store = await Store.create(':memory:');
  const organization = await store.createOrganization({ name: 'nonvf' });
  const project = await store.createProject('nonvf', { repos: [repo], defaultBase: 'main', worldProvider: 'worktree' }, organization.id);
  const task = (title: string) => store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: title } });
  const prover = await task('Prove the lemma');
  const reviewer = await task('Review the proof');
  const worlds = new WorldRegistry(); worlds.register(new WorktreeProvider(path.join(dir, 'worlds')));
  const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
  const objects = new LocalObjectStore(path.join(dir, 'objects'));
  const locations = new StorageLocationService(store, objects, broker);
  await locations.ensureManaged(project.organizationId!);
  const resources = new ProjectResourceService(store, worlds, new ObjectSnapshotEngine(objects, broker, locations), broker, undefined, locations);
  const checkpoints = new WorldCheckpointService(store, worlds, objects, broker, undefined, resources);
  const world = await worlds.create('worktree', { taskId: prover.id, repos: [repo], base: 'main' });
  world.handle.meta = { projectId: project.id };
  world.handle = await store.registerWorld(world.handle, project.id) as WorldHandle;
  await store.setWorldState(world.handle, 'ready');
  const root = world.handle.root;
  // The prover's work: a commit (never pushed), then uncommitted changes.
  fs.writeFileSync(path.join(root, 'src/Main.lean'), 'theorem main : 1 + 1 = 2 := by\n  norm_num\n');
  await gitOrThrow(root, ['add', '.']); await gitOrThrow(root, ['commit', '-qm', 'the proof']);
  fs.writeFileSync(path.join(root, 'README.md'), '# Proofs\n\nMain is proved. API_TOKEN=sk-live-abcdef0123456789\n');
  fs.rmSync(path.join(root, 'src/old.lean'));
  fs.mkdirSync(path.join(root, 'notes'));
  fs.writeFileSync(path.join(root, 'notes/plan.md'), 'step one: norm_num\n');
  const workspaces = { project: async () => ({ version: 1, organization: { id: '', name: '' }, project: { id: project.id, name: 'nonvf' },
    directory: 'nonvf', workdir: '.', repositories: [], resources: [], secrets: [{ id: 's', name: 'creds', file: 'creds.json', configured: true }], install: [] }) as any };
  let opened = 0;
  const files = new ProjectFiles({ store, workspaces, gitCredential: async () => ({}), checkpoints,
    openWorld: async (taskId) => {
      opened++;
      if ((await store.worldState(world.handle.id)) === 'parked') throw new Error('Paused sandbox not found');
      const live = taskId === prover.id ? world : await worlds.open((await store.currentWorld(taskId)) as WorldHandle);
      return { world: live, release: async () => {} };
    } });
  const tokens = new TokenAuthority(store);
  const signals: Array<{ id: string; name: string; args: unknown[] }> = [];
  const client = { workflow: { getHandle: (id: string) => ({ signal: async (name: string, ...args: unknown[]) => { signals.push({ id, name, args }); } }) } } as any;
  const api = new KarmaxApi({ store, tokens, client, taskQueue: 'test', worlds, projectFiles: files, broker });
  const mint = async (caps: string[], taskId = reviewer.id, projectId = project.id) => (await tokens.mint({
    taskId, projectId, organizationId: organization.id, profileId: 'do', role: 'do',
    principal: `task-agent:${taskId}:do`, ceiling: caps, grantorCaps: caps })).token;
  const reader = await mint(['task:read', 'task:conversation:read', 'task:conversation:message', 'task:git:import']);
  /** The prover's world as a cloud sandbox: parked or running, never on this host. */
  const asCloud = async (state: 'ready' | 'parked') => {
    world.handle = await store.registerWorld({ ...world.handle, kind: 'e2b', generation: (world.handle.generation ?? 0) + 1 }, project.id) as WorldHandle;
    await store.setWorldState(world.handle, state);
  };
  return { dir, repo, store, organization, project, prover, reviewer, worlds, world, root, checkpoints, files, api, tokens, mint, reader,
    signals, asCloud, opened: () => opened, task };
}

describe("another task's files", () => {
  it('reads a parked task from its last save without waking it, and says so', async () => {
    const f = await fixture();
    await f.checkpoints.checkpoint(f.world.handle);
    await f.asCloud('parked');
    const listing = await f.api.listTaskFiles(f.reader, String(f.prover.num));
    expect(listing.state).toMatchObject({ mode: 'saved', at: expect.any(Number) });
    expect(listing.task).toMatchObject({ id: f.prover.id, num: f.prover.num, title: 'Prove the lemma' });
    expect(listing.entries!.map((entry) => entry.name)).toEqual(['notes', 'src', '.gitignore', 'README.md']);
    const src = await f.api.listTaskFiles(f.reader, `#${f.prover.num}`, { path: 'src' });
    expect(src.entries!.map((entry) => entry.name)).toEqual(['Main.lean', 'tokens.ts']);
    const proof = await f.api.readTaskFile(f.reader, f.prover.id, { path: 'src/Main.lean' });
    expect(proof.content).toBe('theorem main : 1 + 1 = 2 := by\n  norm_num');
    expect(proof.lines).toEqual({ from: 1, to: 2, total: 2 });
    // Saved, uncommitted, with its secret-looking value redacted.
    const readme = await f.api.readTaskFile(f.reader, f.prover.id, { path: 'README.md' });
    expect(readme.content).toContain('Main is proved.');
    expect(readme.content).not.toContain('sk-live');
    expect(readme.redacted).toBe(1);
    expect(taskFileToolAnswer('read', readme)).toMatch(/^Task #\d+, as saved at \d{4}-\d\d-\d\d \d\d:\d\d UTC: README.md lines 1–3 of 3 \(1 secret-looking value redacted\)\n# Proofs\n\nMain is proved. API_TOKEN=\[redacted\]$/);
    await expect(f.api.readTaskFile(f.reader, f.prover.id, { path: 'src/old.lean' })).rejects.toThrow(NotFoundError);
    // Search: the commit's files and the saved ones, not the deleted one.
    const found = await f.api.searchTaskFiles(f.reader, String(f.prover.num), { query: 'norm_num|theorem' });
    expect(found.matches).toEqual([
      { path: 'notes/plan.md', line: 1, text: 'step one: norm_num' },
      { path: 'src/Main.lean', line: 1, text: 'theorem main : 1 + 1 = 2 := by' },
      { path: 'src/Main.lean', line: 2, text: '  norm_num' },
    ]);
    expect(found.state.mode).toBe('saved');
    // Its world was never opened.
    expect(f.opened()).toBe(0);
  });

  it('reads a running task live, leaving out secrets, Git-ignored files and tavya’s own folder', async () => {
    const f = await fixture();
    fs.mkdirSync(path.join(f.root, '.karmax-injection'), { recursive: true });
    fs.writeFileSync(path.join(f.root, '.karmax-injection/token'), 'kx_token');
    fs.writeFileSync(path.join(f.root, '.env'), 'API_KEY=secret\n');
    fs.writeFileSync(path.join(f.root, 'creds.json'), '{"k":1}');
    fs.writeFileSync(path.join(f.root, 'id_ed25519'), 'PRIVATE KEY');
    fs.writeFileSync(path.join(f.root, 'client_secret.json'), '{"k":1}');
    fs.writeFileSync(path.join(f.root, 'lake.log'), 'norm_num in a log\n');
    fs.mkdirSync(path.join(f.root, 'build'));
    fs.writeFileSync(path.join(f.root, 'build/out.olean'), 'norm_num built\n');
    fs.writeFileSync(path.join(f.root, 'binary.dat'), Buffer.from([1, 0, 2, 3]));
    const listing = await f.api.listTaskFiles(f.reader, String(f.prover.num));
    expect(listing.state).toEqual({ mode: 'live' });
    expect(listing.entries!.map((entry) => entry.name)).toEqual(['notes', 'src', '.gitignore', 'binary.dat', 'README.md']);
    // .karmax-injection and .git (tavya's), .env, creds.json, id_ed25519, client_secret.json (secrets), build/ and lake.log (ignored).
    expect(listing.hidden).toBe(8);
    expect(taskFileToolAnswer('list', listing)).toMatch(/^Task #\d+, live from its running world: \/ \(8 hidden: secrets, Git-ignored or tavya's own\)\nnotes\//);
    for (const [file, why] of <Array<[string, string]>>[['.env', 'may hold secrets'], ['creds.json', 'may hold secrets'], ['id_ed25519', 'may hold secrets'],
      ['.karmax-injection/token', 'may hold secrets'], ['.git/config', 'may hold secrets'], ['build/out.olean', 'Git ignores'], ['lake.log', 'Git ignores']])
      await expect(f.api.readTaskFile(f.reader, f.prover.id, { path: file }), file).rejects.toThrow(why);
    expect((await f.api.readTaskFile(f.reader, f.prover.id, { path: 'binary.dat' }))).toMatchObject({ binary: true, size: 4 });
    expect((await f.api.readTaskFile(f.reader, f.prover.id, { path: 'notes/plan.md' })).content).toBe('step one: norm_num');
    // Search reads only what may be shown.
    const found = await f.api.searchTaskFiles(f.reader, f.prover.id, { query: 'norm_num' });
    expect(found.state).toEqual({ mode: 'live' });
    expect(found.matches.map((match) => match.path)).toEqual(['notes/plan.md', 'src/Main.lean']);
    expect(found.hidden).toBeGreaterThanOrEqual(1);
    const secret = await f.api.searchTaskFiles(f.reader, f.prover.id, { query: 'API_TOKEN' });
    expect(secret.matches).toEqual([{ path: 'README.md', line: 3, text: 'Main is proved. API_TOKEN=[redacted]' }]);
    // An invalid regular expression is searched as text.
    expect((await f.api.searchTaskFiles(f.reader, f.prover.id, { query: '1 + 1 = 2 := by(' })).matches).toEqual([]);
    expect(f.opened()).toBeGreaterThan(0);
  });

  it('falls back to the last save when a running world parks before it can be read', async () => {
    const f = await fixture();
    await f.checkpoints.checkpoint(f.world.handle);
    // The store still says it runs; the provider says it does not (an E2B sandbox that paused itself).
    await f.store.setWorldState(f.world.handle, 'ready');
    const files = new ProjectFiles({ store: f.store, workspaces: { project: async () => ({ resources: [], secrets: [], repositories: [] }) } as any,
      gitCredential: async () => ({}), checkpoints: f.checkpoints, openWorld: async () => { throw new Error('the task\'s computer is not running'); } });
    const node = await files.stat(f.project.id, '', { data: true, view: { kind: 'task', taskId: f.prover.id } });
    expect(node.view).toMatchObject({ mode: 'saved' });
  });

  it('never connects to a paused sandbox when asked not to wake it: its control plane is asked first', async () => {
    const registry = new WorldRegistry();
    let state: 'ready' | 'parked' = 'parked';
    let connected = 0;
    registry.register({ kind: 'paused-cloud', capabilities: { remote: true }, probe: async () => state,
      open: async (handle: WorldHandle) => { connected++; return { handle } as any; } } as any);
    const handle = { kind: 'paused-cloud', id: 'w1', root: '/home/user/work', branch: 'b', base: 'main' } as any;
    await expect(registry.open(handle, { wake: false })).rejects.toThrow(WorldNotRunningError);
    expect(connected).toBe(0);
    state = 'ready';
    await registry.open(handle, { wake: false });
    expect(connected).toBe(1);
  });

  it('pages a large file, and bounds a search', async () => {
    const f = await fixture();
    const lines = Array.from({ length: 25_000 }, (_, at) => `line ${at + 1} ${'x'.repeat(20)}`);
    fs.writeFileSync(path.join(f.root, 'notes/big.txt'), lines.join('\n'));
    const first = await f.api.readTaskFile(f.reader, f.prover.id, { path: 'notes/big.txt' });
    expect(first.truncated).toBe(true);
    expect(Buffer.byteLength(first.content!)).toBeLessThanOrEqual(TASK_FILE_LIMITS.readBytes);
    expect(first.lines!.from).toBe(1);
    const next = await f.api.readTaskFile(f.reader, f.prover.id, { path: 'notes/big.txt', offset: first.lines!.to + 1, limit: 2 });
    expect(next.content).toBe(`${lines[first.lines!.to]}\n${lines[first.lines!.to + 1]}`);
    expect(taskFileToolAnswer('read', first)).toContain(`[… more: read again with offset ${first.lines!.to + 1}]`);
    const many = await f.api.searchTaskFiles(f.reader, f.prover.id, { query: 'line', path: 'notes' });
    expect(many.matches).toHaveLength(TASK_FILE_LIMITS.matches);
    expect(many.truncated).toBe(true);
  });

  it('is allowed exactly to whoever may read the task’s conversation, and refuses in plain words', async () => {
    const f = await fixture();
    // Sees the task but not its conversation: told which right is missing.
    const noConversation = await f.mint(['task:read']);
    await expect(f.api.readTaskFile(noConversation, String(f.prover.num), { path: 'README.md' }))
      .rejects.toThrow(new CapabilityError(`Reading task #${f.prover.num}'s files needs the right to read its conversation in its project.`, { missing: 'task:conversation:read' }));
    await expect(f.api.readTaskFile(noConversation, String(f.prover.num), { path: 'README.md' })).rejects.toMatchObject({ missing: 'task:conversation:read' });
    // Cannot see the task at all: as if there were none (#1102).
    const blind = await f.mint(['repository:read']);
    // The same words as a number no task has (src/platform/task-ref.ts), saying where it looked.
    const none = (num: number) => new NotFoundError(`There is no task #${num} in project nonvf. A task of another project: <project>#${num}, or its id.`);
    await expect(f.api.listTaskFiles(blind, String(f.prover.num))).rejects.toThrow(none(f.prover.num!));
    await expect(f.api.listTaskFiles(f.reader, '9999')).rejects.toThrow(none(9999));
    // Another organization's task, by its id: the same answer as an id that never existed.
    const other = await f.store.createOrganization({ name: 'other' });
    const elsewhere = await f.store.createProject('elsewhere', {}, other.id);
    const foreign = await f.store.createTask({ projectId: elsewhere.id, title: 'Private', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'x' } });
    await expect(f.api.listTaskFiles(f.reader, foreign.id)).rejects.toThrow(new NotFoundError(`There is no task ${foreign.id}.`));
    await expect(f.api.listTaskFiles(f.reader, 'task_never')).rejects.toThrow(new NotFoundError('There is no task task_never.'));
    // No such attempt.
    await expect(f.api.listTaskFiles(f.reader, String(f.prover.num), { attempt: 3 })).rejects.toThrow(`Task #${f.prover.num} has no attempt 3`);
  });

  it('gives agents the same reads through their tools and the platform MCP server', async () => {
    const f = await fixture();
    // The in-world tools call the gateway; here they call the API directly, as the gateway does.
    const tools = platformToolHandlers({} as any, { platformRequest: async (method: string, route: string) => {
      const url = new URL(route, 'http://x');
      const match = url.pathname.match(/^\/api\/tasks\/([^/]+)\/files(?:\/(read|search))?$/)!;
      const key = decodeURIComponent(match[1]!);
      const q = Object.fromEntries(url.searchParams);
      if (match[2] === 'read') return f.api.readTaskFile(f.reader, key, { path: q.path!, ...(q.offset ? { offset: Number(q.offset) } : {}) });
      if (match[2] === 'search') return f.api.searchTaskFiles(f.reader, key, { query: q.q!, ...(q.path ? { path: q.path } : {}) });
      expect(method).toBe('GET');
      return f.api.listTaskFiles(f.reader, key, q.path ? { path: q.path } : {});
    } } as any);
    expect(await tools.read_task_file!({ task: String(f.prover.num), path: 'src/Main.lean' }))
      .toBe(`Task #${f.prover.num}, live from its running world: src/Main.lean lines 1–2 of 2\ntheorem main : 1 + 1 = 2 := by\n  norm_num`);
    expect(await tools.list_task_files!({ task: String(f.prover.num), path: 'src' }))
      .toBe(`Task #${f.prover.num}, live from its running world: src\nMain.lean  ${'theorem main : 1 + 1 = 2 := by\n  norm_num\n'.length}\ntokens.ts  29`);
    expect(await tools.search_task_files!({ task: f.prover.id, query: 'norm_num', path: 'src' }))
      .toMatch(/^Task #\d+, live from its running world: 1 match in 2 files under src\nsrc\/Main.lean:2:   norm_num$/);

    const server = createPlatformMcpServer(apiOps(f.api, () => f.reader));
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(clientT);
    const read: any = await client.callTool({ name: 'read_task_file', arguments: { task: String(f.prover.num), path: 'notes/plan.md' } });
    expect(read.content[0].text).toMatch(/notes\/plan.md lines 1–1 of 1\nstep one: norm_num$/);
    const refused: any = await client.callTool({ name: 'read_task_file', arguments: { task: String(f.prover.num), path: '.env' } });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.content[0].text).toContain('may hold secrets');
    await client.close();
  });

  it('never shows files named for secrets, and still shows code named for them', () => {
    for (const hidden of ['.env', 'app/.env.production', '.ssh/config', 'a/.aws/credentials', 'server.pem', 'tls.key', 'id_rsa', '.netrc', '.npmrc',
      'credentials.json', 'config/secrets.yaml', 'client_secret_123.json', 'api-tokens.yml', '.karmax-injection/jobs/x/log', '.git/HEAD', 'passwords.txt'])
      expect(hiddenTaskFile(hidden), hidden).toBe(true);
    for (const shown of ['.env.example', 'src/tokens.ts', 'src/platform/secret-scrubbing.md', 'tokenizer.json', 'tokenizer_config.json',
      'id_rsa.pub', 'docs/password-reset.md', 'keyboard.ts', 'src/cli/secrets.ts', 'Main.lean'])
      expect(hiddenTaskFile(shown), shown).toBe(false);
  });
});

describe("importing another task's branch", () => {
  it('copies a running task’s unpublished branch straight from its world, without its agent', async () => {
    const f = await fixture();
    const destination = await f.worlds.create('worktree', { taskId: f.reviewer.id, repos: [f.repo], base: 'main' });
    destination.handle = await f.store.registerWorld(destination.handle, f.project.id) as WorldHandle;
    const tip = await gitOrThrow(f.root, ['rev-parse', 'HEAD']);
    const imported = await f.api.importTaskBranch(f.reader, String(f.prover.num));
    expect(imported).toMatchObject({ sourceTaskId: f.prover.id, from: 'live', uncommitted: 3,
      refs: [{ branch: f.world.handle.branch, ref: `refs/tavya/tasks/${f.prover.id}/${destination.handle.repos![0]!.name}`, sha: tip }] });
    expect(imported.message).toMatch(/from its running world.*3 uncommitted files, not in its branch: read them with read_task_file/);
    expect(await gitOrThrow(destination.handle.root, ['show', `${imported.refs![0]!.ref}:src/Main.lean`])).toContain('norm_num');
    // Nothing was pushed, and nobody was asked.
    expect((await git(f.repo, ['rev-parse', '--verify', `refs/heads/${f.world.handle.branch}`])).stdout.trim()).toBe(tip);
    expect(f.signals).toEqual([]);
  });

  it('asks a parked task that never published to publish, once, and says so', async () => {
    const f = await fixture();
    const destination = await f.worlds.create('worktree', { taskId: f.reviewer.id, repos: [f.repo], base: 'main' });
    destination.handle = await f.store.registerWorld(destination.handle, f.project.id) as WorldHandle;
    await f.asCloud('parked');
    const asked = await f.api.importTaskBranch(f.reader, String(f.prover.num));
    expect(asked).toMatchObject({ sourceTaskId: f.prover.id, requested: { requestId: expect.any(String), status: 'pending' } });
    expect(asked.message).toMatch(new RegExp(`^Task #${f.prover.num} is not running and has not published its branch, so its agent was asked to publish it`));
    expect(asked.refs).toBeUndefined();
    const requests = await f.store.listCollaborationRequests({ requesterTaskId: f.reviewer.id });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ targetTaskId: f.prover.id, action: 'publish_branch', status: 'pending' });
    // The prover's agent got the request; the reviewer's workflow waits for it.
    expect(f.signals.map((signal) => signal.id)).toEqual([f.reviewer.id, f.prover.id]);
    expect(String((f.signals[1]!.args[0] as { text: string }).text)).toContain('wants to import your branch');
    // Asking again does not ask twice.
    expect((await f.api.importTaskBranch(f.reader, f.prover.id)).requested?.requestId).toBe(requests[0]!.id);
    expect(f.signals).toHaveLength(2);
  });

  /** A task of another project of the organization with no repositories at all (an organization's CEO), and its world. */
  async function otherProject(f: Awaited<ReturnType<typeof fixture>>) {
    const project = await f.store.createProject('steering', { repos: [], worldProvider: 'worktree' }, f.organization.id);
    const ceo = await f.store.createTask({ projectId: project.id, title: 'Steer the organization', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'steer' } });
    const world = await f.worlds.create('worktree', { taskId: ceo.id, base: 'main' });
    world.handle = await f.store.registerWorld(world.handle, project.id) as WorldHandle;
    expect(world.handle.repos ?? []).toEqual([]);
    // Organization-wide, as a CEO's: it may read the other project's tasks.
    const caps = ['task:read', 'task:conversation:read', 'task:conversation:message', 'task:git:import'];
    const token = (await f.tokens.mint({ taskId: ceo.id, organizationId: f.organization.id, profileId: 'do', role: 'do',
      principal: `task-agent:${ceo.id}:do`, ceiling: caps, grantorCaps: caps })).token;
    return { project, ceo, world, token };
  }

  it('imports another project\'s running task into a world with no checkout: a copy under .karmax-injection/imports', async () => {
    const f = await fixture();
    const ceo = await otherProject(f);
    const tip = await gitOrThrow(f.root, ['rev-parse', 'HEAD']);
    const imported = await f.api.importTaskBranch(ceo.token, `nonvf#${f.prover.num}`);
    expect(imported).toMatchObject({ sourceTaskId: f.prover.id, from: 'live',
      refs: [{ repo: 'proofs', ref: `refs/tavya/tasks/${f.prover.id}/proofs`, sha: tip, path: '.karmax-injection/imports/proofs', contents: 'full' }] });
    expect(imported.message).toContain(`This world has no checkout of proofs, so it went into a copy at .karmax-injection/imports/proofs: cd there and use refs/tavya/tasks/${f.prover.id}/proofs with Git.`);
    const copy = path.join(ceo.world.handle.root, '.karmax-injection/imports/proofs');
    expect(await gitOrThrow(copy, ['show', `refs/tavya/tasks/${f.prover.id}/proofs:src/Main.lean`])).toContain('norm_num');
    // Its base came along through the broker, so the task's work reads as a diff.
    expect(await gitOrThrow(copy, ['diff', '--name-only', `origin/main...refs/tavya/tasks/${f.prover.id}/proofs`])).toBe('src/Main.lean');
  });

  it('fetches a stopped task\'s published branch with its own project\'s Git access, which the importer\'s project lacks', async () => {
    const f = await fixture();
    const ceo = await otherProject(f);
    // GitHub, as far as Git can tell: the prover's repository, reached by an SSH-shaped URL only with its project's access.
    const remote = path.join(f.dir, 'proofs.git');
    await gitOrThrow(f.dir, ['clone', '-q', '--bare', f.repo, remote]);
    await gitOrThrow(f.root, ['push', '-q', remote, `HEAD:refs/heads/${f.world.handle.branch}`]);
    const tip = await gitOrThrow(f.root, ['rev-parse', 'HEAD']);
    const sshRemote = 'git@example:proofs.git';
    f.world.handle = await f.store.registerWorld({ ...f.world.handle, kind: 'e2b', generation: (f.world.handle.generation ?? 0) + 1,
      repo: sshRemote, repos: f.world.handle.repos!.map((repo) => ({ ...repo, repo: sshRemote })) }, f.project.id) as WorldHandle;
    await f.store.setWorldState(f.world.handle, 'parked');
    await f.store.appendEvent({ taskId: f.prover.id, type: 'push.branch', ts: Date.now(), payload: { branch: f.world.handle.branch, repos: ['proofs'], reason: 'agent-collaboration' } });
    const used: string[] = [];
    const access = vi.spyOn(KarmaxApi.prototype as any, 'gitBrokerAuth').mockImplementation(async (projectId: unknown) => {
      return async () => {
        used.push(String(projectId));
        if (projectId !== f.project.id) throw new Error('repository is not enrolled in this project: git@example:proofs.git');
        return { env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.file://${f.dir}/.insteadOf`, GIT_CONFIG_VALUE_0: 'git@example:' } };
      };
    });
    try {
      const imported = await f.api.importTaskBranch(ceo.token, f.prover.id);
      expect(imported).toMatchObject({ sourceTaskId: f.prover.id, from: 'published',
        refs: [{ ref: `refs/tavya/tasks/${f.prover.id}/proofs`, sha: tip, path: '.karmax-injection/imports/proofs', contents: 'full' }] });
      const copy = path.join(ceo.world.handle.root, '.karmax-injection/imports/proofs');
      expect(await gitOrThrow(copy, ['show', `refs/tavya/tasks/${f.prover.id}/proofs:src/Main.lean`])).toContain('norm_num');
      expect(fs.readFileSync(path.join(copy, '.git/config'), 'utf8')).not.toContain('insteadOf');
      // Every credential the broker fetched with was the source project's.
      expect(used.length).toBeGreaterThan(0);
      expect(new Set(used)).toEqual(new Set([f.project.id]));
    } finally { access.mockRestore(); }
  });

  it('refuses a task the caller may not read', async () => {
    const f = await fixture();
    const destination = await f.worlds.create('worktree', { taskId: f.reviewer.id, repos: [f.repo], base: 'main' });
    await f.store.registerWorld(destination.handle, f.project.id);
    const importer = await f.mint(['task:git:import']);
    await expect(f.api.importTaskBranch(importer, String(f.prover.num))).rejects.toThrow(new NotFoundError(`There is no task #${f.prover.num} in project nonvf. A task of another project: <project>#${f.prover.num}, or its id.`));
  });
});
