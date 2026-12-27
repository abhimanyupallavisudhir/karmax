/**
 * Autonomy tables in the store (wiki features/autonomy § Storage): kv
 * `autonomy-table:<scope_kind>:<scope_id>` holds the settings JSON, written by
 * compare-and-set on its `version`; every write appends a row to
 * `autonomy_changes` (the history and Undo). Reads are one primary-key lookup,
 * cached in this process and dropped on every write here (a second app, during
 * a deploy drain, sees another's write within `CACHE_MS`).
 *
 * Agents may tighten, never loosen (features/autonomy § Decisions 6): a write
 * that is not `isTighter` needs `mayLoosen`, which only an interactive person
 * session (their console or CLI) has; the routes decide that.
 */
import { DECIDE_IN_BROWSER } from '../authz/presence.js';
import type { Store } from '../../store/db.js';
import { changeProblem, defaultSettings, exceptionChanges, isOrgScope, loosening, normalizeSettings, OWNER_DO_ROWS, ownerDoAdded, ROW_LABELS, tableOf, type AutonomySettings, type Preset, type Row } from '../../domain/autonomy.js';
import { ValidationError } from '../errors.js';

export type Scope = AutonomySettings['scope'];
export const tableKey = (scope: Scope) => `autonomy-table:${scope.kind}:${scope.id}`;
/** How long a cached table may serve without a re-read (bounds another app's write being unseen). */
export const CACHE_MS = 1_000;

/** A write that would loosen, by someone who may only tighten (403 at the routes). */
export class LooseningRefused extends Error {
  /** A token's or an agent's: the person loosens it in their browser (presence.ts, #1816). */
  readonly code = DECIDE_IN_BROWSER;
  readonly status = 403;
  constructor(what: string) { super(`Only you can ${what}, from tavya in your browser; a token (the CLI, an app, or one an agent made) or an agent acting for you may only tighten it.`); }
}

/**
 * A Do on Security or Lending at an organization's or project's table by anyone but an owner of the organization in
 * their own session (features/autonomy § Decisions 2): never an agent, an admin, a card's shortcut or the migration.
 */
export class OwnerDoRefused extends Error {
  constructor(readonly rows: Row[]) {
    super(`Only an owner of the organization, from their own session, can let every member’s agent do ${rows.map((row) => ROW_LABELS[row]).join(' and ')} without a check.`);
  }
}

export interface ChangeRecord { version: number; before?: AutonomySettings; after: AutonomySettings; by: string; via: string; at: number }
export type ChangeListener = (scope: Scope, before: AutonomySettings, after: AutonomySettings) => void | Promise<void>;

export class AutonomyTables {
  private cache = new Map<string, { at: number; raw: string | undefined; settings: AutonomySettings }>();
  private listeners: ChangeListener[] = [];
  /** Default preset for a scope that has none stored (new people: Balanced; phase 4: the organization's choice). */
  constructor(private store: Pick<Store, 'kvGet' | 'kvCompareAndSet' | 'appendAutonomyChange' | 'autonomyChanges'>,
    private options: { defaultPreset?: (scope: Scope) => Preset; now?: () => number;
      /** A scope with no stored table but older settings that say more (a person's browser before Autonomy): judged by them, never looser. */
      fallback?: (scope: Scope) => Promise<AutonomySettings | undefined>;
      /**
       * A Stop kept elsewhere by an older release (the browser's record, written by a release draining beside this
       * one): read beside every re-read of the table, honoured at once and moved into it (never as a Resume).
       */
      legacyStop?: { read(scope: Scope): Promise<AutonomySettings['stopped'] | undefined>; clear(scope: Scope): Promise<void> } } = {}) {}

  onChange(listener: ChangeListener): () => void {
    this.listeners.push(listener);
    return () => { this.listeners = this.listeners.filter((l) => l !== listener); };
  }

  private now() { return this.options.now?.() ?? Date.now(); }

  /** The scope's settings (a missing row: the default preset, version 0). */
  async get(scope: Scope): Promise<AutonomySettings> {
    const key = tableKey(scope);
    const cached = this.cache.get(key);
    if (cached && this.now() - cached.at < CACHE_MS) return cached.settings;
    const [raw, stop] = await Promise.all([this.store.kvGet(key), this.readLegacyStop(scope)]);
    let settings: AutonomySettings | undefined;
    if (raw === undefined && this.options.fallback) {
      const legacy = await this.options.fallback(scope).catch(() => defaultSettings(scope, 'careful'));
      if (legacy) { settings = Object.freeze({ ...legacy, version: 0 }); this.cache.set(key, { at: this.now(), raw, settings }); }
    }
    settings ??= this.remember(key, raw, scope).settings;
    return stop ? this.absorbLegacyStop(scope, stop, settings) : settings;
  }

