import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';
import { CONNECTION_PREFIX } from '../src/integrations/connection-requests.js';
import { DEFAULT_SHARING } from '../src/domain/personal-items.js';

/**
 * Profile → Vault & payments' Connected apps, with real sessions (wiki features/personal-items
 * § App connections): a person's own app accounts in every organization they
 * belong to, each still connected within its organization, and who reaches
 * each. Widening needs the person themself; an agent acting for them may only
 * narrow.
 */
let f: AppGrantFixture;
let lab: { id: string };
let here: string, there: string;
beforeAll(async () => {
  f = await appGrantFixture();
  lab = await f.g.store.createOrganization({ name: 'Lab', ownerUserId: f.user.id });
  // Someone else's organization Ada left: her account there is not listed.
  const gone = await f.g.store.createOrganization({ name: 'Gone', ownerUserId: 'someone' });
  const account = async (id: string, organizationId: string, label: string) => {
    await f.g.store.kvSet(CONNECTION_PREFIX + id, JSON.stringify({ id, organizationId, ownerId: f.user.id, toolkit: 'gmail', label, projectIds: [],
      status: 'active', accountId: `ca_${id}`, sessionId: `s_${id}`, createdAt: Date.now(), updatedAt: Date.now(), sharing: { ...DEFAULT_SHARING } }));
    return id;
  };
  here = await account('conn_acme_mail', f.organization.id, 'Acme mail');
  there = await account('conn_lab_mail', lab.id, 'Lab mail');
  await account('conn_gone_mail', gone.id, 'Gone mail');
  // Another person's account is never hers to list.
  await f.g.store.kvSet(CONNECTION_PREFIX + 'conn_bob', JSON.stringify({ id: 'conn_bob', organizationId: f.organization.id, ownerId: 'bob', toolkit: 'gmail',
    label: 'Bob mail', projectIds: [], status: 'active', accountId: 'ca_bob', sessionId: 's_bob', createdAt: 1, updatedAt: 1 }));
});
afterAll(async () => { await f.g.close(); });

/** An agent of a task acting for `userId` (a delegation, as authorizing a task records). */
async function delegatedAgent(userId: string) {
  const task = await f.g.store.createTask({ projectId: f.site.id, title: 'Work', workflow: 'just-do', workflowVersion: '1',
    createdBy: { kind: 'user', userId }, params: { prompt: 'work' } });
  const person = (await f.g.tokens.mintPrincipal(`user:${userId}`, ['task:read'], f.site.id, 60_000, f.organization.id)).token;
  const delegation = (await f.g.tokens.delegateHuman(person, { taskId: task.id, projectId: f.site.id, organizationId: f.organization.id }))!;
  return (await f.g.tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `user:${userId}`, projectId: f.site.id,
    organizationId: f.organization.id, ceiling: ['task:read'], grantorCaps: ['task:read'], delegationId: delegation.id })).token;
}

describe('a person’s own app accounts', () => {
  it('lists them in every organization they belong to, with its name and sharing; never another’s or a secret', async () => {
    const listed = (await f.call('GET', '/api/user/connections')).body;
    expect(listed).toEqual([
      expect.objectContaining({ id: here, label: 'Acme mail', appName: 'Gmail', organizationId: f.organization.id, organizationName: 'Acme', sharing: DEFAULT_SHARING }),
      expect.objectContaining({ id: there, label: 'Lab mail', organizationId: lab.id, organizationName: 'Lab', sharing: DEFAULT_SHARING })]);
    expect(JSON.stringify(listed)).not.toMatch(/ca_conn|s_conn|Bob mail|Gone mail/);
  });

  it('only the person themself widens one; an agent acting for them may narrow it', async () => {
    const bearer = await delegatedAgent(f.user.id);
    const narrowed = await f.call('PATCH', `/api/user/connections/${there}`, { bearer }, { sharing: { visibility: 'private' } });
    expect(narrowed.status).toBe(200);
    expect(narrowed.body.sharing).toMatchObject({ visibility: 'private' });
    const widened = await f.call('PATCH', `/api/user/connections/${there}`, { bearer }, { sharing: { visibility: 'organization' } });
    expect(widened.status).toBe(403);
    expect(widened.body.error).toMatch(/Only you can show it to your organizations/);
    expect((await f.call('PATCH', `/api/user/connections/${there}`, { cookie: f.cookie }, { sharing: { visibility: 'organization' } })).body.sharing)
      .toMatchObject({ visibility: 'organization' });
    expect((await f.call('PATCH', '/api/user/connections/conn_bob', { cookie: f.cookie }, { sharing: { visibility: 'private' } })).status).toBe(404);
    expect((await f.call('PATCH', `/api/user/connections/${there}`, { cookie: f.cookie }, { sharing: { ownTasks: 'never' } })).status).toBe(400);
  });
});

describe('tavya personal apps (the CLI signed in as the person)', () => {
  it('lists their accounts by organization and narrows who reaches one; widening sends them to their browser', async () => {
    const { access_token: token } = await f.deviceLogin();
    const tavya = (args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [path.resolve('bin/tavya.js'), ...args], {
        env: { ...process.env, TAVYA_URL: f.g.url, TAVYA_TOKEN: token, KARMAX_TOKEN: '', KARMAX_GATEWAY_URL: '' } });
      let stdout = '', stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
      child.stdin.end('');
    });
    const listed = await tavya(['personal', 'apps']);
    expect(listed.code, listed.stderr).toBe(0);
    expect(listed.stdout).toMatch(/Acme mail\s+Acme\s+organization\s+allow\s+me/);
    expect(listed.stdout).toMatch(/Lab mail\s+Lab/);
    // #1816: narrowing works from the CLI; choosing who decides or widening is the person's, in their browser.
    const narrowed = await tavya(['personal', 'apps', 'share', here, '--visible', 'private', '--own', 'ask']);
    expect(narrowed.code, narrowed.stderr).toBe(0);
    expect(narrowed.stdout).toMatch(/Acme mail \(Acme\): only your tasks, your tasks ask/);
    expect((await tavya(['personal', 'apps', '--json'])).stdout).toContain('"visibility": "private"');
    for (const args of [['--decides', 'avatar'], ['--visible', 'org', '--own', 'allow']]) {
      const refused = await tavya(['personal', 'apps', 'share', here, ...args]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain(`Decide it at ${f.g.url}/profile`);
    }
    expect((await tavya(['personal', 'apps', 'share'])).code).not.toBe(0);
  });
});
