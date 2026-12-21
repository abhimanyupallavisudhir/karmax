import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { gitOrThrow } from '../src/world/git.js';
import { planImport, githubRepository } from '../src/cli/commands/import.js';
import { resolveNewTaskProject } from '../src/cli/commands/tasks.js';
import type { Api } from '../src/cli/api.js';
import type { Workspace } from '../src/cli/workspace.js';
import { capsOf, cliFixture, files } from './helpers/cli-fixture.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it('clones a task as its cloud world, runs a command there, and pushes edited data back into that world', async () => {
  const f = await cliFixture(cleanups);
  const { task, world, num } = await f.cloudTask('Clean the data');
  fs.writeFileSync(path.join(world.handle.root, 'data', 'from-agent.txt'), 'the agent wrote this');

  const ref = `${f.project.id}#${num}`;
  const cloned = await f.tavya(f.laptop, ['clone', ref, 'task-ws']);
  expect(cloned.code, cloned.stderr).toBe(0);
  const ws = path.join(f.laptop, 'task-ws');
  expect((await gitOrThrow(path.join(ws, 'site'), ['branch', '--show-current']))).toBe(world.handle.branch);
  // The data is the version the world started from.
  expect(files(path.join(ws, 'site', 'data'))).toEqual(files(path.join(world.handle.root, 'data')).filter((file) => file !== 'from-agent.txt'));

  // `exec` runs one command in the world, streaming its output and exit code.
  const listed = await f.tavya(ws, ['exec', '--', 'sh', '-c', 'cat data/from-agent.txt; exit 3']);
  expect(listed.stdout).toContain('the agent wrote this');
  expect(listed.code).toBe(3);

  // Edit the data on the laptop and push: it replaces the world's private copy exactly.
  fs.writeFileSync(path.join(ws, 'site', 'data', 'laptop.txt'), 'edited on a laptop');
  fs.rmSync(path.join(ws, 'site', 'data', 'pages', '1.txt'));
  const pushed = await f.tavya(ws, ['push', '--json']);
  expect(pushed.code, pushed.stderr).toBe(0);
  expect(JSON.parse(pushed.stdout)).toMatchObject({ resources: { raw_data: 'pushed' }, imported: { resources: [f.data.id], parked: true } });
  expect(files(path.join(world.handle.root, 'data'))).toEqual(files(path.join(ws, 'site', 'data')));
  expect(fs.existsSync(path.join(world.handle.root, 'data', 'from-agent.txt'))).toBe(false);
  // The project's version is unchanged: the task publishes at Confirm.
  expect((await f.store.getResourceAttachment(f.data.id))?.currentRevisionId).toBe(f.first.id);
  expect((await f.store.eventsSince(task.id, 0)).some((event) => event.type === 'world.resource-imported')).toBe(true);

  // A Viewer may read the task, but not push into it or run commands in it.
  const viewer = await f.tavya(ws, ['exec', '--', 'true'], { token: f.viewer });
  expect(viewer.code).not.toBe(0);
  expect(viewer.stderr).toContain('task:edit');
});

it('lends the organization\'s GitHub access to Git only when the organization allows it', async () => {
  const repositoryCredential = vi.fn(async (_repository: unknown, access: 'read' | 'write') => ({ token: `ghs_${access}`, expiresAt: Date.now() + 3_600_000 }));
  const f = await cliFixture(cleanups, { githubApp: { repositoryCredential } as any });
  const ask = (token?: string) => f.tavya(path.join(f.laptop, 'ws', 'site'), ['git-credential', 'get'],
    { input: 'protocol=https\nhost=github.com\npath=acme/site.git\n\n', ...(token ? { token } : {}) });
  // Off by default: the helper answers nothing.
  expect((await f.tavya(f.laptop, ['clone', f.project.id, 'ws'])).code).toBe(0);
  const off = await ask();
  expect(off.stdout).toBe('');
  expect(off.stderr).toContain('does not lend its GitHub access');
  expect(repositoryCredential).not.toHaveBeenCalled();

  // Only an administrator (organization:edit) may turn it on.
  const toggle = (token: string) => fetch(`${f.server.url}/api/organizations/${f.project.organizationId}/cli-git-credentials`, { method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }) });
  expect((await toggle(f.maintainer)).status).toBe(403);
  const admin = (await f.tokens.mintPrincipal('user:carol', capsOf('administrator'), undefined, 3_600_000, f.project.organizationId)).token;
  expect((await toggle(admin)).status).toBe(200);

  const write = await ask();
  expect(write.stdout).toContain('username=x-access-token\npassword=ghs_write\n');
  const read = await ask(f.viewer);
  expect(read.stdout).toContain('password=ghs_read');
  expect(repositoryCredential.mock.calls.map(([, access]) => access)).toEqual(['write', 'read']);
  // Another host or a repository outside the project gets no answer.
  expect((await f.tavya(path.join(f.laptop, 'ws', 'site'), ['git-credential', 'get'],
    { input: 'protocol=https\nhost=github.com\npath=someone/else.git\n\n' })).stdout).toBe('');

  // With the setting on, a workspace can clone through tavya with no GitHub access of its own.
  const via = await f.tavya(f.laptop, ['clone', f.project.id, 'via', '--git-via-tavya']);
  expect(via.code, via.stderr).toBe(0);
  const config = fs.readFileSync(path.join(f.laptop, 'via', 'site', '.git', 'config'), 'utf8');
  expect(config).toMatch(/\[credential "https:\/\/github\.com"\][^[]*helper = !.*git-credential/);
  expect(config).toContain('url = https://github.com/acme/site.git');
});

