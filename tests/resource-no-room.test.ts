import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { SyncNoRoomError } from '../src/world/resources.js';
import { ResticResources, clearRestoreScratch } from '../src/world/restic-engine.js';
import type { World, WorldHandle } from '../src/world/types.js';
import { RESOURCE, cleanup, fixture } from './helpers/on-demand-fixture.js';

afterEach(() => { vi.restoreAllMocks(); return cleanup(); });

// tavya-error 17ae45333697ebd9 (pramana #345, 2027-01-01): a task's data was
// held in parts on a 70 GB disk. Its app wrote files among the data's
// top-level files, a part the world had never fetched, so saving the copy
// fetched that whole part (a lexicon database larger than the 47 GB free)
// into a scratch folder, with no room check. The disk filled; the scratch was
// kept for a retry to resume, so every later step failed on "mkdir: No space
// left on device" (Review's publication five times, each park's save) and a
// person was asked to Retry what could not fit.
//
// Now the files the world wrote are laid onto the part's snapshot on the host
// (overlayPart), which stays unfetched: the save takes no more disk than those
// files. Where that cannot be done (native writes off), the fetch checks for
// room first, and a fetch stopped by a full disk leaves nothing behind.

const CORPUS = { 'gretil/a.txt': 'gretil a', 'ocr/page-1.txt': 'paid ocr 1', 'README.md': 'readme', 'words.db': 'a large lexicon' };

/** Scratch folders restores left in a world. */
const scratches = (world: World) => fs.readdirSync(path.join(world.handle.root, '.karmax-injection'))
  .filter((entry) => entry.startsWith('restore-'));

/** Open worlds whose disk has `freeKb` free, as `df` says. */
const lowOnDisk = (worlds: { open(handle: WorldHandle): Promise<World> }, freeKb: number) => async (handle: WorldHandle) => {
  const world = await worlds.open(handle);
  const exec = world.exec.bind(world);
  world.exec = async (cmd, args, opts) => cmd === 'df'
    ? { code: 0, stdout: `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/x 73400320 ${73400320 - freeKb} ${freeKb} 99% /\n`, stderr: '' }
    : exec(cmd, args, opts);
  return world;
};

describe('files written into a part the world never fetched', () => {
  it('are saved onto the part without fetching it, on a disk with no room for the part', async () => {
    const f = await fixture(CORPUS);
    const { task, world } = await f.task('App');
    // The app writes among the top-level files, and changes one; their part was never fetched.
    f.write(world, 'analytics.db', 'written by the app');
    f.write(world, 'README.md', 'readme, edited');
    const before = f.inWorld(world);
    const restore = vi.spyOn(ResticResources.prototype, 'restore');
    await f.resources.beginReview(task.id, 'review');
    await f.resources.openingWith(lowOnDisk(f.worlds, 1024), () => f.resources.settleReview(task.id));
    // The rest of the part is kept as it was, nothing deleted; the world's files are the part's now.
    expect(await f.version(await f.current())).toEqual(f.hashed({ ...CORPUS, 'analytics.db': 'written by the app', 'README.md': 'readme, edited' }));
    // Nothing of the part came in: no fetch, no scratch folder.
    expect(restore).not.toHaveBeenCalled();
    expect(f.inWorld(world)).toEqual(before);
    expect(scratches(world)).toEqual([]);
  }, 180_000);

  it('are dropped like a part held in part: refused while unsaved, freed once saved', async () => {
    const f = await fixture(CORPUS);
    const { task, world } = await f.task('App');
    f.write(world, 'ocr/page-9.txt', 'ocr 9');
    const refused = await f.tool(world, 'drop', `${RESOURCE}/ocr`);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toMatch(/ocr\/page-9\.txt \(new\)/);
    expect(f.inWorld(world)).toEqual({ 'ocr/page-9.txt': 'ocr 9' });
    await f.resources.checkpoint(world.handle);
    expect((await f.tool(world, 'drop', `${RESOURCE}/ocr`)).code).toBe(0);
    expect(f.inWorld(world)).toEqual({});
    await f.publish(task.id, 'review');
    expect(await f.version(await f.current())).toEqual(f.hashed({ ...CORPUS, 'ocr/page-9.txt': 'ocr 9' }));
  }, 180_000);

  it('are not saved again once the part has them', async () => {
    const f = await fixture(CORPUS);
    const { task, world } = await f.task('App');
    f.write(world, 'analytics.db', 'written by the app');
    f.write(world, 'README.md', 'readme, edited');
    await f.resources.beginReview(task.id, 'review');
    await f.resources.settleReview(task.id);
    const published = await f.current();
    // Its next save finds its files as the part keeps them (times too): nothing written, no new version.
    const writes = vi.spyOn(ResticResources.prototype, 'writeFiles');
    await f.resources.beginReview(task.id, 'review');
    await f.resources.settleReview(task.id);
    expect((await f.current()).id).toBe(published.id);
    expect(writes).not.toHaveBeenCalled();
    expect(scratches(world)).toEqual([]);
  }, 180_000);
});

