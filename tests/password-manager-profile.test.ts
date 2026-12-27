import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';
import { setManagerSdks } from '../src/autonomy/password-managers.js';
import { BITWARDEN_ORG, BITWARDEN_SECRET_ID, BITWARDEN_TOKEN, ONE_PASSWORD_TOKEN, fakeManagers } from './helpers/fake-password-managers.js';

/**
 * A person's password managers on their own page and in the CLI, with real
 * sessions (wiki features/personal-items § Password managers): only they link
 * one (an agent acting for them cannot hand tavya a token to their vault);
 * they and their agents browse metadata, reference items and unlink.
 */
let f: AppGrantFixture;
let fake: ReturnType<typeof fakeManagers>;
beforeAll(async () => { f = await appGrantFixture(); });
afterAll(async () => { setManagerSdks(undefined); await f.g.close(); });
beforeEach(() => { fake = fakeManagers(); setManagerSdks(fake.sdks); });

async function delegatedAgent(userId: string) {
  const task = await f.g.store.createTask({ projectId: f.site.id, title: 'Work', workflow: 'just-do', workflowVersion: '1',
    createdBy: { kind: 'user', userId }, params: { prompt: 'work' } });
  const person = (await f.g.tokens.mintPrincipal(`user:${userId}`, ['task:read'], f.site.id, 60_000, f.organization.id)).token;
  const delegation = (await f.g.tokens.delegateHuman(person, { taskId: task.id, projectId: f.site.id, organizationId: f.organization.id }))!;
  return (await f.g.tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `user:${userId}`, projectId: f.site.id,
    organizationId: f.organization.id, ceiling: ['task:read'], grantorCaps: ['task:read'], delegationId: delegation.id })).token;
}

describe('Profile → Vault & payments → Password managers', () => {
  it('links, browses, references and unlinks; an agent acting for the person never links', async () => {
    const bearer = await delegatedAgent(f.user.id);
    expect((await f.call('POST', '/api/user/password-managers', { bearer }, { kind: '1password', token: ONE_PASSWORD_TOKEN })).body.error)
      .toMatch(/Only you can link a password manager/);
    const bad = await f.call('POST', '/api/user/password-managers', { cookie: f.cookie }, { kind: '1password', token: 'ops_wrong' });
    expect(bad).toMatchObject({ status: 400, body: { error: expect.stringMatching(/^1Password did not accept that token/) } });
    const linked = await f.call('POST', '/api/user/password-managers', { cookie: f.cookie }, { kind: '1password', label: 'Home 1Password', token: ONE_PASSWORD_TOKEN });
    expect(linked.body).toMatchObject({ kind: '1password', label: 'Home 1Password', owner: { kind: 'person', userId: f.user.id } });
    const id = linked.body.id as string;
    const listed = await f.call('GET', '/api/user/password-managers');
    expect(listed.body.map((link: any) => link.id)).toEqual([id]);
    expect(JSON.stringify([linked.body, listed.body])).not.toContain(ONE_PASSWORD_TOKEN);
    // Browsing is metadata: the person's agent may do it too.
    const browsed = await f.call('GET', `/api/user/password-managers/${id}/items?query=stripe`, { bearer });
    expect(browsed.body).toEqual([{ ref: 'op://vault-shared/item-stripe', title: 'Stripe live key', type: 'api-key', vault: 'Shared with tavya' }]);
    // An agent acting for the person cannot add an item from their manager: it would
    // read a secret it never knew, with nobody asked. Nor make any item it adds easier to see.
    const byAgent = await f.call('POST', '/api/user/vault/items', { bearer }, { reference: { managerId: id, ref: 'op://vault-shared/item-stripe' } });
    expect(byAgent).toMatchObject({ status: 403, body: { error: expect.stringMatching(/^Only you can add an item from your password manager/) } });
    const widened = await f.call('POST', '/api/user/vault/items', { bearer }, { type: 'api-key', label: 'Key', policy: { reveal: 'auto' }, secrets: { secret: 'agent-known-value' } });
    expect(widened).toMatchObject({ status: 403, body: { error: expect.stringMatching(/loosen its policy/) } });
    expect((await f.call('GET', '/api/user/vault/items')).body).toEqual([]);
    expect(fake.reads).toEqual([]);
    const mine = await f.call('POST', '/api/user/vault/items', { cookie: f.cookie }, { reference: { managerId: id, ref: 'op://vault-shared/item-github' } });
    expect(mine.body).toMatchObject({ label: 'GitHub', type: 'login', reference: { managerId: id, ref: 'op://vault-shared/item-github' } });
    // Revealing on their own page fetches it now.
    expect((await f.call('POST', `/api/user/vault/items/${mine.body.id}/reveal`, { cookie: f.cookie }, {})).body).toMatchObject({ value: fake.values.githubPassword });
    // The organization's managers are another list (its admin's page).
    expect((await f.call('GET', `/api/vault/password-managers?organizationId=${f.organization.id}`)).body).toEqual([]);
    expect((await f.call('DELETE', `/api/user/password-managers/${id}`, { bearer })).body).toEqual({ deleted: true, removedItems: 1 });
    expect((await f.call('GET', '/api/user/vault/items')).body).toEqual([]);
  });

  // #1816: linking one and adding an item from it are the person's, in their browser; the CLI browses, lists and unlinks.
  it('works from the CLI, the token on stdin; linking and adding send the person to their browser', async () => {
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
    const linked = await tavya(['personal', 'managers', 'link', 'bitwarden', '--bitwarden-org', BITWARDEN_ORG, '--json'], `${BITWARDEN_TOKEN}\n`);
    expect(linked.code).toBe(1);
    expect(linked.stderr).toContain(`Decide it at ${f.g.url}/profile`);
    expect((await f.call('GET', '/api/user/password-managers')).body).toEqual([]);
    const link = (await f.call('POST', '/api/user/password-managers', { cookie: f.cookie },
      { kind: 'bitwarden', token: BITWARDEN_TOKEN, bitwarden: { organizationId: BITWARDEN_ORG } })).body;
    expect(link).toMatchObject({ kind: 'bitwarden', bitwarden: { organizationId: BITWARDEN_ORG, region: 'us' } });
    expect((await tavya(['personal', 'managers'])).stdout).toMatch(new RegExp(`${link.id}\\s+Bitwarden\\s+bitwarden`));
    const browsed = await tavya(['personal', 'managers', 'browse', link.id, 'openai']);
    expect(browsed.stdout).toContain(BITWARDEN_SECRET_ID);
    expect(browsed.stdout).not.toContain(fake.values.openaiKey);
    const added = await tavya(['personal', 'managers', 'add', link.id, BITWARDEN_SECRET_ID, '--private', '--json']);
    expect(added.code).toBe(1);
    expect(added.stderr).toContain(`Decide it at ${f.g.url}/profile`);
    expect((await f.call('POST', '/api/user/vault/items', { cookie: f.cookie }, { reference: { managerId: link.id, ref: BITWARDEN_SECRET_ID }, sharing: { visibility: 'private' } })).body)
      .toMatchObject({ label: 'OPENAI_API_KEY', envVar: 'OPENAI_API_KEY', sharing: { visibility: 'private' } });
    expect((await tavya(['personal', 'list'])).stdout).toContain('OPENAI_API_KEY');
    expect((await tavya(['personal', 'managers', 'rm', link.id])).stdout).toContain('removed 1 item referencing it');
    expect((await tavya(['personal', 'managers'])).stdout).toContain('No password managers linked.');
  });
});
