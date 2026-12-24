import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { storedRef } from '../src/world/restic-engine.js';
import { setupDataNeed } from '../src/world/data-disk.js';
import { RESOURCE, cleanup, fixture, sha } from './helpers/on-demand-fixture.js';
import { SetupLog, withSetupLog } from '../src/world/setup-log.js';

afterEach(cleanup);

// A task chooses its data (wiki features/resource-storage § A task chooses
// its data): pramana #256's ~20 small sub-tasks each restored all 204 GB of
// raw_data to edit one plan document. A task's `data` param gives it a
// resource whole ("all", as always), none of it, or the paths it names; the
// rest stays on demand (`tavya-data get`), also of a resource that is not on
// demand for anyone else. And `tavya-data get` takes any path: a part fetched
// only in part is read-only, and no save may lose the files it did not fetch.

const CORPUS = { 'gretil/a.txt': 'gretil a', 'gretil/b.txt': 'gretil b', 'ocr/page-1.txt': 'paid ocr 1', 'ocr/page-2.txt': 'paid ocr 2',
  'ocr/vol2/p1.txt': 'vol2 p1', 'ocr/vol2/p2.txt': 'vol2 p2', 'ocr/vol2/p3.txt': 'vol2 p3', 'mt/x.txt': 'mt x', 'README.md': 'readme' };

const writable = (file: string) => (fs.statSync(file).mode & 0o200) !== 0;

