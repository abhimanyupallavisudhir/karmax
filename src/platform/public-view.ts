/**
 * What anyone may read of a public organization or project (wiki
 * features/public-projects): projections built field by field from what is
 * stored, never a member's view with things taken out.
 *
 * Tasks: every one but drafts (and those held for an approval, drafts too).
 * One with no execution of its own — waiting for its trigger, or a repeatable
 * series — shows only what its row needs: whether it repeats, that it waits,
 * and its schedule triggers' timing; never its prompt, its other triggers
 * (other tasks, events and their filters) or any other parameter.
 *
 * Every read here first asks the permission engine `public-read` for the
 * public principal (src/platform/authz/rules/public.ts) and answers `undefined`
 * when it is refused — the routes turn that into the same 404 a resource that
 * does not exist gets. Nothing here holds a token, reads a session, asks a
 * workflow or opens a world: a public reader reaches only stored projections,
 * saved Review artifacts, the default branches' files and the canonical wikis,
 * so anonymous traffic can never wake a sandbox or replay a history.
 */
import { isSeries, normalizeTriggers, taskUnstarted, type ScheduleTrigger } from '../domain/triggers.js';
import { parseQuery } from '../domain/query-language.js';
import { evaluateQuery, pageOfResult, fieldCatalogue, type EvalResult } from '../domain/search.js';
import { hiddenTaskFile } from '../domain/task-files.js';
import type { Message, Organization, Project, ReviewInfo, TaskQuery, TaskRecord, TaskView } from '../domain/types.js';
import type { TodoRow } from '../domain/todos.js';
import { slugify, type Store } from '../store/db.js';
import { PUBLIC_PRINCIPAL, PUBLIC_READ, type AuthorizationEngine, type Scope } from './authz/index.js';
import { statusNowKey } from './task-todos.js';

/** How the public reader sees an organization: its name, its public projects, and whether its wiki is public. */
export interface PublicOrganization { id: string; slug: string; name: string; wiki: boolean; projects: PublicProject[] }
/** Its name and address; never settings, repositories, environment, members or computers. */
export interface PublicProject { id: string; slug: string; name: string; organizationId: string }

/** A field a public search may filter, sort or group by: only what a public row shows. */
const PUBLIC_FIELDS = new Set(['title', 'num', 'workflow', 'status', 'stage', 'priority', 'tag', 'tag-type', 'tag-topic',
  'created', 'updated', 'conversation', 'is', 'parent']);
/** Facets that read only public facts (`is:mine`, `is:asked`… read people; `is:triggered`, `is:blocked-on-deps` read triggers a row leaves out). */
const PUBLIC_FACETS = new Set(['open', 'done', 'archived', 'active', 'waiting', 'blocked', 'failed', 'cancelled', 'escalated', 'folded', 'subtask', 'parent', 'pr', 'tagged', 'untagged', 'prioritized',
  'armed', 'scheduled', 'recurring', 'series', 'run']);

