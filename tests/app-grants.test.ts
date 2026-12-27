import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../src/store/db.js';
import { AppGrants, ACCESS_TOKEN_TTL_MS, GRANT_IDLE_TTL_MS, ceilingScope, digest, grantCapabilities, scopeCeiling } from '../src/auth/app-grants.js';

let store: Store;
let grants: AppGrants;
beforeEach(async () => { store = await Store.create(':memory:'); grants = new AppGrants(store); });
afterEach(async () => { vi.useRealTimers(); await store.close(); });

const cli = () => grants.create({ userId: 'u1', kind: 'cli', clientId: 'tavya-cli', name: 'laptop' });

describe('app grants', () => {
  it('stores tokens only as digests and resolves them to their grant', async () => {
    const grant = await cli();
    const { accessToken, refreshToken, expiresIn } = await grants.issue(grant);
    expect(accessToken).toMatch(/^tva_[A-Za-z0-9_-]{43}$/);
    expect(refreshToken).toMatch(new RegExp(`^tvr_${grant.id}\\.[A-Za-z0-9_-]{43}$`));
    expect(expiresIn).toBe(ACCESS_TOKEN_TTL_MS / 1000);
    const dump = JSON.stringify(await store.kvEntries('app-'));
    expect(dump).not.toContain(accessToken.slice(4));
    expect(dump).not.toContain(refreshToken.split('.')[1]);
    expect(dump).toContain(digest(accessToken));
    expect((await grants.authenticate(accessToken))?.id).toBe(grant.id);
    // A refresh token is not a bearer.
    expect(await grants.authenticate(refreshToken)).toBeUndefined();
    expect(await grants.authenticate(`tva_${'x'.repeat(43)}`)).toBeUndefined();
  });

  it('rotates refresh tokens and revokes the grant when a rotated one is reused', async () => {
    const grant = await cli();
    const first = await grants.issue(grant);
    const second = await grants.refresh(first.refreshToken, 'tavya-cli');
    expect(second.refreshToken).not.toBe(first.refreshToken);
    expect(await grants.authenticate(second.accessToken)).toBeDefined();
    await expect(grants.refresh(first.refreshToken, 'tavya-cli')).rejects.toThrow(/reuse/);
    // The whole family is gone: the live access and refresh tokens too.
    expect(await grants.authenticate(second.accessToken)).toBeUndefined();
    expect(await grants.authenticate(first.accessToken)).toBeUndefined();
    // Its client is told why (a relay says it when it stops), never just "invalid".
    await expect(grants.refresh(second.refreshToken, 'tavya-cli')).rejects.toThrow('This sign-in was revoked or signed out elsewhere');
    expect(await grants.list('u1')).toEqual([]);
  });

  it('refuses a refresh by another client without revoking anything', async () => {
    const grant = await cli();
    const { refreshToken, accessToken } = await grants.issue(grant);
    await expect(grants.refresh(refreshToken, 'someone-else')).rejects.toThrow(/invalid/i);
    await expect(grants.refresh(`tvr_${grant.id}.forged`, 'tavya-cli')).rejects.toThrow(/invalid/i);
    expect(await grants.authenticate(accessToken)).toBeDefined();
  });

  it('revoking a grant kills its tokens for every reader of the store (replicas)', async () => {
    const grant = await cli();
    const { accessToken } = await grants.issue(grant);
    const otherReplica = new AppGrants(store);
    expect(await otherReplica.authenticate(accessToken)).toBeDefined();
    expect(await grants.revoke(grant.id, 'someone-else')).toBe(false);
    expect(await grants.revoke(grant.id, 'u1')).toBe(true);
    expect(await otherReplica.authenticate(accessToken)).toBeUndefined();
  });

  it('slides cli/mcp grants on use and expires them after 90 idle days', async () => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ['Date'] });
    const grant = await cli();
    const { accessToken, refreshToken } = await grants.issue(grant);
    vi.setSystemTime(1_000_000 + 30 * 60_000);
    const used = await grants.authenticate(accessToken);
    expect(used?.lastUsedAt).toBe(Date.now());
    expect(used?.expiresAt).toBe(Date.now() + GRANT_IDLE_TTL_MS);
    // At most one write a minute.
    vi.setSystemTime(Date.now() + 10_000);
    expect((await grants.authenticate(accessToken))?.lastUsedAt).toBe(1_000_000 + 30 * 60_000);
    // Access tokens die after an hour; refresh keeps the grant alive.
    vi.setSystemTime(1_000_000 + ACCESS_TOKEN_TTL_MS + 1);
    expect(await grants.authenticate(accessToken)).toBeUndefined();
    const next = await grants.refresh(refreshToken, 'tavya-cli');
    vi.setSystemTime(Date.now() + GRANT_IDLE_TTL_MS + 1);
    await expect(grants.refresh(next.refreshToken, 'tavya-cli')).rejects.toThrow('This sign-in expired');
    expect(await grants.list('u1')).toEqual([]);
  });

  it('a connection held open on a grant (a browsing relay) is a use: it stays live past its access token and slides, until revoked or the account closes', async () => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ['Date'] });
    const grant = await cli();
    const { refreshToken } = await grants.issue(grant);
    // Three hours on: no access token of it is fresh, but the grant is, and the relay's use is noted.
    vi.setSystemTime(1_000_000 + 3 * ACCESS_TOKEN_TTL_MS);
    expect(await grants.inUse(grant.id, 'u1')).toBe(true);
    expect((await grants.get(grant.id))?.expiresAt).toBe(Date.now() + GRANT_IDLE_TTL_MS);
    expect(await grants.inUse(grant.id, 'someone-else')).toBe(false);
    await store.kvSet('account-closed:u1', '1');
    expect(await grants.inUse(grant.id, 'u1')).toBe(false);
    await expect(grants.refresh(refreshToken, 'tavya-cli')).rejects.toThrow('The tavya account was closed');
    await store.kvDelete('account-closed:u1');
    await grants.revoke(grant.id);
    expect(await grants.inUse(grant.id, 'u1')).toBe(false);
    // A store that cannot answer is not an answer: it throws, and the relay is kept.
    const failing = new AppGrants({ ...store, kvGet: async () => { throw new Error('connection terminated'); } } as any);
    await expect(failing.inUse(grant.id, 'u1')).rejects.toThrow('connection terminated');
  });

  it('gives personal tokens a fixed expiry that use does not extend', async () => {
    vi.useFakeTimers({ now: 5_000_000, toFake: ['Date'] });
    const expiresAt = Date.now() + 7 * 24 * 60 * 60_000;
    const grant = await grants.create({ userId: 'u1', kind: 'token', clientId: 'personal', name: 'CI', expiresAt });
    const token = await grants.personalToken(grant);
    expect(token).toMatch(/^tvp_/);
    vi.setSystemTime(Date.now() + 60 * 60_000);
    expect((await grants.authenticate(token))?.expiresAt).toBe(expiresAt);
    vi.setSystemTime(expiresAt);
    expect(await grants.authenticate(token)).toBeUndefined();
    await expect(grants.create({ userId: 'u1', kind: 'token', clientId: 'personal', name: 'x', expiresAt: Date.now() - 1 }))
      .rejects.toThrow(/expiry/);
  });

  it('a personal token made to never expire works until revoked, and lends its access tokens no more than an hour', async () => {
    vi.useFakeTimers({ now: 5_000_000, toFake: ['Date'] });
    const grant = await grants.create({ userId: 'u1', kind: 'token', clientId: 'personal', name: 'CI', expiresAt: null });
    expect(grant.expiresAt).toBeNull();
    const token = await grants.personalToken(grant);
    expect(JSON.parse((await store.kvEntries('app-token:'))[0]!.value)).toMatchObject({ type: 'pat', expiresAt: null }); // no Infinity in JSON
    expect((await grants.authenticate(token))?.id).toBe(grant.id);
    expect((await grants.list('u1')).map((listed) => listed.expiresAt)).toEqual([null]);
    // A hundred years on, it still works, and the sweeper keeps its row.
    vi.setSystemTime(Date.now() + 100 * 366 * 24 * 60 * 60_000);
    expect((await grants.authenticate(token))?.expiresAt).toBeNull();
    expect(await grants.sweep()).toBe(0);
    // An access token minted from it (a token exchange, a refresh) still lasts its normal hour.
    const { accessToken } = await grants.issue((await grants.get(grant.id))!);
    const minted = (await store.kvEntries('app-token:')).map(({ value }) => JSON.parse(value)).find((record) => record.type === 'access');
    expect(minted.expiresAt).toBe(Date.now() + ACCESS_TOKEN_TTL_MS);
    vi.setSystemTime(Date.now() + ACCESS_TOKEN_TTL_MS);
    expect(await grants.authenticate(accessToken)).toBeUndefined();
    expect(await grants.authenticate(token)).toBeDefined();
    // Revoking it (by its id, or by the token per RFC 7009) ends it.
    expect(await grants.revoke(grant.id, 'u1')).toBe(true);
    expect(await grants.authenticate(token)).toBeUndefined();
    const other = await grants.personalToken(await grants.create({ userId: 'u1', kind: 'token', clientId: 'personal', name: 'CD', expiresAt: null }));
    await grants.revokeToken(other);
    expect(await grants.authenticate(other)).toBeUndefined();
    // So does closing the account.
    const third = await grants.personalToken(await grants.create({ userId: 'u1', kind: 'token', clientId: 'personal', name: 'CE', expiresAt: null }));
    expect(await grants.revokeUser('u1')).toBe(1);
    expect(await grants.authenticate(third)).toBeUndefined();
  });

  it('never makes a token endless by accident: a personal token must say its expiry, and only it may have none', async () => {
    await expect(grants.create({ userId: 'u1', kind: 'token', clientId: 'personal', name: 'x' })).rejects.toThrow(/expiry/);
    await expect(grants.create({ userId: 'u1', kind: 'token', clientId: 'personal', name: 'x', expiresAt: Number.POSITIVE_INFINITY })).rejects.toThrow(/expiry/);
    // Other grants keep their idle expiry whatever is passed.
    expect((await grants.create({ userId: 'u1', kind: 'cli', clientId: 'tavya-cli', name: 'laptop', expiresAt: null })).expiresAt).toBeGreaterThan(Date.now());
  });

  it('revokes per RFC 7009: refresh and personal tokens take their grant, access tokens only themselves', async () => {
    const grant = await cli();
    const one = await grants.issue(grant);
    const two = await grants.refresh(one.refreshToken, 'tavya-cli');
    await grants.revokeToken(two.accessToken, 'tavya-cli');
    expect(await grants.authenticate(two.accessToken)).toBeUndefined();
    expect(await grants.authenticate(one.accessToken)).toBeDefined();
    await grants.revokeToken(two.refreshToken, 'another-client');
    expect(await grants.authenticate(one.accessToken)).toBeDefined();
    await grants.revokeToken(two.refreshToken, 'tavya-cli');
    expect(await grants.authenticate(one.accessToken)).toBeUndefined();
    const pat = await grants.create({ userId: 'u1', kind: 'token', clientId: 'personal', name: 'CI', expiresAt: Date.now() + 60_000 });
    const token = await grants.personalToken(pat);
    await grants.revokeToken(token);
    expect(await grants.list('u1')).toEqual([]);
  });

  it('dies with the account: a closed account authenticates nothing and closure removes its grants', async () => {
    const grant = await cli();
    const { accessToken } = await grants.issue(grant);
    await store.kvSet('account-closed:u1', '{}');
    expect(await grants.authenticate(accessToken)).toBeUndefined();
    expect(await grants.revokeUser('u1')).toBe(1);
    await store.kvDelete('account-closed:u1');
    expect(await grants.authenticate(accessToken)).toBeUndefined();
    expect(await store.kvEntries('app-token:')).toEqual([]); // the dead token's row went with it
  });

  it('sweeps token rows nobody presented again', async () => {
    const grant = await cli();
    await grants.issue(grant);
    await grants.revoke(grant.id);
    expect(await grants.sweep()).toBe(1);
    expect(await store.kvEntries('app-token:')).toEqual([]);
  });
});

