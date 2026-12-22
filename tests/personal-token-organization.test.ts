import { afterEach, describe, expect, it } from 'vitest';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * A personal token's reach and lifetime through the real gateway, on each
 * database hosted tavya runs on: limited to one organization (what the New
 * token form sends by default), or never expiring (`expiresInDays: null`).
 * The form itself: tests/personal-token-form.browser.test.ts.
 */
describe.each(storeBackends)('personal tokens round-trip ($name)', ({ open }) => {
  let f: AppGrantFixture | undefined;
  afterEach(async () => { await f?.g.close(); f = undefined; });

  async function twoOrganizations() {
    f = await appGrantFixture({}, { store: open });
    const studio = await f.g.store.createOrganization({ name: 'Studio', ownerUserId: f.user.id });
    await f.g.authorization.bootstrapOrganizationOwner('system:test', f.user.id, studio.id);
    const film = await f.g.store.createProject('Film', undefined, studio.id);
    return { f, studio, film };
  }

  it('limits a token to one organization: stored, listed, enforced, and no project outside it', async () => {
    const { f, studio, film } = await twoOrganizations();
    const created = await f.call('POST', '/api/user/tokens', { cookie: f.cookie }, { name: 'Acme CI', organizationId: f.organization.id, expiresInDays: 30 });
    expect(created.status).toBe(201);
    expect(created.body.scope).toBe(`organization:${f.organization.id}`);
    const listed = (await f.call('GET', '/api/user/app-grants')).body.grants.find((grant: any) => grant.id === created.body.id);
    expect(listed).toMatchObject({ kind: 'token', ceiling: { organizationId: f.organization.id } });
    const bearer = { bearer: created.body.token };
    expect((await f.call('GET', `/api/projects/${f.site.id}`, bearer)).status).toBe(200);
    expect((await f.call('GET', `/api/projects/${film.id}`, bearer)).status).toBe(403);
    expect((await f.call('GET', '/api/organizations', bearer)).body.map((org: { id: string }) => org.id)).toEqual([f.organization.id]);
    // A project of another organization cannot be named inside it.
    const outside = await f.call('POST', '/api/user/tokens', { cookie: f.cookie }, { name: 'x', organizationId: f.organization.id, projectIds: [film.id], expiresInDays: 7 });
    expect(outside.status).toBe(403);
    // With projects of its own organization, it reaches only them.
    const narrow = await f.call('POST', '/api/user/tokens', { cookie: f.cookie }, { name: 'Site CI', organizationId: studio.id, projectIds: [film.id], expiresInDays: 7 });
    expect(narrow.status).toBe(201);
    expect((await f.call('GET', `/api/projects/${film.id}`, { bearer: narrow.body.token })).status).toBe(200);
    expect((await f.call('GET', `/api/projects/${f.site.id}`, { bearer: narrow.body.token })).status).toBe(403);
  });

  it('keeps a never-expiring token as null in the database and works until revoked', async () => {
    const { f } = await twoOrganizations();
    const created = await f.call('POST', '/api/user/tokens', { cookie: f.cookie }, { name: 'forever', organizationId: f.organization.id, expiresInDays: null });
    expect(created.status).toBe(201);
    expect(created.body.expiresAt).toBeNull();
    const rows = await f.g.store.kvEntries('app-');
    expect(rows.find((row) => row.key === `app-grant:${created.body.id}`)?.value).toContain('"expiresAt":null');
    expect(rows.filter((row) => row.key.startsWith('app-token:')).map((row) => JSON.parse(row.value).expiresAt)).toEqual([null]);
    expect((await f.call('GET', `/api/projects/${f.site.id}`, { bearer: created.body.token })).status).toBe(200);
    expect((await f.call('DELETE', `/api/user/app-grants/${created.body.id}`)).status).toBe(200);
    expect((await f.call('GET', `/api/projects/${f.site.id}`, { bearer: created.body.token })).status).toBe(401);
  });
});
