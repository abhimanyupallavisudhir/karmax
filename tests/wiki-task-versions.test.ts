import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { KarmaxApi } from '../src/platform/api.js';
import { apiOps, createPlatformMcpServer } from '../src/platform/mcp.js';
import { platformToolHandlers } from '../src/agent/tools.js';
import { publicErrorMessage } from '../src/domain/public-error.js';
import { projectFilesFixture, sh } from './helpers/project-files-fixture.js';
import { toPublicPayload } from '../src/gateway/server.js';
import { paths } from '../src/config/paths.js';

// Any task's version of the project wiki, read by people and agents alike
// (#1100): a reviewer could not read the page a task it reviewed had added,
// because a cloud task's wiki branch lives in its world, then on the wiki's
// GitHub repository once published, and never in the server's own copy.
// Real Git: the wiki's "GitHub" repository is a bare repository on disk.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const PAGE = 'reviews/2026-11-30-opencode-effort';
const PAGE_TEXT = '---\nname: OpenCode effort\ndescription: Read when an OpenCode effort looks wrong.\n---\nThe per-model list task #1099 found.\n';

async function fixture() {
  const f = await projectFilesFixture(cleanups);
  const wikiRemote = path.join(f.remotes, f.owner, 'site-wiki.git');
  const wikiUrl = `git@github.com:${f.owner}/site-wiki.git`;
  /** Publish `files` on `branch` of the wiki's remote, as a task's push does. */
  const publish = (branch: string, files: Record<string, string>) => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-wiki-push-'));
    cleanups.push(() => fs.rmSync(work, { recursive: true, force: true }));
    sh(work, 'clone', '-q', wikiRemote, '.');
    sh(work, 'checkout', '-q', '-B', branch);
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
      fs.writeFileSync(path.join(work, file), content);
    }
    sh(work, 'add', '-A');
    sh(work, 'commit', '-qm', `work on ${branch}`);
    sh(work, 'push', '-q', '-f', 'origin', `${branch}:${branch}`);
  };
  const deleteRemoteBranch = (branch: string) => sh(wikiRemote, 'update-ref', '-d', `refs/heads/${branch}`);
  /** A cloud task: its world (and its wiki checkout) in a sandbox, never on this server. */
  const cloudTask = async (title: string, state: 'ready' | 'parked' | 'released', intentId?: string) => {
    const task = await f.store.createTask({ projectId: f.project.id, title, workflow: 'software-dev', workflowVersion: '1.0.0',
      params: { prompt: title }, ...(intentId ? { intentId } : {}) });
    const handle: any = { kind: 'fake-remote', id: task.id, root: '/home/user/work', branch: `tavya/${task.id}`, base: 'main',
      repos: [{ name: 'site-wiki', role: 'project-wiki', repo: wikiUrl, root: '/home/user/work/site-wiki',
        branch: `tavya/${task.id}`, base: 'main', target: 'main' }] };
    await f.store.registerWorld(handle, f.project.id);
    if (state !== 'ready') await f.store.setWorldState(handle, state);
    return { task: (await f.store.getTask(task.id))!, handle };
  };
  const status = (task: { id: string; title: string }, value: 'active' | 'done') => f.store.saveView(task.id, { taskId: task.id, title: task.title,
    workflow: 'software-dev', stage: value === 'done' ? 'done' : 'do', status: value, messages: [], actions: [], state: {}, updatedAt: 1 } as any);
  const reader = await f.tokenFor(['project:read', 'task:read', 'repository:read']);
  const http = async (route: string) => {
    const response = await fetch(`${f.server.url}/api/projects/${f.project.id}${route}`, { headers: { authorization: `Bearer ${reader}` } });
    return { status: response.status, body: await response.json() as any };
  };
  return { ...f, wikiRemote, publish, deleteRemoteBranch, cloudTask, status, reader, http };
}

