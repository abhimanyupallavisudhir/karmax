import type { Store } from '../store/db.js';
import { fileEventRows, finishFileEventBatch, pendingFileEventBatches, type FileEventBatch } from '../store/file-events.js';
import {
  FILE_ADDED, FILE_EVENT_SOURCE, fileAddedPayload, fileAdditions, fileEventKey, fileEventSubject,
} from '../domain/file-events.js';
import { projectEventMatchesTrigger, type EventTrigger } from '../domain/triggers.js';
import type { ProjectEvent, ProjectEventRecord } from '../domain/project-events.js';
import type { FileActivityRow } from '../domain/file-activity.js';
import type { FilesActivity } from './files-activity.js';

/**
 * Tells the versions that added files as `file.added` project events (wiki
 * planned/files-drive Phase 3 "Automations"; features/project-files §
 * Automations; src/domain/file-events.ts).
 *
 * Off the write's hot path: a version wrote one outbox row in its own
 * transaction (src/store/file-events.ts); this reads the outbox, reads that
 * version's additions back from the activity log a page at a time (by index,
 * never a scan of a resource), and records an event for each addition that
 * some armed trigger of the project watches — none for a version nobody
 * watches — in multi-row inserts, each key once. The dispatcher then offers
 * each new event as it does any other (src/platform/trigger-scheduler.ts),
 * where whoever set up the trigger must be able to read the file.
 *
 * Crash-safe: the outbox row goes only after its events are recorded, and
 * recording is idempotent (key = place + version + path), so a version told
 * twice records nothing twice and starts nothing twice.
 */

/** What the trigger dispatcher answers: the event triggers armed in a project, and where new events go. */
export interface FileEventWatchers {
  /** The armed `file.added` triggers (start and follow-up) of a project; undefined until the dispatcher has armed its tasks. */
  fileTriggers(projectId: string): EventTrigger[] | undefined;
  projectEventRecorded(event: ProjectEvent): void;
}

export interface FileEventsDeps {
  store: Store;
  places: Pick<FilesActivity, 'placeInfo' | 'filesPath'>;
  watchers: FileEventWatchers;
  /** How often an idle drainer looks (0: only when called). */
  pollMs?: number;
  log?: (line: string) => void;
  now?: () => number;
}

/** Log rows read per page, and versions per pass. */
const PAGE = 1_000;
const BATCHES = 50;

export class FileEvents {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<{ batches: number; events: number }>;
  private stopped = true;
  private readonly organizations = new Map<string, string | undefined>();
  private readonly hops = new Map<string, number>();

  constructor(private readonly deps: FileEventsDeps) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  start(): void {
    this.stopped = false;
    this.schedule();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running?.catch(() => undefined);
  }

