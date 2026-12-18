import { describe, expect, it } from 'vitest';
import { storeBackends } from './helpers/store-backends.js';
import { insertFileActivity } from '../src/store/file-activity.js';
import { FILE_EVENT_DOWN, FILE_EVENT_TABLES, pendingFileEventBatches } from '../src/store/file-events.js';
import {
  FILE_ADDED, FILE_EVENT_SOURCE, fileAdditions, fileAutomationTrigger, fileEventKey, fileWatchOf, globMatches,
} from '../src/domain/file-events.js';
import { applyTriggerContext, filterMatches, validateFilter, type TriggerContext } from '../src/domain/project-events.js';
import { TriggerScheduler } from '../src/platform/trigger-scheduler.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { projectEventMatchesTrigger } from '../src/domain/triggers.js';
import { validProjectFileRef } from '../src/domain/project-file-ref.js';
import { FileEvents, type FileEventWatchers } from '../src/platform/file-events.js';
import type { EventTrigger } from '../src/domain/triggers.js';
import type { ProjectEvent } from '../src/domain/project-events.js';
import type { Store } from '../src/store/db.js';

/**
 * `file.added` events (wiki planned/files-drive Phase 3 "Automations";
 * features/project-files § Automations): a write-time outbox row per version
 * that added files, drained off the hot path into project events that some
 * armed trigger watches. Pure parts, then the store on SQLite and PostgreSQL.
 */

