/**
 * The `github` tool (wiki features/github-tool): everyday GitHub work through
 * tavya's GitHub App and tavya's authorization, never a GitHub connection,
 * deploy key or token in a world.
 *
 * It speaks GitHub's own REST API (every model knows it) through an allowlist.
 * Each allowed route is decided for one repository of the organization's
 * catalog with the same rules as the Git gateway (github-git-access.ts) and a
 * capability of its kind:
 *
 * | Route | Needs |
 * |---|---|
 * | `GET /repos/:o/:r/…` | read access |
 * | issues, comments, labels, milestones | `github:issues:write` + read |
 * | pull requests, their reviews and comments | `github:pulls:write` + read |
 * | `PUT …/pulls/:n/merge` | `github:pulls:write`; the base branch as a push to it (never a default or target branch, except on a repository the task created) |
 * | `PUT …/pulls/:n/update-branch` | `github:pulls:write`; the head branch as a push to it (only in this repository) |
 * | releases (assets: `upload`) | `github:releases:write` + write access; a `tag_name` as a push of `refs/tags/<tag>` |
 * | refs, contents | as a push of that ref |
 * | git objects (blobs, trees, commits, tags) | write access or the task's own branches, as for a push |
 * | description, homepage, topics, features | `github:settings:write` (a repository the task created: its own) |
 * | default branch | a repository the task created |
 * | public, rename, archive, transfer, delete, collaborators | `github:admin`, always |
 * | `POST /orgs/:org/repos`, `/user/repos` | a private one: `repository:create` (≤5 a task a day without `repository:write`); public or internal: `github:admin` (repository-creation.ts) |
 *
 * A path must be canonical (`canonicalPath`): the path a route matched is the
 * path GitHub routes, so no `//`, `.`/`..`, backslash or encoded `/`, `\`, `.`
 * or `%` can make GitHub serve a route other than the one decided.
 *
 * Anything else is refused with the route named. Every refusal names the
 * capability for `request_permission`. Every call, a refused one too, is a
 * task event (`github.api`); every write is also an audit row with its refs'
 * old and new commits where it moves one. Answers never carry GitHub's own
 * credentials (`withoutCredentials`: a private repository's
 * `temp_clone_token`, a raw download URL's `token=`).
 */
import type { Repository } from '../domain/types.js';
import { refBytes } from '../gateway/github-git-gateway.js';
import type { Store } from '../store/db.js';
import { askFor, notReachable, repositoryCapability, type Caller, type GithubGitAccess, type Reach } from './github-git-access.js';
import { createRepositoryWithinLimit, decideRepositoryCreation, RepositoryCreationError, requestedVisibility, type RepositoryVisibility } from './repository-creation.js';

export class GithubToolError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** What the tool needs of the GitHub App. */
export interface GithubRestApp {
  /** One call as the App's installation, for one repository; GitHub's status and body, never thrown. */
  repositoryCall(repository: Repository, method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }>;
  /** Make a repository in a connected account and enroll it (createRepository). */
  createRepository(connectionId: string, userId: string, input: { name: string; description?: string; visibility?: RepositoryVisibility; autoInit?: boolean;
    defaultBranch?: string }): Promise<Repository>;
  /** Stream a release asset to uploads.github.com. */
  uploadReleaseAsset(repository: Repository, releaseId: number, name: string, label: string | undefined, body: NodeJS.ReadableStream,
    size: number, contentType: string): Promise<{ status: number; body: unknown }>;
}

export interface GithubRestDeps {
  store: Store;
  access: GithubGitAccess;
  app?: GithubRestApp;
  emit?(event: { taskId: string; type: string; ts: number; payload: Record<string, unknown>; seq: number }): void;
}

type Kind = 'read' | 'issues' | 'pulls' | 'merge' | 'update-branch' | 'releases' | 'refs' | 'objects' | 'contents' | 'settings' | 'admin';

