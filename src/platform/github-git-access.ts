/**
 * Who may read and push which GitHub repository through tavya's Git gateway
 * (src/gateway/github-git-gateway.ts, wiki features/github-gateway).
 *
 * A repository is one of the organization's (its GitHub App catalog). A task
 * reads one when:
 * - it created it through tavya (recorded: `repository:created-by:<id>`);
 * - a project using it (or the wiki it holds) is one the task may read;
 * - or it holds `repository:read:<owner>/<name>` (or `…write…`), as any
 *   capability is granted: with its authorization or by `request_permission`.
 * A repository outside the catalog is read as GitHub serves it to anyone.
 *
 * A push is checked ref by ref:
 * - a repository the task created: every ref (it is the task's own);
 * - the task's own branches (`tavya/<task id>`, `tavya/<task id>/…`) of a
 *   repository of its own project, as `publish_task_branch` pushes them;
 * - never another task's branch, nor a default branch or a project's target:
 *   those change only through tavya's landing, after Review. A repository
 *   whose default branch tavya has not recorded gets it from GitHub's own
 *   advertisement; when GitHub names none, no other branch is pushed;
 * - any other ref with `repository:write:<owner>/<name>`.
 * Every refusal names the capability to ask for. Each push is audited
 * (`github.git.push`, with each ref's old and new commits) and each transfer
 * is an event of the task (`github.git.pushed` / `github.git.fetched`, bytes).
 */
import type { Repository } from '../domain/types.js';
import { BRAND, taskBranch } from '../domain/brand.js';
import type { Store } from '../store/db.js';
import type { ScopedToken } from './tokens.js';
import { PermissionRequests } from './permission-requests.js';
import { displayRef, refBytes, type GatewayDecision, type GitService, type TransferOutcome } from '../gateway/github-git-gateway.js';

const createdKey = (repositoryId: string) => `repository:created-by:${repositoryId}`;

/** Remember that `taskId` created `repository` through tavya: it is the task's own. */
export async function recordRepositoryCreator(store: Pick<Store, 'kvSet' | 'appendAudit'>, repository: Pick<Repository, 'id' | 'owner' | 'name'>,
  taskId: string, principalId: string, detail: Record<string, unknown> = {}): Promise<void> {
  await store.kvSet(createdKey(repository.id), taskId);
  await store.appendAudit({ principalId, action: 'repository.created', scopeKey: `repository:${repository.id}`,
    detail: { taskId, repository: `${repository.owner}/${repository.name}`, ...detail } });
}

export async function repositoryCreatorTask(store: Pick<Store, 'kvGet'>, repositoryId: string): Promise<string | undefined> {
  return (await store.kvGet(createdKey(repositoryId))) ?? undefined;
}

/** `repository:read:<owner>/<name>` and `repository:write:<owner>/<name>`, lower case. */
export const repositoryCapability = (access: 'read' | 'write', slug: string) => `repository:${access}:${slug.toLowerCase()}`;

export interface GithubGitAccessDeps {
  store: Store;
  /** The caller behind a token, and a token `check` takes for it. */
  caller(token: string): Promise<{ record: ScopedToken; apiToken: string } | undefined>;
  check(apiToken: string, capability: string, scope: { projectId?: string; taskId?: string; organizationId?: string }): Promise<boolean>;
  /** A token for one repository that stays on this server. */
  githubToken?(repository: Repository, access: 'read' | 'write'): Promise<string>;
  /** Live events (the task's page). */
  emit?(event: { taskId: string; type: string; ts: number; payload: Record<string, unknown>; seq: number }): void;
}

export interface Caller { record: ScopedToken; apiToken: string; organizationId: string; taskId?: string; projectId?: string }

/** What a caller may do with one repository (see the file's header). */
export interface Reach {
  slug: string;
  /** The caller's task created it: every ref, every setting short of github:admin's. */
  created: boolean;
  read: boolean;
  /** `repository:write:<owner>/<name>` (or created). */
  write: boolean;
  /** Its own `tavya/<task>` branches, as publish_task_branch pushes them. */
  ownBranches: boolean;
  /** Branches only landing changes: the default branch and projects' targets, as bytes (`refBytes`). */
  landed: Set<string>;
  /** tavya has not recorded the default branch: a caller learns it from GitHub and passes it to `refusal`. */
  needsDefaultBranch: boolean;
  /** Why the caller may not update `ref` (its bytes, `refBytes`), or undefined.
   * `defaultBranch` (bytes) is GitHub's, when `needsDefaultBranch`; without it no other branch passes. */
  refusal(ref: string, context?: { defaultBranch?: string }): string | undefined;
}

