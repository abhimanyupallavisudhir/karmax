import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';

/**
 * Profile → Vault & payments through the gateway with real sessions (wiki
 * features/personal-items): a person manages their own vault and chooses the
 * Authorizer deciding for it; an agent acting for them may add a private item or
 * narrow one, never widen, reveal or choose; nobody else sees it.
 */
let f: AppGrantFixture;
beforeAll(async () => { f = await appGrantFixture(); });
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

describe('a person’s own vault', () => {
  it('is theirs to add to, list, reveal and delete; the organization’s vault never lists it', async () => {
    const created = await f.call('POST', '/api/user/vault/items', { cookie: f.cookie }, { type: 'login', label: 'GitHub',
      domains: 'github.com', username: 'ada', secrets: { password: 'pw-ada' } });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({ ownerUserId: f.user.id, sharing: { visibility: 'organization' } });
    expect(created.body.sharing).not.toHaveProperty('ownTasks');
    expect(JSON.stringify(created.body)).not.toContain('pw-ada');
    const id = created.body.id as string;
    expect((await f.call('GET', '/api/user/vault/items')).body.map((item: any) => item.label)).toEqual(['GitHub']);
    expect((await f.call('POST', `/api/user/vault/items/${id}/reveal`, { cookie: f.cookie }, {})).body).toMatchObject({ value: 'pw-ada' });
    // Ada is the organization's owner: its vault still holds nothing of hers.
    expect((await f.call('GET', `/api/vault/items?organizationId=${f.organization.id}`)).body).toEqual([]);
    expect((await f.call('POST', '/api/user/vault/items', { cookie: f.cookie }, { id, sharing: { visibility: 'private' } })).body.sharing)
      .toMatchObject({ visibility: 'private' });
    expect((await f.call('DELETE', `/api/user/vault/items/${id}`)).body).toEqual({ deleted: true });
    expect((await f.call('GET', '/api/user/vault/items')).body).toEqual([]);
  });

  it('an agent acting for them adds only private items and never widens, reveals or chooses', async () => {
    const bearer = await delegatedAgent(f.user.id);
    const added = await f.call('POST', '/api/user/vault/items', { bearer }, { type: 'api-key', label: 'Agent key', secrets: { secret: 's' } });
    expect(added.status).toBe(200);
    expect(added.body.sharing).toMatchObject({ visibility: 'private' });
    const id = added.body.id as string;
    expect((await f.call('POST', '/api/user/vault/items', { bearer }, { id, sharing: { visibility: 'organization' } })).status).toBe(403);
    expect((await f.call('POST', '/api/user/vault/items', { bearer }, { type: 'note', label: 'Shared', sharing: { visibility: 'organization' }, secrets: { note: 'n' } })).status).toBe(403);
    expect((await f.call('POST', `/api/user/vault/items/${id}/reveal`, { bearer }, {})).status).toBe(403);
    expect((await f.call('PUT', '/api/user/personal-avatars', { bearer }, { organizationId: f.organization.id, avatarId: null })).status).toBe(403);
    // Narrowing and rotating are fine.
    expect((await f.call('POST', '/api/user/vault/items', { bearer }, { id, label: 'Agent key (rotated)', secrets: { secret: 't' } })).status).toBe(200);
    expect((await f.call('DELETE', `/api/user/vault/items/${id}`, { bearer })).status).toBe(200);
  });

  it('chooses the Authorizer deciding for their items in each organization', async () => {
    const avatar = await f.g.store.createTask({ projectId: f.site.id, title: 'Decider', workflow: 'just-do', workflowVersion: '1',
      createdBy: { kind: 'user', userId: f.user.id }, params: { prompt: 'decide for me', avatar: { callableBy: [], roles: ['confirm'] } } });
    const listed = (await f.call('GET', '/api/user/personal-avatars')).body.organizations;
    expect(listed).toEqual([expect.objectContaining({ organizationId: f.organization.id, name: 'Acme', avatarId: null,
      candidates: [expect.objectContaining({ id: avatar.id, name: 'Decider' })] })]);
    expect((await f.call('PUT', '/api/user/personal-avatars', { cookie: f.cookie }, { organizationId: f.organization.id, avatarId: avatar.id })).status).toBe(200);
    expect((await f.call('GET', '/api/user/personal-avatars')).body.organizations[0].avatarId).toBe(avatar.id);
    expect((await f.call('PUT', '/api/user/personal-avatars', { cookie: f.cookie }, { organizationId: f.organization.id, avatarId: null })).status).toBe(200);
    expect((await f.call('GET', '/api/user/personal-avatars')).body.organizations[0].avatarId).toBeNull();
  });
});

describe('tavya personal (the CLI signed in as the person)', () => {
  // #1816: widening, revealing and choosing an Authorizer are the person's, in their browser; the CLI says where.
  it('adds private items, lists and removes them; widening and showing send the person to their browser', async () => {
    const { access_token: token } = await f.deviceLogin();
    const tavya = (args: string[], input?: string) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [path.resolve('bin/tavya.js'), ...args], {
        env: { ...process.env, TAVYA_URL: f.g.url, TAVYA_TOKEN: token, KARMAX_TOKEN: '', KARMAX_GATEWAY_URL: '' } });
      let stdout = '', stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
      child.stdin.end(input ?? '');
    });
    const added = await tavya(['personal', 'add', 'Stripe', '--type', 'api-key', '--site', 'stripe.com', '--private', '--json'], 'sk_test_cli\n');
    expect(added.code, added.stderr).toBe(0);
    const item = JSON.parse(added.stdout);
    expect(item).toMatchObject({ label: 'Stripe', type: 'api-key', sharing: { visibility: 'private' } });
    expect((await tavya(['personal'])).stdout).toMatch(/Stripe\s+api-key\s+stripe\.com\s+only mine/);
    for (const run of [await tavya(['personal', 'share', item.id, '--visible', 'org']), await tavya(['personal', 'show', item.id])]) {
      expect(run.code).toBe(1);
      expect(run.stdout).not.toContain('sk_test_cli');
      expect(run.stderr).toContain(`Decide it at ${f.g.url}/profile`);
    }
    expect((await tavya(['personal', 'share', item.id, '--visible', 'private'])).code).toBe(0);
    expect((await tavya(['personal', 'avatar'])).stdout).toMatch(/Acme/);
    expect((await tavya(['personal', 'rm', item.id])).code).toBe(0);
    expect((await tavya(['personal'])).stdout).toMatch(/No personal items yet/);
  });
});