describe('grant ceilings', () => {
  it('attenuates by level and explicit caps and confines to project and organization scope', () => {
    const user = ['task:read', 'task:create', 'project:read', 'project:settings:write'];
    expect(grantCapabilities(undefined, user, { projectId: 'p1' }, undefined)).toEqual(user);
    expect(grantCapabilities({ level: 'viewer' }, user, { projectId: 'p1' }, ['task:read', 'project:read']).sort())
      .toEqual(['project:read', 'task:read']);
    expect(grantCapabilities({ level: 'missing' }, user, {}, undefined)).toEqual([]);
    expect(grantCapabilities({ caps: ['task:*'] }, user, {}, undefined).sort()).toEqual(['task:create', 'task:read']);
    expect(grantCapabilities({ projectIds: ['p1'] }, user, { projectId: 'p2', organizationId: 'o' }, undefined)).toEqual([]);
    expect(grantCapabilities({ projectIds: ['p1'] }, user, { projectId: 'p1', organizationId: 'o' }, undefined)).toEqual(user);
    expect(grantCapabilities({ projectIds: ['p1'] }, user, { organizationId: 'o' }, undefined)).toEqual([]);
    expect(grantCapabilities({ organizationId: 'o1' }, user, { projectId: 'p', organizationId: 'o2' }, undefined)).toEqual([]);
    expect(grantCapabilities({ organizationId: 'o1' }, user, { organizationId: 'o1' }, undefined)).toEqual(user);
    // Neither carries site-wide authority to a route naming no scope.
    expect(grantCapabilities({ organizationId: 'o1' }, user, {}, undefined)).toEqual([]);
    expect(grantCapabilities({ projectIds: ['p1'] }, user, {}, undefined)).toEqual([]);
    expect(grantCapabilities({ level: 'viewer' }, user, {}, ['task:read'])).toEqual(['task:read']);
  });

  it('describes ceilings as OAuth scope words and back', () => {
    expect(ceilingScope(undefined)).toBe('all');
    const ceiling = { level: 'developer', projectIds: ['proj_b', 'proj_a'] };
    expect(ceilingScope(scopeCeiling(ceilingScope(ceiling)))).toBe('level:developer project:proj_a project:proj_b');
    expect(scopeCeiling('openid level:viewer bogus:x/y')).toEqual({ level: 'viewer' });
    expect(scopeCeiling('')).toBeUndefined();
  });
});

