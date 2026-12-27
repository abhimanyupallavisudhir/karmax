#!/usr/bin/env node
// How long turns were "Held for higher-priority work", by provider and task:
// read-only, from the account coordinator's own Temporal history (every
// planAccountGrants in the window), plus the turns held right now. Written for
// #1806 (wiki features/quota-scheduling § Diagnose): Codex turns were held for
// days while both Codex logins sat at 1% of their week, because every login was
// priced by the whole organization's demand, Claude's included.
//
// On the production host (ops/production-tavya), from the app container:
//   sudo docker cp scripts/quota-holds-audit.mjs karmax-app-1:/tmp/ && \
//   sudo docker exec -e KARMAX_TEMPORAL_ADDRESS=temporal:7233 -e KARMAX_TEMPORAL_NAMESPACE=karmax \
//     karmax-app-1 node /tmp/quota-holds-audit.mjs [days=30] [--list]
//
// A turn held by one plan counts as held until the next plan (at most 15
// minutes: a held turn is replanned within 10). Weekly use at the time is not in
// the history: compare with GET /api/accounts/usage, or rebuild it from
// usage_events (agent.tokens by metadata.account) over the learned capacity.
// Turns let through a hold for the live flow they continue (#1811, wiki
// features/quota-scheduling § Live flows) are the plans' grants that carry
// `liveFlow`; live turns no login could run are `quota` holds with `live`.
const { Connection, Client } = await import(process.env.TEMPORAL_CLIENT ?? '/app/node_modules/@temporalio/client/lib/index.js');
const days = Number(process.argv.slice(2).find((a) => /^\d+(\.\d+)?$/.test(a)) ?? 30);
const list = process.argv.includes('--list');
const connection = await Connection.connect({ address: process.env.KARMAX_TEMPORAL_ADDRESS ?? 'localhost:7233',
  channelArgs: { 'grpc.max_receive_message_length': 512 * 1024 * 1024 } });
const client = new Client({ connection, namespace: process.env.KARMAX_TEMPORAL_NAMESPACE ?? 'default' });
const since = Date.now() - days * 86_400_000;
const ms = (time) => Number(time.seconds) * 1000 + Math.floor((time.nanos ?? 0) / 1e6);
const decode = (payload) => { try { return JSON.parse(Buffer.from(payload.data).toString()); } catch { return undefined; } };
const plans = [], letThrough = {}, liveQuota = new Set();
for await (const run of client.workflow.list({ query: `WorkflowId = 'account-coordinator'` })) {
  if (run.closeTime && run.closeTime.getTime() < since) continue;
  const scheduled = new Map();
  for (const event of (await client.workflow.getHandle('account-coordinator', run.runId).fetchHistory()).events) {
    const s = event.activityTaskScheduledEventAttributes;
    if (s?.activityType.name === 'planAccountGrants') scheduled.set(String(event.eventId), { at: ms(event.eventTime), input: decode(s.input.payloads[0]) });
    const done = event.activityTaskCompletedEventAttributes;
    const plan = done && scheduled.get(String(done.scheduledEventId));
    if (!plan || plan.at < since) continue;
    const result = decode(done.result.payloads[0]);
    const provider = new Map((plan.input?.queue ?? []).map((q) => [`${q.taskId} ${q.turnId}`, q.provider ?? '?']));
    for (const g of result?.grants ?? []) if (g.liveFlow) letThrough[g.liveFlow] = (letThrough[g.liveFlow] ?? 0) + 1;
    for (const h of result?.holds ?? []) if (h.status === 'quota' && h.live) liveQuota.add(`${h.taskId} ${h.turnId}`);
    plans.push({ at: plan.at, held: (result?.holds ?? []).filter((h) => h.status === 'held')
      .map((h) => ({ taskId: h.taskId, provider: provider.get(`${h.taskId} ${h.turnId}`) ?? '?', until: h.until })) });
  }
}
plans.sort((a, b) => a.at - b.at);
const byProvider = {}, byTask = new Map();
plans.forEach((plan, i) => {
  const hours = Math.min((plans[i + 1]?.at ?? Date.now()) - plan.at, 15 * 60_000) / 3_600_000;
  for (const h of plan.held) {
    byProvider[h.provider] = (byProvider[h.provider] ?? 0) + hours;
    const t = byTask.get(h.taskId) ?? { provider: h.provider, hours: 0, first: plan.at, last: plan.at, until: 0 };
    t.hours += hours; t.last = plan.at; t.until = Math.max(t.until, h.until ?? 0);
    byTask.set(h.taskId, t);
  }
});
const live = await client.workflow.getHandle('account-coordinator').query('accountQueue');
const round = (x) => Math.round(x * 10) / 10;
console.log(JSON.stringify({ days, plans: plans.length,
  heldTaskHours: Object.fromEntries(Object.entries(byProvider).map(([p, h]) => [p, round(h)])),
  heldTasks: byTask.size, letThrough, liveTurnsOutOfQuota: liveQuota.size,
  heldNow: (live.holds ?? []).filter((h) => h.status === 'held').map((h) => ({ taskId: h.taskId, until: h.until && new Date(h.until).toISOString() })),
  queuedNow: live.queue?.length ?? 0, runningNow: live.granted?.length ?? 0 }, null, 1));
if (list) for (const [taskId, t] of [...byTask].sort((a, b) => b[1].hours - a[1].hours))
  console.log(taskId, t.provider, `${round(t.hours)} h`, new Date(t.first).toISOString(), '→', new Date(t.last).toISOString(),
    t.until ? `said until ${new Date(t.until).toISOString()}` : '');