describe('file event rules', () => {
  it('globs match Files paths by segment, case-insensitively; ** spans folders, never the folder itself', () => {
    expect(globMatches('Invoices/**', 'Invoices/a.pdf')).toBe(true);
    expect(globMatches('Invoices/**', 'Invoices/2026/jan/a.pdf')).toBe(true);
    expect(globMatches('Invoices/**', 'Invoices')).toBe(false);
    expect(globMatches('Invoices/**', 'Invoicesx/a.pdf')).toBe(false);
    expect(globMatches('Invoices/**', 'Old/Invoices/a.pdf')).toBe(false);
    expect(globMatches('Invoices/**/*.pdf', 'Invoices/a.pdf')).toBe(true);
    expect(globMatches('Invoices/**/*.pdf', 'Invoices/2026/SCAN.PDF')).toBe(true);
    expect(globMatches('Invoices/**/*.pdf', 'Invoices/2026/a.pdf.txt')).toBe(false);
    expect(globMatches('Invoices/*.pdf', 'Invoices/2026/a.pdf')).toBe(false);
    expect(globMatches('**/*.csv', 'a/b/c.csv')).toBe(true);
    expect(globMatches('**/*.csv', 'c.csv')).toBe(true);
    expect(globMatches('data/raw/a?.txt', 'data/raw/ab.txt')).toBe(true);
    expect(globMatches('a+b (1)/[x].txt', 'a+b (1)/[x].txt')).toBe(true);
    // The trigger filter's `glob` operator is the same rule.
    expect(filterMatches({ path: 'Invoices/2026/a.pdf' }, { path: { glob: 'Invoices/**/*.pdf' } })).toBe(true);
    expect(filterMatches({ path: 'Receipts/a.pdf' }, { path: { glob: 'Invoices/**/*.pdf' } })).toBe(false);
    expect(validateFilter({ path: { glob: 'Invoices/**' } })).toEqual([]);
    expect(validateFilter({ path: { glob: '' } })[0]).toMatch(/glob/);
    expect(validateFilter({ path: { glob: 3 } })[0]).toMatch(/glob/);
  });

  it('additions are added files and moves into another folder; never changes, deletes, renames in place or folders listed beside their files', () => {
    const rows = [
      { path: 'Invoices', op: 'add' as const, kind: 'folder' as const },
      { path: 'Invoices/a.pdf', op: 'add' as const, kind: 'file' as const, size: 10, contentId: 'c1' },
      { path: 'Invoices/b.pdf', op: 'change' as const, kind: 'file' as const },
      { path: 'Invoices/c.pdf', op: 'delete' as const, kind: 'file' as const },
      { path: 'Invoices/d2.pdf', op: 'move' as const, fromPath: 'Invoices/d.pdf', kind: 'file' as const },
      { path: 'Invoices/e.pdf', op: 'move' as const, fromPath: 'Inbox/e.pdf', kind: 'file' as const, size: 3 },
      { path: 'Invoices/Q1', op: 'move' as const, fromPath: 'Inbox/Q1', kind: 'folder' as const },
    ];
    expect(fileAdditions(rows, false).map((row) => [row.path, row.kind])).toEqual([
      ['Invoices/a.pdf', 'file'], ['Invoices/e.pdf', 'file'], ['Invoices/Q1', 'folder']]);
    // A version folded into its folders: an added folder stands for the files in it.
    expect(fileAdditions([{ path: 'Invoices/2026', op: 'add', kind: 'folder' }, { path: 'Old', op: 'delete', kind: 'folder' }], true)
      .map((row) => [row.path, row.kind])).toEqual([['Invoices/2026', 'folder']]);
  });

  it('keys are place + version + path (short enough for an index whatever the path), and Automate… makes a trigger and reads it back', () => {
    expect(fileEventKey('att_1', 'rev_1', 'Invoices/a.pdf')).toBe('att_1@rev_1:Invoices/a.pdf');
    const long = `${'x'.repeat(3000)}.pdf`;
    expect(fileEventKey('att_1', 'rev_1', long).length).toBeLessThan(200);
    expect(fileEventKey('att_1', 'rev_1', long)).not.toBe(fileEventKey('att_1', 'rev_1', `${'x'.repeat(2999)}y.pdf`));
    const trigger = fileAutomationTrigger('site/data/raw/Invoices', '*.pdf');
    expect(trigger).toEqual({ kind: 'event', type: FILE_ADDED, source: FILE_EVENT_SOURCE, where: { path: { glob: 'site/data/raw/Invoices/**/*.pdf' } } });
    expect(fileWatchOf(trigger)).toEqual({ folder: 'site/data/raw/Invoices', pattern: '*.pdf' });
    expect(fileWatchOf(fileAutomationTrigger('Invoices'))).toEqual({ folder: 'Invoices' });
    expect(fileWatchOf(fileAutomationTrigger(''))).toEqual({ folder: '' });
    expect(fileWatchOf({ kind: 'event', type: 'github.issues.labeled' })).toBeUndefined();
    expect(fileWatchOf({ kind: 'event', type: FILE_ADDED, where: { path: { glob: 'a*/x/**' } } })).toEqual({ folder: '', pattern: 'a*/x/**' });
    const event = { source: FILE_EVENT_SOURCE, type: FILE_ADDED, payload: { path: 'site/data/raw/Invoices/2026/a.PDF' } } as unknown as ProjectEvent;
    expect(projectEventMatchesTrigger(trigger, event)).toBe(true);
    expect(projectEventMatchesTrigger(trigger, { ...event, source: 'user:mallory' })).toBe(false);
    expect(validProjectFileRef({ projectId: 'p', path: 'a/b.pdf', place: 'att', version: 'r', kind: 'file' })).toBe(true);
    expect(validProjectFileRef({ projectId: 'p', path: '/a' })).toBe(false);
    expect(validProjectFileRef({ projectId: 'p', path: 'a/../b' })).toBe(false);
  });
});

async function project(store: Store) {
  const p = await store.createProject('Drive');
  const data = await store.createResourceAttachment({ organizationId: p.organizationId!, projectId: p.id, name: 'drive', driver: 'volume@1',
    target: { kind: 'path', path: 'drive' }, access: 'write', isolation: 'fork', source: {}, credentialHandles: [], publish: 'review' });
  return { project: p, data };
}

