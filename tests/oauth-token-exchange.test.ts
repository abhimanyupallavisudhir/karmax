import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';
import { CLI_CLIENT_ID } from '../src/auth/oauth-server.js';
import { digest } from '../src/auth/app-grants.js';

/**
 * OAuth token exchange (RFC 8693) for the relay service's own sign-ins (wiki
 * features/cli-multi-account § Relay): only a person's own CLI device sign-in
 * may be exchanged, the new sign-in has its parent's limits and no more, shows
 * in Apps as "relay service on <host>", is audited, limited per hour, revoked
 * on its own or by sign-out-everywhere, and is never exchanged again. One case
 * per refusal.
 */
let f: AppGrantFixture;
beforeAll(async () => { f = await appGrantFixture(); });
afterAll(async () => { await f.g.close(); });

const EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ACCESS = 'urn:ietf:params:oauth:token-type:access_token';
const exchange = (subject: string, extra: Record<string, string> = {}) => f.form('/oauth/token', { grant_type: EXCHANGE, client_id: CLI_CLIENT_ID,
  subject_token: subject, subject_token_type: ACCESS, host: 'home-server', ...extra });
const grants = async () => (await f.call('GET', '/api/user/app-grants')).body.grants as Array<{ id: string; name: string; kind: string; scope: string }>;