describe('a newer version merged into a part the world never fetched', () => {
  // #345's first full disk: Review merged a newer published version into the
  // top-level part the app had written into, and fetched all of it to do so.
  it('is merged onto the part on the host, still without fetching it', async () => {
    const f = await fixture(CORPUS);
    const other = await f.task('Lexicon');
    const app = await f.task('App');
    await f.tool(other.world, 'get', RESOURCE);
    f.write(other.world, 'words.db', 'a larger lexicon');
    f.write(other.world, 'README.md', 'readme 2');
    await f.publish(other.task.id, 'lexicon');
    f.write(app.world, 'analytics.db', 'written by the app');
    // Written again as it was: not the app's change, so the newer version's edit of it wins, here too.
    f.write(app.world, 'README.md', 'readme');
    const restore = vi.spyOn(ResticResources.prototype, 'restore');
    await f.resources.openingWith(lowOnDisk(f.worlds, 1024), () => f.publish(app.task.id, 'app'));
    expect(await f.version(await f.current())).toEqual(f.hashed({ ...CORPUS, 'words.db': 'a larger lexicon', 'README.md': 'readme 2',
      'analytics.db': 'written by the app' }));
    expect(restore).not.toHaveBeenCalled();
    expect(f.inWorld(app.world)).toEqual({ 'analytics.db': 'written by the app', 'README.md': 'readme 2' });
    expect(scratches(app.world)).toEqual([]);
    // Its next save takes nothing back.
    const published = await f.current();
    await f.publish(app.task.id, 'again');
    expect((await f.current()).id).toBe(published.id);
  }, 240_000);
});