// The hosted store is PostgreSQL: the compare-and-set that rotation and use
// tracking rely on must hold there too (shared database, so a fresh user id).
const postgres = process.env.KARMAX_TEST_POSTGRES_URL;
(postgres ? describe : describe.skip)('app grants on PostgreSQL', () => {
  it('rotates, detects reuse and revokes', async () => {
    const pg = await Store.create(postgres!);
    try {
      const pgGrants = new AppGrants(pg);
      const userId = `u_pg_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      const grant = await pgGrants.create({ userId, kind: 'cli', clientId: 'tavya-cli', name: 'pg' });
      const first = await pgGrants.issue(grant);
      // Concurrent uses and a refresh: none may undo the rotation.
      const [, , second] = await Promise.all([pgGrants.authenticate(first.accessToken), pgGrants.authenticate(first.accessToken),
        pgGrants.refresh(first.refreshToken, 'tavya-cli')]);
      expect(await pgGrants.authenticate(second.accessToken)).toBeDefined();
      // A relay's re-check: live (and noted as a use) while the grant is.
      expect(await pgGrants.inUse(grant.id, userId)).toBe(true);
      await expect(pgGrants.refresh(first.refreshToken, 'tavya-cli')).rejects.toThrow(/reuse/);
      expect(await pgGrants.authenticate(second.accessToken)).toBeUndefined();
      expect(await pgGrants.inUse(grant.id, userId)).toBe(false);
      expect(await pgGrants.list(userId)).toEqual([]);
    } finally { await pg.close(); }
  });
});
