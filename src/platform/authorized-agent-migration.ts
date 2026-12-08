import type { Store } from '../store/db.js';
import type { KarmaxApi } from './api.js';
import type { TokenAuthority } from './tokens.js';
import type { Capability } from './capabilities.js';
import { AUTONOMY_KEY, AUTONOMY_WIKI_PATH, autonomyJudgeTitle, autonomyWikiPage, type AutonomyScope, type ProjectAutonomy } from '../domain/autonomous-projects.js';
import { BRAND } from '../domain/brand.js';
import { judgeTasks } from './judge-migration.js';

/**
 * "Avatār" became "authorized agent" (task #1316, 2026-12-07; wiki
 * features/avatars § Words). The product's text says the new word from the
 * release on; this renames what tavya itself wrote into stored records and is
 * still its default, untouched, once:
 *
 * - the title of the judge an autonomous project or organization installed
 *   ("Project Avatār" / "Organization Avatār", `autonomyJudgeTitle`);
 * - the `autonomy` page it wrote into that project's or organization's wiki
 *   (`autonomyWikiPage`), which every task there inlines.
 *
 * Exact matches only: a title or page anyone edited is theirs and stays. Judges'
 * prompts never said the word, and finished tasks keep their history (a
 * decision task's title, a message, a notice). The titles are rewritten at boot
 * before the gateway listens (`renameAvatarTitles`); the pages after it, as a
 * startup job (`renameAvatarWikiPages`), since a project wiki may publish to
 * GitHub. Each is marked done only when nothing failed, so a later boot finishes
 * what is left; running either again changes nothing (idempotent).
 */
export const AVATAR_TITLES_MIGRATION_KEY = 'migration:authorized-agent-titles:v1';
export const AVATAR_PAGES_MIGRATION_KEY = 'migration:authorized-agent-pages:v1';

/** The old word, in the defaults tavya wrote before the rename. */
const OLD_WORD = 'Avatār';
const NEW_WORD = 'authorized agent';
/** What a default read before the rename (its one sentence naming the judge). */
export const beforeRename = (text: string) => text.replaceAll(NEW_WORD, OLD_WORD);
/** The autonomy titles before the rename. */
const OLD_TITLES: Record<AutonomyScope, string> = { organization: 'Organization Avatār', project: 'Project Avatār' };

export interface AvatarTitlesReport { at: number; tasks: Array<{ taskId: string; projectId: string; from: string; to: string }>; failures: string[] }
export interface AvatarPagesReport { at: number; pages: Array<{ scope: 'project' | 'organization'; id: string; path: string }>; failures: string[] }

const finished = (status: string | undefined) => status === 'done' || status === 'cancelled' || status === 'failed';

/** Titles of judges an autonomous project or organization installed, untouched. */
export async function renameAvatarTitles(store: Store, options: { dryRun?: boolean; log?: (line: string) => void } = {}): Promise<AvatarTitlesReport | undefined> {
  const { dryRun = false, log = console.log } = options;
  if (!dryRun && await store.kvGet(AVATAR_TITLES_MIGRATION_KEY)) return undefined;
  const report: AvatarTitlesReport = { at: Date.now(), tasks: [], failures: [] };
  for (const task of (await judgeTasks(store)).values()) {
    if (finished(task.lastView?.status)) continue;
    const was = (Object.entries(OLD_TITLES) as Array<[AutonomyScope, string]>).find(([, title]) => title === task.title);
    if (!was) continue;
    const to = autonomyJudgeTitle(was[0]);
    try {
      if (!dryRun) await store.setTaskTitle(task.id, to);
      report.tasks.push({ taskId: task.id, projectId: task.projectId, from: task.title, to });
    } catch (error) { report.failures.push(`task ${task.id}: ${(error as Error).message}`); }
  }
  log(`  • Authorized agent words: ${report.tasks.length} judge title(s) renamed${report.failures.length ? `, ${report.failures.length} failed` : ''}${dryRun ? ' (dry run)' : ''}`);
  for (const change of report.tasks) log(`  • Authorized agent words: task ${change.taskId} "${change.from}" → "${change.to}"${dryRun ? ' (dry run)' : ''}`);
  for (const failure of report.failures) log(`  • Authorized agent words: failed ${failure} (retried at the next boot)`);
  if (!dryRun && !report.failures.length) await store.kvSet(AVATAR_TITLES_MIGRATION_KEY, JSON.stringify(report));
  return report;
}

