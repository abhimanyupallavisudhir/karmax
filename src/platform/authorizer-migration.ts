import type { Store } from '../store/db.js';
import { beforeMemoryWording } from '../domain/memory-tools.js';
import type { KarmaxApi } from './api.js';
import type { TokenAuthority } from './tokens.js';
import type { Capability } from './capabilities.js';
import { AUTONOMY_KEY, AUTONOMY_WIKI_PATH, autonomyJudgeTitle, autonomyWikiPage, type AutonomyScope, type ProjectAutonomy } from '../domain/autonomous-projects.js';
import { AVATAR_CALL_PREFIX, type AvatarCall } from '../domain/avatar-calls.js';
import { BRAND } from '../domain/brand.js';
import { judgeTasks } from './judge-migration.js';
import { avatarTitle } from './avatar-decisions.js';

/**
 * The agent that approves requests for a person is an "Authorizer" (task #1364,
 * 2026-12-09; wiki features/avatars § Words). It was "Avatār" until #1316
 * (2026-12-07), then "authorized agent". The product's text says the new word
 * from the release on; this renames what tavya itself wrote into stored records
 * in either old word and is still its default, untouched, once:
 *
 * - the title of the judge an autonomous project or organization installed
 *   ("Project authorized agent", "Organization Avatār"…, `autonomyJudgeTitle`);
 * - the title of an Authorizer's decide task still under way ("Authorized
 *   agent: #1190 may use …", `avatarTitle`), and the title its call record keeps
 *   to call it again;
 * - the `autonomy` page it wrote into that project's or organization's wiki
 *   (`autonomyWikiPage`), which every task there inlines.
 *
 * Exact matches only: a title or page anyone edited is theirs and stays. Judges'
 * prompts never said the word, and finished tasks keep their history (a
 * decision task's title, a message, a notice). An install that never ran
 * #1316's migration is caught up from "Avatār" in the same pass. The titles are
 * rewritten at boot before the gateway listens (`renameAuthorizerTitles`); the
 * pages after it, as a startup job (`renameAuthorizerWikiPages`), since a
 * project wiki may publish to GitHub. Each is marked done only when nothing
 * failed, so a later boot finishes what is left; running either again changes
 * nothing (idempotent).
 */
export const AUTHORIZER_TITLES_MIGRATION_KEY = 'migration:authorizer-titles:v1';
export const AUTHORIZER_PAGES_MIGRATION_KEY = 'migration:authorizer-pages:v1';

/** The new word, as the defaults say it. */
const NEW_WORD = 'Authorizer';
/** The old words, newest first, as tavya's defaults spelled them mid-sentence. */
export const FORMER_WORDS = ['authorized agent', 'Avatār'] as const;
/** What a default read in an old word (its one sentence naming the judge). */
export const inFormerWord = (text: string, word: (typeof FORMER_WORDS)[number]) => text.replaceAll(NEW_WORD, word);
/** The autonomy judge titles in the old words. */
const formerJudgeTitles = (scope: AutonomyScope) => FORMER_WORDS.map((word) => inFormerWord(autonomyJudgeTitle(scope), word));
/** A decide task's title prefix in the old words ("Authorized agent: ", "Avatār: "). */
const FORMER_DECIDE_PREFIXES = ['Authorized agent: ', 'Avatār: '];

export interface AuthorizerTitlesReport {
  at: number;
  tasks: Array<{ taskId: string; projectId: string; from: string; to: string }>;
  /** Decide calls whose kept title (for calling again) took the new word. */
  calls: string[];
  failures: string[];
}
export interface AuthorizerPagesReport { at: number; pages: Array<{ scope: 'project' | 'organization'; id: string; path: string }>; failures: string[] }

const finished = (status: string | undefined) => status === 'done' || status === 'cancelled' || status === 'failed';
/** A decide task's title in the new word, or undefined when it is not one tavya wrote in an old word. */
const renamedDecideTitle = (title: string | undefined) => {
  const prefix = title ? FORMER_DECIDE_PREFIXES.find((candidate) => title.startsWith(candidate)) : undefined;
  return prefix ? avatarTitle(title!.slice(prefix.length)) : undefined;
};