describe('token exchange for the relay service', () => {
  it('mints an independent sign-in from a person’s CLI sign-in: same limits, named for the service, audited, revoked on its own', async () => {
    const parent = await f.deviceLogin({ level: 'developer', projectIds: [f.site.id] }, 'laptop');
    const minted = await exchange(parent.access_token);
    expect(minted.status, JSON.stringify(minted.body)).toBe(200);
    expect(minted.body).toMatchObject({ token_type: 'Bearer', access_token: expect.stringMatching(/^tva_/), refresh_token: expect.stringMatching(/^tvr_/) });
    // Never wider than its parent: the same level and projects.
    expect(minted.body.scope).toBe(parent.scope);
    expect((await f.call('GET', `/api/projects/${f.docs.id}`, { bearer: minted.body.access_token })).status).toBe(403);
    expect((await f.call('GET', `/api/projects/${f.site.id}`, { bearer: minted.body.access_token })).status).toBe(200);
    // In the person's Apps by what it is.
    const listed = (await grants()).filter((grant) => grant.name === 'relay service on home-server');
    expect(listed).toHaveLength(1);
    expect(listed[0]!.kind).toBe('cli');
    // Audited as the person's.
    const audit = (await f.g.store.auditRecent(50)).filter((row) => row.action === 'app-grant.exchanged');
    expect(audit.at(-1)).toMatchObject({ principalId: `user:${f.user.id}`, detail: { grantId: listed[0]!.id, name: 'relay service on home-server' } });
    // Revoking it leaves the parent (the parent's revocation takes it along: see below).
    expect((await f.call('DELETE', `/api/user/app-grants/${listed[0]!.id}`)).status).toBe(200);
    expect((await f.form('/oauth/token', { grant_type: 'refresh_token', refresh_token: minted.body.refresh_token, client_id: CLI_CLIENT_ID })).status).toBe(400);
    expect((await f.call('GET', '/api/user/me', { bearer: parent.access_token })).status).toBe(200);
  });

  it('ends with the sign-in it was minted from: revoked in Apps, or revoked for refresh-token reuse (theft)', async () => {
    const parent = await f.deviceLogin({}, 'stolen laptop');
    const child = await exchange(parent.access_token, { host: 'stolen box' });
    expect(child.status).toBe(200);
    // The thief and the owner both hold the parent's refresh token: the second use is reuse, and revokes the parent…
    expect((await f.form('/oauth/token', { grant_type: 'refresh_token', refresh_token: parent.refresh_token, client_id: CLI_CLIENT_ID })).status).toBe(200);
    const reuse = await f.form('/oauth/token', { grant_type: 'refresh_token', refresh_token: parent.refresh_token, client_id: CLI_CLIENT_ID });
    expect(reuse.body.error_description).toMatch(/reuse/);
    // …and every sign-in exchanged from it: its access token stops at once, its refresh token is refused saying why.
    expect((await f.call('GET', '/api/user/me', { bearer: child.body.access_token })).status).toBe(401);
    const renew = await f.form('/oauth/token', { grant_type: 'refresh_token', refresh_token: child.body.refresh_token, client_id: CLI_CLIENT_ID });
    expect(renew.status).toBe(400);
    expect(renew.body.error_description).toMatch(/revoked/);
    expect((await grants()).map((grant) => grant.name)).not.toContain('relay service on stolen box');

    const other = await f.deviceLogin({}, 'old laptop');
    const second = await exchange(other.access_token, { host: 'old box' });
    const parentId = (await grants()).find((grant) => grant.name === 'old laptop')!.id;
    expect((await f.call('DELETE', `/api/user/app-grants/${parentId}`)).status).toBe(200);
    expect((await grants()).map((grant) => grant.name)).not.toContain('relay service on old box');
    expect((await f.call('GET', '/api/user/me', { bearer: second.body.access_token })).status).toBe(401);
  });

  it('refuses an expired subject token', async () => {
    const parent = await f.deviceLogin({}, 'sleepy laptop');
    const key = `app-token:${digest(parent.access_token)}`;
    const record = JSON.parse((await f.g.store.kvGet(key))!);
    await f.g.store.kvSet(key, JSON.stringify({ ...record, expiresAt: Date.now() - 1000 }));
    const refused = await exchange(parent.access_token, { host: 'late box' });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('invalid_grant');
    expect((await grants()).map((grant) => grant.name)).not.toContain('relay service on late box');
  });

  it('revokes what it minted when the audit row cannot be written (never an unaccounted sign-in)', async () => {
    const parent = await f.deviceLogin({}, 'audited laptop');
    const authorization = f.g.authorization;
    const audit = authorization.audit;
    authorization.audit = async () => { throw new Error('audit store down'); };
    try {
      expect((await exchange(parent.access_token, { host: 'unaudited box' })).status).toBe(500);
    } finally { authorization.audit = audit; }
    expect((await grants()).map((grant) => grant.name)).not.toContain('relay service on unaudited box');
  });

  it('is advertised in the server’s metadata (the CLI asks before installing a service)', async () => {
    const body = await (await fetch(`${f.g.url}/.well-known/oauth-authorization-server`)).json() as { grant_types_supported: string[] };
    expect(body.grant_types_supported).toContain(EXCHANGE);
  });

  it('refuses a personal API token', async () => {
    const pat = await f.call('POST', '/api/user/tokens', { cookie: f.cookie }, { name: 'ci', expiresInDays: 7 });
    expect(pat.body.token).toMatch(/^tvp_/);
    const refused = await exchange(pat.body.token);
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ error: 'invalid_grant', error_description: expect.stringMatching(/CLI sign-in/) });
  });

  it('refuses a task’s or agent’s token (KARMAX_TOKEN)', async () => {
    const task = await f.g.store.createTask({ projectId: f.site.id, title: 'agent', workflow: 'just-do', workflowVersion: '1.0.0', params: {} as any });
    const agent = await f.g.tokens.mint({ taskId: task.id, profileId: 'do', principal: `user:${f.user.id}`, projectId: f.site.id,
      organizationId: f.organization.id, ceiling: ['*'], grantorCaps: ['*'] });
    const refused = await exchange(agent.token);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('invalid_grant');
  });

  it('refuses a refresh token as the subject', async () => {
    const parent = await f.deviceLogin({}, 'laptop');
    const refused = await exchange(parent.refresh_token);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('invalid_grant');
    // And the refresh token was not spent by trying.
    expect((await f.form('/oauth/token', { grant_type: 'refresh_token', refresh_token: parent.refresh_token, client_id: CLI_CLIENT_ID })).status).toBe(200);
  });

  it('refuses a sign-in that was itself exchanged (no chains)', async () => {
    const parent = await f.deviceLogin({}, 'laptop');
    const child = await exchange(parent.access_token);
    expect(child.status).toBe(200);
    const again = await exchange(child.body.access_token);
    expect(again.status).toBe(400);
    expect(again.body.error_description).toMatch(/exchanged again/);
    // Still not after the child's token is renewed.
    const renewed = await f.form('/oauth/token', { grant_type: 'refresh_token', refresh_token: child.body.refresh_token, client_id: CLI_CLIENT_ID });
    expect((await exchange(renewed.body.access_token)).status).toBe(400);
  });

  it('refuses a Files-only sign-in', async () => {
    const grant = await f.g.gateway['appGrants'].create({ userId: f.user.id, kind: 'cli', clientId: CLI_CLIENT_ID, name: 'files app', ceiling: { files: true } });
    const tokens = await f.g.gateway['appGrants'].issue(grant);
    const refused = await exchange(tokens.accessToken);
    expect(refused.status).toBe(400);
    expect(refused.body.error_description).toMatch(/Files-only/);
  });

  it('refuses another app’s sign-in (an MCP client’s)', async () => {
    const grant = await f.g.gateway['appGrants'].create({ userId: f.user.id, kind: 'mcp', clientId: 'https://client.example/meta.json', name: 'some app' });
    const tokens = await f.g.gateway['appGrants'].issue(grant);
    const refused = await exchange(tokens.accessToken);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('invalid_grant');
  });

  it('refuses a CLI sign-in an agent approved', async () => {
    const grant = await f.g.gateway['appGrants'].create({ userId: f.user.id, kind: 'cli', clientId: CLI_CLIENT_ID, name: 'agent-made',
      createdBy: { kind: 'agent', principal: 'task:task_x' } });
    const tokens = await f.g.gateway['appGrants'].issue(grant);
    const refused = await exchange(tokens.accessToken);
    expect(refused.status).toBe(400);
    expect(refused.body.error_description).toMatch(/agent/);
  });

  it('refuses any client but the tavya CLI', async () => {
    const parent = await f.deviceLogin({}, 'laptop');
    const refused = await exchange(parent.access_token, { client_id: 'tavya-browser' });
    expect([400, 401]).toContain(refused.status);
    expect(['unauthorized_client', 'invalid_client']).toContain(refused.body.error);
  });

  it('refuses a revoked or unknown token', async () => {
    expect((await exchange('tva_not-a-real-token')).body.error).toBe('invalid_grant');
    const parent = await f.deviceLogin({}, 'gone laptop');
    const grant = (await grants()).find((g) => g.name === 'gone laptop')!;
    await f.call('DELETE', `/api/user/app-grants/${grant.id}`);
    expect((await exchange(parent.access_token)).body.error).toBe('invalid_grant');
  });

  it('is limited per person an hour', async () => {
    const limited = await appGrantFixture();
    try {
      const parent = await limited.deviceLogin({}, 'laptop');
      const statuses: number[] = [];
      for (let i = 0; i < 11; i++) statuses.push((await limited.form('/oauth/token', { grant_type: EXCHANGE, client_id: CLI_CLIENT_ID,
        subject_token: parent.access_token, subject_token_type: ACCESS, host: `box ${i}` })).status);
      expect(statuses.slice(0, 10).every((status) => status === 200)).toBe(true);
      expect(statuses[10]).toBe(429);
    } finally { await limited.g.close(); }
  });

  it('ends with sign-out-everywhere', async () => {
    const other = await appGrantFixture();
    try {
      const parent = await other.deviceLogin({}, 'laptop');
      const minted = await other.form('/oauth/token', { grant_type: EXCHANGE, client_id: CLI_CLIENT_ID, subject_token: parent.access_token,
        subject_token_type: ACCESS, host: 'server' });
      expect(minted.status).toBe(200);
      expect((await other.call('POST', '/api/user/sign-out-everywhere', { cookie: other.cookie }, {})).status).toBe(200);
      expect((await other.form('/oauth/token', { grant_type: 'refresh_token', refresh_token: minted.body.refresh_token, client_id: CLI_CLIENT_ID })).status).toBe(400);
    } finally { await other.g.close(); }
  });
});