it('imports a local checkout: links the repository, its .env as secrets, secret files and data', async () => {
  const f = await cliFixture(cleanups);
  const checkout = path.join(f.laptop, 'site');
  await gitOrThrow(f.laptop, ['clone', '-q', 'git@github.com:acme/site.git', checkout], { env: { GIT_CONFIG_GLOBAL: f.gitconfig } });
  fs.writeFileSync(path.join(checkout, '.env'), 'STRIPE_KEY=sk_test_1\nDEBUG=1\n');
  fs.mkdirSync(path.join(checkout, 'secrets'));
  fs.writeFileSync(path.join(checkout, 'secrets', 'credentials.json'), '{"client":"x"}');
  fs.mkdirSync(path.join(checkout, 'data', 'raw'), { recursive: true });
  fs.writeFileSync(path.join(checkout, 'data', 'raw', 'a.csv'), 'id\n1\n');
  expect(planImport(checkout, ['.env', 'secrets/credentials.json', 'data/raw/a.csv', 'node_modules/x/index.js', '.env.example'])).toEqual({
    environmentFiles: ['.env'], secretFiles: ['secrets/credentials.json'], data: [{ path: 'data', shape: 'directory', bytes: 5, access: 'read' }],
    leftOut: [{ path: '.env.example', bytes: 0 }] });
  expect(githubRepository('https://github.com/acme/site.git')).toEqual({ owner: 'acme', name: 'site' });

  const without = await f.tavya(checkout, ['import', '--name', 'Site Builder']);
  expect(without.code).toBe(2);
  expect(without.stderr).toContain('--yes');
  const imported = await f.tavya(checkout, ['import', '--yes', '--name', 'Site Builder', '--json']);
  expect(imported.code, imported.stderr).toBe(0);
  const result = JSON.parse(imported.stdout);
  expect(result.project.id).toBe(f.project.id);
  expect(result.secrets).toEqual(expect.arrayContaining(['site/.env:STRIPE_KEY', 'site/.env:DEBUG', 'site/secrets/credentials.json']));
  expect(result.data).toEqual(['data']);
  // The data is now the project's version: a fresh clone gets exactly it.
  expect((await f.tavya(f.laptop, ['clone', f.project.id, 'fresh'])).code).toBe(0);
  expect(files(path.join(f.laptop, 'fresh', 'site', 'data'))).toEqual(['raw/a.csv']);
  expect(fs.readFileSync(path.join(f.laptop, 'fresh', 'site', 'secrets', 'credentials.json'), 'utf8')).toBe('{"client":"x"}');
  // The .env stays a file in its repository, as it was on the laptop.
  expect(fs.readFileSync(path.join(f.laptop, 'fresh', 'site', '.env'), 'utf8')).toBe('DEBUG=1\nSTRIPE_KEY=sk_test_1\n');
  const env = await f.tavya(path.join(f.laptop, 'fresh'), ['env', '--json']);
  expect(JSON.parse(env.stdout)).toEqual({ API_KEY: 's3cret' });
});