const batch = (projectId: string, place: string, version: string, changes: Parameters<typeof insertFileActivity>[1]['changes'], at = 1_000) =>
  ({ projectId, place, version, at, actor: 'user:alice', via: 'files' as const, changes });

/** A watcher list as the dispatcher answers it, and what it was told. */
function watchers(triggers: EventTrigger[] | undefined) {
  const recorded: ProjectEvent[] = [];
  const value: FileEventWatchers & { recorded: ProjectEvent[]; triggers: EventTrigger[] | undefined } = {
    triggers, recorded,
    fileTriggers: () => value.triggers,
    projectEventRecorded: (event) => { recorded.push(event); },
  };
  return value;
}

/** The places of the project above: its data at the Files root. */
const places = (dataId: string) => ({
  placeInfo: async (_projectId: string, place: string) => (place === dataId ? { kind: 'data' as const, place, segments: [], name: 'drive', shape: 'directory' as const }
    : place === 'site' ? { kind: 'repository' as const, place, segments: ['site'], branch: 'main', role: 'development' as const } : undefined),
  filesPath: (info: { segments: string[] }, inside: string) => [...info.segments, ...(inside ? inside.split('/') : [])].join('/'),
});

describe.each(storeBackends)('file.added at the store ($name)', ({ open }) => {
  it('writes one outbox row with a version that added files, in its transaction, and none for changes and deletes', async () => {
    const store = await open();
    const { project: p, data } = await project(store);
    await insertFileActivity(store.db, batch(p.id, data.id, 'rev_1', [{ path: 'Invoices/a.pdf', op: 'add', size: 4, contentId: 'c1' }]));
    await insertFileActivity(store.db, batch(p.id, data.id, 'rev_2', [{ path: 'Invoices/a.pdf', op: 'change', size: 5, contentId: 'c2' }], 2_000));
    await insertFileActivity(store.db, batch(p.id, data.id, 'rev_3', [{ path: 'Invoices/a.pdf', op: 'delete', size: 5 }], 3_000));
    // Recorded twice (a retried save): still one row.
    await insertFileActivity(store.db, batch(p.id, data.id, 'rev_1', [{ path: 'Invoices/a.pdf', op: 'add', size: 4, contentId: 'c1' }]));
    expect((await pendingFileEventBatches(store.db, 10)).map((row) => [row.place, row.version])).toEqual([[data.id, 'rev_1']]);
    // A version whose transaction fails leaves no outbox row (nor log rows).
    await expect(store.db.transaction(async () => {
      await insertFileActivity(store.db, batch(p.id, data.id, 'rev_4', [{ path: 'Invoices/z.pdf', op: 'add', size: 1, contentId: 'cz' }], 4_000));
      throw new Error('the revision row failed');
    })).rejects.toThrow(/revision row failed/);
    expect((await pendingFileEventBatches(store.db, 10)).map((row) => row.version)).toEqual(['rev_1']);
    // Reversible: the migration's way back drops it, and the schema makes it again.
    await store.db.exec(FILE_EVENT_DOWN);
    await store.db.exec(FILE_EVENT_TABLES);
    expect(await pendingFileEventBatches(store.db, 10)).toEqual([]);
  });

  it('drains into project events only what an armed trigger watches, once, with a file reference, and in batches', async () => {
    const store = await open();
    const { project: p, data } = await project(store);
    const watch = watchers(undefined);
    const events = new FileEvents({ store, places: places(data.id), watchers: watch, pollMs: 0 });
    const many = Array.from({ length: 1_200 }, (_, i) => ({ path: `Invoices/2026/f${String(i).padStart(4, '0')}.pdf`, op: 'add' as const, size: i, contentId: `c${i}` }));
    await insertFileActivity(store.db, batch(p.id, data.id, 'rev_1', [...many, { path: 'Receipts/r.pdf', op: 'add', size: 2, contentId: 'r' },
      { path: 'Invoices/notes.txt', op: 'add', size: 3, contentId: 't' }, { path: 'Invoices/old.pdf', op: 'delete', size: 1 }]));
    // The dispatcher has not armed its tasks yet: nothing is decided, nothing lost.
    expect(await events.drainOnce()).toEqual({ batches: 0, events: 0 });
    expect(await pendingFileEventBatches(store.db, 10)).toHaveLength(1);
    watch.triggers = [{ kind: 'event', type: FILE_ADDED, source: FILE_EVENT_SOURCE, where: { path: { glob: 'Invoices/**/*.pdf' } } }];
    expect(await events.drainOnce()).toEqual({ batches: 1, events: 1_200 });
    expect(await pendingFileEventBatches(store.db, 10)).toEqual([]);
    const listed = await store.listProjectEvents(p.id, { type: FILE_ADDED, limit: 500 });
    expect(listed).toHaveLength(500);
    expect(watch.recorded).toHaveLength(1_200);
    const first = watch.recorded.find((event) => event.payload.path === 'Invoices/2026/f0007.pdf')!;
    expect(first).toMatchObject({ type: FILE_ADDED, source: FILE_EVENT_SOURCE, key: `${data.id}@rev_1:Invoices/2026/f0007.pdf`, subject: 'files:Invoices/2026',
      organizationId: p.organizationId, projectId: p.id, origin: 'external', hops: 0, count: 1 });
    expect(first.payload).toEqual({ projectId: p.id, place: data.id, placePath: 'Invoices/2026/f0007.pdf', path: 'Invoices/2026/f0007.pdf',
      name: 'f0007.pdf', folder: 'Invoices/2026', kind: 'file', version: 'rev_1', size: 7, who: 'user:alice', via: 'files',
      file: { projectId: p.id, path: 'Invoices/2026/f0007.pdf', place: data.id, version: 'rev_1', kind: 'file' } });
    // Recorded again (a retried save, or a crash before its outbox row went): told again, nothing recorded or started twice.
    await insertFileActivity(store.db, batch(p.id, data.id, 'rev_1', many.slice(0, 3)));
    expect(await pendingFileEventBatches(store.db, 10)).toHaveLength(1);
    expect(await events.drainOnce()).toEqual({ batches: 1, events: 0 });
    expect(watch.recorded).toHaveLength(1_200);
    expect((await store.projectEventByKey(p.id, FILE_EVENT_SOURCE, first.key))!.count).toBe(1);
  });

  it('a version nobody watches is let go without an event; a Git place says its repository folder', async () => {
    const store = await open();
    const { project: p, data } = await project(store);
    const watch = watchers([{ kind: 'event', type: FILE_ADDED, source: FILE_EVENT_SOURCE, where: { path: { glob: 'site/docs/**' } } }]);
    const events = new FileEvents({ store, places: places(data.id), watchers: watch, pollMs: 0 });
    await insertFileActivity(store.db, batch(p.id, data.id, 'rev_1', [{ path: 'Invoices/a.pdf', op: 'add', size: 1, contentId: 'a' }]));
    await insertFileActivity(store.db, { ...batch(p.id, 'site', 'c0ffee', [{ path: 'docs/new.md', op: 'add', size: 9, contentId: 'blob' },
      { path: 'docs/moved.md', op: 'move', fromPath: 'old.md', size: 2, contentId: 'blob2' }], 2_000), branch: 'main' });
    // Gone from the layout (a resource detached): its rows say nothing.
    await insertFileActivity(store.db, batch(p.id, 'att_gone', 'rev_9', [{ path: 'docs/x.md', op: 'add', size: 1, contentId: 'x' }], 3_000));
    expect(await events.drainOnce()).toEqual({ batches: 3, events: 2 });
    expect(watch.recorded.map((event) => [event.payload.path, event.payload.placePath, event.payload.fromPath, event.subject]).sort()).toEqual([
      ['site/docs/moved.md', 'docs/moved.md', 'site/old.md', 'files:site/docs'], ['site/docs/new.md', 'docs/new.md', undefined, 'files:site/docs']]);
    expect(await store.listProjectEvents(p.id, { type: FILE_ADDED })).toHaveLength(2);
  });
});

