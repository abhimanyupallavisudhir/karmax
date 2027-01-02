import { setImmediate as nextTurn } from 'node:timers/promises';

/** How long one stretch of synchronous work may hold the event loop before it
 * lets timers, I/O and other requests run. */
export const TURN_MS = 20;

let since = performance.now();
/** Counts stretches: which one a waiting caller saw when it yielded. */
let stretch = 0;

/** Whether the work running now has held the event loop for TURN_MS since it
 * last turned: then `await yieldTurn()`. One clock for the whole process, so
 * walks running side by side (each awaiting only promises already resolved)
 * stay under it together. A check costs a clock read, so a hot loop can ask
 * every iteration. */
export function turnSpent(): boolean {
  return performance.now() - since >= TURN_MS;
}

/** Let the event loop turn (setImmediate), then go on in a new stretch. Of
 * callers that yielded together, the first to resume starts the new stretch
 * and the others share it, waiting another turn once it is spent: each
 * starting its own would hold the loop for TURN_MS times their number. */
export async function yieldTurn(): Promise<void> {
  for (;;) {
    const seen = stretch;
    await nextTurn();
    if (stretch === seen) { stretch++; since = performance.now(); return; }
    if (!turnSpent()) return;
  }
}
