import type { Store } from '../store/db.js';
import type { AuthorizationService } from './authorization.js';
import { allows } from './capabilities.js';
import { runAudienceAsync, taskPerson } from '../store/task-audience.js';

/**
 * A share lasts only while its sharer can read what it shares (wiki
 * features/project-files § Sharing; the CEO's review of #1368, item 4a). A
 * public link (Latest or Snapshot) and a named share hold the authority of
 * whoever made them, so each is judged anew, on every serve, by what that
 * creator holds in the project now: nothing readable → the link answers as one
 * that does not exist and the share opens nothing; Git but not data (lost
 * `project:settings:read`) → the data inside is left out. Nothing is ended, so
 * restoring their access opens it again.
 *
 * Who the creator is: a person (`user:<id>`), or for an agent
 * (`task-agent:<task>:<role>`) the person its task acts for (`taskPerson`,
 * the walk the conversion of the owner's links uses too). A creator that
 * resolves to nobody (a link from before links recorded it, a task gone)
 * reads nothing.
 *
 * Cost: one read of the person's authorization inputs
 * (`AuthorizationService.capabilitiesAsync`, the permission engine's own
 * live read; uncached by design, so a revocation holds at once), plus, for an
 * agent's link, the task walk once per process (a task's person never
 * changes). Measured in benchmarks/file-share-creators.ts.
 */

/** What a creator still reads in the project: anything (Git), and its data. */
export interface CreatorReach { read: boolean; data: boolean }

const ALL: CreatorReach = { read: true, data: true };
const NOTHING: CreatorReach = { read: false, data: false };

/** The person each agent creator acts for, once looked up (a task's person never changes). Bounded. */
const persons = new Map<string, string | null>();
const PERSONS_MAX = 10_000;

async function creatorPerson(store: Pick<Store, 'db'>, createdBy: string | undefined): Promise<string | undefined> {
  if (createdBy?.startsWith('user:')) return createdBy.slice(5) || undefined;
  if (!createdBy?.startsWith('task-agent:')) return undefined;
  if (persons.has(createdBy)) return persons.get(createdBy) ?? undefined;
  const task = /^task-agent:([^:]+):/.exec(createdBy)?.[1];
  const person = task ? (await runAudienceAsync(taskPerson(task), async (sql, params) => store.db.prepare(sql).all(...params))) ?? null : null;
  // Only a found person is kept: a task not found now may be one whose row is still being written.
  if (person) {
    if (persons.size >= PERSONS_MAX) persons.delete(persons.keys().next().value!);
    persons.set(createdBy, person);
  }
  return person ?? undefined;
}

export class ShareCreators {
  constructor(private readonly deps: { store: Pick<Store, 'db'>;
    /** The server's authorization service. Without one (a bare test fixture: every server has it) there is nothing to judge with, and every creator reads all. */
    authorization?: Pick<AuthorizationService, 'capabilitiesAsync'>;
    /** Whether a Files path lies in data (a share of data opens nothing once its sharer no longer reads data). Unknown: in data. */
    inData?: (projectId: string, path: string) => Promise<boolean> }) {}

  /**
   * Whether a share of `path` made by `createdBy` opens anything now, and with
   * data: nothing when they read nothing of the project, or the path is in data
   * and they no longer read data.
   */
  async opens(createdBy: string | undefined, projectId: string, path: string, seen?: Map<string, Promise<CreatorReach>>): Promise<CreatorReach> {
    const reach = await this.reach(createdBy, projectId, seen);
    if (!reach.read || reach.data) return reach;
    const data = this.deps.inData ? await this.deps.inData(projectId, path).catch(() => true) : true;
    return data ? NOTHING : reach;
  }

  /** What `createdBy` reads in `projectId` now. `seen` reuses answers within one request. */
  async reach(createdBy: string | undefined, projectId: string, seen?: Map<string, Promise<CreatorReach>>): Promise<CreatorReach> {
    const key = `${createdBy ?? ''}\n${projectId}`;
    const known = seen?.get(key);
    if (known) return known;
    const answer = this.read(createdBy, projectId);
    seen?.set(key, answer);
    return answer;
  }

  private async read(createdBy: string | undefined, projectId: string): Promise<CreatorReach> {
    const authorization = this.deps.authorization;
    if (!authorization) return ALL;
    const person = await creatorPerson(this.deps.store, createdBy).catch(() => undefined);
    if (!person) return NOTHING;
    const held = await authorization.capabilitiesAsync(`user:${person}`, projectId).catch(() => []);
    const read = allows(held, 'repository:read');
    return { read, data: read && allows(held, 'project:settings:read') };
  }
}