describe.each(storeBackends)('file.added through the dispatcher ($name)', ({ open }) => {
  it('starts a run of the automation whose folder and pattern match, with the file as a reference; never one whose owner cannot read the file', async () => {
    const store = await open();
    const { project: p, data } = await project(store);
    const series = async (userId: string, trigger: EventTrigger) => {
      const task = await store.createTask({ projectId: p.id, title: `on ${userId}`, workflow: 'software-dev', workflowVersion: '1.27.0',
        params: { prompt: 'File this invoice.', triggers: [trigger], repeatable: true } });
      await store.updateTaskParams(task.id, { ...task.params, triggerState: 'armed' });
      return (await store.getTask(task.id))!;
    };
    const ada = await series('u_ada', fileAutomationTrigger('Invoices', '*.pdf'));
    const eve = await series('u_eve', fileAutomationTrigger('Invoices'));
    const fires: Array<{ taskId: string; mode: string; trigger?: TriggerContext }> = [];
    const scheduler = new TriggerScheduler({ store, bus: new KarmaxBus(), reconcileMs: 0, inboxSweepMs: 0,
      fire: async (taskId, mode, trigger) => { fires.push({ taskId, mode, ...(trigger ? { trigger } : {}) }); return { startedTaskId: `run_${fires.length}` }; },
      // Eve may not read the project's data (no project:settings:read): files there never reach her runs.
      mayReadFile: async (task) => task.title === 'on u_ada' });
    const events = new FileEvents({ store, places: places(data.id), watchers: scheduler, pollMs: 0 });
    expect(scheduler.fileTriggers(p.id)).toBeUndefined();
    await scheduler.start();
    try {
      expect(scheduler.fileTriggers(p.id)).toHaveLength(2);
      expect(scheduler.fileAutomations(p.id).map((watch) => [watch.task.id, watch.folder, watch.pattern]).sort())
        .toEqual([[ada.id, 'Invoices', '*.pdf'], [eve.id, 'Invoices', undefined]].sort());
      await insertFileActivity(store.db, batch(p.id, data.id, 'rev_1', [{ path: 'Invoices/a.pdf', op: 'add', size: 4, contentId: 'a' },
        { path: 'Invoices/b.txt', op: 'add', size: 2, contentId: 'b' }, { path: 'Other/c.pdf', op: 'add', size: 1, contentId: 'c' }]));
      expect(await events.drainOnce()).toEqual({ batches: 1, events: 2 });
      await scheduler.drain();
      expect(fires.map((fire) => [fire.taskId, fire.mode, fire.trigger?.payload.path])).toEqual([[ada.id, 'clone', 'Invoices/a.pdf']]);
      const run = applyTriggerContext<Record<string, unknown>>('File it', { prompt: 'File this invoice.' }, fires[0]!.trigger!);
      expect(run.params.projectFiles).toEqual([{ projectId: p.id, path: 'Invoices/a.pdf', place: data.id, version: 'rev_1', kind: 'file' }]);
      expect(run.params.prompt).toContain('Invoices/a.pdf');
      // The same event emitted by a person (not the platform) gives no file reference.
      expect(applyTriggerContext<Record<string, unknown>>('x', { prompt: 'p' }, { ...fires[0]!.trigger!, source: 'user:u_eve' }).params.projectFiles).toBeUndefined();
      // A delete tells nothing.
      await insertFileActivity(store.db, batch(p.id, data.id, 'rev_2', [{ path: 'Invoices/a.pdf', op: 'delete', size: 4 }], 2_000));
      expect(await events.drainOnce()).toEqual({ batches: 0, events: 0 });
    } finally {
      await scheduler.stop();
    }
  });
});