describe('a task chooses its data', () => {
  it('"none" of a resource that is not on demand: its listing, no bytes, a get when needed; unfetched parts publish byte-identical', async () => {
    const f = await fixture(CORPUS, { onDemand: false });
    expect(storedRef(f.first).snapshot).toBeTruthy();
    const before = await f.version(f.first);
    const { task, world } = await f.task('Edit one plan', {}, undefined, { data: { [f.data.id]: 'none' } });
    expect(f.inWorld(world)).toEqual({});
    expect((world.handle.meta!.resourceProjections as Record<string, unknown>)[f.data.id]).toMatchObject({ onDemand: true, held: 0 });
    // The version it started from is split in place: same version, same content.
    const split = (await f.store.getResourceRevision(f.first.id))!;
    expect(Object.keys(f.parts(split)).sort()).toEqual(['.', 'gretil', 'mt', 'ocr']);
    expect(await f.version(split)).toEqual(before);
    // Everyone else still gets it whole.
    const other = await f.task('Full');
    expect(f.inWorld(other.world)).toEqual(CORPUS);

    expect((await f.tool(world, 'get', `${RESOURCE}/mt`)).code).toBe(0);
    f.write(world, 'mt/y.txt', 'mt y');
    await f.publish(task.id, 'plan');
    const published = await f.current();
    for (const part of ['.', 'gretil', 'ocr']) expect(f.parts(published)[part]).toEqual(f.parts(split)[part]);
    expect(await f.version(published)).toEqual({ ...before, 'mt/y.txt': sha('mt y') });
  }, 180_000);

  it('paths: chosen folders come whole and writable, a chosen file read-only; the rest stays on demand', async () => {
    const f = await fixture(CORPUS, { onDemand: false });
    const { task, world } = await f.task('Translate', {}, undefined, { data: { [f.data.id]: ['mt', 'ocr/vol2/p1.txt'] } });
    expect(f.inWorld(world)).toEqual({ 'mt/x.txt': 'mt x', 'ocr/vol2/p1.txt': 'vol2 p1' });
    expect(writable(f.at(world, 'mt/x.txt'))).toBe(true);
    expect(writable(f.at(world, 'ocr/vol2/p1.txt'))).toBe(false);
    expect(writable(f.at(world, 'ocr/vol2'))).toBe(false);
    expect(writable(f.at(world, 'ocr'))).toBe(false);
    // The resource's own folder still takes new top-level folders.
    expect(writable(f.at(world))).toBe(true);
    const listed = await f.tool(world, 'ls');
    expect(listed.stdout).toMatch(/mt\/\s+\d+ B\s+1 file {2}here/);
    expect(listed.stdout).toMatch(/ocr\/\s+\d+ B\s+5 files {2}partly here, read-only: ocr\/vol2\/p1\.txt/);
    expect((world.handle.meta!.resourceProjections as Record<string, unknown>)[f.data.id]).toMatchObject({ chosen: 'mt, ocr/vol2/p1.txt' });

    f.write(world, 'mt/x.txt', 'mt x, revised');
    await f.publish(task.id, 'translate');
    expect(await f.version(await f.current())).toEqual(f.hashed({ ...CORPUS, 'mt/x.txt': 'mt x, revised' }));
  }, 180_000);

  it('"all" is today\'s whole restore, and an on-demand resource\'s "all" fetches every part at setup', async () => {
    const full = await fixture(CORPUS, { onDemand: false });
    const one = await full.task('All', {}, undefined, { data: { [full.data.id]: 'all' } });
    expect(full.inWorld(one.world)).toEqual(CORPUS);
    expect(fs.existsSync(path.join(one.world.handle.root, '.karmax-injection/bin/tavya-data'))).toBe(false);

    const lazy = await fixture(CORPUS);
    const two = await lazy.task('All of it', {}, undefined, { data: { [lazy.data.id]: 'all' } });
    expect(lazy.inWorld(two.world)).toEqual(CORPUS);
    expect((await lazy.tool(two.world, 'ls')).stdout).toMatch(/0 B on this disk|\d+ B on this disk/);
    expect((await lazy.tool(two.world, 'ls')).stdout).toMatch(/ocr\/\s+\d+ B\s+5 files {2}here/);
    lazy.remove(two.world, 'gretil/b.txt');
    await lazy.publish(two.task.id, 'all');
    const expected: Record<string, string> = { ...CORPUS }; delete expected['gretil/b.txt'];
    expect(await lazy.version(await lazy.current())).toEqual(lazy.hashed(expected));
  }, 180_000);

  // pramana #316 (2026-12-23): a task that chose "all" of its 212 GB on-demand
  // resource restored it inside "Checking out repositories" and on setup's
  // 30-minute clock, so each of 18 attempts ran out of time near the end of a
  // ~28-minute restore. It is restoring data, as for any resource: a phase of
  // its own, off the clock as long as restic says it moves.
  it('restores an on-demand resource\'s "all" as restoring project data, off setup\'s clock', async () => {
    const f = await fixture(CORPUS);
    const record = await f.store.createTask({ projectId: f.project.id, title: 'All of it', workflow: 'software-dev', workflowVersion: '1.0.0',
      params: { prompt: 'x', data: { [f.data.id]: 'all' } } });
    const steps: Array<Record<string, unknown>> = [];
    const log = new SetupLog({ record: async (payload) => { steps.push(payload); } });
    let offClock = 0; let moves = 0;
    const clock = { offClock: async <T>(work: (progress: () => void) => Promise<T>) => { offClock++; return work(() => { moves++; }); } };
    const world = await withSetupLog(log, async () => {
      await log.begin();
      await log.phase('checkout', 'Checking out repositories');
      return f.worldFor(record.id, {}, 1, { clock });
    });
    await log.settled();
    expect(f.inWorld(world)).toEqual(CORPUS);
    expect(offClock).toBe(1);
    // Each part's restore said it moved: its status lines and its end.
    expect(moves).toBeGreaterThanOrEqual(Object.keys(f.parts(f.first)).length);
    const started = steps.filter((step) => step.phase === 'started' && step.kind === 'status').map((step) => step.title);
    expect(started).toEqual(['Checking out repositories', 'Restoring project data']);
    expect(steps.find((step) => step.title === 'Checking out repositories' && step.phase === 'completed')).toBeDefined();

    // Nothing chosen, nothing restored: no phase, and nothing taken off the clock.
    offClock = 0;
    const none = await f.store.createTask({ projectId: f.project.id, title: 'None', workflow: 'software-dev', workflowVersion: '1.0.0',
      params: { prompt: 'x', data: { [f.data.id]: 'none' } } });
    await f.worldFor(none.id, {}, 1, { clock });
    expect(offClock).toBe(0);
  }, 180_000);

  it('gives a sub-task what it chooses, not what its parent holds, and its changes reach the parent', async () => {
    const f = await fixture(CORPUS, { onDemand: false });
    const parent = await f.task('Integrator');
    expect(f.inWorld(parent.world)).toEqual(CORPUS);
    f.write(parent.world, 'gretil/c.txt', 'parent');
    const child = await f.subTask('Edit one plan', parent, { data: { [f.data.id]: ['gretil'] } });
    // The parent's own edit is in the copy it was given.
    expect(f.inWorld(child.world)).toEqual({ 'gretil/a.txt': 'gretil a', 'gretil/b.txt': 'gretil b', 'gretil/c.txt': 'parent' });
    f.write(child.world, 'gretil/d.txt', 'child');
    await f.publish(child.task.id, 'child');
    const [taken] = await f.resources.takeDeliveries(parent.task.id);
    expect(taken).toMatchObject({ added: 1, modified: 0, deleted: 0 });
    await f.publish(parent.task.id, 'integrator');
    expect(await f.version(await f.current())).toEqual(f.hashed({ ...CORPUS, 'gretil/c.txt': 'parent', 'gretil/d.txt': 'child' }));
  }, 240_000);

  it('sizes the disk from what setup will restore', async () => {
    const f = await fixture(CORPUS, { onDemand: false });
    const whole = await setupDataNeed(f.store, f.project.id);
    expect(whole?.bytes).toBe(f.first.bytes);
    const none = await f.store.createTask({ projectId: f.project.id, title: 'none', workflow: 'software-dev', workflowVersion: '1.0.0',
      params: { prompt: 'x', data: { [f.data.id]: 'none' } } });
    expect(await setupDataNeed(f.store, f.project.id, {}, { taskId: none.id })).toBeUndefined();
    const some = await f.store.createTask({ projectId: f.project.id, title: 'some', workflow: 'software-dev', workflowVersion: '1.0.0',
      params: { prompt: 'x', data: { [f.data.id]: ['gretil', 'ocr/vol2/p1.txt'] } } });
    // Without the repository: a whole version stands in for its parts.
    expect((await setupDataNeed(f.store, f.project.id, {}, { taskId: some.id }))?.bytes).toBe(f.first.bytes);
    // World setup asks it: gretil (16 B) and one file of ocr (7 B).
    expect((await setupDataNeed(f.store, f.project.id, {}, { taskId: some.id, sizer: f.resources.dataSizer() }))?.bytes).toBe(16 + 7);
    // After a park, what the task held.
    await f.store.kvSet(`resource-fetched:${some.id}:${f.data.id}`, JSON.stringify(['mt']));
    expect((await setupDataNeed(f.store, f.project.id, {}, { taskId: some.id, sizer: f.resources.dataSizer() }))?.bytes).toBe(4);
  }, 120_000);
});