describe('device sign-in for a named account (login_hint)', () => {
  it('the page says who approves; a code started for another account cannot be approved by this one', async () => {
    const start = await f.form('/oauth/device', { client_id: CLI_CLIENT_ID, name: 'laptop', login_hint: 'usr_someone_else' });
    expect(start.status).toBe(200);
    const shown = await f.call('GET', `/api/oauth/device?code=${start.body.user_code}`);
    expect(shown.body).toMatchObject({ approver: { name: 'Ada', email: 'ada@example.test' }, forAnotherAccount: true });
    // Whose account it is meant for is never shown.
    expect(JSON.stringify(shown.body)).not.toContain('usr_someone_else');
    const refused = await f.call('POST', '/api/oauth/device/approve', { cookie: f.cookie }, { code: start.body.user_code });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatch(/another account/);

    const mine = await f.form('/oauth/device', { client_id: CLI_CLIENT_ID, name: 'laptop', login_hint: f.user.id });
    const own = await f.call('GET', `/api/oauth/device?code=${mine.body.user_code}`);
    expect(own.body.forAnotherAccount).toBeUndefined();
    expect((await f.call('POST', '/api/oauth/device/approve', { cookie: f.cookie }, { code: mine.body.user_code })).status).toBe(200);
  });

  it('refuses a login_hint that is not a user id', async () => {
    const start = await f.form('/oauth/device', { client_id: CLI_CLIENT_ID, login_hint: 'not an id!' });
    expect(start.status).toBe(400);
  });

  it('ignores login_hint from a third-party client: an email hint still starts a code anyone may approve', async () => {
    const client = (await (await fetch(`${f.g.url}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['http://127.0.0.1/callback'] }) })).json() as any).client_id;
    const start = await f.form('/oauth/device', { client_id: client, name: 'tool', login_hint: 'alice@x.com' });
    expect(start.status).toBe(200);
    const shown = await f.call('GET', `/api/oauth/device?code=${start.body.user_code}`);
    expect(shown.body.forAnotherAccount).toBeUndefined();
    expect((await f.call('POST', '/api/oauth/device/approve', { cookie: f.cookie }, { code: start.body.user_code })).status).toBe(200);
  });
});