it('starts a task from a template, by its number or its name', async () => {
  const f = await cliFixture(cleanups);
  const organizationId = f.project.organizationId!;
  await f.store.createTaskTemplate({ organizationId, name: 'Bug triage', workflow: 'software-dev', params: { prompt: 'Triage the newest bug' } });
  await f.store.createTaskTemplate({ organizationId, projectId: f.project.id, name: 'Release notes', workflow: 'software-dev',
    params: { prompt: 'Write the release notes' }, priority: 2 });
  const listed = await f.tavya(f.laptop, ['task', 'templates', '--project', f.project.id]);
  expect(listed.code, listed.stderr).toBe(0);
  expect(listed.stdout.split('\n').map((line) => line.trim().split(/\s{2,}/))).toEqual(expect.arrayContaining([
    ['0', 'Default'], ['1', 'Bug triage', 'organization'], ['2', 'Release notes']]));

  // By number: the template's prompt and priority, the title given.
  const byNumber = await f.tavya(f.laptop, ['task', 'new', 'Notes for 2.0', '--template', '2', '--draft', '--project', f.project.id, '--json']);
  expect(byNumber.code, byNumber.stderr).toBe(0);
  const notes = (await f.store.getTask(JSON.parse(byNumber.stdout).id))!;
  expect(notes.title).toBe('Notes for 2.0');
  expect(notes.params).toMatchObject({ prompt: 'Write the release notes', priority: 2, draft: true });
  // By name, with a prompt of its own.
  const byName = await f.tavya(f.laptop, ['task', 'new', 'Triage', '--template', 'bug', '--prompt', 'Triage #42', '--draft', '--project', f.project.id, '--json']);
  expect(byName.code, byName.stderr).toBe(0);
  expect((await f.store.getTask(JSON.parse(byName.stdout).id))!.params.prompt).toBe('Triage #42');
  const missing = await f.tavya(f.laptop, ['task', 'new', 'Nothing', '--template', '7', '--project', f.project.id]);
  expect(missing.code).toBe(5);
  expect(missing.stderr).toContain('no template "7"');
});

it('starts a task on a computer: any (tavya picks) or a named provider, at least this size', async () => {
  const f = await cliFixture(cleanups);
  const made = await f.tavya(f.laptop, ['task', 'new', 'Big build', '--computer', 'any', '--cpu', '4', '--memory', '8', '--disk', '50',
    '--region', 'eu', '--draft', '--project', f.project.id, '--json']);
  expect(made.code, made.stderr).toBe(0);
  expect((await f.store.getTask(JSON.parse(made.stdout).id))!.params.computer)
    .toEqual({ provider: 'any', cpu: 4, memoryMb: 8192, diskGb: 50, region: 'eu' });
  const bad = await f.tavya(f.laptop, ['task', 'new', 'Tiny', '--cpu', 'lots', '--project', f.project.id]);
  expect(bad.code).toBe(2);
  expect(bad.stderr).toContain('--cpu must be a positive number');
  // Basic internet is enough: Any may also use computers limited to essential services.
  const basic = await f.tavya(f.laptop, ['task', 'new', 'Lint', '--computer', 'any', '--network', 'basic', '--draft', '--project', f.project.id, '--json']);
  expect(basic.code, basic.stderr).toBe(0);
  expect((await f.store.getTask(JSON.parse(basic.stdout).id))!.params.computer).toEqual({ provider: 'any', network: { unrestricted: true, basic: true } });
  expect((await f.tavya(f.laptop, ['task', 'new', 'Odd', '--network', 'some', '--project', f.project.id])).stderr).toContain('--network must be full or basic');
});

// wiki features/coordinator § Retiring: a person retires a CEO deliberately; Cancel is not how.
it('a permanent co-ordinator has no `task cancel`: a person retires it with `task retire`', async () => {
  const f = await cliFixture(cleanups);
  const task = await f.store.createTask({ projectId: f.project.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.30.0',
    params: { prompt: 'run the project', coordinator: { wakeHours: 24 } } });
  // Failed, waiting to be revived: retiring it is how it stays stopped.
  await f.store.saveView(task.id, { taskId: task.id, title: 'CEO', workflow: 'software-dev', stage: 'failed', status: 'failed',
    error: 'boom', actions: [], messages: [], state: {}, updatedAt: Date.now() } as any);
  const ref = `${f.project.id}#${(await f.store.getTask(task.id))!.num}`;
  const cancel = await f.tavya(f.laptop, ['task', 'cancel', ref]);
  expect(cancel.code).not.toBe(0);
  expect(cancel.stderr).toContain('tavya task retire');
  expect((await f.store.getTask(task.id))!.lastView?.status).toBe('failed');

  const retire = await f.tavya(f.laptop, ['task', 'retire', ref]);
  expect(retire.code, retire.stderr).toBe(0);
  expect(retire.stdout).toContain('Retired.');
  expect((await f.store.getTask(task.id))!.lastView).toMatchObject({ status: 'cancelled', stage: 'cancelled' });
});