describe('tavya-data get <any path>', () => {
  it('fetches a sub-folder or a file, read-only, saying how to edit; a park, a restore and a publication keep every file it did not fetch', async () => {
    const f = await fixture(CORPUS);
    const { task, world } = await f.task('Reader');
    const got = await f.tool(world, 'get', `${RESOURCE}/ocr/vol2`, `${RESOURCE}/README.md`);
    expect(got.code).toBe(0);
    expect(got.stdout).toMatch(/resources\/raw_data\/ocr\/vol2 is here, read-only: resources\/raw_data\/ocr is partly fetched; run `tavya-data get resources\/raw_data\/ocr` to edit/);
    expect(got.stdout).toMatch(/README\.md is here, read-only: .*run `tavya-data get resources\/raw_data\/\.` to edit/);
    expect(f.inWorld(world)).toEqual({ 'ocr/vol2/p1.txt': 'vol2 p1', 'ocr/vol2/p2.txt': 'vol2 p2', 'ocr/vol2/p3.txt': 'vol2 p3', 'README.md': 'readme' });
    // A write is refused: the file, a new file beside it, a new file in the part.
    expect(() => fs.writeFileSync(f.at(world, 'ocr/vol2/p1.txt'), 'x')).toThrow(/EACCES/);
    expect(() => fs.writeFileSync(f.at(world, 'ocr/vol2/p9.txt'), 'x')).toThrow(/EACCES/);
    expect(() => fs.writeFileSync(f.at(world, 'ocr/new.txt'), 'x')).toThrow(/EACCES/);
    expect(() => fs.rmSync(f.at(world, 'ocr/vol2/p2.txt'))).toThrow(/EACCES/);
    expect((await f.tool(world, 'ls', `${RESOURCE}/ocr/vol2`)).stdout).toMatch(/ocr\/vol2 {2}\(here, read-only: resources\/raw_data\/ocr is partly fetched\)/);
    expect((await f.tool(world, 'get', `${RESOURCE}/ocr/vol2/p1.txt`)).stdout).toMatch(/ocr\/vol2\/p1\.txt is already here/);
    expect(await f.tool(world, 'get', `${RESOURCE}/ocr/nope.txt`)).toMatchObject({ code: 2, stderr: expect.stringMatching(/ocr\/nope\.txt is not in/) });

    // Parked: the parts it holds in part keep their snapshots.
    const [parked] = await f.resources.checkpoint(world.handle);
    expect(parked!.revisionId).toBe(f.first.id);
    await f.resources.release(world.handle);
    await world.destroy();
    // Restored from the park: the same paths, read-only again.
    const restored = await f.worldFor(task.id, { [f.data.id]: parked!.revisionId }, 2);
    expect(f.inWorld(restored)).toEqual({ 'ocr/vol2/p1.txt': 'vol2 p1', 'ocr/vol2/p2.txt': 'vol2 p2', 'ocr/vol2/p3.txt': 'vol2 p3', 'README.md': 'readme' });
    expect(writable(f.at(restored, 'ocr/vol2/p1.txt'))).toBe(false);
    expect(writable(f.at(restored, 'ocr'))).toBe(false);
    f.write(restored, 'notes/n.txt', 'a new part');
    expect(await f.resources.summarize(task.id, f.data.id)).toMatchObject({ added: 1, modified: 0, deleted: 0 });
    await f.publish(task.id, 'reader');
    const published = await f.current();
    expect(f.parts(published).ocr).toEqual(f.parts(f.first).ocr);
    expect(f.parts(published)['.']).toEqual(f.parts(f.first)['.']);
    expect(await f.version(published)).toEqual(f.hashed({ ...CORPUS, 'notes/n.txt': 'a new part' }));
  }, 240_000);

  it('makes a part writable and whole when it is fetched whole, with the permissions it was saved with', async () => {
    const f = await fixture(CORPUS);
    const { world } = await f.task('Editor');
    await f.tool(world, 'get', `${RESOURCE}/ocr/vol2/p1.txt`);
    const full = await f.task('Reference');
    await f.tool(full.world, 'get', `${RESOURCE}/ocr`);
    const got = await f.tool(world, 'get', `${RESOURCE}/ocr`);
    expect(got.code).toBe(0);
    expect(f.inWorld(world)).toEqual(Object.fromEntries(Object.entries(CORPUS).filter(([file]) => file.startsWith('ocr/'))));
    for (const file of ['ocr', 'ocr/vol2', 'ocr/vol2/p1.txt', 'ocr/page-1.txt'])
      expect(fs.statSync(f.at(world, file)).mode).toBe(fs.statSync(f.at(full.world, file)).mode);
    expect(JSON.parse(fs.readFileSync(path.join(world.handle.root, `.karmax-injection/data/${f.data.id}/fetched.json`), 'utf8'))).toEqual(['ocr']);
    f.write(world, 'ocr/vol2/p1.txt', 'edited');
    expect(await f.resources.summarize(world.handle.id, f.data.id)).toMatchObject({ added: 0, modified: 1, deleted: 0 });
  }, 180_000);

  it('drops what it holds of a part, refusing unsaved changes', async () => {
    const f = await fixture(CORPUS);
    const { world } = await f.task('Reader');
    await f.tool(world, 'get', `${RESOURCE}/ocr/vol2`);
    const dropped = await f.tool(world, 'drop', `${RESOURCE}/ocr`);
    expect(dropped).toMatchObject({ code: 0, stdout: expect.stringMatching(/dropped resources\/raw_data\/ocr \(what was here of it\); it is still in the project/) });
    expect(f.inWorld(world)).toEqual({});
    expect((await f.tool(world, 'ls')).stdout).not.toMatch(/partly here/);
  }, 120_000);

  it('safety net: a part fetched in part and written anyway is completed, nothing is lost, and its deletions hold', async () => {
    const f = await fixture(CORPUS);
    const { task, world } = await f.task('Forceful');
    await f.tool(world, 'get', `${RESOURCE}/ocr/vol2`);
    // The agent makes it writable and writes anyway.
    fs.chmodSync(f.at(world, 'ocr'), 0o755);
    fs.chmodSync(f.at(world, 'ocr/vol2'), 0o755);
    fs.chmodSync(f.at(world, 'ocr/vol2/p1.txt'), 0o644);
    f.write(world, 'ocr/vol2/p1.txt', 'vol2 p1, forced');
    f.remove(world, 'ocr/vol2/p2.txt');
    f.write(world, 'ocr/new.txt', 'new beside the unfetched pages');
    await f.resources.checkpoint(world.handle);
    // Completed: every file it did not fetch is back, its own kept; it is held whole now.
    expect(f.inWorld(world)).toMatchObject({ 'ocr/page-1.txt': 'paid ocr 1', 'ocr/page-2.txt': 'paid ocr 2', 'ocr/vol2/p1.txt': 'vol2 p1, forced',
      'ocr/vol2/p3.txt': 'vol2 p3', 'ocr/new.txt': 'new beside the unfetched pages' });
    expect(fs.existsSync(f.at(world, 'ocr/vol2/p2.txt'))).toBe(false);
    expect(writable(f.at(world, 'ocr/vol2/p3.txt'))).toBe(true);
    expect((await f.tool(world, 'ls')).stdout).toMatch(/ocr\/\s+\d+ B\s+\d+ files {2}here/);
    const warnings = await f.store.eventsOfType(task.id, 'world.warning');
    expect(JSON.stringify(warnings)).toMatch(/ocr was fetched only in part \(read-only\) but changed anyway/);
    await f.publish(task.id, 'forceful');
    const expected: Record<string, string> = { ...CORPUS, 'ocr/vol2/p1.txt': 'vol2 p1, forced', 'ocr/new.txt': 'new beside the unfetched pages' };
    delete expected['ocr/vol2/p2.txt'];
    expect(await f.version(await f.current())).toEqual(f.hashed(expected));
  }, 240_000);

  it('a newer publication of a part held in part refreshes what is held of it; the rest stays untouched', async () => {
    const f = await fixture(CORPUS);
    const reader = await f.task('Reader');
    const writer = await f.task('Writer');
    await f.tool(reader.world, 'get', `${RESOURCE}/ocr/vol2/p1.txt`, `${RESOURCE}/mt`);
    f.write(reader.world, 'mt/x.txt', 'reader');
    await f.tool(writer.world, 'get', `${RESOURCE}/ocr`);
    f.write(writer.world, 'ocr/vol2/p1.txt', 'writer p1');
    f.write(writer.world, 'ocr/page-1.txt', 'writer page 1');
    await f.publish(writer.task.id, 'writer');
    await f.publish(reader.task.id, 'reader');
    expect(await f.version(await f.current())).toEqual(f.hashed({ ...CORPUS, 'ocr/vol2/p1.txt': 'writer p1', 'ocr/page-1.txt': 'writer page 1', 'mt/x.txt': 'reader' }));
    // The reader holds the newer p1, still read-only, and nothing else of ocr.
    expect(f.inWorld(reader.world)).toEqual({ 'ocr/vol2/p1.txt': 'writer p1', 'mt/x.txt': 'reader' });
    expect(writable(f.at(reader.world, 'ocr/vol2/p1.txt'))).toBe(false);
    // Saved again, it changes nothing of ocr.
    expect(await f.resources.summarize(reader.task.id, f.data.id)).toMatchObject({ added: 0, modified: 0, deleted: 0 });
  }, 240_000);
});
