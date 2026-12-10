#!/usr/bin/env node
// Which model-login grants the quota scheduler made, and which bypassed it:
// read-only, from the account coordinator's own Temporal history (every run in
// the window). Written for #1378 (wiki features/quota-scheduling § Diagnose):
// one queued passthrough request (a turn with no login to spend) used to send
// the whole queue down the arrival-order path, so turns the planner had just
// held went to the first login in their list whatever its quota. 2026-12-03..10:
// 278 of 2,648 login grants, 275 of them turns the planner held.
//
// On the production host (ops/production-tavya), from the app container:
//   sudo docker cp scripts/account-grants-audit.mjs karmax-app-1:/tmp/ && \
//   sudo docker exec -e KARMAX_TEMPORAL_ADDRESS=temporal:7233 -e KARMAX_TEMPORAL_NAMESPACE=karmax \
//     karmax-app-1 node /tmp/account-grants-audit.mjs [days=7] [--list]
//
// A grant is "planned" when the coordinator's last plan (planAccountGrants)
// named it; otherwise it was made in arrival order (after a passthrough, a
// failed plan, or before the run's first plan). Prints totals, the bypassed
// grants by what the last plan had said of them, and, with --list, each burst.
const { Connection, Client } = await import(process.env.TEMPORAL_CLIENT ?? '/app/node_modules/@temporalio/client/lib/index.js');
const days = Number(process.argv.slice(2).find((a) => /^\d+(\.\d+)?$/.test(a)) ?? 7);
const list = process.argv.includes('--list');
const connection = await Connection.connect({ address: process.env.KARMAX_TEMPORAL_ADDRESS ?? 'localhost:7233',
  channelArgs: { 'grpc.max_receive_message_length': 128 * 1024 * 1024 } });
const client = new Client({ connection, namespace: process.env.KARMAX_TEMPORAL_NAMESPACE ?? 'default' });
const since = Date.now() - days * 86_400_000;
const ms = (time) => Number(time.seconds) * 1000 + Math.floor((time.nanos ?? 0) / 1e6);
const decode = (payload) => { try { return JSON.parse(Buffer.from(payload.data).toString()); } catch { return undefined; } };
const grants = [];
for await (const run of client.workflow.list({ query: `WorkflowId = 'account-coordinator'` })) {
  if (run.closeTime && run.closeTime.getTime() < since) continue;
  const names = new Map();
  let plan, passthroughAt = 0;
  for (const event of (await client.workflow.getHandle('account-coordinator', run.runId).fetchHistory()).events) {
    const at = ms(event.eventTime);
    const scheduled = event.activityTaskScheduledEventAttributes;
    if (scheduled) names.set(String(event.eventId), scheduled.activityType.name);
    const done = event.activityTaskCompletedEventAttributes;
    if (done && names.get(String(done.scheduledEventId)) === 'planAccountGrants') plan = decode(done.result.payloads[0]);
    const signal = event.workflowExecutionSignaledEventAttributes;
    if (signal?.signalName === 'leaseAccount') {
      const request = decode(signal.input.payloads[0]);
      if (Array.isArray(request?.allowed) && request.allowed.length === 0) passthroughAt = at;
    }
    const sent = event.signalExternalWorkflowExecutionInitiatedEventAttributes;
    if (!sent || sent.signalName !== 'accountGranted' || at < since) continue;
    const grant = decode(sent.input.payloads[0]);
    if (!grant?.accountId || grant.accountId.startsWith('(')) continue;
    const taskId = sent.workflowExecution?.workflowId ?? sent.execution?.workflowId;
    const same = (x) => x.taskId === taskId && x.turnId === grant.turnId;
    grants.push({ at, taskId, accountId: grant.accountId, planned: !!plan?.grants?.some(same),
      lastPlanSaid: plan?.holds?.find(same)?.status, afterPassthrough: passthroughAt > 0 && at - passthroughAt < 120_000 });
  }
}
const bypassed = grants.filter((g) => !g.planned);
const count = (rows, key) => rows.reduce((m, r) => { const k = key(r); m[k] = (m[k] ?? 0) + 1; return m; }, {});
console.log(JSON.stringify({ days, grants: grants.length, planned: grants.length - bypassed.length, bypassed: bypassed.length,
  bypassedBy: count(bypassed, (g) => `${g.lastPlanSaid ?? 'not planned'}${g.afterPassthrough ? ', after a passthrough' : ''}`),
  bypassedLogins: count(bypassed, (g) => g.accountId) }, null, 1));
if (list) {
  const bursts = new Map();
  for (const g of bypassed) { const k = Math.floor(g.at / 10_000); if (!bursts.has(k)) bursts.set(k, []); bursts.get(k).push(g); }
  for (const burst of bursts.values()) console.log(new Date(burst[0].at).toISOString(), burst.length, 'turns',
    [...new Set(burst.map((g) => g.accountId))].join(','), burst.map((g) => g.taskId).join(' '));
}
