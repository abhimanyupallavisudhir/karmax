#!/usr/bin/env node
// How long each activity of a task's workflow took, across every run (each
// continue-as-new), from Temporal's own history: read-only. Used to measure
// "Bringing in sub-tasks' data" (refreshResourceForks) and "Bringing in newer
// data" (integratePublishedResources) for pramana #137/#227 (wiki
// reviews/2026-12-07-data-sync).
//
// On the production host (ops/production-tavya), from the app container:
//   sudo docker cp scripts/activity-timings.mjs karmax-app-1:/tmp/ && \
//   sudo docker exec karmax-app-1 node /tmp/activity-timings.mjs <task id> ['refresh|integrat|prepareChild']
//
// Prints, per run, each matching activity's start, duration, attempts and
// outcome; activities still running are listed as RUNNING.
const { Connection, Client } = await import(process.env.TEMPORAL_CLIENT ?? '/app/node_modules/@temporalio/client/lib/index.js');
const [workflowId, pattern = '.'] = process.argv.slice(2);
if (!workflowId) { console.error('usage: activity-timings.mjs <task id> [activity name regex]'); process.exit(2); }
const filter = new RegExp(pattern);
const connection = await Connection.connect({ address: process.env.KARMAX_TEMPORAL_ADDRESS ?? 'localhost:7233',
  // A long task's history exceeds gRPC's default 4 MB message.
  channelArgs: { 'grpc.max_receive_message_length': 128 * 1024 * 1024 } });
const client = new Client({ connection, namespace: process.env.KARMAX_TEMPORAL_NAMESPACE ?? 'default' });
const runs = [];
for await (const run of client.workflow.list({ query: `WorkflowId="${workflowId}"` })) runs.push(run);
runs.sort((a, b) => a.startTime - b.startTime);
const ms = (time) => Number(time.seconds) * 1000 + Math.floor((time.nanos ?? 0) / 1e6);
for (const run of runs) {
  console.log('run', run.runId, run.status.name, run.startTime.toISOString());
  const scheduled = new Map();
  for (const event of (await client.workflow.getHandle(workflowId, run.runId).fetchHistory()).events) {
    const at = ms(event.eventTime);
    if (event.activityTaskScheduledEventAttributes) {
      scheduled.set(String(event.eventId), { name: event.activityTaskScheduledEventAttributes.activityType.name, at });
      continue;
    }
    if (event.activityTaskStartedEventAttributes) {
      const entry = scheduled.get(String(event.activityTaskStartedEventAttributes.scheduledEventId));
      if (entry) entry.attempt = event.activityTaskStartedEventAttributes.attempt;
      continue;
    }
    const end = event.activityTaskCompletedEventAttributes ?? event.activityTaskFailedEventAttributes
      ?? event.activityTaskTimedOutEventAttributes ?? event.activityTaskCanceledEventAttributes;
    const entry = end && scheduled.get(String(end.scheduledEventId));
    if (!entry) continue;
    scheduled.delete(String(end.scheduledEventId));
    const outcome = event.activityTaskCompletedEventAttributes ? 'ok'
      : event.activityTaskFailedEventAttributes ? `FAIL ${(end.failure?.message ?? '').slice(0, 160)}` : 'timed out or cancelled';
    if (filter.test(entry.name))
      console.log(' ', new Date(entry.at).toISOString().slice(5, 19), `${((at - entry.at) / 1000).toFixed(1)}s`, entry.name, `attempts=${entry.attempt ?? 1}`, outcome);
  }
  for (const entry of scheduled.values()) if (filter.test(entry.name))
    console.log(' ', new Date(entry.at).toISOString().slice(5, 19), 'RUNNING', entry.name);
}
process.exit(0);
