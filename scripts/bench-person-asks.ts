#!/usr/bin/env -S npx tsx
// How long Store.personAsksOpen takes on a large conversation (#1494): the
// Inbox row of a question asked of people lasts while the Status card's ask
// is open, so every save of a task with such a row derives its asks. Run:
//   npx tsx scripts/bench-person-asks.ts        (N=1000 for a smaller one)
// Prints the derivation cold, memoized, and a save with an ask open.
import { Store } from '../src/store/db.js';
import { conversationAsks } from '../src/domain/task-asks.js';
const N = Number(process.env.N ?? 5000);
const store = await Store.create(':memory:');
const org = await store.createOrganization({ name: 'B', ownerUserId: 'owner' });
const project = await store.createProject('B', {}, org.id);
const task = await store.createTask({ projectId: project.id, title: 'Big', workflow: 'software-dev', workflowVersion: '1.0.0',
  params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'owner' } });
const form = '```form\n{"title": "Code", "fields": [{"name": "code", "label": "Code"}]}\n```';
const filler = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(10);
const t0 = Date.now() - N * 1000;
const messages: any[] = [];
for (let i = 0; i < N; i++) {
  const ts = t0 + i * 1000;
  if (i % 50 === 0) messages.push({ id: `ask-${i}`, role: 'agent', text: `Question ${i}?\n\n${form}`, ts, to: ['@creator'] });
  else if (i % 50 === 1) messages.push({ id: `u-${i}`, role: 'user', author: 'user:owner', text: '- Code: 1', ts });
  else messages.push({ id: `m-${i}`, role: i % 2 ? 'agent' : 'user', ...(i % 2 ? {} : { author: 'user:owner' }), text: `${filler} ${i}`, ts });
}
messages.push({ id: 'ask-last', role: 'agent', text: `Last?\n\n${form}`, ts: Date.now(), to: ['@creator'] });
const view = { taskId: task.id, title: 'Big', workflow: 'software-dev', stage: 'do', status: 'active', messages, actions: [], state: {}, updatedAt: Date.now() } as any;
const bytes = Buffer.byteLength(JSON.stringify(view));
const time = async (label: string, run: () => Promise<unknown> | unknown, n = 20) => {
  await run(); const start = performance.now(); for (let i = 0; i < n; i++) await run();
  console.log(`${label}: ${((performance.now() - start) / n).toFixed(1)} ms`);
};
console.log(`messages ${messages.length}, view ${(bytes / 1e6).toFixed(2)} MB`);
await time('saveView (no lifecycle event)', () => store.saveView(task.id, view, undefined, undefined, undefined, { lifecycleEvent: false }));
await time('personAsksOpen, nothing changed (memoized)', async () => { if (!(await store.personAsksOpen(task.id))) throw new Error('expected open'); });
await time('conversationAsks alone', () => conversationAsks(view));
await time('JSON.parse of the view', () => JSON.parse(JSON.stringify(view)));
await store.close();
{
  const store2 = await Store.create(':memory:');
  const org2 = await store2.createOrganization({ name: 'C', ownerUserId: 'owner' });
  const p2 = await store2.createProject('C', {}, org2.id);
  const ceo = await store2.createTask({ projectId: p2.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'owner' } });
  const t2 = await store2.createTask({ projectId: p2.id, title: 'Big', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'x' }, createdBy: { kind: 'task-agent', taskId: ceo.id, role: 'do' } as any });
  const msgs = [...messages];
  const v = (over: any = {}) => ({ ...view, taskId: t2.id, messages: [...msgs], ...over });
  await store2.saveView(t2.id, v({ status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'], detail: msgs.at(-1).text } }), undefined, undefined, undefined, { lifecycleEvent: false });
  await store2.appendEvent({ taskId: t2.id, type: 'view.updated', ts: Date.now(), payload: { stage: 'do', status: 'waiting', waitingFor: 'human', waitingDetail: msgs.at(-1).text } });
  await store2.appendEvent({ taskId: t2.id, type: 'task.escalated', ts: Date.now(), payload: { audience: ['@creator'], detail: msgs.at(-1).text, urgency: 'critical' } });
  console.log('escalated row:', (await store2.listInbox('owner', org2.id)).length);
  let i = 0;
  await time('saveView with an ask open, conversation unchanged (memo hit)', () => store2.saveView(t2.id, v({ updatedAt: Date.now() + i++ }), undefined, undefined, undefined, { lifecycleEvent: false }));
  await time('saveView with an ask open, a new message each save (memo miss)', () => { msgs.push({ id: `n-${i++}`, role: 'agent', text: 'progress', ts: Date.now() }); return store2.saveView(t2.id, v(), undefined, undefined, undefined, { lifecycleEvent: false }); });
  await time('personAsksOpen, conversation grown each call (miss)', async () => { msgs.push({ id: `p-${i++}`, role: 'agent', text: 'progress', ts: Date.now() }); await store2.db.prepare('UPDATE tasks SET conversation=? WHERE id=?').run(JSON.stringify({ messages: msgs }), t2.id); const s0 = performance.now(); await store2.personAsksOpen(t2.id); return performance.now() - s0; });
  console.log('row still there:', (await store2.listInbox('owner', org2.id)).length);
  await store2.close();
}
