import type { Store } from '../store/db.js';
import type { SqlDatabase } from '../store/sql.js';
import { runAudienceAsync, taskPerson } from '../store/task-audience.js';
import { convertLinkToLatest, fileLinkAt, fileLinksTableExists, legacyFileLinks, LINKS_TO_LATEST_FIRST_RUN, LINKS_TO_LATEST_MARKER, LINKS_TO_LATEST_UNDECIDED } from '../store/file-shares.js';
import { FileNotFoundError, type ProjectFiles } from '../world/project-files.js';

/**
 * The owner's public links become Latest, once, at cut-over (wiki
 * features/project-files § Sharing, "The owner's links"; planned/files-drive
 * D11). Until the `file_links` table every public link was a snapshot; from it
 * a new link is Latest by default. The owner asked that their own existing
 * links share the current version too, so after `migrateFileShares` has moved
 * every key/value link into `file_links` as a snapshot (same id, same URL),
 * this turns each of the owner's (`convertsToLatest`: their own, and their tasks'
 * agents') into a Latest link in place — when its path is still there as the
 * same kind of thing (a file, a folder). A path gone since (deleted, or moved:
 * the activity log that could follow it starts on release day) stays a
 * snapshot, so the link keeps showing what it showed; so does one whose path
 * already has a Latest link. No URL stops working. Everyone else's stay
 * snapshots, with "Share latest instead" in the dialog.
 *
 * It needs the project's Files to tell whether a path is there, so it runs at
 * boot beside them (src/main.ts), not inside the SQL migration; a kv marker
 * makes it run to the end once. It converts only the links there at its first
 * run (their ids, recorded then: `LINKS_TO_LATEST_FIRST_RUN`). A path it could
 * not read (GitHub not answering) is left for the next boot, and the marker
 * with it; that boot retries only the links it couldn't read
 * (`LINKS_TO_LATEST_UNDECIDED`), so a snapshot someone shares after the first
 * run (Share this version) stays one, and so does a link whose file was
 * missing even if something arrives at its path later. Each change is
 * audited (`files.share.convert-latest`), and undone by `revertLinksToLatest`,
 * which `revertFileShares` runs first.
 */

/**
 * Whose links are converted: the owner's. Decided 2026-12-15 by the CEO
 * relaying the owner ("make at least my shared files the Latest"). A constant
 * on purpose: a one-time decision about links that already exist, not a rule
 * anyone should change from settings.
 */
export const LATEST_LINKS_OWNER = 'user:rnw6LK4lWEoSSMKl2PLMqw4MadjJSzBz';

/** Who made a link, as `convertsToLatest` reads it. */
export interface LinkCreator {
  /** `user:<id>`, `task-agent:<taskId>:<role>`, or nothing (made before links recorded it). */
  createdBy?: string;
  /** For a `task-agent:` creator: the person its task acts for (`user:<id>`), when it resolves (`creatorOf`). */
  actsFor?: string;
}

/**
 * The one predicate: whether a link counts as the owner's, and so becomes
 * Latest — one the owner made, or one an agent made in a task that acts for
 * the owner (its creator, followed back through the tasks and authorized
 * agents that created it to a person: `@creator`'s walk, `taskPerson`). So the
 * agents of tasks the owner created count, and so do those of tasks their agents created,
 * the CEO's own among them; a task in the owner's organizations that acts for someone
 * else does not (the CEO, 2026-12-17).
 */
export function convertsToLatest(creator: LinkCreator): boolean {
  if (creator.createdBy === LATEST_LINKS_OWNER) return true;
  return !!creator.createdBy?.startsWith('task-agent:') && creator.actsFor === LATEST_LINKS_OWNER;
}

/** The task a `task-agent:<taskId>:<role>` creator names. */
export function creatorTask(createdBy: string | undefined): string | undefined {
  return /^task-agent:([^:]+):/.exec(createdBy ?? '')?.[1];
}

/** What a link's creator is: a person, an agent of a task (and whom that task acts for, `unresolved` when nobody: the task is gone, or its chain ends without a person), or something else. */
export type CreatorKind = { kind: 'user' } | { kind: 'agent'; actsFor?: string } | { kind: 'other' };

/** Resolves who a link's creator is, reading only (the tasks table). */
export async function creatorOf(db: SqlDatabase, createdBy: string | undefined): Promise<CreatorKind> {
  if (createdBy?.startsWith('user:')) return { kind: 'user' };
  const task = creatorTask(createdBy);
  if (!task) return { kind: 'other' };
  const person = await runAudienceAsync(taskPerson(task), async (sql, params) => db.prepare(sql).all(...params));
  return { kind: 'agent', ...(person ? { actsFor: `user:${person}` } : {}) };
}

/** A link's path now: there as the same kind of thing, gone (or another kind now), or unknown (it could not be read). */
export type PathState = 'there' | 'missing' | 'unknown';
export type PathCheck = (link: { projectId: string; path: string; nodeKind: string }) => Promise<PathState>;