export const askFor = (what: string, slug: string, access: 'read' | 'write') =>
  `${what} ${slug} needs ${repositoryCapability(access, slug)}: ask with request_permission(capabilities: ["${repositoryCapability(access, slug)}"]).`;
export const notReachable = (slug: string) => `${slug} is not reachable through tavya: it is not one of this organization's GitHub repositories. `
  + 'Create it with tavya (the github tool: POST /orgs/<owner>/repos or /user/repos), or ask an administrator to add it to tavya\'s GitHub App.';

/** Whose transfers count together against the gateway's per-task cap. */
const holderOf = (caller: Caller) => caller.taskId ? `task:${caller.taskId}` : caller.record.principal;

export class GithubGitAccess {
  constructor(private deps: GithubGitAccessDeps) {}

  async decide(token: string, owner: string, name: string, service: GitService): Promise<GatewayDecision> {
    const caller = await this.callerOf(token);
    if (!caller) return { refuse: { status: 401, message: 'tavya did not accept this token: Git takes the task\'s own KARMAX_TOKEN as the password' } };
    const repository = await this.repository(caller, owner, name);
    if (!repository) {
      if (service === 'git-upload-pack') return { allow: { slug: `${owner}/${name}`, holder: holderOf(caller), done: (outcome) => this.recorded(caller, `${owner}/${name}`, undefined, outcome) } };
      return { refuse: { status: 404, message: notReachable(`${owner}/${name}`) } };
    }
    if (!this.deps.githubToken) return { refuse: { status: 503, message: 'this installation has no GitHub App' } };
    const slug = `${repository.owner}/${repository.name}`;
    const reach = await this.reach(caller, repository);
    const upstream = (access: 'read' | 'write') => () => this.deps.githubToken!(repository, access);
    const done = (outcome: TransferOutcome) => this.recorded(caller, slug, repository, outcome);
    if (service === 'git-upload-pack') {
      if (reach.read) return { allow: { slug, holder: holderOf(caller), upstreamToken: upstream('read'), done } };
      if (!repository.private) return { allow: { slug, holder: holderOf(caller), done } };
      return { refuse: { status: 403, message: askFor('Reading', slug, 'read') } };
    }
    if (!reach.write && !reach.ownBranches) return { refuse: { status: 403, message: askFor('Pushing to', slug, 'write') } };
    return { allow: { slug, holder: holderOf(caller), upstreamToken: upstream('write'), needsDefaultBranch: reach.needsDefaultBranch,
      refusal: (update, context) => reach.refusal(update.ref, context), done } };
  }

  /** The caller behind a token, with its organization and task. */
  async callerFor(token: string): Promise<Caller | undefined> { return this.callerOf(token); }

  /** One of the caller's organization's GitHub repositories, by owner and name. */
  async repository(caller: Caller, owner: string, name: string): Promise<Repository | undefined> {
    const wanted = `${owner}/${name}`.toLowerCase();
    return (await this.deps.store.githubRepositoriesNamed(wanted, caller.organizationId))
      .find((candidate) => `${candidate.owner}/${candidate.name}`.toLowerCase() === wanted);
  }

  /** What the caller may do with a repository of the catalog, and why not a ref. */
  async reach(caller: Caller, repository: Repository): Promise<Reach> {
    const slug = `${repository.owner}/${repository.name}`;
    const created = caller.taskId !== undefined && await repositoryCreatorTask(this.deps.store, repository.id) === caller.taskId;
    const write = created || await this.holds(caller, repositoryCapability('write', slug));
    const read = created || write || await this.readsThroughProject(caller, repository) || await this.holds(caller, repositoryCapability('read', slug));
    const ownBranches = !created && caller.taskId !== undefined && await this.publishesInProject(caller, repository);
    // Compared as bytes, as the gateway reads a push's refs (see `refBytes`).
    const landed = new Set([repository.defaultBranch, ...(await this.targets(repository))].filter(Boolean).map(refBytes));
    const own = caller.taskId ? refBytes(taskBranch(caller.taskId)) : undefined;
    const needsDefaultBranch = !created && !repository.defaultBranch;
    const refusal = (ref: string, context: { defaultBranch?: string } = {}): string | undefined => {
      if (created) return undefined;
      const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : undefined;
      if (branch && own && (branch === own || branch.startsWith(`${own}/`)) && (ownBranches || write)) return undefined;
      if (branch?.startsWith(`${BRAND}/`)) return `${displayRef(branch)} is another task's branch`;
      if (branch && needsDefaultBranch && !context.defaultBranch)
        return `tavya could not learn ${slug}'s default branch from GitHub, so it changes no branch there but your task's own; try again later`;
      if (branch && (landed.has(branch) || branch === context.defaultBranch))
        return `${displayRef(branch)} of ${slug} changes only through tavya's landing: finish with open_pr`;
      if (write) return undefined;
      return `pushing ${displayRef(ref)} needs ${repositoryCapability('write', slug)}: ask with request_permission(capabilities: ["${repositoryCapability('write', slug)}"])`;
    };
    return { slug, created, read, write, ownBranches, landed, needsDefaultBranch, refusal };
  }