it('searches and reads a task\'s history from the command line (wiki features/history-search)', async () => {
  const f = await cliFixture(cleanups);
  const task = await f.store.createTask({ projectId: f.project.id, title: 'Tune', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'tune it' } });
  const T = Date.UTC(2026, 11, 1, 12);
  await f.store.saveView(task.id, { taskId: task.id, title: 'Tune', workflow: 'software-dev', stage: 'do', status: 'running', actions: [], state: {},
    messages: [{ id: 'm0', role: 'user', text: 'Tune the walrus cache.', ts: T }, { id: 'a1', role: 'agent', text: 'The walrus cache is tuned.', ts: T + 2 }] } as any);
  await f.store.appendEvent({ type: 'agent.activity', taskId: task.id, ts: T + 1, payload: { role: 'do', turnId: 't', attempt: 1, id: 'c1',
    kind: 'command', phase: 'completed', title: 'npm run bench', detail: 'walrus hit rate 97%' } });
  const ref = `${f.project.id}#${(await f.store.getTask(task.id))!.num}`;
  const found = await f.tavya(f.laptop, ['task', 'history', ref, 'walrus', '--type', 'step']);
  expect(found.code, found.stderr).toBe(0);
  expect(found.stdout).toMatch(/^1 match; read one in context with read_history\(around: ref\):\ne:\d+ · 2026-12-01 12:00 UTC · step command\n {2}.*«walrus» hit rate 97%/);
  const around = await f.tavya(f.laptop, ['task', 'history', ref, '--at', 'm:a1', '--json']);
  expect(JSON.parse(around.stdout)).toMatchObject({ entries: [{ ref: 'm:m0' }, { kind: 'step' }, { ref: 'm:a1' }], more: { before: false, after: false } });
  const newest = await f.tavya(f.laptop, ['task', 'history', ref, '--limit', '1']);
  expect(newest.stdout).toBe('[earlier entries: read_history(around: "m:a1", after: 0)]\n── m:a1 · 2026-12-01 12:00 UTC · agent\nThe walrus cache is tuned.\n');
  expect((await f.tavya(f.laptop, ['task', 'history', ref, '--type', 'file'])).code).toBe(2);
});

