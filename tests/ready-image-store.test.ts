import { afterAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { Store } from '../src/store/db.js';
import {
  clearReadyImageDue, deletedReadyImage, failReadyImage, finishReadyImage, getReadyImage, heartbeatReadyImage, listReadyImages,
  markReadyImageDue, newestReadyImage, pruneReadyImages, readyImagePlan, readyImagesIn, recordReadyImagePlan, startReadyImage,
} from '../src/store/ready-images.js';

// The ready-image record (wiki features/ready-images) on SQLite and, when
// KARMAX_TEST_POSTGRES_URL points at a disposable PostgreSQL 16 database, on
// PostgreSQL as production runs it: one build at a time per project and
// provider, the newest ready image, due rebuilds, and rows gone with their
// project and organization.

const postgresUrl = process.env.KARMAX_TEST_POSTGRES_URL;
const admin = postgresUrl ? new Pool({ connectionString: postgresUrl }) : undefined;
const BACKENDS = ['sqlite', ...(postgresUrl ? ['postgres'] : [])];
afterAll(async () => { await admin?.end(); });

for (const backend of BACKENDS) describe(`ready image record on ${backend}`, () => {
  async function seed() {
    if (backend === 'postgres') await admin!.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    const store = await Store.create(backend === 'postgres' ? postgresUrl! : ':memory:');
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'user_1' } as any);
    const project = await store.createProject('Web', {}, organization.id);
    const db = store.db as any;
    return { store, organization, project, db };
  }
  const shape = { cpu: 2, memoryMb: 4096, diskGb: 20 };

  it('keeps one build at a time per project and provider, and finds the newest ready image', async () => {
    const { store, organization, project, db } = await seed();
    try {
      const base = { projectId: project.id, organizationId: organization.id, provider: 'e2b', reason: 'first image', shape, inputs: 'abc' };
      const first = (await startReadyImage(db, { ...base, now: 1_000 }))!;
      expect(first).toMatchObject({ state: 'building', shape, inputs: 'abc', reason: 'first image' });
      expect(await startReadyImage(db, { ...base, now: 1_001 })).toBeUndefined();
      // Another provider builds alongside.
      expect(await startReadyImage(db, { ...base, provider: 'daytona', now: 1_002 })).toBeDefined();
      await heartbeatReadyImage(db, first.id, { builderId: 'sbx-1' }, 1_500);
      expect((await getReadyImage(db, first.id))).toMatchObject({ heartbeatAt: 1_500, detail: { builderId: 'sbx-1' } });
      expect(await finishReadyImage(db, first.id, 'snap-1', { repos: [], resources: { r: { revisionId: 'v', target: 'data', bytes: 5 } } }, 2_000)).toBe(true);
      // Finished once: a second finish (a build given up meanwhile) does nothing.
      expect(await finishReadyImage(db, first.id, 'snap-x', { repos: [], resources: {} }, 2_001)).toBe(false);
      const second = (await startReadyImage(db, { ...base, reason: 'nightly', now: 3_000 }))!;
      expect(second).toBeDefined();
      await finishReadyImage(db, second.id, 'snap-2', { repos: [], resources: {} }, 4_000);
      expect((await newestReadyImage(db, project.id, 'e2b'))).toMatchObject({ id: second.id, ref: 'snap-2', readyAt: 4_000 });
      expect((await readyImagesIn(db, 'ready')).map((image) => image.id).sort()).toEqual([first.id, second.id].sort());
      await deletedReadyImage(db, first.id, 5_000);
      const third = (await startReadyImage(db, { ...base, now: 6_000 }))!;
      await failReadyImage(db, third.id, 'boom', 6_500);
      expect(await getReadyImage(db, third.id)).toMatchObject({ state: 'failed', error: 'boom', endedAt: 6_500 });
      await pruneReadyImages(db, project.id, 'e2b', 1);
      expect((await listReadyImages(db, project.id, 'e2b')).map((image) => image.state)).toEqual(['failed', 'ready']);
    } finally { await store.close(); }
  });

  it('records the plan, keeps the first due reason until cleared', async () => {
    const { store, organization, project, db } = await seed();
    try {
      await recordReadyImagePlan(db, { projectId: project.id, provider: 'e2b', organizationId: organization.id,
        plan: { sources: ['git@github.com:a/b.git'], bases: { 'git@github.com:a/b.git': 'main' } }, now: 10 });
      await recordReadyImagePlan(db, { projectId: project.id, provider: 'e2b', organizationId: organization.id,
        plan: { sources: ['git@github.com:a/b.git'], bases: { 'git@github.com:a/b.git': 'dev' } }, now: 20 });
      expect(await markReadyImageDue(db, project.id, 'e2b', 'dependencies changed on dev in b', 30)).toBe(true);
      expect(await markReadyImageDue(db, project.id, 'e2b', 'nightly', 31)).toBe(false);
      expect(await readyImagePlan(db, project.id, 'e2b')).toMatchObject({ recordedAt: 20, dueReason: 'dependencies changed on dev in b',
        dueAt: 30, plan: { bases: { 'git@github.com:a/b.git': 'dev' } } });
      await clearReadyImageDue(db, project.id, 'e2b');
      expect((await readyImagePlan(db, project.id, 'e2b'))?.dueReason).toBeUndefined();
    } finally { await store.close(); }
  });

  it('deletes the rows with their project, and with their organization', async () => {
    const { store, organization, project, db } = await seed();
    try {
      const other = await store.createProject('Other', {}, organization.id);
      for (const entry of [project, other]) {
        await startReadyImage(db, { projectId: entry.id, organizationId: organization.id, provider: 'e2b', reason: 'first image', shape, inputs: 'x' });
        await recordReadyImagePlan(db, { projectId: entry.id, provider: 'e2b', organizationId: organization.id, plan: { sources: [], bases: {} } });
      }
      await store.deleteProject(project.id);
      expect(await listReadyImages(db, project.id)).toEqual([]);
      expect(await readyImagePlan(db, project.id, 'e2b')).toBeUndefined();
      expect(await listReadyImages(db, other.id)).toHaveLength(1);
      await store.deleteOrganization(organization.id);
      expect(await listReadyImages(db, other.id)).toEqual([]);
      expect(await readyImagePlan(db, other.id, 'e2b')).toBeUndefined();
    } finally { await store.close(); }
  });
});