describe('data with no room on the disk (native writes off: the part is fetched)', () => {
  const native = process.env.KARMAX_RESTIC_NATIVE;
  beforeEach(() => { process.env.KARMAX_RESTIC_NATIVE = '0'; });
  afterEach(() => { if (native === undefined) delete process.env.KARMAX_RESTIC_NATIVE; else process.env.KARMAX_RESTIC_NATIVE = native; });

  it('refuses, before writing a byte, to fetch a part it cannot fit for a save, saying how much it needs', async () => {
    const f = await fixture(CORPUS);
    const { task, world } = await f.task('App');
    // The app writes among the top-level files; their part was never fetched.
    f.write(world, 'analytics.db', 'written by the app');
    const before = f.inWorld(world);
    await f.resources.beginReview(task.id, 'review');
    const refused = await f.resources.openingWith(lowOnDisk(f.worlds, 1024), () => f.resources.settleReview(task.id))
      .then(() => undefined, (error) => error);
    expect(refused).toBeInstanceOf(SyncNoRoomError);
    expect(refused.message).toMatch(/^raw_data: fetching its top-level files \(1 MB\), which this computer never fetched, to save what was written there, needs more room than the 1 MB free on this computer's disk\. Nothing was written/);
    expect(refused).toMatchObject({ freeBytes: 1024 * 1024 });
    // Nothing came in: not the part, not a scratch folder.
    expect(f.inWorld(world)).toEqual(before);
    expect(scratches(world)).toEqual([]);
    // With room, the same publication goes through, deleting nothing.
    await f.resources.settleReview(task.id);
    expect(await f.version(await f.current())).toEqual(f.hashed({ ...CORPUS, 'analytics.db': 'written by the app' }));
  }, 180_000);

  it('removes what a fetch stopped by a full disk wrote, so the disk is as before and the next try starts clean', async () => {
    const f = await fixture(CORPUS);
    const { task, world } = await f.task('App');
    f.write(world, 'analytics.db', 'written by the app');
    const before = f.inWorld(world);
    const restore = ResticResources.prototype.restore;
    let stopped = 0;
    // The disk fills halfway through restoring the part into its scratch folder.
    vi.spyOn(ResticResources.prototype, 'restore').mockImplementation(async function (this: ResticResources, place, attachment, snapshot, options) {
      if (!options.keep && /\/\.karmax-injection\/restore-/.test(place.path) && !stopped++) {
        fs.mkdirSync(place.path, { recursive: true });
        fs.writeFileSync(path.join(place.path, 'words.db'), 'half a lexicon');
        throw new Error(`restoring the resource failed (restic exit 1): /words.db: write ${place.path}/words.db: no space left on device`);
      }
      return restore.call(this, place, attachment, snapshot, options);
    });
    await f.resources.beginReview(task.id, 'review');
    await expect(f.resources.settleReview(task.id)).rejects.toThrow(/no space left on device/);
    expect(scratches(world)).toEqual([]);
    expect(f.inWorld(world)).toEqual(before);
    await f.resources.settleReview(task.id);
    expect(await f.version(await f.current())).toEqual(f.hashed({ ...CORPUS, 'analytics.db': 'written by the app' }));
  }, 180_000);

  it('keeps what a fetch stopped otherwise wrote, so that its retry resumes it', async () => {
    const f = await fixture(CORPUS);
    const { task, world } = await f.task('App');
    f.write(world, 'analytics.db', 'written by the app');
    const restore = ResticResources.prototype.restore;
    let stopped = 0;
    vi.spyOn(ResticResources.prototype, 'restore').mockImplementation(async function (this: ResticResources, place, attachment, snapshot, options) {
      if (!options.keep && /\/\.karmax-injection\/restore-/.test(place.path) && !stopped++) {
        fs.mkdirSync(place.path, { recursive: true });
        fs.writeFileSync(path.join(place.path, 'words.db'), 'half a lexicon');
        throw new Error('the restore job was lost');
      }
      return restore.call(this, place, attachment, snapshot, options);
    });
    await f.resources.beginReview(task.id, 'review');
    await expect(f.resources.settleReview(task.id)).rejects.toThrow(/job was lost/);
    expect(scratches(world)).toHaveLength(1);
    await f.resources.settleReview(task.id);
    expect(scratches(world)).toEqual([]);
    expect(await f.version(await f.current())).toEqual(f.hashed({ ...CORPUS, 'analytics.db': 'written by the app' }));
  }, 180_000);
});

describe('what restores left on a full disk', () => {
  it('is removed, except what a restore is still writing', async () => {
    const f = await fixture(CORPUS);
    const { world } = await f.task('App');
    const injection = path.join(world.handle.root, '.karmax-injection');
    const old = new Date(Date.now() - 3_600_000);
    // A part's fetch cut short an hour ago (read-only, as restic restores it), and its list file.
    fs.mkdirSync(path.join(injection, 'restore-da8f9f8b2d42/dumps'), { recursive: true });
    fs.writeFileSync(path.join(injection, 'restore-da8f9f8b2d42/dumps/words.db'), 'half a lexicon');
    fs.chmodSync(path.join(injection, 'restore-da8f9f8b2d42/dumps'), 0o555);
    fs.writeFileSync(path.join(injection, 'restore-files-0123456789ab'), 'list');
    for (const entry of ['restore-da8f9f8b2d42/dumps/words.db', 'restore-da8f9f8b2d42/dumps', 'restore-da8f9f8b2d42', 'restore-files-0123456789ab'])
      fs.utimesSync(path.join(injection, entry), old, old);
    // One still being written into: a file deep inside changed just now.
    fs.mkdirSync(path.join(injection, 'restore-feedfacecafe/a'), { recursive: true });
    fs.writeFileSync(path.join(injection, 'restore-feedfacecafe/a/words.db'), 'being restored');
    fs.utimesSync(path.join(injection, 'restore-feedfacecafe'), old, old);
    expect((await clearRestoreScratch(world)).sort()).toEqual(['restore-da8f9f8b2d42', 'restore-files-0123456789ab']);
    expect(scratches(world)).toEqual(['restore-feedfacecafe']);
  }, 60_000);
});