const EMAIL = /[^\s@]+@[^\s@]+/;
/** A person as the public sees them: their display name, never an address. */
export function publicName(name: string | undefined): string {
  const trimmed = (name ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return trimmed && !EMAIL.test(trimmed) ? trimmed : 'Person';
}

/** tavya's own messages, by their ids (web/app.js messageOrigin reads the same). */
const PLATFORM_MESSAGE = /^n[0-9a-f]{8}-|^(wait|jobs|silent|sa|sh|kg|prn|repos|st|review-ci|cv|prd|pr|pru|mode|r-in|m-in|c-in|command-fix|integration|integration-wait|ir|restore-refused|pr-refused|pr-conflict|landing-retry|merge-revise|resource-merge|resource-integrate|branch-warning)-?\d+$/;

/** A diff without the sections of files a public reader may not see. */
export function publicDiff(diff: string, hidden: (rel: string) => boolean): string {
  const sections = diff.split(/(?=^diff --git )/m);
  return sections.filter((section) => {
    const header = /^diff --git a\/(.+?) b\/(.+)$/m.exec(section);
    return !header || !(hidden(header[1]!) || hidden(header[2]!));
  }).join('');
}

export interface PublicViewDeps {
  store: Store;
  engine: AuthorizationEngine;
  /** The project's secret files and what `read_task_file` hides (ProjectFiles.hiddenFromPublic). */
  hiddenFiles?: (projectId: string) => Promise<(rel: string) => boolean>;
}

export class PublicView {
  constructor(private readonly deps: PublicViewDeps) {}

  /** Whether anyone may read it: the engine's `public-read`, for the public principal. */
  async readable(scope: Scope, what?: 'organization-wiki' | 'project-data'): Promise<boolean> {
    return (await this.deps.engine.authorize(PUBLIC_PRINCIPAL, { kind: PUBLIC_READ, ...(what ? { what } : {}) }, scope)).allow;
  }

  private hidden(projectId: string): Promise<(rel: string) => boolean> {
    return this.deps.hiddenFiles?.(projectId) ?? Promise.resolve(hiddenTaskFile);
  }

  /** An organization by its slug (or one it had) or id. */
  async organization(slugOrId: string): Promise<PublicOrganization | undefined> {
    const { store } = this.deps;
    const organization = (await store.organizationBySlug(slugOrId)) ?? (await store.getOrganization(slugOrId));
    if (!organization || !(await this.readable({ organizationId: organization.id }))) return undefined;
    return { id: organization.id, slug: organization.slug, name: organization.name, wiki: !!organization.publicWiki,
      projects: await this.projectsOf(organization) };
  }

  private async projectsOf(organization: Organization): Promise<PublicProject[]> {
    const projects: PublicProject[] = [];
    for (const project of await this.deps.store.listOrganizationProjects(organization.id))
      if (await this.readable({ projectId: project.id })) projects.push(publicProject(project, organization.id));
    return projects;
  }

  async project(projectId: string): Promise<PublicProject | undefined> {
    const project = await this.deps.store.getProject(projectId);
    if (!project || !(await this.readable({ projectId }))) return undefined;
    return publicProject(project, project.organizationId ?? 'org_personal');
  }

  /** Its tasks but drafts, as list rows (the console's `GET /api/projects/:id/tasks`). */
  async tasks(projectId: string, page: { limit?: number; offset?: number } = {}): Promise<{ tasks: TaskRecord[]; total: number } | undefined> {
    const rows = await this.rows(projectId, false);
    if (!rows) return undefined;
    const offset = Math.max(0, Math.floor(page.offset ?? 0));
    const limit = Math.min(200, Math.max(1, Math.floor(page.limit ?? 200)));
    return { tasks: rows.slice(offset, offset + limit), total: rows.length };
  }

  /** A search of its public tasks: the query language, over public rows and public fields only. */
  async search(projectId: string, query: string, page: { limit?: number; offset?: number } = {}): Promise<(EvalResult & { offset: number; limit: number }) | undefined> {
    const q = publicQuery(parseQuery(query));
    const needsConversation = q.filters?.some((clause) => clause.field === 'conversation') ?? false;
    const rows = await this.rows(projectId, needsConversation);
    if (!rows) return undefined;
    const project = (await this.deps.store.getProject(projectId))!;
    const tags = await this.deps.store.listTagsAsync(projectId);
    const result = evaluateQuery(rows, q, { now: Date.now(), tags,
      projects: new Map([[project.id, { name: project.name, slug: slugify(project.name) }]]) });
    // Each listed series' public runs, archived ones too: a list hides finished runs, so it cannot count them.
    const listed = new Set(result.tasks.filter((task) => isSeries(task.params)).map((task) => task.id));
    if (listed.size) {
      const counts: Record<string, number> = {};
      for (const task of rows) { const of = task.params?.runOf; if (typeof of === 'string' && listed.has(of)) counts[of] = (counts[of] ?? 0) + 1; }
      result.runCounts = Object.fromEntries([...listed].map((id) => [id, counts[id] ?? 0]));
    }
    const paged = pageOfResult(result, page);
    // Conversation text is only matched: rows never carry it.
    const strip = (task: TaskRecord): TaskRecord => needsConversation && task.lastView
      ? { ...task, lastView: listView(task.lastView, false) } : task;
    return { ...paged, tasks: paged.tasks.map(strip),
      ...(paged.groups ? { groups: paged.groups.map(function group(g): typeof g { return { ...g, tasks: g.tasks.map(strip), ...(g.children ? { children: g.children.map(group) } : {}) }; }) } : {}) };
  }

  async tags(projectId: string) {
    if (!(await this.readable({ projectId }))) return undefined;
    return (await this.deps.store.listTagsAsync(projectId)).map(({ id, projectId: pid, name, parentId, color, kind }) =>
      ({ id, projectId: pid, name, ...(parentId ? { parentId } : {}), ...(color ? { color } : {}), ...(kind ? { kind } : {}) }));
  }

  /** The fields a public search offers (the console's filter menus). */
  fields() { return fieldCatalogue().filter((field: { key: string }) => PUBLIC_FIELDS.has(field.key)); }

  private async rows(projectId: string, includeConversation: boolean): Promise<TaskRecord[] | undefined> {
    if (!(await this.readable({ projectId }))) return undefined;
    const shown: TaskRecord[] = [];
    for await (const page of this.deps.store.taskReadPages(projectId, { includeArchived: true, includeConversation }))
      for (const task of page) if (publicTask(task)) shown.push(task);
    // A parent is named only when it is a public task too, and a series only while it is live: one of these.
    const ids = new Set(shown.map((task) => task.id));
    const series = new Set(shown.filter((task) => isSeries(task.params)).map((task) => task.id));
    return shown.map((task) => this.row(task, includeConversation, { parent: !!task.parentTaskId && ids.has(task.parentTaskId),
      series: typeof task.params?.runOf === 'string' && series.has(task.params.runOf) }));
  }

  /** A list row: what a row shows, nothing of who made it, its parameters or its notes. One not started
   * (waiting for its trigger, a series) also says whether it repeats, that it waits, and its schedule. */
  private row(task: TaskRecord, includeConversation: boolean, shown: { parent: boolean; series: boolean }): TaskRecord {
    const view = task.lastView;
    const unstarted = taskUnstarted(task.params);
    const triggerState = task.params?.triggerState;
    return {
      id: task.id, ...(task.num != null ? { num: task.num } : {}), projectId: task.projectId, listId: task.listId, title: task.title,
      workflow: task.workflow, workflowVersion: task.workflowVersion, createdAt: task.createdAt, order: task.order,
      ...(task.statusChangedAt ? { statusChangedAt: task.statusChangedAt } : {}),
      ...(shown.parent ? { parentTaskId: task.parentTaskId } : {}),
      ...(task.tags?.length ? { tags: task.tags } : {}),
      params: { ...(typeof task.params?.priority === 'number' ? { priority: task.params.priority } : {}),
        ...(task.params?.archived ? { archived: true } : {}),
        ...(shown.series ? { runOf: task.params!.runOf } : {}),
        ...(unstarted ? { ...(task.params?.repeatable ? { repeatable: true } : {}),
          ...(triggerState === 'armed' || triggerState === 'fired' ? { triggerState } : {}),
          triggers: normalizeTriggers(task.params).flatMap(publicTrigger) } : {}) },
      ...(view ? { lastView: listView(view, includeConversation) } : {}),
    } as TaskRecord;
  }

  /** A public series' public runs, as list rows (the console's `GET /api/tasks/:id/runs`). */
  async runs(taskId: string): Promise<TaskRecord[] | undefined> {
    if (!(await this.readable({ taskId }))) return undefined;
    const series = await this.deps.store.taskMetadataAsync(taskId);
    if (!series) return undefined;
    const live = isSeries(series.params);
    const rows: TaskRecord[] = [];
    for (const run of await this.deps.store.runsOf(taskId)) {
      if (!publicTask(run) || run.projectId !== series.projectId) continue;
      const parent = !!run.parentTaskId && await this.readable({ taskId: run.parentTaskId });
      rows.push(this.row(run, false, { parent, series: live }));
    }
    return rows;
  }

  /** A task's number, for its address. */
  async address(taskId: string): Promise<{ id: string; num?: number } | undefined> {
    if (!(await this.readable({ taskId }))) return undefined;
    const task = await this.deps.store.taskMetadataAsync(taskId);
    return task ? { id: task.id, ...(task.num != null ? { num: task.num } : {}) } : undefined;
  }

  async taskByNum(projectId: string, num: number): Promise<{ id: string; num: number; projectId: string } | undefined> {
    const task = await this.deps.store.getTaskByNum(projectId, num);
    if (!task || !(await this.readable({ projectId, taskId: task.id }))) return undefined;
    return { id: task.id, num, projectId };
  }

  /**
   * A task's page: its stage and status, its conversation (people by display
   * name only), its Status card's Answers, Info and work (never Needs you or a
   * request), its changed files and diff, and its Review's `open` attachments
   * by their saved copies (never a `run` command). Every message, whole: the
   * route windows it as the console asks. `null`: public, but with no
   * execution of its own yet (waiting for its trigger, a series), as members read it.
   */
  async task(taskId: string): Promise<TaskView | null | undefined> {
    const { store } = this.deps;
    if (!(await this.readable({ taskId }))) return undefined;
    const task = await store.taskMetadataAsync(taskId);
    if (!task) return undefined;
    const view = await store.taskSnapshotAsync(taskId);
    if (!view) return null;
    const hidden = await this.hidden(task.projectId);
    const creator = task.createdBy?.kind === 'user' ? publicName(await store.userDisplayName(task.createdBy.userId)) : 'Person';
    const labels = new Map<string, string>();
    const label = async (userId: string) => labels.get(userId)
      ?? labels.set(userId, publicName(await store.userDisplayName(userId))).get(userId)!;
    const message = async (m: Message): Promise<Message> => {
      const base: Message = { id: m.id, role: m.role, text: m.text, ts: m.ts, ...(m.returnsWork ? { returnsWork: true } : {}) };
      if (m.role === 'agent') return { ...base, ...(m.author ? { author: m.author } : {}), ...(m.sourceActivity ? { sourceActivity: m.sourceActivity } : {}) };
      if (m.role !== 'user') return base;
      const author = m.author ?? '';
      if (author.startsWith('agent:')) return { ...base, author };
      if (author.startsWith('user:')) return { ...base, author: 'person', authorLabel: await label(author.slice(5)) };
      if (author.startsWith('avatar:')) return { ...base, author: 'authorizer', authorLabel: 'Authorizer' };
      if (author.startsWith('task:')) return { ...base, author: 'task', authorLabel: 'Another task' };
      if (author) return { ...base, author: 'person', authorLabel: 'Person' };
      // Unsigned: tavya's own notices keep no author; anything else is the task's creator.
      return PLATFORM_MESSAGE.test(m.id) ? base : { ...base, author: 'person', authorLabel: creator };
    };
    const messages = await Promise.all((view.messages ?? []).map(message));
    const transcripts = view.transcripts && await Promise.all(view.transcripts.map(async (t) => ({ role: t.role, label: t.label,
      messages: t.role === 'do' ? messages : await Promise.all(t.messages.map(message)) })));
    const parent = task.parentTaskId && await this.readable({ taskId: task.parentTaskId }) ? await store.taskMetadataAsync(task.parentTaskId) : undefined;
    const todos = await this.statusCard(taskId);
    const reviewInfo = view.reviewInfo && await this.reviewInfo(taskId, view.reviewInfo, hidden);
    return {
      taskId, ...(task.num != null ? { num: task.num } : {}), title: task.title, workflow: task.workflow,
      stage: view.stage, status: view.status, messages,
      ...(transcripts ? { transcripts } : {}),
      ...(view.participants ? { participants: view.participants.map((p) => ({ key: p.key, label: p.label, role: p.role, state: p.state, messages: p.messages })) } : {}),
      ...(view.waitingFor ? { waitingFor: { kind: view.waitingFor.kind } } : {}),
      ...(reviewInfo ? { reviewInfo } : {}),
      ...(todos ? { todos } : {}),
      ...(parent ? { parentTask: { id: parent.id, ...(parent.num != null ? { num: parent.num } : {}), title: parent.title } } : {}),
      ...(typeof (view as { updatedAt?: unknown }).updatedAt === 'number' ? { updatedAt: (view as { updatedAt?: number }).updatedAt } : {}),
      actions: [], state: {}, public: true,
    } as TaskView;
  }

  /** Its Review: the caption, links, changed files and diff (without files the public may not see), and `open` attachments only. */
  private async reviewInfo(taskId: string, info: ReviewInfo, hidden: (rel: string) => boolean): Promise<ReviewInfo | undefined> {
    const { withReviewArtifacts } = await import('../store/review-artifacts.js');
    const withSaved = (await withReviewArtifacts(this.deps.store, taskId, { reviewInfo: info } as TaskView)).reviewInfo ?? info;
    const actions = (withSaved.actions ?? []).filter((action) => action.kind === 'open' && (action.artifact || /^https?:\/\//i.test(action.target ?? '')))
      .map((action) => ({ kind: 'open' as const, label: action.label, ...(action.target ? { target: action.target } : {}), ...(action.artifact ? { artifact: action.artifact } : {}) }));
    const changedFiles = info.changedFiles?.filter((file) => !hidden(file));
    const out: ReviewInfo = {
      ...(info.caption ? { caption: info.caption } : {}),
      ...(actions.length ? { actions } : {}),
      ...(info.links?.length ? { links: info.links.filter((link) => /^https?:\/\//i.test(link.url)).map(({ label, url }) => ({ label, url })) } : {}),
      ...(info.diff ? { diff: publicDiff(info.diff, hidden) } : {}),
      ...(changedFiles ? { changedFiles, changedFileCount: changedFiles.length + Math.max(0, (info.changedFileCount ?? 0) - (info.changedFiles?.length ?? 0)) } : {}),
      ...(info.completion ? { completion: info.completion } : {}),
    };
    return Object.keys(out).length ? out : undefined;
  }

  /** The Status card as the public reads it: Answers, Info and the agent's work, read-only. */
  private async statusCard(taskId: string) {
    const rows = (await this.deps.store.todoRows(taskId)).filter((row) => !row.deletedAt && row.section !== 'you');
    const raw = await this.deps.store.kvGet(statusNowKey(taskId)).catch(() => undefined);
    let now: { text: string; at: number; state: string } | undefined;
    try { const value = raw ? JSON.parse(raw) : undefined; if (value && typeof value.text === 'string' && value.text) now = { text: value.text, at: Number(value.at) || 0, state: String(value.state ?? '') }; }
    catch { /* none */ }
    if (!rows.length && !now) return undefined;
    return { items: rows.map(statusItem), reviewsForYou: [] as string[], ...(now ? { now } : {}) };
  }

  /** A saved copy anyone may open: an `open` attachment of the task's Review or of a public Status item. */
  async artifact(taskId: string, artifactId: string) {
    if (!/^review-[A-Za-z0-9_-]+$/.test(artifactId) || !(await this.readable({ taskId }))) return undefined;
    const view = await this.task(taskId);
    const named = (view?.reviewInfo?.actions ?? []).some((action) => action.artifact === artifactId)
      || (view?.todos?.items ?? []).some((item) => (item.attachments ?? []).some((attachment) => attachment.artifact === artifactId));
    if (!named) return undefined;
    const saved = await this.deps.store.getPromotedArtifact(artifactId);
    if (!saved || saved.taskId !== taskId || (saved.expiresAt != null && saved.expiresAt <= Date.now())) return undefined;
    return saved;
  }
}

/** Whether anyone may see the task in a public project: anything but a draft (`public-read` agrees). */
function publicTask(task: TaskRecord): boolean {
  return !task.params?.draft;
}

/** A trigger as anyone reads it: a schedule's timing only; one on other tasks or events is left out. */
function publicTrigger(trigger: ReturnType<typeof normalizeTriggers>[number]): Array<Pick<ScheduleTrigger, 'kind' | 'cron' | 'at'>> {
  if (trigger.kind !== 'schedule') return [];
  return [{ kind: 'schedule', ...(typeof trigger.cron === 'string' ? { cron: trigger.cron } : {}),
    ...(typeof trigger.at === 'number' ? { at: trigger.at } : {}) }];
}

function publicProject(project: Project, organizationId: string): PublicProject {
  return { id: project.id, slug: slugify(project.name), name: project.name, organizationId };
}

/** What a list row needs of a view: its stage and status (and, for a conversation search to match, its messages' words). */
function listView(view: TaskView, words: boolean): TaskView {
  const text = (messages: Message[] = []) => messages.map((m) => ({ id: m.id, role: m.role, text: m.text, ts: m.ts }));
  return { taskId: view.taskId, title: view.title, workflow: view.workflow, stage: view.stage, status: view.status,
    messages: words ? text(view.messages) : [], ...(words && view.transcripts ? { transcripts: view.transcripts.map((t) => ({ role: t.role, label: t.label, messages: text(t.messages) })) } : {}),
    actions: [], state: {}, ...(view.waitingFor ? { waitingFor: { kind: view.waitingFor.kind } } : {}),
    ...(typeof (view as { updatedAt?: unknown }).updatedAt === 'number' ? { updatedAt: (view as { updatedAt?: number }).updatedAt } : {}) } as TaskView;
}

function statusItem(row: TodoRow) {
  return {
    id: row.id, title: row.title, ...(row.body ? { body: row.body } : {}), section: row.section, owner: 'agent' as const,
    ...(row.status ? { status: row.status } : {}), ...(row.group ? { group: row.group } : {}), ...(row.note ? { note: row.note } : {}),
    ...(row.position != null ? { position: row.position } : {}),
    ...(row.attachments?.length ? { attachments: row.attachments.filter((attachment) => attachment.kind === 'open'
      && (attachment.artifact || /^https?:\/\//i.test(attachment.target ?? '')))
      .map((attachment) => ({ kind: 'open' as const, label: attachment.label, ...(attachment.target ? { target: attachment.target } : {}),
        ...(attachment.artifact ? { artifact: attachment.artifact } : {}) })) } : {}),
    done: row.done, createdBy: 'agent', createdAt: row.createdAt, updatedAt: row.updatedAt, changedAt: row.changedAt,
  };
}

/** The query without clauses on fields a public row does not show (people, notes, prompts, branches…). */
export function publicQuery(query: TaskQuery): TaskQuery {
  const filters = (query.filters ?? []).filter((clause) => PUBLIC_FIELDS.has(clause.field)
    && (clause.field !== 'is' || clause.values.every((value) => PUBLIC_FACETS.has(String(value).toLowerCase()))));
  const sort = (query.sort ?? []).filter((clause) => PUBLIC_FIELDS.has(clause.field));
  return { ...(query.text ? { text: query.text } : {}), ...(filters.length ? { filters } : {}), ...(sort.length ? { sort } : {}),
    ...(query.group && PUBLIC_FIELDS.has(query.group) ? { group: query.group } : {}) };
}