  private readLegacyStop(scope: Scope) {
    return this.options.legacyStop ? this.options.legacyStop.read(scope).catch(() => undefined) : Promise.resolve(undefined);
  }

  /**
   * Stop all found in an older release's record: the table takes it (a tightening, recorded in History), then the
   * record lets it go. Whatever fails, the Stop stands for this read: the emergency switch is never lost.
   */
  private async absorbLegacyStop(scope: Scope, stop: NonNullable<AutonomySettings['stopped']>, settings: AutonomySettings): Promise<AutonomySettings> {
    try {
      const { after } = await this.change(scope, (draft) => { draft.stopped = draft.stopped ?? stop; },
        { by: 'migration', via: 'migration', mayLoosen: false });
      await this.options.legacyStop!.clear(scope);
      return after;
    } catch (error) {
      console.warn('[autonomy] moving a Stop into the table failed:', error instanceof Error ? error.message : String(error));
      return settings.stopped ? settings : Object.freeze({ ...settings, stopped: stop });
    }
  }

  /** The scope's settings only when it has a stored table (a project without one adds nothing to its organization's). Cached as `get`. */
  async getStored(scope: Scope): Promise<AutonomySettings | undefined> {
    const key = tableKey(scope);
    const cached = this.cache.get(key);
    if (cached && this.now() - cached.at < CACHE_MS) return cached.raw === undefined || cached.settings.inherit ? undefined : cached.settings;
    const entry = this.remember(key, await this.store.kvGet(key), scope);
    return entry.raw === undefined || entry.settings.inherit ? undefined : entry.settings;
  }

  /** Whether the scope has a stored table (a person who never had one gets the default). */
  async stored(scope: Scope): Promise<boolean> { return (await this.store.kvGet(tableKey(scope))) !== undefined; }

  /** Drop what this process cached (another process wrote; tests). */
  forget(scope?: Scope): void { if (scope) this.cache.delete(tableKey(scope)); else this.cache.clear(); }

  private remember(key: string, raw: string | undefined, scope: Scope) {
    let settings: AutonomySettings;
    try { settings = raw ? normalizeSettings(JSON.parse(raw), scope) : defaultSettings(scope, this.options.defaultPreset?.(scope)); }
    catch { settings = defaultSettings(scope, 'careful'); /* unreadable: the strictest, never looser */ }
    Object.freeze(settings);
    const entry = { at: this.now(), raw, settings };
    this.cache.set(key, entry);
    return entry;
  }

