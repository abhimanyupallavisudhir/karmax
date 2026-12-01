import { forkConversation, type ForkCut } from '../domain/forks.js';
import type { Message } from '../domain/types.js';
import type { Store } from '../store/db.js';
import { MAIN_AGENT } from '../domain/participants.js';
import { readTurnEnd } from '../agent/fork-at.js';
import { forkFilesAt, type ForkFiles } from './fork.js';

/** A task's conversation with `role`'s agent as it stands: what its workflow
 * last published, then what was said to it since (a running turn has read, or
 * will read, those). */
export async function sourceConversation(store: Pick<Store, 'taskSnapshotAsync' | 'eventsOfType'>, taskId: string,
  role: string): Promise<{ messages: Message[]; agent: string }> {
  const view = await store.taskSnapshotAsync(taskId);
  const { messages, agent } = forkConversation(view, role);
  const known = new Set(messages.map((message) => message.id));
  const thread = view?.participants?.length ? MAIN_AGENT : role;
  const said = (await store.eventsOfType(taskId, 'conversation.message'))
    .map((event) => event.payload as { role?: string; message?: Message })
    .filter(({ role: to, message }) => to === thread && message?.id && !known.has(message.id)).map(({ message }) => message!);
  return { messages: [...messages, ...said], agent };
}

/** The files there are now for where `cut` leaves `taskId`'s agent. Read when
 * the fork is made, and again when one that meant the source's current files
 * starts: its agents may have worked in between. */
export async function forkFilesFor(store: Pick<Store, 'kvGet' | 'eventsOfType' | 'worldCheckpoints' | 'currentWorld'>,
  source: { taskId: string; participant: string; landed: boolean }, cut: ForkCut): Promise<ForkFiles | undefined> {
  if (!cut.last) return undefined;
  const end = await readTurnEnd(store, source.taskId, source.participant, cut.last);
  const endedAt = end?.endedAt ?? cut.last.ts;
  const [prompts, checkpoints, world] = await Promise.all([
    store.eventsOfType(source.taskId, 'turn.prompt'), store.worldCheckpoints(source.taskId), store.currentWorld(source.taskId)]);
  const nextStart = prompts.find((event) => event.ts > endedAt)?.ts;
  return forkFilesAt({ endedAt, landed: source.landed || !world, checkpoints,
    ...(nextStart !== undefined ? { nextStart } : {}), ...(end?.commits ? { commits: end.commits } : {}) });
}
