import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ResourceConflictError } from '../src/world/resources.js';
import { storedRef } from '../src/world/restic-engine.js';
import { RESOURCE, cleanup, fixture, sha } from './helpers/on-demand-fixture.js';
import { readsBothWays } from './helpers/restic-reads.js';

afterEach(cleanup);

// pramana#3 (2026-10): `raw_data` is 10.5 GB of per-source folders, and every
// world restored all of it. Ten sub-tasks filled their disks. An on-demand
// resource gives a world its listing; the agent fetches the folders it needs
// with `tavya-data`. Hardest invariant: a folder a world never fetched, or
// dropped again, is never published as deleted (pramana nearly published its
// paid OCR output as deleted).

const CORPUS = { 'gretil/a.txt': 'gretil a', 'gretil/b.txt': 'gretil b', 'ocr/page-1.txt': 'paid ocr 1', 'ocr/page-2.txt': 'paid ocr 2',
  'mt/x.txt': 'mt x', 'README.md': 'readme' };

describe('on-demand resources', () => {
  it('saves a version as one snapshot per top-level folder, and gives a world its listing but none of its bytes', async () => {
    const f = await fixture(CORPUS);
    expect(Object.keys(f.parts(f.first)).sort()).toEqual(['.', 'gretil', 'mt', 'ocr']);
    expect(f.parts(f.first).ocr).toMatchObject({ files: 2, bytes: 20 });
    expect(f.first).toMatchObject({ files: 6, bytes: 46 });

    const { task, world } = await f.task('Reader');
    expect(f.inWorld(world)).toEqual({});
    expect((world.handle.meta!.resourceProjections as Record<string, unknown>)[f.data.id]).toMatchObject({ onDemand: true });
    const listed = await f.tool(world, 'ls');
    expect(listed.code).toBe(0);
    expect(listed.stdout).toMatch(/resources\/raw_data {2}46 B in 4 parts, 0 B on this disk/);
    expect(listed.stdout).toMatch(/ocr\/\s+20 B\s+2 files\n/);
    expect((await f.tool(world, 'ls', `${RESOURCE}/ocr`)).stdout).toMatch(/page-1\.txt\s+10 B/);

    const got = await f.tool(world, 'get', `${RESOURCE}/ocr`);
    expect(got.stderr).toBe('');
    expect(f.inWorld(world)).toEqual({ 'ocr/page-1.txt': 'paid ocr 1', 'ocr/page-2.txt': 'paid ocr 2' });
    expect((await f.tool(world, 'ls')).stdout).toMatch(/ocr\/\s+20 B\s+2 files {2}here/);
    expect(await f.tool(world, 'get', `${RESOURCE}/ocr/page-1.txt`)).toMatchObject({ code: 0, stdout: expect.stringMatching(/ocr\/page-1\.txt is already here/) });
    await f.tool(world, 'get', `${RESOURCE}/.`);
    expect(f.inWorld(world)['README.md']).toBe('readme');
    // Nothing to publish: what it read is unchanged, and what it never fetched is not deleted.
    expect(await f.resources.summarize(task.id, f.data.id)).toMatchObject({ added: 0, modified: 0, deleted: 0 });
  }, 180_000);

  it('gives a task started with files only the parts holding them, and nothing more once it has parked', async () => {
    const f = await fixture(CORPUS);
    // Files' Start a task with it… (wiki features/project-files § Ask and tasks on files): a file deep in ocr/, one beside the folders,
    // and a folder of another project, which this resource does not hold.
    const record = await f.store.createTask({ projectId: f.project.id, title: 'With files', workflow: 'software-dev', workflowVersion: '1.0.0',
      params: { prompt: 'About these', projectFiles: [{ projectId: f.project.id, path: `${RESOURCE}/ocr/page-2.txt` },
        { projectId: f.project.id, path: `${RESOURCE}/README.md` }, { projectId: 'project_other', path: `${RESOURCE}/mt` }] } });
    const world = await f.worldFor(record.id);
    expect(f.inWorld(world)).toEqual({ 'ocr/page-1.txt': 'paid ocr 1', 'ocr/page-2.txt': 'paid ocr 2', 'README.md': 'readme' });
    expect((await f.tool(world, 'ls')).stdout).toMatch(/ocr\/\s+20 B\s+2 files {2}here/);
    expect(await f.resources.summarize(record.id, f.data.id)).toMatchObject({ added: 0, modified: 0, deleted: 0 });
    // What it holds after a park is what it chose: dropped, ocr/ is not fetched again.
    expect((await f.tool(world, 'drop', `${RESOURCE}/ocr`)).code).toBe(0);
    const [parked] = await f.resources.checkpoint(world.handle);
    await f.resources.release(world.handle);
    await world.destroy();
    const again = await f.worldFor(record.id, { [f.data.id]: parked!.revisionId }, 2);
    expect(Object.keys(f.inWorld(again))).toEqual(['README.md']);
  }, 180_000);

  it('never publishes a part the world did not fetch, or dropped, as deleted; deleting fetched files does delete them', async () => {
    const f = await fixture(CORPUS);
    const before = await f.version(f.first);
    const { task, world } = await f.task('Translator');
    await f.tool(world, 'get', `${RESOURCE}/mt`, `${RESOURCE}/gretil`);
    f.write(world, 'mt/y.txt', 'mt y');
    f.write(world, 'mt/x.txt', 'mt x, revised');
    f.remove(world, 'gretil/b.txt'); // an explicit deletion of a fetched file
    f.write(world, 'translations/t.txt', 'new folder');
    expect(await f.resources.summarize(task.id, f.data.id)).toMatchObject({ added: 2, modified: 1, deleted: 1 });

    await f.publish(task.id, 'translator');
    const published = await f.current();
    expect(published.parentRevisionId).toBe(f.first.id);
    const after = await f.version(published);
    // The parts it never fetched are the same snapshots, byte for byte.
    expect(f.parts(published).ocr).toEqual(f.parts(f.first).ocr);
    expect(f.parts(published)['.']).toEqual(f.parts(f.first)['.']);
    const expected: Record<string, string> = { ...before, 'mt/x.txt': sha('mt x, revised'), 'mt/y.txt': sha('mt y'), 'translations/t.txt': sha('new folder') };
    delete expected['gretil/b.txt'];
    expect(after).toEqual(expected);
    expect(after['ocr/page-1.txt']).toBe(sha('paid ocr 1'));
    // The parts this world saved read the same in-process as through restic (wiki features/resource-storage § Native reader).
    const repository = f.resources.restic.of((await f.store.getResourceAttachment(f.data.id))!, published);
    for (const name of ['mt', 'gretil', 'translations', '.']) {
      const { native, binary } = await readsBothWays(f.resources.restic, repository, f.parts(published)[name]!.snapshot);
      expect(native, name).toEqual(binary);
    }
  }, 180_000);

  it('keeps a dropped part, and refuses to drop unsaved changes unless discarded', async () => {
    const f = await fixture(CORPUS);
    const { task, world } = await f.task('Worker');
    await f.tool(world, 'get', `${RESOURCE}/ocr`, `${RESOURCE}/gretil`);
    f.write(world, 'ocr/page-3.txt', 'ocr 3');
    const refused = await f.tool(world, 'drop', `${RESOURCE}/ocr`);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toMatch(/changes that are not saved yet \(ocr\/page-3\.txt \(new\)\)/);
    expect((await f.tool(world, 'drop', `${RESOURCE}/gretil`)).stdout).toMatch(/dropped resources\/raw_data\/gretil: 16 B freed; it is still in the project/);
    expect(fs.existsSync(f.at(world, 'gretil'))).toBe(false);
    // A park saves the change; then the part can go.
    await f.resources.checkpoint(world.handle);
    expect((await f.tool(world, 'drop', `${RESOURCE}/ocr`)).code).toBe(0);
    expect(f.inWorld(world)).toEqual({});
    await f.publish(task.id, 'worker');
    expect(await f.version(await f.current())).toEqual(f.hashed({ ...CORPUS, 'ocr/page-3.txt': 'ocr 3' }));
  }, 180_000);

  it('fetches and drops parts of a read-only resource, whose folder the world may not write', async () => {
    // Canary of task #610: `get` failed with EACCES moving a fetched part into the read-only folder.
    const f = await fixture(CORPUS, { access: 'read' });
    const { world } = await f.task('Reader');
    const fetched = await f.tool(world, 'get', `${RESOURCE}/ocr`);
    expect(fetched.stderr).toBe('');
    expect(fetched.code).toBe(0);
    expect(f.inWorld(world)).toEqual({ 'ocr/page-1.txt': 'paid ocr 1', 'ocr/page-2.txt': 'paid ocr 2' });
    // Still read-only: the folder, the part and its files.
    for (const file of ['', 'ocr', 'ocr/page-1.txt']) expect(fs.statSync(f.at(world, file)).mode & 0o222).toBe(0);
    expect((await f.tool(world, 'drop', `${RESOURCE}/ocr`)).code).toBe(0);
    expect(f.inWorld(world)).toEqual({});
    expect(fs.statSync(f.at(world)).mode & 0o222).toBe(0);
  }, 180_000);

  it('keeps what a park saved and what the world held through a restore from it', async () => {
    const f = await fixture(CORPUS);
    const { task, world } = await f.task('Worker');
    await f.tool(world, 'get', `${RESOURCE}/ocr`);
    f.write(world, 'ocr/page-1.txt', 'corrected');
    const [parked] = await f.resources.checkpoint(world.handle);
    const capture = (await f.store.getResourceRevision(parked!.revisionId))!;
    expect(capture.metadata?.checkpoint).toBe(true);
    expect(f.parts(capture).gretil).toEqual(f.parts(f.first).gretil);
    expect(f.parts(capture).ocr!.snapshot).not.toBe(f.parts(f.first).ocr!.snapshot);
    // Parked again with nothing changed: the same capture.
    expect((await f.resources.checkpoint(world.handle))[0]!.revisionId).toBe(capture.id);
    await f.resources.release(world.handle);
    await world.destroy();

    const restored = await f.worldFor(task.id, { [f.data.id]: capture.id }, 2);
    expect(f.inWorld(restored)).toEqual({ 'ocr/page-1.txt': 'corrected', 'ocr/page-2.txt': 'paid ocr 2' });
    expect((await f.tool(restored, 'ls')).stdout).toMatch(/ocr\/\s+\d+ B\s+2 files {2}here/);
    expect(await f.resources.summarize(task.id, f.data.id)).toMatchObject({ added: 0, modified: 1, deleted: 0 });
    await f.publish(task.id, 'worker');
    expect(await f.version(await f.current())).toEqual(f.hashed({ ...CORPUS, 'ocr/page-1.txt': 'corrected' }));
  }, 180_000);

  // task #1677: every park and look at Review saved its changed parts again,
  // a snapshot each time that changed nothing, discarded, forgotten and pruned
  // (Pramāṇa's 163 GB repository, ~14 prunes a day).
  it('makes no snapshot when parked again with nothing changed, the loose top-level files included', async () => {
    const f = await fixture(CORPUS);
    const { world } = await f.task('Parker');
    await f.tool(world, 'get', `${RESOURCE}/ocr`);
    f.write(world, 'ocr/page-1.txt', 'corrected');
    f.write(world, 'README.md', 'readme, revised');
    const [parked] = await f.resources.checkpoint(world.handle);
    const repository = `${f.data.id}@default`;
    const snapshots = async () => (await f.store.listRepositoryFiles(repository, 'snapshots')).map((file) => file.name).sort();
    const before = await snapshots();
    const saves = vi.spyOn(f.resources.restic, 'backup');
    try {
      expect((await f.resources.checkpoint(world.handle))[0]!.revisionId).toBe(parked!.revisionId);
      // The loose files were laid onto their part, not fetched with it, so the copy is as it was saved: its stamp says so, and nothing is read.
      expect(saves).not.toHaveBeenCalled();
    } finally { saves.mockRestore(); }
    expect(await snapshots()).toEqual(before);
    // Edited again: saved again.
    f.write(world, 'README.md', 'readme, revised twice');
    const [again] = await f.resources.checkpoint(world.handle);
    expect(again!.revisionId).not.toBe(parked!.revisionId);
    expect(await f.version((await f.store.getResourceRevision(again!.revisionId))!)).toEqual(f.hashed({ ...CORPUS,
      'ocr/page-1.txt': 'corrected', 'README.md': 'readme, revised twice' }));
  }, 180_000);

  it('adds files written into a part the world never fetched to that part, deleting nothing', async () => {
    const f = await fixture(CORPUS);
    const { task, world } = await f.task('Careless');
    // A script writes into raw_data/ocr without fetching it first.
    f.write(world, 'ocr/page-9.txt', 'ocr 9');
    f.write(world, 'ocr/page-2.txt', 'overwritten without fetching');
    f.write(world, 'NOTES.md', 'a top-level file');
    expect(await f.resources.summarize(task.id, f.data.id)).toMatchObject({ added: 2, modified: 1, deleted: 0 });
    // They are laid onto their parts, which the world still does not hold (tavya-error 17ae45333697ebd9).
    expect(f.inWorld(world)).toEqual({ 'ocr/page-9.txt': 'ocr 9', 'ocr/page-2.txt': 'overwritten without fetching', 'NOTES.md': 'a top-level file' });
    await f.publish(task.id, 'careless');
    expect(await f.version(await f.current())).toEqual(f.hashed({ ...CORPUS, 'ocr/page-9.txt': 'ocr 9',
      'ocr/page-2.txt': 'overwritten without fetching', 'NOTES.md': 'a top-level file' }));
  }, 180_000);

  it('combines publications part by part: an unfetched part takes the newer snapshot, a shared one merges file by file', async () => {
    const f = await fixture(CORPUS);
    const ocr = await f.task('OCR');
    const mt = await f.task('MT');
    await f.tool(ocr.world, 'get', `${RESOURCE}/ocr`, `${RESOURCE}/mt`);
    f.write(ocr.world, 'ocr/page-3.txt', 'ocr 3');
    f.write(ocr.world, 'mt/from-ocr.txt', 'ocr side');
    await f.tool(mt.world, 'get', `${RESOURCE}/mt`);
    f.write(mt.world, 'mt/z.txt', 'mt z');
    await f.publish(ocr.task.id, 'ocr');
    const afterOcr = await f.current();
    // The MT world saves its copy, then drops mt: it is merged onto the newer mt on the host, not fetched again.
    await f.resources.checkpoint(mt.world.handle);
    expect((await f.tool(mt.world, 'drop', `${RESOURCE}/mt`)).code).toBe(0);
    await f.publish(mt.task.id, 'mt');
    const combined = await f.current();
    expect(combined.parentRevisionId).toBe(afterOcr.id);
    expect(f.parts(combined).ocr).toEqual(f.parts(afterOcr).ocr);
    expect(await f.version(combined)).toEqual(f.hashed({ ...CORPUS, 'ocr/page-3.txt': 'ocr 3', 'mt/from-ocr.txt': 'ocr side', 'mt/z.txt': 'mt z' }));
    // The later world never fetched ocr and dropped mt, so it holds neither.
    expect(fs.existsSync(f.at(mt.world, 'ocr'))).toBe(false);
    expect(fs.existsSync(f.at(mt.world, 'mt'))).toBe(false);
  }, 240_000);

  it('refuses a file both changed differently, and keeps this task\'s version when asked', async () => {
    const f = await fixture(CORPUS);
    const one = await f.task('One');
    const two = await f.task('Two');
    await f.tool(one.world, 'get', `${RESOURCE}/ocr`);
    await f.tool(two.world, 'get', `${RESOURCE}/ocr`);
    f.write(one.world, 'ocr/page-1.txt', 'one');
    f.write(two.world, 'ocr/page-1.txt', 'two');
    f.write(two.world, 'ocr/page-4.txt', 'two adds');
    await f.publish(one.task.id, 'one');
    const head = await f.current();
    const refused = await f.publish(two.task.id, 'two').then(() => undefined, (error) => error);
    expect(refused).toBeInstanceOf(ResourceConflictError);
    expect((refused as ResourceConflictError).paths).toEqual(['ocr/page-1.txt']);
    expect((await f.current()).id).toBe(head.id);
    await f.publish(two.task.id, 'two-keep', true);
    expect(await f.version(await f.current())).toEqual(f.hashed({ ...CORPUS, 'ocr/page-1.txt': 'two', 'ocr/page-4.txt': 'two adds' }));
  }, 240_000);

  // pramana#56: a file both changed differently refused the whole publication.
  it('merges a file both edited line by line, in a part the world dropped too, and hands the rest to the agent', async () => {
    const f = await fixture({ ...CORPUS, 'ocr/log.txt': 'a\nb\nc\nd\n', 'mt/notes.txt': 'x\n' });
    const one = await f.task('One');
    const two = await f.task('Two');
    await f.tool(one.world, 'get', `${RESOURCE}/ocr`, `${RESOURCE}/mt`);
    await f.tool(two.world, 'get', `${RESOURCE}/ocr`, `${RESOURCE}/mt`);
    f.write(one.world, 'ocr/log.txt', 'A\nb\nc\nd\n');
    f.write(one.world, 'mt/notes.txt', 'one\n');
    f.write(two.world, 'ocr/log.txt', 'a\nb\nc\nD\n');
    f.write(two.world, 'mt/notes.txt', 'two\n');
    await f.publish(one.task.id, 'one');
    const head = await f.current();
    // Two saves its copy and drops ocr: the line merge needs it again and fetches it.
    await f.resources.checkpoint(two.world.handle);
    expect((await f.tool(two.world, 'drop', `${RESOURCE}/ocr`)).code).toBe(0);
    const refused = await f.publish(two.task.id, 'two').then(() => undefined, (error) => error) as ResourceConflictError;
    expect(refused).toBeInstanceOf(ResourceConflictError);
    expect(refused.paths).toEqual(['mt/notes.txt']);
    expect((await f.current()).id).toBe(head.id);
    const folder = path.join(two.world.handle.root, '.karmax-injection/resource-merge', f.data.id);
    expect(fs.readFileSync(path.join(folder, 'other/mt/notes.txt'), 'utf8')).toBe('one\n');

    f.write(two.world, 'mt/notes.txt', 'one\ntwo\n');
    fs.writeFileSync(path.join(folder, 'unresolved'), '');
    await f.publish(two.task.id, 'two-again');
    expect(await f.version(await f.current())).toEqual(f.hashed({ ...CORPUS, 'ocr/log.txt': 'A\nb\nc\nD\n', 'mt/notes.txt': 'one\ntwo\n' }));
    expect(fs.existsSync(folder)).toBe(false);
  }, 240_000);

  it('hands a sub-task\'s changes to its parent part by part; the parent publishes everything once', async () => {
    const f = await fixture(CORPUS);
    const parent = await f.task('Integrator');
    await f.tool(parent.world, 'get', `${RESOURCE}/gretil`);
    f.write(parent.world, 'gretil/c.txt', 'parent');
    const child = await f.subTask('W2 OCR', parent);
    // A sub-task starts with nothing on its disk, whatever its parent held.
    expect(f.inWorld(child.world)).toEqual({});
    await f.tool(child.world, 'get', `${RESOURCE}/ocr`);
    f.write(child.world, 'ocr/page-5.txt', 'ocr 5');
    f.remove(child.world, 'ocr/page-2.txt');
    expect(await f.resources.summarize(child.task.id, f.data.id)).toMatchObject({ added: 1, modified: 0, deleted: 1 });
    await f.publish(child.task.id, 'w2');
    expect((await f.current()).id).toBe(f.first.id);

    const [taken] = await f.resources.takeDeliveries(parent.task.id);
    // The parent never fetched ocr: it received the part's snapshot, no files, so
    // none are counted (comparing the part's files is what took pramana#231 an hour).
    expect(taken).toMatchObject({ added: 0, modified: 0, deleted: 0, unheldParts: 1 });
    expect(taken!.conflicts).toBeUndefined();
    expect(fs.existsSync(f.at(parent.world, 'ocr'))).toBe(false);
    expect((await f.tool(parent.world, 'ls')).stdout).toMatch(/ocr\/\s+\d+ B\s+2 files\n/);
    await f.tool(parent.world, 'get', `${RESOURCE}/ocr`);
    expect(f.inWorld(parent.world)).toMatchObject({ 'ocr/page-5.txt': 'ocr 5', 'ocr/page-1.txt': 'paid ocr 1' });
    await f.tool(parent.world, 'drop', `${RESOURCE}/ocr`);

    await f.publish(parent.task.id, 'integrator');
    const expected: Record<string, string> = { ...CORPUS, 'gretil/c.txt': 'parent', 'ocr/page-5.txt': 'ocr 5' };
    delete expected['ocr/page-2.txt'];
    expect(await f.version(await f.current())).toEqual(f.hashed(expected));
  }, 240_000);

  it('splits a resource saved whole when it becomes on demand, keeping the version', async () => {
    const f = await fixture(CORPUS, { onDemand: false });
    expect(storedRef(f.first).snapshot).toBeTruthy();
    const before = await f.version(f.first);
    await f.store.updateResourceAttachment(f.data.id, { onDemand: true });
    const { world } = await f.task('Reader');
    expect(f.inWorld(world)).toEqual({});
    const split = (await f.store.getResourceRevision(f.first.id))!;
    expect(Object.keys(f.parts(split)).sort()).toEqual(['.', 'gretil', 'mt', 'ocr']);
    expect(await f.version(split)).toEqual(before);
  }, 180_000);

  it('splits a new whole version only into the folders that changed: the others keep their snapshot, and none is rewritten', async () => {
    const f = await fixture(CORPUS);
    const repository = `${f.data.id}@default`;
    const snapshots = async () => new Set((await f.store.listRepositoryFiles(repository, 'snapshots')).map((file) => file.name));
    const before = await snapshots();
    const rewrites = vi.spyOn(f.resources.restic as any, 'rewrite');
    let second: Awaited<ReturnType<typeof f.current>>;
    try {
      second = await f.resources.importFiles(f.data.id, Object.entries({ ...CORPUS, 'mt/x.txt': 'mt x, revised' })
        .map(([file, text]) => ({ path: file, data: Buffer.from(text) })));
      // Only the changed folder and the loose files are split out of the whole snapshot.
      expect(rewrites).toHaveBeenCalledTimes(2);
    } finally { rewrites.mockRestore(); }
    for (const name of ['gretil', 'ocr']) expect(f.parts(second!)[name]).toEqual(f.parts(f.first)[name]);
    expect(f.parts(second!).mt!.snapshot).not.toBe(f.parts(f.first).mt!.snapshot);
    const made = [...await snapshots()].filter((name) => !before.has(name));
    // The whole snapshot, the new mt and the loose files.
    expect(made).toHaveLength(3);
    expect(await f.version(second!)).toEqual(f.hashed({ ...CORPUS, 'mt/x.txt': 'mt x, revised' }));
  }, 180_000);

  it('keeps every part a version names through garbage collection, and forgets only parts no version shares', async () => {
    const f = await fixture(CORPUS);
    const { task, world } = await f.task('Worker');
    await f.tool(world, 'get', `${RESOURCE}/ocr`);
    f.write(world, 'ocr/page-1.txt', 'v2');
    await f.publish(task.id, 'worker');
    await f.resources.release(world.handle);
    const second = await f.current();
    const repository = f.data.id;
    const unreferenced = await f.store.unreferencedRepositorySnapshots(Date.now() + 1);
    const named = [...Object.values(f.parts(f.first)), ...Object.values(f.parts(second))].map((part) => part.snapshot);
    expect(unreferenced.filter((snapshot) => named.includes(snapshot.name))).toEqual([]);
    await f.resources.maintainRepositories(Date.now() + 25 * 3_600_000);
    // The first version goes; the parts it shares with the second stay.
    await f.resources.deleteRevision(f.first.id);
    const snapshots = new Set((await f.store.listRepositoryFiles(`${repository}@default`, 'snapshots')).map((file) => file.name));
    for (const part of Object.values(f.parts(second))) expect(snapshots.has(part.snapshot)).toBe(true);
    expect(snapshots.has(f.parts(f.first).ocr!.snapshot)).toBe(false);
    expect(await f.version(second)).toEqual(f.hashed({ ...CORPUS, 'ocr/page-1.txt': 'v2' }));
  }, 180_000);

  // pramana#276 (2026-12-16): an agent fetched most of a 1 TB on-demand
  // resource to read it. Every look at Review and the Confirm saved every part
  // it held again (a restic run per part, ~25 s each), for longer than the
  // step's 45 minutes; each retry began again from the first part, for days.
  it('saves nothing of the parts a world fetched and only read, at Review, park or Confirm', async () => {
    const f = await fixture(CORPUS);
    const { task, world } = await f.task('Reader');
    await f.tool(world, 'get', `${RESOURCE}/ocr`, `${RESOURCE}/gretil`);
    expect(fs.readFileSync(f.at(world, 'ocr/page-1.txt'), 'utf8')).toBe('paid ocr 1');
    const saves = vi.spyOn(f.resources.restic, 'backup');
    try {
      expect(await f.resources.summarize(task.id, f.data.id)).toMatchObject({ added: 0, modified: 0, deleted: 0 });
      expect(await f.resources.checkpoint(world.handle)).toEqual([{ attachmentId: f.data.id, revisionId: f.first.id }]);
      await f.publish(task.id, 'reader');
      expect(saves).not.toHaveBeenCalled();
      expect((await f.current()).id).toBe(f.first.id);
    } finally { saves.mockRestore(); }
  }, 180_000);

  it('saves only the part that changed, and a save cut short does not begin again from the first part', async () => {
    const f = await fixture(CORPUS);
    const { task, world } = await f.task('Editor');
    await f.tool(world, 'get', `${RESOURCE}/ocr`, `${RESOURCE}/gretil`, `${RESOURCE}/mt`);
    f.write(world, 'mt/y.txt', 'mt y');
    const real = f.resources.restic.backup.bind(f.resources.restic);
    const saves = vi.spyOn(f.resources.restic, 'backup');
    try {
      expect(await f.resources.summarize(task.id, f.data.id)).toMatchObject({ added: 1, modified: 0, deleted: 0 });
      expect(saves.mock.calls.map(([place]) => place.entries)).toEqual([['mt']]);
      // A world whose parts came before their stamps did (fetched by an older
      // tavya-data): its first save looks at each part once, and that is kept.
      fs.rmSync(path.join(world.handle.root, '.karmax-injection/data', f.data.id, 'stamps.json'));
      saves.mockClear();
      saves.mockImplementationOnce(real).mockImplementationOnce(() => Promise.reject(new Error('the step timed out')));
      await expect(f.resources.summarize(task.id, f.data.id)).rejects.toThrow(/timed out/);
      expect(saves.mock.calls.map(([place]) => place.entries)).toEqual([['gretil'], ['mt']]);
      saves.mockClear();
      expect(await f.resources.summarize(task.id, f.data.id)).toMatchObject({ added: 1, modified: 0, deleted: 0 });
      expect(saves.mock.calls.map(([place]) => place.entries)).toEqual([['mt'], ['ocr']]);
      saves.mockClear();
      expect(await f.resources.summarize(task.id, f.data.id)).toMatchObject({ added: 1 });
      expect(saves.mock.calls.map(([place]) => place.entries)).toEqual([['mt']]);
    } finally { saves.mockRestore(); }
    await f.publish(task.id, 'editor');
    expect(await f.version(await f.current())).toMatchObject({ 'mt/y.txt': sha('mt y'), 'ocr/page-1.txt': sha('paid ocr 1') });
  }, 180_000);

  // pramana#231 (2026-12-22): Review merged newer published raw_data (165
  // parts, 1.69M files) into a world holding one 13-file part. Every part
  // other tasks had saved again was compared on the host, file by file, only
  // to count files that never came into the world: 68 minutes, and Confirm waited.
  it('merges newer parts the world does not hold by their snapshots alone, comparing only the parts it holds', async () => {
    const f = await fixture(CORPUS);
    const reader = await f.task('Reader');
    await f.tool(reader.world, 'get', `${RESOURCE}/ocr`);
    f.write(reader.world, 'ocr/page-3.txt', 'ocr 3');
    const other = await f.task('Other');
    await f.tool(other.world, 'get', `${RESOURCE}/gretil`, `${RESOURCE}/mt`);
    f.write(other.world, 'gretil/c.txt', 'gretil c');
    f.write(other.world, 'mt/x.txt', 'mt x, revised');
    await f.publish(other.task.id, 'other');
    const afterOther = await f.current();

    const compares = vi.spyOn(f.resources.restic, 'changeSet');
    const progress: Array<{ phase: string; files: number; totalFiles: number }> = [];
    try {
      const [report] = await f.resources.integratePublished(reader.task.id, { onProgress: (next) => progress.push(next) });
      expect(report).toMatchObject({ revisionId: afterOther.id, added: 0, modified: 0, deleted: 0, unheldParts: 2 });
      // gretil and mt changed only in the published version, and the world holds neither: nothing compared.
      expect(compares).not.toHaveBeenCalled();
      expect(progress.filter((next) => next.phase === 'merge')).toEqual([]);
      expect(f.inWorld(reader.world)).toEqual({ 'ocr/page-1.txt': 'paid ocr 1', 'ocr/page-2.txt': 'paid ocr 2', 'ocr/page-3.txt': 'ocr 3' });

      // A newer version that changes the part it holds is compared, and only that part; Review says how far it has got.
      const third = await f.task('Third');
      await f.tool(third.world, 'get', `${RESOURCE}/ocr`, `${RESOURCE}/mt`);
      f.write(third.world, 'ocr/page-4.txt', 'ocr 4');
      f.write(third.world, 'mt/w.txt', 'mt w');
      await f.publish(third.task.id, 'third');
      const afterThird = await f.current();
      compares.mockClear(); progress.length = 0;
      const [second] = await f.resources.integratePublished(reader.task.id, { onProgress: (next) => progress.push(next) });
      expect(second).toMatchObject({ revisionId: afterThird.id, added: 1, unheldParts: 1 });
      const ocrSnapshots = new Set([f.parts(afterOther).ocr!.snapshot, f.parts(afterThird).ocr!.snapshot]);
      expect(compares.mock.calls.length).toBeGreaterThan(0);
      expect(compares.mock.calls.every(([, from, to]) => (!from || ocrSnapshots.has(from) || !Object.values(f.parts(afterThird)).some((part) => part.snapshot === from))
        && !Object.entries(f.parts(afterThird)).some(([name, part]) => name !== 'ocr' && (part.snapshot === to || part.snapshot === from)))).toBe(true);
      const merges = progress.filter((next) => next.phase === 'merge');
      expect(merges[0]).toMatchObject({ files: 0, totalFiles: 1 });
      expect(merges.at(-1)).toMatchObject({ files: 1, totalFiles: 1 });
      expect(f.inWorld(reader.world)).toEqual({ 'ocr/page-1.txt': 'paid ocr 1', 'ocr/page-2.txt': 'paid ocr 2', 'ocr/page-3.txt': 'ocr 3', 'ocr/page-4.txt': 'ocr 4' });
    } finally { compares.mockRestore(); }
    // Published, the copy keeps everything both sides made, the parts it never held too.
    await f.publish(reader.task.id, 'reader');
    expect(await f.version(await f.current())).toEqual(f.hashed({ ...CORPUS, 'gretil/c.txt': 'gretil c', 'mt/x.txt': 'mt x, revised',
      'mt/w.txt': 'mt w', 'ocr/page-3.txt': 'ocr 3', 'ocr/page-4.txt': 'ocr 4' }));
  }, 240_000);

  it('leaves resources that are not on demand exactly as before: whole snapshots, restored whole', async () => {
    const f = await fixture(CORPUS, { onDemand: false });
    const { task, world } = await f.task('Full');
    expect(f.inWorld(world)).toEqual(CORPUS);
    expect(fs.existsSync(path.join(world.handle.root, '.karmax-injection/bin/tavya-data'))).toBe(false);
    f.remove(world, 'ocr');
    await f.publish(task.id, 'full');
    const published = await f.current();
    expect(storedRef(published).snapshot).toBeTruthy();
    expect(storedRef(published).parts).toBeUndefined();
    expect(Object.keys(await f.version(published)).sort()).toEqual(['README.md', 'gretil/a.txt', 'gretil/b.txt', 'mt/x.txt']);
  }, 180_000);
});