/** Titles tavya gave autonomy's judges and Authorizers' open decide tasks, untouched. */
export async function renameAuthorizerTitles(store: Store, options: { dryRun?: boolean; log?: (line: string) => void } = {}): Promise<AuthorizerTitlesReport | undefined> {
  const { dryRun = false, log = console.log } = options;
  if (!dryRun && await store.kvGet(AUTHORIZER_TITLES_MIGRATION_KEY)) return undefined;
  const report: AuthorizerTitlesReport = { at: Date.now(), tasks: [], calls: [], failures: [] };
  const rename = async (task: { id: string; projectId: string; title: string }, to: string) => {
    try {
      if (!dryRun) await store.setTaskTitle(task.id, to);
      report.tasks.push({ taskId: task.id, projectId: task.projectId, from: task.title, to });
    } catch (error) { report.failures.push(`task ${task.id}: ${(error as Error).message}`); }
  };

  for (const task of (await judgeTasks(store)).values()) {
    if (finished(task.lastView?.status)) continue;
    const scope = (['organization', 'project'] as const).find((candidate) => formerJudgeTitles(candidate).includes(task.title));
    if (scope) await rename(task, autonomyJudgeTitle(scope));
  }

  // An Authorizer's decide calls under way: its task's title, and the one its record keeps to call it again.
  for (const entry of await store.kvEntries(AVATAR_CALL_PREFIX)) {
    let call: AvatarCall;
    try { call = JSON.parse(entry.value) as AvatarCall; } catch { continue; }
    const fork = await store.getTask(call.forkTaskId);
    if (fork && !finished(fork.lastView?.status)) {
      const to = renamedDecideTitle(fork.title);
      if (to) await rename(fork, to);
    }
    const title = renamedDecideTitle(call.title);
    if (!title) continue;
    try {
      if (!dryRun) await store.transaction(async () => {
        await store.lock(`kv:${entry.key}`);
        const raw = await store.kvGet(entry.key);
        if (!raw) return;
        const current = JSON.parse(raw) as AvatarCall;
        if (current.title === call.title) await store.kvSet(entry.key, JSON.stringify({ ...current, title }));
      });
      report.calls.push(call.forkTaskId);
    } catch (error) { report.failures.push(`call ${call.forkTaskId}: ${(error as Error).message}`); }
  }

  const failed = report.failures.length ? `, ${report.failures.length} failed` : '';
  const dry = dryRun ? ' (dry run)' : '';
  log(`  • Authorizer words: ${report.tasks.length} task title(s) and ${report.calls.length} decide call(s) renamed${failed}${dry}`);
  for (const change of report.tasks) log(`  • Authorizer words: task ${change.taskId} "${change.from}" → "${change.to}"${dry}`);
  for (const failure of report.failures) log(`  • Authorizer words: failed ${failure} (retried at the next boot)`);
  if (!dryRun && !report.failures.length) await store.kvSet(AUTHORIZER_TITLES_MIGRATION_KEY, JSON.stringify(report));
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
export async function renameAuthorizerWikiPages(deps: { store: Store; api: KarmaxApi; tokens: TokenAuthority },
  options: { dryRun?: boolean; log?: (line: string) => void } = {}): Promise<AuthorizerPagesReport | undefined> {
  const { store, api, tokens } = deps;
  const { dryRun = false, log = console.log } = options;
  if (!dryRun && await store.kvGet(AUTHORIZER_PAGES_MIGRATION_KEY)) return undefined;
  const report: AuthorizerPagesReport = { at: Date.now(), pages: [], failures: [] };
  for (const page of await autonomyPages(store)) {
    const caps: Capability[] = page.scope === 'project' ? ['project:read', 'skill:write'] : ['organization:read', 'organization:wiki:write'];
    const { token } = await tokens.mintPrincipal('system:migration', caps, page.scope === 'project' ? page.id : undefined, 10 * 60_000, page.organizationId);
    try {
      const read = await api.readWikiResolved(token, page.scope, page.id, AUTONOMY_WIKI_PATH, { mainline: true });
      const content = read && 'page' in read ? (read.page as { content?: string } | undefined)?.content : undefined;
      const current = autonomyWikiPage(page.autonomy, BRAND);
      // Untouched since: the defaults in an old word, before or after Memory was named.
      if (!content || content === current || !FORMER_WORDS.some((word) => [current, beforeMemoryWording(current)].some((text) => content === inFormerWord(text, word)))) continue;
      if (!dryRun) await api.saveWikiPageResolved(token, page.scope, page.id, { path: AUTONOMY_WIKI_PATH, content: current, kind: 'skill' }, { mainline: true });
      report.pages.push({ scope: page.scope, id: page.id, path: AUTONOMY_WIKI_PATH });
    } catch (error) {
      report.failures.push(`${page.scope} ${page.id}: ${(error as Error).message}`);
    } finally { await tokens.revoke(token).catch(() => undefined); }
  }
  const dry = dryRun ? ' (dry run)' : '';
  log(`  • Authorizer words: ${report.pages.length} autonomy wiki page(s) renamed${report.failures.length ? `, ${report.failures.length} failed` : ''}${dry}`);
  for (const page of report.pages) log(`  • Authorizer words: ${page.scope} ${page.id} wiki page ${page.path}${dry}`);
  for (const failure of report.failures) log(`  • Authorizer words: failed ${failure} (retried at the next boot)`);
  if (!dryRun && !report.failures.length) await store.kvSet(AUTHORIZER_PAGES_MIGRATION_KEY, JSON.stringify(report));
  return report;
}
