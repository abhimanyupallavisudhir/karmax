import { Client, Connection, defaultGrpcRetryOptions, makeGrpcRetryInterceptor, type WorkflowClientInterceptor } from '@temporalio/client';
import { msToTs } from '@temporalio/common/lib/time';
import { TemporalConn } from './config.js';
import { WORKFLOW_TASK_TIMEOUT } from '../workflows/names.js';

/** gRPC's 4 MiB default is smaller than one page of an ordinary history: a
 * page of turns with their conversation carried 6.3 MB on tavya.io, so every
 * history read (the replay gates, fetchHistory) failed with RESOURCE_EXHAUSTED.
 * Temporal caps a whole history at 50 MB. */
const MAX_RECEIVE_BYTES = 64 * 1024 * 1024;

/**
 * Every workflow this client starts runs with `WORKFLOW_TASK_TIMEOUT` unless its
 * start names one. Temporal's own default is 10 s, which a coordinator's replay
 * outlasts after a restart; one start site that forgets the option is enough to
 * leave a singleton able to answer no query for minutes (tavya-error
 * 96e3847f19e1b000: every coordinator ran at 10 s, since only task starts named
 * the timeout). A default here covers every start site, present and future.
 */
export function defaultWorkflowTaskTimeout(): WorkflowClientInterceptor {
  const timeout = msToTs(WORKFLOW_TASK_TIMEOUT);
  const withTimeout = <O extends { workflowTaskTimeout?: unknown }>(options: O): O =>
    options.workflowTaskTimeout ? options : { ...options, workflowTaskTimeout: timeout };
  return {
    startWithDetails: (input, next) => next({ ...input, options: withTimeout(input.options) }),
    signalWithStart: (input, next) => next({ ...input, options: withTimeout(input.options) }),
    startUpdateWithStart: (input, next) => next({ ...input, workflowStartOptions: withTimeout(input.workflowStartOptions) }),
  };
}

/**
 * Temporal's gRPC retries (the SDK's own defaults), ended by `close`. The SDK
 * retries a failed call from a timer, and a timer that fires after its
 * connection closed starts the retry on the shut-down channel: grpc-js throws
 * "Channel has been shut down" from the timer, uncaught, and the call never
 * settles (a test harness closing its client as its server stopped failed
 * whichever test file ran next in CI). So closing first stops new retries, lets
 * a retry already waiting start on the still-open channel (at most the SDK's
 * 5 s backoff), and only then closes it: a call failing after that fails to
 * its caller.
 */
export function retriesEndingAtClose(): { interceptor: ReturnType<typeof makeGrpcRetryInterceptor>; close(connection: Pick<Connection, 'close'>): Promise<void> } {
  const defaults = defaultGrpcRetryOptions();
  let closing = false;
  let retryWaitsUntil = 0;
  return {
    interceptor: makeGrpcRetryInterceptor({
      retryableDecider: (attempt, status) => !closing && defaults.retryableDecider(attempt, status),
      delayFunction: (attempt, status) => {
        const delay = defaults.delayFunction(attempt, status);
        retryWaitsUntil = Math.max(retryWaitsUntil, Date.now() + delay);
        return delay;
      },
    }),
    async close(connection) {
      closing = true;
      const wait = retryWaitsUntil - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait + 10));
      await connection.close();
    },
  };
}

export async function makeClient(conn: TemporalConn): Promise<{ client: Client; close(): Promise<void> }> {
  const retries = retriesEndingAtClose();
  const connection = await Connection.connect({ address: conn.address, apiKey: conn.apiKey, tls: conn.tls,
    channelArgs: { 'grpc.max_receive_message_length': MAX_RECEIVE_BYTES }, interceptors: [retries.interceptor] });
  const client = new Client({ connection, namespace: conn.namespace, interceptors: { workflow: [defaultWorkflowTaskTimeout()] } });
  return {
    client,
    async close() {
      await retries.close(connection);
    },
  };
}