  /**
   * Change a scope's table: `edit` returns the new settings (from a copy).
   * Refused (`LooseningRefused`) when it loosens and `mayLoosen` is false.
   * Compare-and-set on the stored JSON; retried on a concurrent write.
   * `expectVersion`: refuse if the table moved on since the caller read it (Undo).
   */
  async change(scope: Scope, edit: (settings: AutonomySettings) => AutonomySettings | void,
    who: { by: string; via: string; mayLoosen: boolean; expectVersion?: number; force?: boolean; restoring?: boolean;
      /** An owner of the organization, interactively: may set Do on Security or Lending of an organization's or project's table. */
      ownerDo?: boolean;
      /** A project's organization runs itself: its Full is then no loosening of its own (`loosening`'s option). */
      organizationRunsItself?: boolean }): Promise<{ before: AutonomySettings; after: AutonomySettings; changed: boolean }> {
    const key = tableKey(scope);
    // A Stop still in an older release's record is the table's first (so a Resume here ends it everywhere).
    if (who.via !== 'migration') {
      const stop = await this.readLegacyStop(scope);
      if (stop) await this.absorbLegacyStop(scope, stop, defaultSettings(scope, 'careful'));
    }
    for (let attempt = 0; attempt < 8; attempt++) {
      const raw = await this.store.kvGet(key);
      const legacy = raw === undefined && this.options.fallback ? await this.options.fallback(scope).catch(() => defaultSettings(scope, 'careful')) : undefined;
      const before = legacy ? { ...legacy, version: 0 } : this.remember(key, raw, scope).settings;
      if (who.expectVersion !== undefined && before.version !== who.expectVersion)
        throw new ValidationError('Your autonomy settings changed since; nothing was undone');
      const draft = structuredClone(before) as AutonomySettings;
      const edited = normalizeSettings(edit(draft) ?? draft, scope);
      if (!who.force && JSON.stringify({ ...edited, version: 0, updatedAt: 0, updatedBy: '' }) === JSON.stringify({ ...before, version: 0, updatedAt: 0, updatedBy: '' }))
        return { before, after: before, changed: false };
      // Bounded before it is judged (plausible keys, at most 300 exceptions, an agent's change at most 20 of them), then judged once.
      const problem = changeProblem(before, edited, { mayLoosen: who.mayLoosen, restoring: !!who.restoring, migrating: who.via === 'migration' });
      if (problem) throw new ValidationError(problem);
      // A project with no table of its own follows its organization: judged so (its Full would make it run itself).
      const judged = raw === undefined && !legacy && scope.kind === 'project' ? { ...before, inherit: true as const } : before;
      const looser = who.mayLoosen ? undefined : loosening(judged, edited, { organizationRunsItself: !!who.organizationRunsItself });
      if (looser) throw new LooseningRefused(looser);
      const ownerOnly = ownerDoAdded(before, edited);
      if (ownerOnly.length && !who.ownerDo) throw new OwnerDoRefused(ownerOnly);
      // Who backs a Do on Security or Lending, per cell: the owner who set it (kept while it stays; gone with it). An
      // exception's Do is backed by its own `by`.
      if (isOrgScope(scope.kind)) {
        const owner = who.by.replace(/^user:/, '');
        const was = tableOf(before), now = tableOf(edited);
        const backed: NonNullable<AutonomySettings['backedBy']> = {};
        for (const row of OWNER_DO_ROWS as Array<'security' | 'lending'>) {
          if (now[row] !== 'do') continue;
          const kept = was[row] === 'do' ? before.backedBy?.[row] : owner;
          if (kept) backed[row] = kept;
        }
        if (Object.keys(backed).length) edited.backedBy = backed; else delete edited.backedBy;
        const added = new Set(exceptionChanges(before, edited).added);
        edited.exceptions = edited.exceptions.map((e) => added.has(e) && e.cell === 'do' && !e.by ? { ...e, by: who.by } : e);
      }
      const after: AutonomySettings = { ...edited, version: before.version + 1, updatedAt: this.now(), updatedBy: who.by };
      const json = JSON.stringify(after);
      if (!(await this.store.kvCompareAndSet(key, raw, json))) continue;
      this.remember(key, json, scope);
      // The first table written from older settings records them as its "before" (Undo returns to them).
      const beforeJson = raw ?? (legacy ? JSON.stringify(before) : undefined);
      await this.store.appendAutonomyChange({ scopeKind: scope.kind, scopeId: scope.id, version: after.version,
        ...(beforeJson ? { before: beforeJson } : {}), after: json, by: who.by, via: who.via, at: after.updatedAt });
      for (const listener of this.listeners) await Promise.resolve(listener(scope, before, after)).catch((error) =>
        console.warn('[autonomy] a listener failed:', error instanceof Error ? error.message : String(error)));
      return { before, after, changed: true };
    }
    throw new ValidationError('Your autonomy settings kept changing meanwhile; try again');
  }

  /** The change history, newest first. */
  async history(scope: Scope, limit = 50): Promise<ChangeRecord[]> {
    return (await this.store.autonomyChanges(scope.kind, scope.id, { limit })).map((row) => this.record(scope, row));
  }

  private record(scope: Scope, row: { version: number; before?: string; after: string; by: string; via: string; at: number }): ChangeRecord {
    const parse = (text: string) => { try { return normalizeSettings(JSON.parse(text), scope); } catch { return defaultSettings(scope, 'careful'); } };
    return { version: row.version, ...(row.before ? { before: parse(row.before) } : {}), after: parse(row.after), by: row.by, via: row.via, at: row.at };
  }

  /**
   * Undo version `version`: back to what it replaced, if nobody changed the
   * table since. An undo that loosens (undoing a tightening) needs `mayLoosen`.
   */
  async undo(scope: Scope, version: number, who: { by: string; mayLoosen: boolean; ownerDo?: boolean }) {
    const [row] = await this.store.autonomyChanges(scope.kind, scope.id, { version });
    if (!row) throw new ValidationError(`No change ${version} to undo`);
    const change = this.record(scope, row);
    const back = change.before ?? defaultSettings(scope, this.options.defaultPreset?.(scope));
    return this.change(scope, () => ({ ...back }), { by: who.by, via: 'undo', mayLoosen: who.mayLoosen, ownerDo: !!who.ownerDo, expectVersion: version, force: true, restoring: true });
  }
}