const REPO = String.raw`\/repos\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)`;
const ROUTES: Array<{ methods: string[]; path: RegExp; kind: Kind }> = [
  { methods: ['GET'], path: new RegExp(`^${REPO}(?:\\/.*)?$`), kind: 'read' },
  { methods: ['PUT'], path: new RegExp(String.raw`^${REPO}\/pulls\/\d+\/merge$`), kind: 'merge' },
  { methods: ['PUT'], path: new RegExp(String.raw`^${REPO}\/pulls\/\d+\/update-branch$`), kind: 'update-branch' },
  { methods: ['POST', 'PATCH', 'PUT', 'DELETE'], path: new RegExp(String.raw`^${REPO}\/(?:issues|labels|milestones)(?:\/.*)?$`), kind: 'issues' },
  // Pull requests' own routes only: none of them moves a branch (merge and update-branch, above, do).
  { methods: ['POST', 'PATCH', 'PUT', 'DELETE'], path: new RegExp(String.raw`^${REPO}\/pulls(?:\/\d+(?:\/(?:reviews(?:\/\d+(?:\/(?:events|dismissals))?)?`
    + String.raw`|comments(?:\/\d+\/replies)?|requested_reviewers))?|\/comments\/\d+(?:\/reactions(?:\/\d+)?)?)?$`), kind: 'pulls' },
  { methods: ['POST', 'PATCH', 'DELETE'], path: new RegExp(String.raw`^${REPO}\/releases(?:\/\d+(?:\/reactions(?:\/\d+)?)?|\/assets\/\d+|\/generate-notes)?$`),
    kind: 'releases' },
  { methods: ['POST'], path: new RegExp(String.raw`^${REPO}\/git\/refs$`), kind: 'refs' },
  { methods: ['PATCH', 'DELETE'], path: new RegExp(String.raw`^${REPO}\/git\/refs\/(.+)$`), kind: 'refs' },
  { methods: ['POST'], path: new RegExp(String.raw`^${REPO}\/git\/(?:blobs|trees|commits|tags)$`), kind: 'objects' },
  { methods: ['PUT', 'DELETE'], path: new RegExp(`^${REPO}\\/contents\\/(.+)$`), kind: 'contents' },
  { methods: ['PATCH'], path: new RegExp(`^${REPO}$`), kind: 'settings' },
  { methods: ['PUT'], path: new RegExp(`^${REPO}\\/topics$`), kind: 'settings' },
  { methods: ['DELETE'], path: new RegExp(`^${REPO}$`), kind: 'admin' },
  { methods: ['POST'], path: new RegExp(`^${REPO}\\/transfer$`), kind: 'admin' },
  { methods: ['PUT', 'DELETE'], path: new RegExp(`^${REPO}\\/collaborators\\/[^/]+$`), kind: 'admin' },
];

/** Settings any holder of github:settings:write may change; the rest are github:admin's (or the creator's, for the default branch). */
const SETTINGS = new Set(['description', 'homepage', 'has_issues', 'has_projects', 'has_wiki', 'has_discussions', 'is_template',
  'allow_squash_merge', 'allow_merge_commit', 'allow_rebase_merge', 'allow_auto_merge', 'delete_branch_on_merge', 'allow_update_branch',
  'squash_merge_commit_title', 'squash_merge_commit_message', 'merge_commit_title', 'merge_commit_message', 'web_commit_signoff_required']);
const MAX_ANSWER_CHARS = 60_000;
/** GitHub's own limit for a release asset. */
export const MAX_RELEASE_ASSET_BYTES = 2 * 1024 * 1024 * 1024;

const ask = (capability: string, what: string) => `${what} needs ${capability}: ask with request_permission(capabilities: ["${capability}"]).`;

export class GithubRest {
  constructor(private deps: GithubRestDeps) {}

  /** One REST call: decided, made as the App, recorded. */
  async call(token: string, input: { method: string; path: string; body?: unknown }): Promise<{ status: number; body: unknown }> {
    const caller = await this.deps.access.callerFor(token);
    if (!caller) throw new GithubToolError(401, 'tavya did not accept this token');
    const method = String(input.method ?? 'GET').toUpperCase();
    const written = String(input.path ?? '');
    const seen: { repository?: Repository } = {};
    try {
      return await this.decidedCall(caller, method, written, input.body, seen);
    } catch (error) {
      // A refusal (or a failure) is a call too: recorded, then answered.
      await this.recordFailure(caller, method, written, seen.repository, error);
      throw error;
    }
  }