it('reads another task\'s files from the command line, as it has them, never its secrets (wiki features/task-files)', async () => {
  const f = await cliFixture(cleanups);
  const { world, num } = await f.cloudTask('Write the proof');
  fs.writeFileSync(path.join(world.handle.root, 'proof.lean'), 'theorem t : True := trivial\n');
  fs.writeFileSync(path.join(world.handle.root, 'id_ed25519'), 'PRIVATE KEY\n');
  const ref = `${f.project.id}#${num}`;
  const listed = await f.tavya(f.laptop, ['task', 'files', ref]);
  expect(listed.code, listed.stderr).toBe(0);
  expect(listed.stdout).toMatch(/^Task #\d+, live from its running world: \/ \(\d+ hidden: secrets, Git-ignored or tavya's own\)\n/);
  // Its data, mounted where Git ignores it, still shows.
  expect(listed.stdout.split('\n')).toEqual(expect.arrayContaining(['data/  (data)', 'proof.lean  28', 'README.md  7']));
  expect(listed.stdout).not.toContain('id_ed25519');
  const cat = await f.tavya(f.laptop, ['task', 'cat', ref, 'proof.lean']);
  expect(cat.code, cat.stderr).toBe(0);
  expect(cat.stdout).toBe('theorem t : True := trivial\n');
  expect(cat.stderr).toMatch(/^Task #\d+, live from its running world: proof.lean lines 1–1 of 1\n/);
  const grep = await f.tavya(f.laptop, ['task', 'grep', ref, 'TRIVIAL', '--json']);
  expect(JSON.parse(grep.stdout)).toMatchObject({ matches: [{ path: 'proof.lean', line: 1, text: 'theorem t : True := trivial' }], state: { mode: 'live' } });
  const secret = await f.tavya(f.laptop, ['task', 'cat', ref, 'id_ed25519']);
  expect(secret.code).not.toBe(0);
  expect(secret.stderr).toContain('id_ed25519 is not shown: it may hold secrets');
  // The API by number, in the caller's project (a person's token names it), and refusals in words.
  const get = (route: string, token = f.maintainer) => fetch(`${f.server.url}${route}`, { headers: { authorization: `Bearer ${token}` } })
    .then(async (response) => ({ status: response.status, body: await response.json() as any }));
  expect((await get(`/api/tasks/${num}/files/read?path=proof.lean`)).body).toMatchObject({ content: 'theorem t : True := trivial', state: { mode: 'live' } });
  expect(await get(`/api/tasks/%23${num}/files/search?q=trivial&projectId=${f.project.id}`)).toMatchObject({ status: 200, body: { files: expect.any(Number) } });
  expect(await get('/api/tasks/999/files')).toEqual({ status: 404, body: { error: 'There is no task #999 in project site-builder. A task of another project: <project>#999, or its id.' } });
  expect((await get(`/api/tasks/${num}/files/read?path=.env`)).status).toBe(403);
  // A viewer may read a task's conversation, so its files too.
  expect((await f.tavya(f.laptop, ['task', 'cat', ref, 'proof.lean'], { token: f.viewer })).stdout).toBe('theorem t : True := trivial\n');
});

// wiki features/task-titles: without --title a task is named by its prompt (automatically); with it, by the title.
it('task new takes --title (else the task is named by its prompt), and task rename renames it at any stage', async () => {
  const f = await cliFixture(cleanups);
  const run = (args: string[], options?: { token?: string }) => f.tavya(f.laptop, args, options);
  const auto = await run(['task', 'new', 'Fix the login', '--draft', '--project', f.project.id, '--json']);
  expect(auto.code, auto.stderr).toBe(0);
  const autoTask = (await f.store.getTask(JSON.parse(auto.stdout).id))!;
  expect(autoTask).toMatchObject({ title: 'Fix the login', titleManual: false, params: { prompt: 'Fix the login' } });

  const named = await run(['task', 'new', 'Fix the login on Safari', '--title', 'Safari login', '--draft', '--project', f.project.id, '--json']);
  expect(named.code, named.stderr).toBe(0);
  expect((await f.store.getTask(JSON.parse(named.stdout).id))!).toMatchObject({ title: 'Safari login', titleManual: true,
    params: { prompt: 'Fix the login on Safari' } });
  // With --prompt the words are the title, as before.
  const both = await run(['task', 'new', 'Release notes', '--prompt', 'Write the notes for 2.0', '--draft', '--project', f.project.id, '--json']);
  expect((await f.store.getTask(JSON.parse(both.stdout).id))!).toMatchObject({ title: 'Release notes', titleManual: true });

  const ref = `${autoTask.id}`;
  const renamed = await run(['task', 'rename', ref, 'Login,', 'finally']);
  expect(renamed.code, renamed.stderr).toBe(0);
  expect(renamed.stdout).toContain('Renamed: Login, finally');
  expect((await f.store.getTask(autoTask.id))!).toMatchObject({ title: 'Login, finally', titleManual: true });
  const back = await run(['task', 'rename', ref, '--json']);
  expect(back.code, back.stderr).toBe(0);
  expect(JSON.parse(back.stdout)).toMatchObject({ title: 'Fix the login', titleManual: false });
  // A Viewer may not rename it.
  const viewer = await run(['task', 'rename', ref, 'Mine'], { token: f.viewer });
  expect(viewer.code).not.toBe(0);
  expect(viewer.stderr).toContain('task:edit');
});

// wiki features/coordinator § Not the default project: the organization's CEO project is never assumed.
it('task new never assumes the workspace is in the CEO project, and makes one there when it is named', async () => {
  const projects: Record<string, { id: string; name: string; organizationId: string; coordinator?: true }> = {
    c: { id: 'c', name: 'CEO', organizationId: 'o', coordinator: true },
    p: { id: 'p', name: 'Website', organizationId: 'o' },
  };
  const organization = { id: 'o', name: 'Acme', slug: 'acme' };
  const api = { get: async (route: string) => {
    const id = route.match(/^\/api\/projects\/([^/?]+)$/)?.[1];
    if (id) return projects[decodeURIComponent(id)] ?? null;
    if (route.startsWith('/api/organizations')) return [organization];
    if (route.startsWith('/api/projects')) return Object.values(projects);
    throw new Error(`unexpected ${route}`);
  } } as unknown as Api;
  const inside = (id: string) => ({ manifest: { project: { id, name: projects[id]!.name }, organization } }) as unknown as Workspace;
  // An ordinary project's workspace is that project, its own CEO's included.
  expect((await resolveNewTaskProject(api, undefined, inside('p'))).project.id).toBe('p');
  // The CEO project's (its CEO task's, say) asks for one, as the organization home does.
  await expect(resolveNewTaskProject(api, undefined, inside('c'))).rejects.toThrow(/CEO project: name the project with --project/);
  // Named, it is where the task goes.
  expect((await resolveNewTaskProject(api, 'c', inside('c'))).project.id).toBe('c');
  expect((await resolveNewTaskProject(api, 'p', inside('c'))).project.id).toBe('p');
});