/** Where tavya wrote an `autonomy` page: each autonomous project's record says. */
export async function autonomyPages(store: Store): Promise<Array<{ scope: 'project' | 'organization'; id: string; autonomy: AutonomyScope; organizationId: string }>> {
  const seen = new Map<string, { scope: 'project' | 'organization'; id: string; autonomy: AutonomyScope; organizationId: string }>();
  for (const { key, value } of await store.kvEntries(AUTONOMY_KEY(''))) {
    let record: ProjectAutonomy;
    try { record = JSON.parse(value) as ProjectAutonomy; } catch { continue; }
    const projectId = key.slice(AUTONOMY_KEY('').length);
    const project = await store.getProject(projectId);
    if (!project || !record.wikiPage || record.wikiPage.path !== AUTONOMY_WIKI_PATH) continue;
    const organizationId = project.organizationId ?? 'org_personal';
    const id = record.wikiPage.scope === 'organization' ? organizationId : projectId;
    // An organization's page covers its projects; it was written for the organization's autonomy.
    const autonomy: AutonomyScope = record.wikiPage.scope === 'organization' ? 'organization' : record.scope;
    seen.set(`${record.wikiPage.scope}:${id}`, { scope: record.wikiPage.scope, id, autonomy, organizationId });
  }
  return [...seen.values()];
}

/** The `autonomy` pages nobody edited take the new word. */
export async function renameAvatarWikiPages(deps: { store: Store; api: KarmaxApi; tokens: TokenAuthority },
  options: { dryRun?: boolean; log?: (line: string) => void } = {}): Promise<AvatarPagesReport | undefined> {
  const { store, api, tokens } = deps;
  const { dryRun = false, log = console.log } = options;
  if (!dryRun && await store.kvGet(AVATAR_PAGES_MIGRATION_KEY)) return undefined;
  const report: AvatarPagesReport = { at: Date.now(), pages: [], failures: [] };
  for (const page of await autonomyPages(store)) {
    const caps: Capability[] = page.scope === 'project' ? ['project:read', 'skill:write'] : ['organization:read', 'organization:wiki:write'];
    const { token } = await tokens.mintPrincipal('system:migration', caps, page.scope === 'project' ? page.id : undefined, 10 * 60_000, page.organizationId);
    try {
      const read = await api.readWikiResolved(token, page.scope, page.id, AUTONOMY_WIKI_PATH, { mainline: true });
      const content = read && 'page' in read ? (read.page as { content?: string } | undefined)?.content : undefined;
      const current = autonomyWikiPage(page.autonomy, BRAND);
      if (!content || content === current || content !== beforeRename(current)) continue;
      if (!dryRun) await api.saveWikiPageResolved(token, page.scope, page.id, { path: AUTONOMY_WIKI_PATH, content: current, kind: 'skill' }, { mainline: true });
      report.pages.push({ scope: page.scope, id: page.id, path: AUTONOMY_WIKI_PATH });
    } catch (error) {
      report.failures.push(`${page.scope} ${page.id}: ${(error as Error).message}`);
    } finally { await tokens.revoke(token).catch(() => undefined); }
  }
  log(`  • Authorized agent words: ${report.pages.length} autonomy wiki page(s) renamed${report.failures.length ? `, ${report.failures.length} failed` : ''}${dryRun ? ' (dry run)' : ''}`);
  for (const page of report.pages) log(`  • Authorized agent words: ${page.scope} ${page.id} wiki page ${page.path}${dryRun ? ' (dry run)' : ''}`);
  for (const failure of report.failures) log(`  • Authorized agent words: failed ${failure} (retried at the next boot)`);
  if (!dryRun && !report.failures.length) await store.kvSet(AVATAR_PAGES_MIGRATION_KEY, JSON.stringify(report));
  return report;
}
