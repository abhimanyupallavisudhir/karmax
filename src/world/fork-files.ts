import type { ForkCut } from '../domain/forks.js';
import type { Store } from '../store/db.js';
import { readTurnEnd } from '../agent/fork-at.js';
import { forkFilesAt, type ForkFiles } from './fork.js';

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
