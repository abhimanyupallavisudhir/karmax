import { ActivityFailure, condition, defineSignal, proxyActivities, setHandler } from '@temporalio/workflow';

/** tests/temporal-drain-semantics.test.ts: what a worker that stopped polling still does. */
const acts = proxyActivities<{
  beat(ms: number, fail: boolean): Promise<string>;
  where(): Promise<string>;
}>({ startToCloseTimeout: '5 minutes', heartbeatTimeout: '2 seconds', retry: { maximumAttempts: 1 } });

export const next = defineSignal('next');

export async function drainProbe(ms: number, fail: boolean): Promise<{ beat: string; after: string }> {
  let go = false;
  setHandler(next, () => { go = true; });
  let beat: string;
  try { beat = await acts.beat(ms, fail); }
  catch (error) { beat = `failed: ${error instanceof ActivityFailure ? error.cause?.message : String(error)}`; }
  await condition(() => go);
  return { beat, after: await acts.where() };
}
