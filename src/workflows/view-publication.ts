import { patched, proxyActivities, isCancellation } from '@temporalio/workflow';
import { ActivityCancellationType } from '@temporalio/common';
import type { coreActivities } from '../activities/core.js';
import { hadLiveWorldWork, hasLiveWorldWork, lifecyclePublication, type PublishedView } from '../domain/view-publication.js';

// A park saves the world first, which takes as long as its files take to
// read (88 minutes for 9.2 GB on Agent37): its heartbeat, kept only while the
// save makes progress (PARK_STALL_MS in activities/core.ts), says whether it
// is alive. The wall-clock bound is a backstop; 30 minutes killed every such
// save, so the world never parked (tavya-error 9b2585d1a9b1b931).
const lifecycle = proxyActivities<Pick<coreActivities, 'parkWaitingWorld'>>({
  startToCloseTimeout: '24 hours', heartbeatTimeout: '30 seconds',
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  retry: { maximumAttempts: 3 },
});

/** Await maintenance before advancing the workflow, but persist status in a
 * short activity. Old histories retain their exact publishView commands. */
export async function publishTaskView(
  core: Pick<coreActivities, 'publishView' | 'recordEvent'>,
  taskId: string, view: PublishedView, reference?: string,
): Promise<void> {
  if (!patched('waiting-world-lifecycle-v1')) {
    if (reference === undefined) await core.publishView(taskId, view);
    else await core.publishView(taskId, view, reference);
    return;
  }
  const fence = await core.publishView(taskId, view, reference, { separateLifecycle: true });
  const startingAgent = patched('non-idle-world-waits-v1')
    ? (patched('out-of-compute-parks-v1') ? hasLiveWorldWork(view) : hadLiveWorldWork(view))
    : view.waitingFor?.kind === 'agentSlot' && view.waitingFor.detail === 'Starting agent';
  if (!fence || startingAgent || (view.status !== 'waiting' && view.status !== 'blocked')
    || !(view.world ?? view.state?.recoveryWorld)) return;
  try { await lifecycle.parkWaitingWorld(taskId, lifecyclePublication(view), fence); }
  catch (error) {
    if (isCancellation(error)) throw error;
    // The authoritative status is already saved. Provider auto-pause remains
    // the cost backstop if independent maintenance exhausts its retries.
    await core.recordEvent(taskId, 'world.warning', { warning: 'Waiting-world maintenance exhausted its retries' });
  }
}

/** The lifecycle sweep's park of a waiting task's world that the task's own
 * park left running (an access held it past PARK_IN_USE_WAIT, or it was
 * missed; tavya#1599): the same activity, with the task's last publication and
 * its fence, in a workflow of its own so the task waits on nothing. It parks
 * only if that publication is still the task's latest, and records
 * `world.park-swept`. Started by src/temporal/swept-park.ts. */
export async function parkWaitingTaskWorld(taskId: string, view: Parameters<coreActivities['parkWaitingWorld']>[1],
  fence: string, swept: { idleMs: number }): Promise<void> {
  await lifecycle.parkWaitingWorld(taskId, view, fence, swept);
}