/** Whether a link's path is in its project's Files now (the default view, data included), as the same kind of thing. */
export function filesPathCheck(store: Pick<Store, 'getProject'>, files: Pick<ProjectFiles, 'stat'>): PathCheck {
  return async (link) => {
    if (!(await store.getProject(link.projectId))) return 'missing';
    try {
      const node = await files.stat(link.projectId, link.path, { data: true, view: { kind: 'default' } });
      return node.kind === link.nodeKind ? 'there' : 'missing';
    } catch (error) {
      return error instanceof FileNotFoundError ? 'missing' : 'unknown';
    }
  };
}

export interface LinksToLatestCounts {
  /** The owner's own links made Latest, in place. */
  converted: number;
  /** Links made by agents of tasks acting for the owner, made Latest in place. */
  convertedViaAgents: number;
  /** The owner's links left snapshots: their path is gone (or holds another kind of thing). */
  missing: number;
  /** The owner's links left snapshots because their path already has a Latest link (both kept). */
  latestThere: number;
  /** Agents' links whose task cannot be resolved to a person (gone, or no person at the end of its chain): left snapshots. */
  unresolved: number;
  /** The owner's links whose path could not be read: left for the next boot. */
  unreadable: number;
  /** Everyone else's live snapshot links, left as they are. */
  others: number;
}

type Row = { id: string; projectId: string; path: string; nodeKind: string; createdBy: string | null };

/**
 * The boot step. Answers its counts, or nothing when it has already run to the
 * end (the marker): then it reads, changes and logs nothing. Each link it
 * leaves a snapshot for a reason of the owner's (path gone, a Latest link
 * there, unreadable) or because its task cannot be resolved is listed in the
 * log by project and path, never by its id (the URL's secret).
 */
export async function convertOwnerLinksToLatest(deps: {
  store: Pick<Store, 'db' | 'kvGet' | 'kvSet' | 'kvDelete' | 'kvEntries' | 'appendAudit'>;
  check: PathCheck;
  log: (line: string) => void;
  now?: () => number;
}): Promise<LinksToLatestCounts | undefined> {
  const { store, check, log } = deps;
  const now = deps.now ?? Date.now;
  if (await store.kvGet(LINKS_TO_LATEST_MARKER)) return undefined;
  const live = await store.db.prepare("SELECT id, projectId, path, nodeKind, createdBy FROM file_links WHERE kind = 'snapshot' AND endedAt IS NULL ORDER BY createdAt, id")
    .all() as Row[];
  // Only the links there at the first run: recorded once, kept for ever (a rollback's undo leaves it), so a later boot that
  // retries what it could not read never touches a version someone shared since (Share this version).
  const recorded = await store.kvGet(LINKS_TO_LATEST_FIRST_RUN);
  const first = new Set<string>(recorded ? JSON.parse(recorded) as string[] : live.map((link) => link.id));
  if (!recorded) await store.kvSet(LINKS_TO_LATEST_FIRST_RUN, JSON.stringify([...first]));
  // Of those, only the ones not decided yet: a later run retries what it couldn't read, never a link it found missing.
  const undecidedKept = await store.kvGet(LINKS_TO_LATEST_UNDECIDED);
  const undecided = undecidedKept ? new Set<string>(JSON.parse(undecidedKept) as string[]) : first;
  const links = live.filter((link) => first.has(link.id) && undecided.has(link.id));
  const unread: string[] = [];
  const counts: LinksToLatestCounts = { converted: 0, convertedViaAgents: 0, missing: 0, latestThere: 0, unresolved: 0, unreadable: 0, others: 0 };
  for (const link of links) {
    const createdBy = link.createdBy ?? undefined;
    const where = `${link.projectId}:${link.path}`;
    const creator = await creatorOf(store.db, createdBy);
    const actsFor = creator.kind === 'agent' ? creator.actsFor : undefined;
    if (!convertsToLatest({ createdBy, ...(actsFor ? { actsFor } : {}) })) {
      if (creator.kind === 'agent' && !actsFor) {
        counts.unresolved++;
        log(`file links: the link to ${where} stays a snapshot: its task (${creatorTask(createdBy)}) acts for nobody that can be found`);
      } else counts.others++;
      continue;
    }
    const state = await check(link);
    if (state === 'missing') {
      counts.missing++;
      log(`file links: the owner's link to ${where} stays a snapshot: no ${link.nodeKind === 'directory' ? 'folder' : 'file'} is there now`);
      continue;
    }
    if (state === 'unknown') {
      counts.unreadable++;
      unread.push(link.id);
      log(`file links: couldn't read ${where}; its link stays a snapshot until the next boot`);
      continue;
    }
    const outcome = await convertLinkToLatest(store.db, store, link.id);
    if (outcome === 'latest-there') {
      counts.latestThere++;
      log(`file links: the owner's link to ${where} stays a snapshot: that path has a Latest link already`);
    }
    if (outcome !== 'converted') continue;
    if (creator.kind === 'agent') counts.convertedViaAgents++; else counts.converted++;
    // Its path and project, never its id: that is the link's secret.
    await store.appendAudit({ principalId: 'system:migration', action: 'files.share.convert-latest', scopeKey: `project:${link.projectId}`,
      detail: { path: link.path, ...(creator.kind === 'agent' ? { via: 'agent', task: creatorTask(createdBy) } : {}) } });
  }
  log(`file links: the owner's links to Latest — converted ${counts.converted} of their own and ${counts.convertedViaAgents} of their tasks' agents; `
    + `kept as snapshots: path gone ${counts.missing}, a Latest link there ${counts.latestThere}, task not found ${counts.unresolved}, unreadable ${counts.unreadable}; `
    + `other people's, left as snapshots ${counts.others}`);
  await store.kvSet(LINKS_TO_LATEST_UNDECIDED, JSON.stringify(unread));
  if (!counts.unreadable) await store.kvSet(LINKS_TO_LATEST_MARKER, JSON.stringify({ at: now(), ...counts }));
  return counts;
}

