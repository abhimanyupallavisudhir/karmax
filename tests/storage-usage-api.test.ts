import { afterEach, expect, it } from 'vitest';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';
import { routeCapability } from '../src/gateway/server.js';
import { storageState } from '../src/platform/storage-usage.js';

// GET /api/organizations/:id/storage-usage (wiki features/project-files §
// Storage meter), against a real gateway: the organization's total for whoever
// may see Plan & billing (organization:read), each project's data only for
// callers who may read it, and refusals that never tell an unreadable project
// from a missing one.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it('is decided in its handler, per caller', () => {
  expect(routeCapability('GET', '/api/organizations/o1/storage-usage')).toBe('none');
  expect(routeCapability('POST', '/api/organizations/o1/storage-usage')).not.toBe('none');
});

it('says ok, near (from 80 %) or full (at the limit), as Plan & billing and the upload refusal do', () => {
  expect(storageState(79, 100)).toBe('ok');
  expect(storageState(80, 100)).toBe('near');
  expect(storageState(100, 100)).toBe('full');
  expect(storageState(250, 100)).toBe('full');
  expect(storageState(10 ** 12, null)).toBe('ok');
});

it('gives the total to organization readers and each project only to those who may read it', async () => {
  const f = await projectFilesFixture(cleanups);
  const organizationId = f.project.organizationId!;
  const other = await f.store.createProject('Archive', {}, organizationId);
  // The fixture's data resource was saved through its restic repository: its files are recorded and totalled.
  const stored = await f.store.resourceStoredBytes(f.data.id);
  expect(stored).toBeGreaterThan(300_000);
  const archived = await f.store.createResourceAttachment({ organizationId, projectId: other.id, name: 'old', driver: 'volume@1',
    target: { kind: 'path', path: 'old' }, access: 'write', isolation: 'fork', source: {}, credentialHandles: [], publish: 'review' });
  await f.store.recordRepositoryFile({ repository: `res-${archived.id}`, attachmentId: archived.id, organizationId, kind: 'data', name: 'p', bytes: 5_000 });

  const get = async (token: string, query = '', org = organizationId) => {
    const response = await fetch(`${f.server.url}/api/organizations/${org}/storage-usage${query}`, { headers: { authorization: `Bearer ${token}` } });
    return { status: response.status, body: await response.json() as any };
  };

  // A member of the organization: the meter and every project.
  const member = (await f.tokens.mintPrincipal('user:alice', capsOf('viewer') as any, undefined, undefined, organizationId)).token;
  const all = await get(member);
  expect(all.status).toBe(200);
  expect(all.body.organization).toMatchObject({ quotaBytes: null, state: 'ok', dataBytes: stored + 5_000 });
  expect(all.body.organization.usedBytes).toBeGreaterThanOrEqual(stored + 5_000);
  expect(all.body.organization.otherBytes).toBe(all.body.organization.usedBytes - all.body.organization.dataBytes);
  expect(Object.fromEntries(all.body.projects.map((p: any) => [p.projectId, p.bytes]))).toEqual({ [f.project.id]: stored, [other.id]: 5_000 });
  // Narrowed to one project.
  expect((await get(member, `?project=${other.id}`)).body.projects).toEqual([{ projectId: other.id, bytes: 5_000 }]);

  // Someone who may read only one project: its size, no organization total.
  const guest = (await f.tokens.mintPrincipal('user:guest', ['project:read'] as any, f.project.id)).token;
  const narrow = await get(guest);
  expect(narrow.status).toBe(200);
  expect(narrow.body.organization).toBeUndefined();
  expect(narrow.body.projects).toEqual([{ projectId: f.project.id, bytes: stored }]);
  // A project they cannot read is refused exactly as one that does not exist.
  const hidden = await get(guest, `?project=${other.id}`);
  const missing = await get(guest, '?project=prj_nope');
  expect(hidden).toEqual({ status: 404, body: { error: 'project not found' } });
  expect(missing).toEqual(hidden);
  // Another organization: nothing to read there.
  const elsewhere = await f.store.createOrganization({ name: 'Elsewhere', ownerUserId: 'someone' });
  expect(await get(guest, '', elsewhere.id)).toEqual({ status: 404, body: { error: 'organization not found' } });

  // An outsider cannot tell an organization that exists from one that does not, in either form.
  const outsider = (await f.tokens.mintPrincipal('user:outsider', ['project:read', 'organization:read'] as any, undefined, undefined, elsewhere.id)).token;
  for (const query of ['', `?project=${f.project.id}`, '?project=prj_nope']) {
    const existing = await get(outsider, query, organizationId);
    const unknown = await get(outsider, query, 'org_does_not_exist');
    expect(existing.status).toBe(404);
    expect(unknown).toEqual(existing);
  }
  expect((await get(outsider, '', organizationId)).body).toEqual({ error: 'organization not found' });
  expect((await get(outsider, `?project=${f.project.id}`, organizationId)).body).toEqual({ error: 'project not found' });
});

it('counts data of a deleted resource whose files remain as data, under no project', async () => {
  const f = await projectFilesFixture(cleanups);
  const organizationId = f.project.organizationId!;
  const stored = await f.store.resourceStoredBytes(f.data.id);
  const gone = await f.store.createResourceAttachment({ organizationId, projectId: f.project.id, name: 'gone', driver: 'volume@1',
    target: { kind: 'path', path: 'gone' }, access: 'write', isolation: 'fork', source: {}, credentialHandles: [], publish: 'review' });
  await f.store.recordRepositoryFile({ repository: `res-${gone.id}`, attachmentId: gone.id, organizationId, kind: 'data', name: 'p', bytes: 7_000 });
  await f.store.deleteResourceAttachment(gone.id); // its repository's files are removed later, by upkeep
  const member = (await f.tokens.mintPrincipal('user:alice', capsOf('viewer') as any, undefined, undefined, organizationId)).token;
  const response = await fetch(`${f.server.url}/api/organizations/${organizationId}/storage-usage`, { headers: { authorization: `Bearer ${member}` } });
  const body = await response.json() as any;
  expect(body.organization.dataBytes).toBe(stored + 7_000);
  expect(body.organization.otherBytes).toBe(body.organization.usedBytes - stored - 7_000);
  expect(body.projects).toEqual([{ projectId: f.project.id, bytes: stored }]);
});