  /** A version was just written: look now rather than at the next poll. */
  wake(): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tick(), 0);
  }

  private schedule(): void {
    const every = this.deps.pollMs ?? 2_000;
    if (this.stopped || !(every > 0)) return;
    this.timer = setTimeout(() => this.tick(), every);
  }

  private async tick(): Promise<void> {
    this.timer = undefined;
    try { await this.drainOnce(); } catch (error) { this.deps.log?.(`file events: ${error instanceof Error ? error.message : String(error)}`); }
    this.schedule();
  }

  /** One pass over the outbox (one at a time): how many versions it settled and events it recorded. */
  drainOnce(): Promise<{ batches: number; events: number }> {
    const next = (this.running ?? Promise.resolve()).catch(() => undefined).then(() => this.pass());
    this.running = next;
    return next;
  }

  private async pass(): Promise<{ batches: number; events: number }> {
    let batches = 0, events = 0;
    for (const batch of await pendingFileEventBatches(this.deps.store.db, BATCHES)) {
      const triggers = this.deps.watchers.fileTriggers(batch.projectId);
      // Before the dispatcher has armed its tasks nothing is decided (a version now let go would be lost to them).
      if (!triggers) break;
      if (triggers.length) events += await this.tell(batch, triggers);
      await finishFileEventBatch(this.deps.store.db, batch);
      batches++;
    }
    return { batches, events };
  }

  private async organizationOf(projectId: string): Promise<string | undefined> {
    if (!this.organizations.has(projectId)) {
      if (this.organizations.size > 2_000) this.organizations.delete(this.organizations.keys().next().value!);
      this.organizations.set(projectId, (await this.deps.store.getProject(projectId))?.organizationId ?? undefined);
    }
    return this.organizations.get(projectId);
  }

  /** Record what of one version the triggers watch; how many events were new. */
  private async tell(batch: FileEventBatch, triggers: readonly EventTrigger[]): Promise<number> {
    const organizationId = await this.organizationOf(batch.projectId);
    const info = organizationId ? await this.deps.places.placeInfo(batch.projectId, batch.place) : undefined;
    // A project or place gone since: nobody can be told about files there.
    if (!organizationId || !info) return 0;
    let told = 0;
    for (const op of ['add', 'move'] as const) {
      let after = '';
      for (;;) {
        const page = await fileEventRows(this.deps.store.db, batch, op, after, PAGE);
        const additions = fileAdditions(page.rows, batch.folded).sort(byPath);
        const records = (await Promise.all(additions.map(async (row) => this.record(batch, organizationId, info, row, await this.hopsOf(row.actor)))))
          .filter((record) => triggers.some((trigger) => projectEventMatchesTrigger(trigger, record as unknown as ProjectEvent)));
        if (records.length) {
          const created = await this.deps.store.recordProjectEventsOnce(records);
          for (const event of created) this.deps.watchers.projectEventRecorded(event);
          told += created.length;
        }
        if (!page.last) break;
        after = page.last;
      }
    }
    return told;
  }

  /**
   * A file a task added carries that task's place in a chain of events (one
   * more step than the event that started it), so a run that writes into the
   * folder it watches stops after the dispatcher's bound instead of looping.
   */
  private async hopsOf(actor: string): Promise<{ origin: 'external' | 'task'; hops: number }> {
    if (!actor.startsWith('task:')) return { origin: 'external', hops: 0 };
    const taskId = actor.slice('task:'.length);
    let hops = this.hops.get(taskId);
    if (hops === undefined) {
      const trigger = (await this.deps.store.taskMetadata(taskId).catch(() => undefined))?.params?.trigger as { hops?: unknown } | undefined;
      hops = typeof trigger?.hops === 'number' ? trigger.hops + 1 : 0;
      if (this.hops.size > 2_000) this.hops.delete(this.hops.keys().next().value!);
      this.hops.set(taskId, hops);
    }
    return { origin: 'task', hops };
  }

  private record(batch: FileEventBatch, organizationId: string, info: NonNullable<Awaited<ReturnType<FilesActivity['placeInfo']>>>,
    row: FileActivityRow, chain: { origin: 'external' | 'task'; hops: number }): ProjectEventRecord {
    const payload = fileAddedPayload({ projectId: batch.projectId, place: batch.place, placePath: row.path, filesPath: this.deps.places.filesPath(info, row.path),
      ...(row.op === 'move' && row.fromPath !== undefined ? { fromFilesPath: this.deps.places.filesPath(info, row.fromPath) } : {}),
      kind: row.kind, version: batch.version, ...(row.size !== undefined ? { size: row.size } : {}), actor: row.actor, via: row.via, folded: batch.folded });
    return { organizationId, projectId: batch.projectId, source: FILE_EVENT_SOURCE, type: FILE_ADDED, key: fileEventKey(batch.place, batch.version, row.path),
      subject: fileEventSubject(payload.folder), occurredAt: row.at, receivedAt: this.now(), payload: payload as unknown as Record<string, unknown>,
      ...chain };
  }
}

const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