export { revertLinksToLatest as revertOwnerLinksToLatest } from '../store/file-shares.js';

/** What the conversion would do on a database as it is now, in numbers and organization ids only (no people, no paths, no link ids). */
export interface LinksToLatestReport {
  /** The live snapshot links read: key/value records (a release before `file_links`) and rows of `file_links`. */
  read: { keyValue: number; table: number };
  /** The owner's links: made by the owner (`user`) or by agents of tasks acting for them (`viaAgents`). */
  owner: Record<'user' | 'viaAgents', { wouldConvert: number; missing: number; latestThere: number; unreadable: number; unchecked: number }>;
  /** Agents' links whose task cannot be resolved to a person: they stay snapshots. */
  unresolvedAgentLinks: { total: number; byOrganization: Record<string, number> };
  /** Everyone else's links, which stay snapshots: by organization and by creator kind. */
  others: { total: number; byKind: Record<'user' | 'agent' | 'other', number>; byOrganization: Record<string, Record<'user' | 'agent' | 'other', number>> };
}

/**
 * The dry run of `convertOwnerLinksToLatest`, by the same rule
 * (`convertsToLatest`, `creatorOf`, the same path check), over the key/value
 * records as tavya.io holds them before `file_links`, and the table's live
 * snapshot rows where it exists. It only reads (src/scripts/file-links-latest-report.ts
 * opens the database read-only). Without `check` paths are not looked at
 * (`unchecked`).
 */
export async function reportLinksToLatest(deps: { db: SqlDatabase; kv: Pick<Store, 'kvEntries' | 'kvGet'>; check?: PathCheck }): Promise<LinksToLatestReport> {
  const { db, check } = deps;
  const legacy = await legacyFileLinks(deps.kv);
  const table = await fileLinksTableExists(db);
  const seen = new Set(legacy.map((link) => link.id));
  const rows = table ? (await db.prepare("SELECT id, projectId, path, nodeKind, createdBy FROM file_links WHERE kind = 'snapshot' AND endedAt IS NULL").all() as Row[])
    .filter((row) => !seen.has(row.id)) : [];
  const links = [...legacy.map((link) => ({ ...link, createdBy: link.createdBy ?? null })), ...rows];
  const organizations = new Map((await db.prepare("SELECT id, COALESCE(organizationId, 'org_personal') AS organizationId FROM projects").all() as Array<{ id: string; organizationId: string }>)
    .map((project) => [project.id, project.organizationId]));
  const empty = () => ({ wouldConvert: 0, missing: 0, latestThere: 0, unreadable: 0, unchecked: 0 });
  const report: LinksToLatestReport = { read: { keyValue: legacy.length, table: rows.length }, owner: { user: empty(), viaAgents: empty() },
    unresolvedAgentLinks: { total: 0, byOrganization: {} }, others: { total: 0, byKind: { user: 0, agent: 0, other: 0 }, byOrganization: {} } };
  for (const link of links) {
    const createdBy = link.createdBy ?? undefined;
    const organization = organizations.get(link.projectId) ?? '(project gone)';
    const creator = await creatorOf(db, createdBy);
    const actsFor = creator.kind === 'agent' ? creator.actsFor : undefined;
    if (!convertsToLatest({ createdBy, ...(actsFor ? { actsFor } : {}) })) {
      if (creator.kind === 'agent' && !actsFor) {
        report.unresolvedAgentLinks.total++;
        report.unresolvedAgentLinks.byOrganization[organization] = (report.unresolvedAgentLinks.byOrganization[organization] ?? 0) + 1;
        continue;
      }
      report.others.total++;
      report.others.byKind[creator.kind]++;
      const counts = report.others.byOrganization[organization] ??= { user: 0, agent: 0, other: 0 };
      counts[creator.kind]++;
      continue;
    }
    const owner = report.owner[creator.kind === 'agent' ? 'viaAgents' : 'user'];
    if (!check) { owner.unchecked++; continue; }
    const state = await check(link);
    if (state === 'missing') owner.missing++;
    else if (state === 'unknown') owner.unreadable++;
    else if (table && await fileLinkAt(db, link.projectId, link.path, 'latest')) owner.latestThere++;
    else owner.wouldConvert++;
  }
  return report;
}
