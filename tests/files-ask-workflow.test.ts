import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootHarness, type Harness } from './helpers/harness.js';
import { IdentityService } from '../src/auth/identity.js';
import { organizationScope, projectScope } from '../src/platform/authorization.js';
import { connectLiveAuthority } from '../src/platform/tokens.js';
import { putFileGrant } from '../src/store/file-shares.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { newId } from '../src/util/id.js';
import { FILE_ADDED, FILE_EVENT_SOURCE, fileAutomationTrigger } from '../src/domain/file-events.js';

/**
 * Ask about a folder in Files, end to end (wiki features/project-files § Ask
 * and tasks on files): real Temporal, activities and gateway, real sign-ins,
 * a real restic data resource, and the mock agent standing in for the model —
 * its turn calls read_project_files as a model would and answers with what it
 * read. No computer and no restore: the task's world is `none`. A person
 * holding only a share reads inside it and nothing else, under their own
 * authority.
 */
const PASSWORD = 'long-fixture-password';

describe('asking about files', () => {
  let h: Harness;
  let gateway: Awaited<ReturnType<Harness['startGateway']>>;
  let identity: IdentityService;
  const previous = { floor: process.env.KARMAX_AGENT_MIN_FREE_MB, load: process.env.KARMAX_AGENT_MAX_LOAD_FACTOR };
  beforeAll(async () => {
    process.env.KARMAX_AGENT_MIN_FREE_MB = '0';
    process.env.KARMAX_AGENT_MAX_LOAD_FACTOR = '0';
    h = await bootHarness('mock', undefined, { apiAuthorization: true });
    connectLiveAuthority(h.tokens, h.authorization);
    const port = await findFreePortFrom(49_400);
    identity = await IdentityService.open(':memory:', { baseURL: `http://127.0.0.1:${port}` });
    gateway = await h.startGateway({ port, identity });
    process.env.KARMAX_GATEWAY_URL = gateway.internalUrl;
  }, 60_000);
  afterAll(async () => {
    delete process.env.KARMAX_GATEWAY_URL;
    for (const [name, value] of [['KARMAX_AGENT_MIN_FREE_MB', previous.floor], ['KARMAX_AGENT_MAX_LOAD_FACTOR', previous.load]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await gateway?.close();
    await h?.stop();
    await identity?.close();
  });

  /** Someone signed in: their cookie, as the console sends it. */
  const person = async (name: string) => {
    const email = `${name.toLowerCase()}.${newId('u')}@example.test`;
    const user = await identity.createUser({ name, email, password: PASSWORD });
    await (identity as any).db.prepare('UPDATE user SET emailVerified = 1 WHERE id = ?').run(user.id);
    await h.store.setOrganizationMembership('org_personal', user.id, 'member');
    const signedIn = await fetch(`${gateway.url}/api/auth/sign-in/email`, { method: 'POST', headers: { origin: gateway.url, 'content-type': 'application/json',
      'x-forwarded-for': `198.51.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` }, body: JSON.stringify({ email, password: PASSWORD }) });
    expect(signedIn.status).toBe(200);
    const cookie = signedIn.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
    const call = async (method: string, route: string, body?: unknown) => {
      const response = await fetch(`${gateway.url}${route}`, { method, headers: { cookie, origin: gateway.url,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const text = await response.text();
      let json: any; try { json = JSON.parse(text); } catch { json = text; }
      return { status: response.status, body: json };
    };
    return { user, call };
  };
  const view = async (taskId: string) => h.client.workflow.getHandle(taskId).query<any>('view');
  const reply = async (taskId: string) => {
    await expect.poll(async () => (await view(taskId)).stage, { timeout: 60_000 }).toBe('review');
    return (await view(taskId)).messages.filter((message: any) => message.role === 'agent').map((message: any) => message.text).join('\n');
  };

  /** A drive: Reports/ and Secret/ in a data resource at the project's top level. */
  async function drive() {
    const project = await h.store.createProject(newId('Drive'), {}, 'org_personal');
    const data = await h.store.createResourceAttachment({ organizationId: 'org_personal', projectId: project.id, name: 'files', driver: 'volume@1',
      target: { kind: 'path', path: '.' }, access: 'write', isolation: 'fork', source: {}, credentialHandles: [], publish: 'review' });
    await h.resources.importFiles(data.id, [
      { path: 'Reports/q3.md', data: Buffer.from('Revenue grew 12% in Q3.\n') },
      { path: 'Reports/2024/q4.md', data: Buffer.from('Q4 was flat.\n') },
      { path: 'Secret/plan.md', data: Buffer.from('Acquire the rival.\n') }]);
    return { project, data };
  }

  it('answers from the files of a folder it was asked about, without a computer', { timeout: 120_000 }, async () => {
    const { project } = await drive();
    const owner = await person('Ada');
    await h.authorization.grant('system:test', { principalId: `user:${owner.user.id}`, scopeKey: organizationScope('org_personal'), profileId: 'superadmin' });
    // What a model would do: list the folder, read what is in it, answer.
    const prompt = ['What happened to revenue?', '@instructed Files attached: the person attached these from Files',
      `@tool read_project_files {"project_id": "${project.id}", "path": "Reports", "recursive": true}`,
      `@tool read_project_files {"project_id": "${project.id}", "path": "Reports/q3.md"}`].join('\n');
    const asked = await owner.call('POST', '/api/organizations/org_personal/ask', { prompt, projectFiles: [{ projectId: project.id, path: 'Reports/' }] });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    // Always a task of the asker's own, never the CEO (whose authority could be wider than the files' share).
    expect(asked.body.ceo).toBeUndefined();
    expect(asked.body.params.computer).toEqual({ provider: 'none' });
    expect(asked.body.params.projectFiles).toEqual([expect.objectContaining({ projectId: project.id, path: 'Reports', kind: 'folder' })]);
    const said = await reply(asked.body.id);
    expect(said).toContain('instructed: Files attached');
    expect(said).toContain('"files":[{"path":"2024/q4.md","size":13},{"path":"q3.md","size":24}]');
    expect(said).toContain('Revenue grew 12% in Q3.');
    expect((await h.store.currentWorld(asked.body.id))).toMatchObject({ kind: 'none' });
  });

  it('gives a run a file landing started (file.added, D2) the file as a reference, which it reads without a computer', { timeout: 120_000 }, async () => {
    const { project, data } = await drive();
    const owner = await person('Ida');
    await h.authorization.grant('system:test', { principalId: `user:${owner.user.id}`, scopeKey: organizationScope('org_personal'), profileId: 'superadmin' });
    const ownerToken = (await h.tokens.mintPrincipal(`user:${owner.user.id}`, ['*'], undefined, undefined, 'org_personal')).token;
    // "When a file lands in Reports/, run this": an armed series, without a computer, already about that file once (deduped by path).
    const prompt = ['Summarize what landed.', '@instructed Files attached: the person attached these from Files',
      `@tool read_project_files {"project_id": "${project.id}", "path": "Reports/q3.md"}`].join('\n');
    const series = await h.api.createTask(ownerToken, { projectId: project.id, workflow: 'software-dev', prompt,
      params: { prompt, computer: { provider: 'none' }, triggers: [fileAutomationTrigger('Reports')], repeatable: true,
        projectFiles: [{ projectId: project.id, path: 'Reports/q3.md' }] } });
    const landed = { projectId: project.id, path: 'Reports/q3.md', place: data.id, kind: 'file' as const };
    // What the dispatcher hands over when the file lands (src/platform/trigger-scheduler.ts → fireTriggeredTask).
    const system = (await h.tokens.mintPrincipal('system:triggers', ['*'], undefined, 10 * 60_000)).token;
    const { startedTaskId } = await h.api.fireTriggeredTask(system, series.id, 'clone', { eventId: newId('ev'), source: FILE_EVENT_SOURCE, type: FILE_ADDED,
      key: `${data.id}:Reports/q3.md`, subject: 'Reports', receivedAt: Date.now(), hops: 0, payload: { path: 'Reports/q3.md', file: landed } });
    const run = (await h.store.getTask(startedTaskId))!;
    expect(run.params.projectFiles).toEqual([landed]);
    const said = await reply(startedTaskId);
    expect(said).toContain('instructed: Files attached');
    expect(said).toContain('Revenue grew 12% in Q3.');
  });

  it('lets someone holding only a share ask about it, and nothing else of the project', { timeout: 150_000 }, async () => {
    const { project } = await drive();
    const bob = await person('Bob');
    // Bob develops in a project of his own; of the drive he holds only a share of Reports, to view.
    const notes = await h.store.createProject(newId('Bob notes'), {}, 'org_personal', { creator: bob.user.id });
    await h.authorization.grant('system:test', { principalId: `user:${bob.user.id}`, scopeKey: projectScope(notes.id), profileId: 'developer' });
    // Shared by a maintainer of the drive (a share opens only while its sharer can read what it shares).
    await h.authorization.grant('system:test', { principalId: 'user:a', scopeKey: projectScope(project.id), profileId: 'maintainer' });
    await putFileGrant(h.store.db, { projectId: project.id, organizationId: 'org_personal', path: 'Reports', kind: 'folder', grantee: `user:${bob.user.id}`,
      access: 'read', data: true, createdBy: 'user:a', at: Date.now() });
    // He may not ask the organization (no organization-wide task:create): his Ask is a quick task in his project, as the console sends it.
    const ask = (prompt: string, projectFiles: unknown) => bob.call('POST', `/api/projects/${notes.id}/tasks`, { workflow: 'software-dev', ownAuthority: true,
      projectFiles, params: { prompt, computer: { provider: 'none' } } });
    // Something outside his share is refused before anything starts, as if it were not there.
    const outside = await ask('What is the plan?', [{ projectId: project.id, path: 'Secret' }]);
    expect(outside.status).toBe(404);
    expect(JSON.stringify(outside.body)).not.toContain('Acquire');
    const prompt = ['Summarize this.',
      `@tool read_project_files {"project_id": "${project.id}", "path": "Reports/q3.md"}`,
      `@tool read_project_files {"project_id": "${project.id}", "path": "Secret/plan.md"}`,
      `@tool read_project_files {"project_id": "${project.id}", "path": ""}`].join('\n');
    const asked = await ask(prompt, [{ projectId: project.id, path: 'Reports' }]);
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    expect(asked.body.params.projectFiles).toEqual([{ projectId: project.id, path: 'Reports', kind: 'folder' }]);
    const said = await reply(asked.body.id);
    expect(said).toContain('Revenue grew 12% in Q3.');
    // Outside the share: refused exactly as a path that is not there; nothing of it in the answer.
    expect(said).toMatch(/read_project_files refused: .*Nothing here/);
    expect(said).not.toContain('Acquire');
    expect(said).not.toContain('Secret');
    // Nor the data resource's id, which Files never gives someone holding only shares.
    expect(said).not.toContain('resource_');
  });
});