  private async decidedCall(caller: Caller, method: string, written: string, body: unknown, seen: { repository?: Repository }):
    Promise<{ status: number; body: unknown }> {
    const input = { body };
    const { path, search } = canonicalPath(written);
    if (!this.deps.app) throw new GithubToolError(503, 'this installation has no GitHub App');
    const created = /^\/(?:orgs\/([A-Za-z0-9-]+)|user)\/repos$/.exec(path);
    if (method === 'POST' && created) return this.createRepository(caller, created[1], input.body);
    const route = ROUTES.find((each) => each.methods.includes(method) && each.path.test(path));
    if (!route) throw new GithubToolError(403, `${method} ${path} is not one of the github tool's routes: `
      + 'repositories (/repos/:owner/:name/…: issues, pulls, releases, git refs, contents, topics, settings), and creating one (POST /orgs/:org/repos, /user/repos). '
      + 'Actions have their own tools (list_github_actions_runs …); git push/fetch works in your world directly.');
    const [, owner, name] = route.path.exec(path)! as unknown as [string, string, string];
    const repository = await this.deps.access.repository(caller, owner, name);
    if (!repository) throw new GithubToolError(404, notReachable(`${owner}/${name}`));
    seen.repository = repository;
    const reach = await this.deps.access.reach(caller, repository);
    const moved = await this.decide(caller, reach, repository, route.kind, method, path, input.body);
    const answer = await this.deps.app.repositoryCall(repository, method, `${path}${search}`, input.body);
    await this.record(caller, repository, method, path, answer.status, route.kind !== 'read' || method !== 'GET' ? moved : undefined, route.kind);
    return { status: answer.status, body: trimmed(withoutCredentials(answer.body)) };
  }

  /** The default branch GitHub reports, for a repository tavya has none recorded for; undefined when it cannot say. */
  private async githubDefaultBranch(repository: Repository): Promise<string | undefined> {
    const answer = await this.deps.app!.repositoryCall(repository, 'GET', `/repos/${repository.owner}/${repository.name}`).catch(() => undefined);
    const branch = (answer?.body as { default_branch?: unknown } | undefined)?.default_branch;
    return answer?.status === 200 && typeof branch === 'string' && branch ? branch : undefined;
  }