  /** Whether the caller holds a capability in its organization (approved for its task since the turn began counts). */
  async allows(caller: Caller, capability: string): Promise<boolean> { return this.holds(caller, capability); }

  private async callerOf(token: string): Promise<Caller | undefined> {
    const found = await this.deps.caller(token).catch(() => undefined);
    if (!found) return undefined;
    const { record } = found;
    const taskId = record.kind === 'agent' && record.taskId && record.taskId !== '*' ? record.taskId : undefined;
    const task = taskId ? await this.deps.store.getTask(taskId) : undefined;
    const projectId = task?.projectId ?? record.projectId;
    const organizationId = record.organizationId ?? (projectId ? await this.deps.store.projectOrganizationAsync(projectId) : undefined);
    if (!organizationId) return undefined;
    return { ...found, organizationId, ...(taskId ? { taskId } : {}), ...(projectId ? { projectId } : {}) };
  }

  /** A capability of the organization: the token's, or one approved for the task since its turn began. */
  private async holds(caller: Caller, capability: string): Promise<boolean> {
    if (await this.deps.check(caller.apiToken, capability, { organizationId: caller.organizationId })) return true;
    if (!caller.taskId) return false;
    const approved = await new PermissionRequests(this.deps.store, caller.organizationId)
      .extensionCaps(caller.taskId, caller.record.participant ?? caller.record.role).catch(() => []);
    return approved.some((each) => each.toLowerCase() === capability);
  }

  private async projectsOf(repository: Repository): Promise<string[]> {
    return [...new Set([...await this.deps.store.projectIdsForRepository(repository.id),
      ...await this.deps.store.projectIdsForWikiRepository(repository.id)])];
  }

  private async readsThroughProject(caller: Caller, repository: Repository): Promise<boolean> {
    const projects = (await this.projectsOf(repository)).sort((a, b) => Number(b === caller.projectId) - Number(a === caller.projectId));
    for (const projectId of projects)
      if (await this.deps.check(caller.apiToken, 'project:read', { projectId, organizationId: caller.organizationId })) return true;
    return false;
  }

  /** The task's own branches of a repository of its own project, as publish_task_branch pushes them. */
  private async publishesInProject(caller: Caller, repository: Repository): Promise<boolean> {
    if (!caller.projectId || !(await this.projectsOf(repository)).includes(caller.projectId)) return false;
    return this.deps.check(caller.apiToken, 'task:git:publish', { projectId: caller.projectId, taskId: caller.taskId!, organizationId: caller.organizationId });
  }

  private async targets(repository: Repository): Promise<string[]> {
    const targets: string[] = [];
    for (const projectId of await this.deps.store.projectIdsForRepository(repository.id))
      for (const entry of await this.deps.store.listProjectRepositories(projectId))
        if (entry.repositoryId === repository.id && entry.targetBranch) targets.push(entry.targetBranch);
    return targets;
  }

  /** Bytes per task as an event; a push's refs, old and new, in the audit log. */
  private async recorded(caller: Caller, slug: string, repository: Repository | undefined, outcome: TransferOutcome): Promise<void> {
    const push = outcome.service === 'git-receive-pack';
    const payload = { repository: slug, ...(repository ? { repositoryId: repository.id } : {}), bytesIn: outcome.bytesIn, bytesOut: outcome.bytesOut,
      ms: outcome.ms, status: outcome.status, ...(outcome.refs ? { refs: outcome.refs.map((ref) => ({ ...ref, ref: displayRef(ref.ref) })) } : {}), ...(outcome.error ? { error: outcome.error.slice(0, 300) } : {}) };
    if (push) await this.deps.store.appendAudit({ principalId: caller.taskId ? `task:${caller.taskId}` : caller.record.principal,
      action: outcome.refs?.every((ref) => ref.result === 'refused') ? 'github.git.push-refused' : 'github.git.push',
      scopeKey: repository ? `repository:${repository.id}` : `organization:${caller.organizationId}`,
      detail: { ...payload, ...(caller.taskId ? { taskId: caller.taskId } : {}), principal: caller.record.principal } });
    if (!caller.taskId) return;
    const event = { taskId: caller.taskId, type: push ? 'github.git.pushed' : 'github.git.fetched', ts: Date.now(), payload };
    const seq = await this.deps.store.appendEvent(event);
    this.deps.emit?.({ ...event, seq });
  }
}
