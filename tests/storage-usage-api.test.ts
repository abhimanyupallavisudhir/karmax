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
});