describe("a task's version of the project wiki", () => {
  it('reads a page that exists only on an unmerged task branch, published to the wiki\'s remote, through the API', async () => {
    const f = await fixture();
    // #1099-style: the task's world is gone; its branch is only on GitHub (its wiki pull request is open).
    const { task } = await f.cloudTask('Measure OpenCode effort', 'released');
    f.publish(`tavya/${task.id}`, { [`${PAGE}/SKILL.md`]: PAGE_TEXT });

    // By number, as a person (or an agent with platform_request) names it.
    const page = await f.http(`/wiki/page?path=${encodeURIComponent(PAGE)}&task=${task.num}`);
    expect(page.status).toBe(200);
    expect(page.body.content).toContain('The per-model list task #1099 found.');
    // By id, and by `#number`.
    expect((await f.http(`/wiki/page?path=${encodeURIComponent(PAGE)}&task=${task.id}`)).body.content).toContain('per-model list');
    expect((await f.http(`/wiki/page?path=${encodeURIComponent(PAGE)}&task=%23${task.num}`)).body.content).toContain('per-model list');
    // The tree says whose version it is.
    const tree = await f.http(`/wiki?path=&task=${task.num}`);
    expect(tree.body.view).toMatchObject({ taskId: task.id, branch: `tavya/${task.id}` });
    expect(tree.body.toc.children.map((entry: any) => entry.name)).toContain('reviews');
    // Search on the task's version finds it; on the default branch it does not exist.
    const found = await f.http(`/wiki/search?q=per-model&task=${task.num}`);
    expect(found.body.hits.map((hit: any) => hit.file)).toEqual([`${PAGE}/SKILL.md`]);
    expect(found.body.view).toMatchObject({ taskId: task.id });
    expect((await f.http('/wiki/search?q=per-model')).body.hits).toEqual([]);
    // The canonical branches (the picker's) are not cluttered with what was fetched.
    expect((await f.http('/wiki/refs')).body.branches).not.toContain(`tavya/${task.id}`);
  });

  it('answers a task’s version the same under its new name: /memory is /wiki', async () => {
    const f = await fixture();
    const { task } = await f.cloudTask('Measure OpenCode effort', 'released');
    f.publish(`tavya/${task.id}`, { [`${PAGE}/SKILL.md`]: PAGE_TEXT });
    const strip = (body: any) => JSON.parse(JSON.stringify(body, (key, value) => (key === 'fetchedAt' || key === 'readAt' ? undefined : value)));
    for (const route of [`/page?path=${encodeURIComponent(PAGE)}&task=${task.num}`, `?path=&task=${task.num}`, `/search?q=per-model&task=${task.num}`, '/refs', '/page?path=missing']) {
      const before = await f.http(`/wiki${route}`);
      const now = await f.http(`/memory${route}`);
      expect(now.status, route).toBe(before.status);
      expect(strip(now.body), route).toEqual(strip(before.body));
    }
    expect((await f.http(`/memory/page?path=${encodeURIComponent(PAGE)}&task=${task.num}`)).body.content).toContain('per-model list');
  });

  it('reads a branch that exists only on the remote by its name, and forgets one deleted there', async () => {
    const f = await fixture();
    f.publish('tavya/remote-only', { [`${PAGE}/SKILL.md`]: PAGE_TEXT });
    const read = await f.http(`/wiki/page?path=${encodeURIComponent(PAGE)}&branch=tavya/remote-only`);
    expect(read.status).toBe(200);
    expect(read.body.content).toContain('per-model list');

    // A fresh server (no cached answer) after the branch was deleted on GitHub.
    f.deleteRemoteBranch('tavya/remote-only');
    const api = new KarmaxApi({ store: f.store, tokens: f.tokens, client: {} as any, taskQueue: 'test' } as any);
    await expect(api.readWikiResolved(f.reader, 'project', f.project.id, PAGE, { branch: 'tavya/remote-only' }))
      .rejects.toThrow('That branch no longer exists: tavya/remote-only');
  });

  it('reads a stopped task from what it published, without waking its world', async () => {
    const f = await fixture();
    let opened = 0;
    f.gateway['deps'].worlds.register({ kind: 'fake-remote', parkable: true, capabilities: { remote: true },
      create: async () => { throw new Error('not created here'); },
      open: async () => { opened++; throw new Error('Paused sandbox not found'); } } as any);
    // Parked with nothing saved (a VM world keeps its disk, not a checkpoint): its branch was pushed.
    const { task } = await f.cloudTask('Stopped work', 'parked');
    f.publish(`tavya/${task.id}`, { [`${PAGE}/SKILL.md`]: PAGE_TEXT });
    const read = await f.http(`/wiki/page?path=${encodeURIComponent(PAGE)}&task=${task.num}`);
    expect(read.status).toBe(200);
    expect(read.body.content).toContain('per-model list');
    expect(opened).toBe(0);
  });

  it('says in plain words when a version is not there, and never shows a command or a server path', async () => {
    const f = await fixture();
    const missingBranch = await f.http(`/wiki/page?path=${encodeURIComponent(PAGE)}&branch=tavya/task_gone`);
    expect(missingBranch).toEqual({ status: 404, body: { error: 'That branch no longer exists: tavya/task_gone' } });

    // A task whose world was released and whose branch was deleted before it landed.
    const { task: gone } = await f.cloudTask('Abandoned', 'released');
    const goneRead = await f.http(`/wiki/page?path=${encodeURIComponent(PAGE)}&task=${gone.num}`);
    expect(goneRead).toEqual({ status: 404, body: { error: `Task #${gone.num}'s Memory branch no longer exists; showing main` } });
    // The console's read shows the default branch, and says why.
    expect((await f.http(`/wiki?path=&task=${gone.num}`)).body.view).toMatchObject({ branch: 'main', gone: true,
      notice: `Task #${gone.num}'s Memory branch no longer exists; showing main` });

    // Landed: its changes are on the default branch now.
    const { task: landed } = await f.cloudTask('Landed', 'released');
    await f.status(landed, 'done');
    expect((await f.http(`/wiki/page?path=x&task=${landed.num}`)).body.error)
      .toBe(`Task #${landed.num} has landed, so its Memory changes are on main; showing main`);

    // Never started: no world, no wiki checkout.
    const queued = await f.store.createTask({ projectId: f.project.id, title: 'Queued', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'x' } });
    expect((await f.http(`/wiki/page?path=x&task=${queued.num}`)).body.error).toBe(`Task #${queued.num} has no Memory changes; showing main`);

    // No such task, no such attempt, a malformed branch, a page the version lacks.
    expect(await f.http('/wiki/page?path=x&task=999')).toEqual({ status: 404, body: { error: expect.stringMatching(/^There is no task #999 in project [\w-]+\.$/) } });
    expect((await f.http(`/wiki/page?path=x&task=${queued.num}&attempt=3`)).body.error).toBe(`Task #${queued.num} has no attempt 3`);
    expect((await f.http('/wiki/page?path=x&task=1&attempt=zero')).status).toBe(400);
    expect(await f.http('/wiki/page?path=x&branch=-bad..name')).toEqual({ status: 400, body: { error: '"-bad..name" is not a branch name' } });
    const { task: live } = await f.cloudTask('Live', 'released');
    f.publish(`tavya/${live.id}`, { 'notes/a/SKILL.md': 'A.' });
    expect(await f.http(`/wiki/page?path=notes/missing&task=${live.num}`))
      .toEqual({ status: 404, body: { error: `There is no page notes/missing in task #${live.num}'s version of Memory` } });
  });

  it('reads another attempt of a task by its number', async () => {
    const f = await fixture();
    const { task: first } = await f.cloudTask('Two attempts', 'released');
    const { task: second } = await f.cloudTask('Two attempts', 'released', first.intentId);
    f.publish(`tavya/${first.id}`, { 'notes/a/SKILL.md': 'First attempt.' });
    f.publish(`tavya/${second.id}`, { 'notes/a/SKILL.md': 'Second attempt.' });
    expect((await f.http(`/wiki/page?path=notes/a&task=${first.num}`)).body.content).toBe('First attempt.');
    expect((await f.http(`/wiki/page?path=notes/a&task=${first.num}&attempt=2`)).body.content).toBe('Second attempt.');
    expect((await f.http(`/wiki/page?path=notes/a&task=${second.id}`)).body.content).toBe('Second attempt.');
  });

  it('gives agents the same version through read_wiki and search_wiki', async () => {
    const f = await fixture();
    const { task } = await f.cloudTask('Measure OpenCode effort', 'released');
    f.publish(`tavya/${task.id}`, { [`${PAGE}/SKILL.md`]: PAGE_TEXT });
    const { task: gone } = await f.cloudTask('Abandoned', 'released');

    // The tools an agent's harness serves in its world call the gateway.
    const tools = platformToolHandlers({} as any, { platformRequest: async (method: string, route: string) => {
      const response = await fetch(`${f.server.url}${route}`, { method, headers: { authorization: `Bearer ${f.reader}` } });
      const body = await response.json();
      if (!response.ok) throw new Error((body as any).error);
      return body;
    } } as any);
    const read = JSON.parse(await tools.read_wiki!({ scope: 'project', id: f.project.id, path: PAGE, task: String(task.num) }));
    expect(read.page.content).toContain('per-model list');
    const searched = JSON.parse(await tools.search_wiki!({ scope: 'project', id: f.project.id, query: 'per-model', task: task.id }));
    expect(searched.hits.map((hit: any) => hit.file)).toEqual([`${PAGE}/SKILL.md`]);
    // A gone version is said first, in plain words.
    expect(await tools.read_wiki!({ scope: 'project', id: f.project.id, task: String(gone.num) }))
      .toMatch(new RegExp(`^Task #${gone.num}'s Memory branch no longer exists; showing main\\.\\n\\{`));

    // The platform MCP server (Codex, OpenCode, MCP clients) takes the same arguments.
    const api = new KarmaxApi({ store: f.store, tokens: f.tokens, client: {} as any, taskQueue: 'test' } as any);
    const server = createPlatformMcpServer(apiOps(api, () => f.reader));
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(clientT);
    cleanups.push(() => client.close());
    const viaMcp: any = await client.callTool({ name: 'read_wiki', arguments: { scope: 'project', id: f.project.id, path: PAGE, task: String(task.num) } });
    expect(JSON.parse(viaMcp.content[0].text).page.content).toContain('per-model list');
    const searchedMcp: any = await client.callTool({ name: 'search_wiki', arguments: { scope: 'project', id: f.project.id, query: 'per-model', task: String(task.num) } });
    expect(JSON.parse(searchedMcp.content[0].text).hits.map((hit: any) => hit.file)).toEqual([`${PAGE}/SKILL.md`]);
    const missing: any = await client.callTool({ name: 'read_wiki', arguments: { scope: 'project', id: f.project.id, path: PAGE, task: '999' } });
    expect(missing).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/^error \(HTTP 404\): There is no task #999 in project [\w-]+\.$/) }] });
  });
});

describe('errors in plain words', () => {
  it('keeps the cause of a failed command, never the command or where the server keeps things', () => {
    const roots = ['/var/lib/karmax', '/tmp'];
    expect(publicErrorMessage('Command failed: git -C /var/lib/karmax/content/wiki/project/proj_1 rev-parse --verify refs/heads/x\nfatal: Needed a single revision\n', roots))
      .toBe('Needed a single revision');
    expect(publicErrorMessage('Project Memory was committed locally, but publishing it to GitHub failed: Command failed: git push origin main\nerror: failed to push some refs to \'/tmp/remote.git\'', roots))
      .toBe('Project Memory was committed locally, but publishing it to GitHub failed: failed to push some refs to \'…/remote.git\'');
    expect(publicErrorMessage('Command failed: git -C /var/lib/karmax/x status', roots)).toBe('A command tavya ran failed');
    expect(publicErrorMessage('ENOENT: no such file or directory, open \'/var/lib/karmax/content/skills/a.md\'', roots))
      .toBe('ENOENT: no such file or directory, open \'…/a.md\'');
    // Other paths (an API route, a world's own files) and ordinary messages are left alone.
    expect(publicErrorMessage('call /api/tasks/:id first; /home/user/work/app.ts is missing', roots)).toBe('call /api/tasks/:id first; /home/user/work/app.ts is missing');
    expect(publicErrorMessage('', roots)).toBe('');
  });

  it('a task waiting on a failure shows it in plain words', () => {
    const detail = `Command failed: git -C ${paths().content}/wiki/project/p merge tavya/t\nfatal: refusing to merge unrelated histories`;
    const view = { taskId: 't', workflow: 'software-dev', stage: 'do', status: 'waiting', actions: [], state: {},
      waitingFor: { kind: 'human', reason: 'error', detail } };
    expect((toPublicPayload(view) as any).waitingFor).toEqual({ kind: 'human', reason: 'error', detail: 'refusing to merge unrelated histories' });
    // Anything else a task waits for is its own words.
    const asked = { ...view, waitingFor: { kind: 'human', detail: 'Command failed: is what I typed' } };
    expect((toPublicPayload(asked) as any).waitingFor.detail).toBe('Command failed: is what I typed');
  });

  it('every gateway error answer is scrubbed', async () => {
    const f = await fixture();
    const home = process.env.KARMAX_HOME!;
    // Any route that answers with an error message holding a raw command.
    const leaky = f.gateway as any;
    const original = leaky.json.bind(leaky);
    let answered: any;
    const res: any = { writeHead: () => res, end: (body: string) => { answered = JSON.parse(body); } };
    original(res, 500, { error: `Command failed: git -C ${home}/content/wiki/project/p rev-parse x\nfatal: bad object x`, code: 'x' });
    expect(answered).toEqual({ error: 'bad object x', code: 'x' });
    original(res, 200, { error: `Command failed: kept as is in a success` });
    expect(answered.error).toBe('Command failed: kept as is in a success');
  });
});