  /** Throws the refusal; returns the refs a write moves, for the audit. */
  private async decide(caller: Caller, reach: Reach, repository: Repository, kind: Kind, method: string, path: string, body: unknown):
    Promise<Array<{ ref: string; old?: string; new?: string }>> {
    const slug = reach.slug;
    const needs = async (capability: string, what: string) => {
      if (!await this.deps.access.allows(caller, capability)) throw new GithubToolError(403, ask(capability, what));
    };
    const readable = () => { if (!reach.read) throw new GithubToolError(403, askFor('Reading', slug, 'read')); };
    // Names here are UTF-8 (JSON); the policy compares bytes, as Git applies them.
    const ref = async (name: string, what = 'pushing') => {
      const known = reach.needsDefaultBranch ? await this.githubDefaultBranch(repository) : undefined;
      const context = known ? { defaultBranch: refBytes(known) } : {};
      const reason = reach.refusal(refBytes(name), context);
      if (reason) throw new GithubToolError(403, `${what} ${name.replace(/^refs\/heads\//, '')}: ${reason}`);
    };
    const fields = body && typeof body === 'object' ? body as Record<string, unknown> : {};
    switch (kind) {
      case 'read':
        if (!reach.read && repository.private) readable();
        return [];
      case 'issues': readable(); await needs('github:issues:write', `Writing issues of ${slug}`); return [];
      case 'pulls': readable(); await needs('github:pulls:write', `Writing pull requests of ${slug}`); return [];
      case 'releases': {
        // A release creates or moves its tag, and replaces others' releases: a writer's, like a push.
        if (!reach.write) throw new GithubToolError(403, askFor('Publishing releases of', slug, 'write'));
        await needs('github:releases:write', `Publishing releases of ${slug}`);
        const release = /\/releases(?:\/(\d+))?$/.exec(path);
        if (!release || method === 'DELETE') return [];
        // The tag it names, else (editing one, perhaps publishing a draft) the tag it has.
        let tag = typeof fields.tag_name === 'string' ? fields.tag_name : undefined;
        if (tag === undefined && release[1]) {
          const known = await this.deps.app!.repositoryCall(repository, 'GET', `/repos/${slug}/releases/${release[1]}`);
          const name = (known.body as { tag_name?: unknown } | undefined)?.tag_name;
          if (known.status !== 200 || typeof name !== 'string' || !name)
            throw new GithubToolError(known.status === 200 ? 502 : known.status, `GitHub has no release ${release[1]} in ${slug}`);
          tag = name;
        }
        if (!tag) return [];
        await ref(`refs/tags/${tag}`, 'tagging');
        return [{ ref: `refs/tags/${tag}`, ...(typeof fields.target_commitish === 'string' ? { new: fields.target_commitish } : {}) }];
      }
      case 'objects':
        // Objects land in the repository (served by SHA under its owner): only a pusher may write them, as through the gateway.
        if (!reach.write && !reach.ownBranches) throw new GithubToolError(403, askFor('Writing objects to', slug, 'write'));
        return [];
      case 'update-branch': {
        readable();
        await needs('github:pulls:write', `Updating pull requests of ${slug}`);
        const number = path.split('/').at(-2);
        const pull = await this.deps.app!.repositoryCall(repository, 'GET', `/repos/${slug}/pulls/${number}`);
        const head = (pull.body as { head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null } } | undefined)?.head;
        if (pull.status !== 200 || !head?.ref) throw new GithubToolError(pull.status === 200 ? 502 : pull.status, `GitHub has no pull request ${slug}#${number}`);
        // It moves the head branch; one in another repository is not decided here.
        if (head.repo?.full_name?.toLowerCase() !== slug.toLowerCase())
          throw new GithubToolError(403, `updating ${slug}#${number}: its branch is in ${head.repo?.full_name ?? 'a deleted repository'}, `
            + 'not this repository; update it with git there');
        await ref(`refs/heads/${head.ref}`, 'updating');
        return [{ ref: `refs/heads/${head.ref}`, ...(head.sha ? { old: head.sha } : {}) }];
      }
      case 'merge': {
        readable();
        await needs('github:pulls:write', `Merging pull requests of ${slug}`);
        const number = path.split('/').at(-2);
        const pull = await this.deps.app!.repositoryCall(repository, 'GET', `/repos/${slug}/pulls/${number}`);
        const base = (pull.body as { base?: { ref?: string; sha?: string } } | undefined)?.base;
        if (pull.status !== 200 || !base?.ref) throw new GithubToolError(pull.status === 200 ? 502 : pull.status, `GitHub has no pull request ${slug}#${number}`);
        await ref(`refs/heads/${base.ref}`, 'merging into');
        return [{ ref: `refs/heads/${base.ref}`, ...(base.sha ? { old: base.sha } : {}) }];
      }
      case 'refs': {
        const name = method === 'POST' ? String(fields.ref ?? '') : `refs/${decodeURIComponent(path.split('/git/refs/')[1] ?? '')}`;
        if (!/^refs\/\S+$/.test(name)) throw new GithubToolError(400, 'name the ref as refs/heads/<branch> or refs/tags/<tag>');
        await ref(name);
        return [{ ref: name, ...(typeof fields.sha === 'string' ? { new: fields.sha } : {}) }];
      }
      case 'contents': {
        // No branch named: GitHub commits to its default branch, which must then be known.
        const branch = typeof fields.branch === 'string' && fields.branch ? fields.branch
          : repository.defaultBranch || await this.githubDefaultBranch(repository);
        if (!branch) throw new GithubToolError(403, `tavya could not learn ${slug}'s default branch from GitHub: name the branch to commit to`);
        await ref(`refs/heads/${branch}`, 'committing to');
        return [{ ref: `refs/heads/${branch}` }];
      }
      case 'settings': {
        readable();
        const keys = path.endsWith('/topics') ? ['topics'] : Object.keys(fields);
        const admin = keys.filter((key) => key !== 'topics' && key !== 'default_branch' && !SETTINGS.has(key));
        const goingPublic = fields.private === false || fields.visibility === 'public';
        if (admin.length || goingPublic) await needs('github:admin', `Changing ${admin.join(', ') || 'visibility'} of ${slug}`);
        // A repository's default branch is what its projects land into: its creator's to choose, else github:admin's.
        if (keys.includes('default_branch') && !reach.created) await needs('github:admin', `Changing the default branch of ${slug}`);
        if (!reach.created && keys.some((key) => key === 'topics' || SETTINGS.has(key))) await needs('github:settings:write', `Changing the settings of ${slug}`);
        return [];
      }
      case 'admin': await needs('github:admin', `${method} ${path}`); return [];
    }
  }

  /** `POST /orgs/:org/repos` or `/user/repos`, through tavya's own creation (recorded as the task's; repository-creation.ts decides). */
  private async createRepository(caller: Caller, organization: string | undefined, body: unknown): Promise<{ status: number; body: unknown }> {
    const fields = body && typeof body === 'object' ? body as Record<string, unknown> : {};
    const name = String(fields.name ?? '').trim();
    if (!name) throw new GithubToolError(400, 'name the repository');
    const created = await this.decidedCreation(caller, organization, name, fields).catch((error: unknown) => {
      if (error instanceof RepositoryCreationError) throw new GithubToolError(error.status, error.message);
      throw error;
    });
    const { repository, visibility } = created;
    await this.record(caller, repository, 'POST', organization ? `/orgs/${organization}/repos` : '/user/repos', 201, [], 'create', { visibility });
    return { status: 201, body: { id: repository.id, full_name: `${repository.owner}/${repository.name}`, private: repository.private, visibility,
      default_branch: repository.defaultBranch, clone_url: `https://github.com/${repository.owner}/${repository.name}.git`,
      note: caller.taskId ? 'This task created it: push any branch to it with git (it goes through tavya).' : 'Push to it with git.' } };
  }

  private async decidedCreation(caller: Caller, organization: string | undefined, name: string, fields: Record<string, unknown>):
    Promise<{ repository: Repository; visibility: RepositoryVisibility }> {
    const visibility = requestedVisibility(fields);
    const { limited } = await decideRepositoryCreation({ visibility, publicNeeds: 'github:admin',
      allows: (capability) => this.deps.access.allows(caller, capability) });
    const userId = caller.record.humanSubject?.userId ?? (caller.record.principal.startsWith('user:') ? caller.record.principal.slice(5) : undefined);
    if (!userId) throw new GithubToolError(403, 'Creating a repository acts for a person, and this token acts for none');
    const connections = await this.deps.store.listGitConnections(caller.organizationId);
    const connection = organization
      ? connections.find((each) => each.accountLogin.toLowerCase() === organization.toLowerCase())
      : connections.find((each) => each.accountType !== 'Organization') ?? (connections.length === 1 ? connections[0] : undefined);
    if (!connection) throw new GithubToolError(404, `${organization ? `${organization} is` : 'No personal GitHub account is'} not connected to this organization through tavya's GitHub App. `
      + `Connected: ${connections.map((each) => each.accountLogin).join(', ') || 'none'}.`);
    const repository = await createRepositoryWithinLimit(this.deps.store, { ...(caller.taskId ? { taskId: caller.taskId } : {}), limited }, async () => {
      try {
        return await this.deps.app!.createRepository(connection.id, userId, { name, visibility, autoInit: fields.auto_init === true,
          ...(typeof fields.description === 'string' ? { description: fields.description } : {}),
          ...(typeof fields.default_branch === 'string' ? { defaultBranch: fields.default_branch } : {}) });
      } catch (error) {
        // GitHub's own refusal, as tavya words it: a name it already has is a 409 ("… already exists on GitHub. Choose another name").
        const status = typeof (error as { status?: unknown }).status === 'number' ? (error as { status: number }).status : 422;
        throw new GithubToolError(status, error instanceof Error ? error.message : String(error));
      }
    }, { organizationId: caller.organizationId, visibility, userId, principal: caller.record.principal, via: 'github tool' });
    return { repository, visibility };
  }

  /** A release asset, streamed from `body` to GitHub (up to 2 GiB; nothing is held). */
  async uploadReleaseAsset(token: string, input: { repository: string; release: number; name: string; label?: string; size: number;
    contentType?: string; body: NodeJS.ReadableStream }): Promise<{ status: number; body: unknown }> {
    const caller = await this.deps.access.callerFor(token);
    if (!caller) throw new GithubToolError(401, 'tavya did not accept this token');
    const seen: { repository?: Repository } = {};
    try {
      return await this.decidedUpload(caller, input, seen);
    } catch (error) {
      await this.recordFailure(caller, 'POST', `/repos/${input.repository}/releases/${input.release}/assets?name=${input.name}`, seen.repository, error);
      throw error;
    }
  }

  private async decidedUpload(caller: Caller, input: { repository: string; release: number; name: string; label?: string; size: number;
    contentType?: string; body: NodeJS.ReadableStream }, seen: { repository?: Repository }): Promise<{ status: number; body: unknown }> {
    if (!this.deps.app) throw new GithubToolError(503, 'this installation has no GitHub App');
    const [owner, name] = String(input.repository ?? '').split('/');
    if (!owner || !name) throw new GithubToolError(400, 'repository is <owner>/<name>');
    if (!Number.isSafeInteger(input.release) || input.release <= 0) throw new GithubToolError(400, 'release is the release\'s numeric id');
    if (!/^[^/\\\0]{1,255}$/.test(input.name ?? '')) throw new GithubToolError(400, 'name the asset file');
    if (!Number.isSafeInteger(input.size) || input.size <= 0) throw new GithubToolError(411, 'send the asset with its Content-Length');
    if (input.size > MAX_RELEASE_ASSET_BYTES) throw new GithubToolError(413, 'GitHub takes release assets of at most 2 GiB');
    const repository = await this.deps.access.repository(caller, owner, name);
    if (!repository) throw new GithubToolError(404, notReachable(`${owner}/${name}`));
    seen.repository = repository;
    const reach = await this.deps.access.reach(caller, repository);
    if (!reach.write) throw new GithubToolError(403, askFor('Publishing releases of', reach.slug, 'write'));
    if (!await this.deps.access.allows(caller, 'github:releases:write'))
      throw new GithubToolError(403, ask('github:releases:write', `Publishing releases of ${reach.slug}`));
    const answer = await this.deps.app.uploadReleaseAsset(repository, input.release, input.name, input.label, input.body, input.size,
      input.contentType || 'application/octet-stream');
    await this.record(caller, repository, 'POST', `/repos/${reach.slug}/releases/${input.release}/assets?name=${input.name}`, answer.status, [], 'releases',
      { bytes: input.size });
    return { status: answer.status, body: trimmed(withoutCredentials(answer.body)) };
  }

  /** A call tavya refused (or that failed before GitHub answered): an event, and an audit row for a write. */
  private async recordFailure(caller: Caller, method: string, written: string, repository: Repository | undefined, error: unknown): Promise<void> {
    const status = error instanceof GithubToolError ? error.status : 502;
    const reason = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    const named = /^\/repos\/([^/?#]+)\/([^/?#]+)/.exec(written);
    const payload = { repository: repository ? `${repository.owner}/${repository.name}` : named ? `${named[1]}/${named[2]}` : undefined,
      ...(repository ? { repositoryId: repository.id } : {}), method, path: written.slice(0, 500), status,
      [error instanceof GithubToolError ? 'refused' : 'error']: reason };
    try {
      if (method !== 'GET') await this.deps.store.appendAudit({ principalId: caller.taskId ? `task:${caller.taskId}` : caller.record.principal,
        action: error instanceof GithubToolError ? 'github.api-refused' : 'github.api-failed',
        scopeKey: repository ? `repository:${repository.id}` : `organization:${caller.organizationId}`,
        detail: { ...payload, ...(caller.taskId ? { taskId: caller.taskId } : {}), principal: caller.record.principal } });
      if (!caller.taskId) return;
      const event = { taskId: caller.taskId, type: 'github.api', ts: Date.now(), payload };
      const seq = await this.deps.store.appendEvent(event);
      this.deps.emit?.({ ...event, seq });
    } catch { /* the refusal is still answered */ }
  }

  private async record(caller: Caller, repository: Repository, method: string, path: string, status: number,
    refs: Array<{ ref: string; old?: string; new?: string }> | undefined, kind: Kind | 'create', extra: Record<string, unknown> = {}): Promise<void> {
    const payload = { repository: `${repository.owner}/${repository.name}`, repositoryId: repository.id, method, path, status, kind,
      ...(refs?.length ? { refs } : {}), ...extra };
    if (method !== 'GET') await this.deps.store.appendAudit({ principalId: caller.taskId ? `task:${caller.taskId}` : caller.record.principal,
      action: status < 400 ? 'github.api' : 'github.api-failed', scopeKey: `repository:${repository.id}`,
      detail: { ...payload, ...(caller.taskId ? { taskId: caller.taskId } : {}), principal: caller.record.principal } });
    if (!caller.taskId) return;
    const event = { taskId: caller.taskId, type: 'github.api', ts: Date.now(), payload };
    const seq = await this.deps.store.appendEvent(event);
    this.deps.emit?.({ ...event, seq });
  }
}

const API_ORIGIN = 'https://api.github.com';

/**
 * The request's path as GitHub routes it, or a 400. A route is decided on this
 * exact path and it is what reaches GitHub, so it must be its own
 * normalization: no empty segment (`//`, which `URL` keeps but front ends may
 * collapse), no `.`/`..`, no backslash or control character, and no encoded
 * `/`, `\`, `.`, `%` or NUL. Percent-encoding anything else (a file name's
 * space, a ref's UTF-8) stays allowed. One trailing `/` is dropped.
 */
export function canonicalPath(raw: string): { path: string; search: string } {
  const text = (raw.startsWith(`${API_ORIGIN}/`) ? raw.slice(API_ORIGIN.length) : raw).split('#')[0]!;
  const query = text.indexOf('?');
  const written = query < 0 ? text : text.slice(0, query);
  const path = written.length > 1 && written.endsWith('/') ? written.slice(0, -1) : written;
  const refused = () => new GithubToolError(400, `${raw.slice(0, 200)} is not a canonical path: write it as GitHub routes it, `
    + 'starting with /, with no empty, "." or ".." segment, no backslash, no percent-encoded "/", "\\", ".", "%" or NUL, and anything else outside a URL percent-encoded');
  if (!path.startsWith('/') || /[\\\x00-\x20\x7f]/.test(path)) throw refused();
  if (path !== '/' && path.slice(1).split('/').some((segment) => segment === '' || segment === '.' || segment === '..' || /%(?:2f|5c|2e|25|00)/i.test(segment)))
    throw refused();
  let url: URL;
  try { url = new URL(text, API_ORIGIN); } catch { throw refused(); }
  if (url.origin !== API_ORIGIN || url.pathname.replace(/(.)\/$/, '$1') !== path) throw refused();
  return { path, search: url.search };
}

/** Fields of GitHub's answers that are credentials: a private repository's `temp_clone_token` clones it. */
const CREDENTIAL_FIELDS = new Set(['temp_clone_token', 'token']);
/** GitHub's token formats, wherever they appear in a string. */
const GITHUB_TOKEN = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g;
/** A signed URL's credential (raw.githubusercontent.com's `?token=` on a private file's download_url). */
const URL_TOKEN = /([?&])token=[^&#\s"]*&?/g;
const WITHHELD = 'withheld-by-tavya';

/**
 * GitHub's answer without the credentials it carries: no GitHub token reaches
 * a world (wiki features/github-tool). Fields named as credentials are
 * dropped; a token-shaped string, or a URL's `token=`, is replaced.
 */
export function withoutCredentials(value: unknown): unknown {
  if (typeof value === 'string') {
    const unsigned = value.includes('token=') && /^https?:\/\//.test(value) ? value.replace(URL_TOKEN, '$1').replace(/[?&]$/, '') : value;
    return unsigned.replace(GITHUB_TOKEN, WITHHELD);
  }
  if (Array.isArray(value)) return value.map(withoutCredentials);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).filter(([key]) => !CREDENTIAL_FIELDS.has(key)).map(([key, each]) => [key, withoutCredentials(each)]));
  return value;
}

/** An answer an agent can read: long lists and bodies cut, saying so. */
function trimmed(body: unknown): unknown {
  const text = JSON.stringify(body ?? null);
  if (text.length <= MAX_ANSWER_CHARS) return body;
  if (Array.isArray(body)) {
    const kept: unknown[] = [];
    let size = 2;
    for (const item of body) { size += JSON.stringify(item).length + 1; if (size > MAX_ANSWER_CHARS) break; kept.push(item); }
    return { items: kept, truncated: `${kept.length} of ${body.length} shown: ask for fewer (per_page, page)` };
  }
  return { truncated: `${text.length} characters, cut to ${MAX_ANSWER_CHARS}`, text: text.slice(0, MAX_ANSWER_CHARS) };
}

export { repositoryCapability };
