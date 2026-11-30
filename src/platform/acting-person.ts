import type { AgentSpec, TaskRecord } from '../domain/types.js';
import type { Store } from '../store/db.js';
import { defaultParticipant, participantAuthorization } from './agent-authority.js';
import { avatarForRole } from './avatars.js';
import { delegatedFromParent } from './delegation.js';

/**
 * The person a turn acts for, or undefined when it acts for nobody (SPEC §8.2).
 *
 * The same person its platform token names (`turnAuthority`): the one whose
 * delegation that agent carries, however many agents created the task for
 * them. An Avatār is its own identity, never a person: not its creator's, not
 * its caller's. Nor is a task's `createdBy`: it says who a task is for (a CEO
 * draft's is the organization's owner), not who authorized it.
 *
 * A withdrawn delegation still names its person here: such a turn never runs
 * (minting its token refuses, saying who can authorize it again), and must
 * not be turned into a wait for an account first.
 */
export async function actingPerson(store: Store, turn: {
  taskId: string; projectId: string; role: string; participant?: string;
  agents?: Record<string, Partial<AgentSpec> | undefined>;
  /** What a task that stores no authorization (a legacy one) was started with. */
  started?: { principal?: string; delegationId?: string };
}): Promise<string | undefined> {
  if (await avatarForRole(store, { taskId: turn.taskId, projectId: turn.projectId, ...(turn.agents ? { agents: turn.agents } : {}) }, turn.role))
    return undefined;
  const task = await store.getTask(turn.taskId);
  const participant = turn.participant ?? defaultParticipant(turn.role as Parameters<typeof defaultParticipant>[0]);
  return personOf(store, task, participantAuthorization(task?.params, participant), turn.started, new Set());
}

/** The person a task's main agent acts for. */
export async function taskPerson(store: Store, taskId: string): Promise<string | undefined> {
  const task = await store.getTask(taskId);
  return task && mainPerson(store, task, new Set());
}

type Authorized = { principal?: string; delegationId?: string };

async function mainPerson(store: Store, task: TaskRecord, seen: Set<string>): Promise<string | undefined> {
  if (await avatarForRole(store, { taskId: task.id, projectId: task.projectId,
    agents: { do: task.params?.['agent:do'] as Partial<AgentSpec> | undefined } }, 'do')) return undefined;
  return personOf(store, task, undefined, undefined, seen);
}

async function personOf(store: Store, task: TaskRecord | undefined, agent: Authorized | undefined,
  started: Authorized | undefined, seen: Set<string>): Promise<string | undefined> {
  const stored = agent ?? task?.params?._authorization as Authorized | undefined;
  const principal = stored?.principal ?? (stored ? undefined : started?.principal);
  if (principal?.startsWith('avatar:')) return undefined;
  const delegationId = agent ? agent.delegationId : stored?.delegationId ?? started?.delegationId;
  const person = delegationId
    ? (await store.humanDelegationRow(delegationId))?.record?.humanUserId : undefined;
  if (typeof person === 'string' && person) return person;
  if (principal?.startsWith('user:')) return principal.slice(5) || undefined;
  // A sub-task acts with its parent's authority (delegation.ts).
  if (!agent && delegatedFromParent(task) && task && !seen.has(task.id)) {
    const parent = await store.getTask(task.parentTaskId);
    return parent && mainPerson(store, parent, new Set([...seen, task.id]));
  }
  return undefined;
}
