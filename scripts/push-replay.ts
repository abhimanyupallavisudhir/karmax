/**
 * #1546: replays one person's real asks through the real inbox, delivery
 * outbox, dispatcher and push adapter, under the rules before and after the
 * change, and prints counts only (no ids, titles or words).
 *
 *   psql … -v user=<id> -v days=7 -f scripts/push-replay-export.sql > export.json   (read-only)
 *   npx tsx scripts/push-replay.ts export.json [--time-zone Asia/Kolkata] [--from <ms>]
 *
 * The export (keep it private) holds the person's organizations, their projects
 * and tasks, the events that ask people (escalations, mentions, approvals,
 * Needs input), what resolved them, and when the person acted in tavya.
 *
 * - Before: a push for every ring the outbox released (the #1473 spacing), as
 *   the adapter did then: whatever the row's read state, tagged by its row.
 * - After: the real PushDeliveryAdapter (ring-policy.ts): critical at once,
 *   else a two-minute grace, held while the person is at a page, quiet hours
 *   (with --time-zone), six a day; one tag per task; closes when answered.
 *
 * Model, stated: the person read a task's asks when they acted on that task
 * (a message, a decision, a stop) or when its request was resolved or
 * withdrawn; they were "at a page" for two minutes after acting anywhere
 * (reading without acting is not in the record, so After over-counts).
 * One device. Quiet hours apply only with --time-zone.
 */
import fs from 'node:fs';
import { BrowserDeliveryAdapter, DeliveryDispatcher, type DeliveryAdapter } from '../src/collaboration/delivery.js';
import { PushDeliveryAdapter } from '../src/collaboration/push-delivery.js';
import { PresenceBoard } from '../src/collaboration/presence.js';
import { generateVapidKeys } from '../src/collaboration/web-push.js';
import { Store } from '../src/store/db.js';

interface Export {
  user: string; since: number; organizations: string[];
  projects: Array<{ id: string; organizationId: string }>;
  tasks: Array<{ id: string; projectId: string; num: number | null; parentTaskId: string | null; createdBy: any }>;
  events: Array<{ seq: number; taskId: string; type: string; ts: number; payload: Record<string, unknown> | null }>;
  activity: Array<{ ts: number; taskId: string }> | null;
}

const args = process.argv.slice(2);
const file = args.find((arg) => !arg.startsWith('--'));
if (!file) { console.error('usage: tsx scripts/push-replay.ts <export.json> [--time-zone <IANA>] [--from <ms>]'); process.exit(2); }
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const timeZone = flag('--time-zone');
const from = Number(flag('--from') ?? 0);
const data = JSON.parse(fs.readFileSync(file, 'utf8')) as Export;
const RESOLVING = /(\.approval-resolved|^connection\.resolved|^mcp\.elicitation-resolved|^ask\.withdrawn)$/;

interface Ring { at: number; tag: string; taskId: string; urgency: string }
interface Outcome { rings: Ring[]; closes: number }

async function replay(mode: 'before' | 'after'): Promise<Outcome> {
  const store = await Store.create(':memory:');
  const user = data.user;
  // The organizations, projects and tasks, under new ids; who created each task is kept (whom '@creator' reaches).
  const orgs = new Map<string, string>(), projects = new Map<string, string>(), tasks = new Map<string, string>();
  for (const [i, id] of data.organizations.entries()) orgs.set(id, (await store.createOrganization({ name: `Organization ${i + 1}`, ownerUserId: user })).id);
  for (const [i, project] of data.projects.entries())
    projects.set(project.id, (await store.createProject(`Project ${i + 1}`, {}, orgs.get(project.organizationId)!)).id);
  const byId = new Map(data.tasks.map((task) => [task.id, task]));
  const creating = new Set<string>();
  const make = async (id: string): Promise<string | undefined> => {
    if (tasks.has(id)) return tasks.get(id);
    const task = byId.get(id);
    if (!task || creating.has(id)) return undefined;
    creating.add(id);
    const creator = typeof task.createdBy === 'string' ? JSON.parse(task.createdBy) : task.createdBy;
    const creatorTask = creator?.taskId ? await make(String(creator.taskId)) : undefined;
    const parent = task.parentTaskId ? await make(task.parentTaskId) : undefined;
    const created = await store.createTask({ projectId: projects.get(task.projectId)!, title: `Task ${task.num ?? ''}`.trim(), workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'x' }, ...(parent ? { parentTaskId: parent } : {}),
      ...(creator ? { createdBy: creatorTask ? { ...creator, taskId: creatorTask } : creator } : {}) });
    if (task.num != null) await store.numberTask(created.id);
    tasks.set(id, created.id);
    return created.id;
  };
  const used = new Set(data.events.map((event) => event.taskId));
  for (const id of used) await make(id);
  await store.savePushSubscription(user, { endpoint: 'https://fcm.googleapis.com/fcm/send/replay', label: 'Phone',
    keys: { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' } });
  if (timeZone && mode === 'after') await store.setUserTimeZone(user, timeZone);

  let clock = data.since;
  const now = () => clock;
  const presence = new PresenceBoard(now);
  const rings: Ring[] = [];
  const vapid = generateVapidKeys();
  const push: DeliveryAdapter = mode === 'after'
    ? new PushDeliveryAdapter({ store, keys: async () => vapid, now, presence: (id) => presence.activeUntil(id), siteName: async () => 'tavya',
      fetcher: (async () => new Response(null, { status: 201 })) as unknown as typeof fetch })
    // Before: every ring the outbox released went out, tagged by its row.
    : { deliver: async ({ inbox }) => { if (inbox.userId === user) rings.push({ at: clock, tag: inbox.id, taskId: inbox.taskId, urgency: inbox.urgency }); } };
  const sweep = mode === 'after' ? () => (push as PushDeliveryAdapter).sweepClears() : undefined;
  const dispatcher = new DeliveryDispatcher(store, { browser: new BrowserDeliveryAdapter(), push }, undefined, 1_000, sweep, 5_000, now);

  // Everything due up to `until`, in time order (a held ring comes due again later).
  const runUntil = async (until: number) => {
    for (;;) {
      const next = (await store.db.prepare("SELECT MIN(nextAt) n FROM delivery_outbox WHERE state='pending'").get()) as { n: number | string | null };
      const due = next?.n == null ? undefined : Number(next.n);
      if (due === undefined || due > until) break;
      clock = Math.max(clock, due);
      await dispatcher.drain(1_000);
    }
    // Closes for what was answered meanwhile (the sweep runs every few seconds in production).
    clock = Math.max(clock, until);
    await sweep?.();
  };
  const readTask = async (taskId: string | undefined) => {
    if (!taskId) return;
    const rows = (await store.db.prepare('SELECT id FROM inbox WHERE userId=? AND taskId=? AND unread=1').all(user, taskId)) as Array<{ id: string }>;
    for (const row of rows) await store.markInbox(user, row.id, false);
  };
  const timeline = [
    ...data.events.map((event) => ({ ts: Number(event.ts), seq: event.seq, kind: 'event' as const, event })),
    ...(data.activity ?? []).map((act, i) => ({ ts: Number(act.ts), seq: Number.MAX_SAFE_INTEGER - 1e6 + i, kind: 'act' as const, taskId: act.taskId })),
  ].sort((a, b) => a.ts - b.ts || a.seq - b.seq);
  for (const item of timeline) {
    await runUntil(item.ts);
    clock = item.ts;
    if (item.kind === 'act') {
      presence.report('page', user, { visible: true, active: true });
      await readTask(tasks.get(item.taskId));
      continue;
    }
    const taskId = tasks.get(item.event.taskId);
    if (!taskId) continue;
    await store.appendEvent({ taskId, type: item.event.type, ts: item.ts, payload: { ...item.event.payload } });
    if (RESOLVING.test(item.event.type)) await readTask(taskId);
  }
  await runUntil(clock + 86_400_000);

  let closes = 0;
  if (mode === 'after') {
    const sends = (await store.db.prepare("SELECT at, tag, taskId, urgency, kind FROM push_sends WHERE userId=? AND outcome='accepted' ORDER BY at").all(user)) as
      Array<{ at: number | string; tag: string; taskId: string; urgency: string; kind: string }>;
    for (const send of sends) {
      if (send.kind === 'ring') rings.push({ at: Number(send.at), tag: send.tag, taskId: send.taskId, urgency: send.urgency });
      else if (send.kind === 'clear') closes++;
    }
  }
  await store.close();
  return { rings: rings.filter((ring) => ring.at >= from), closes };
}

function summary(outcome: Outcome) {
  const days = new Map<string, number>();
  for (const ring of outcome.rings) { const day = new Date(ring.at).toISOString().slice(0, 10); days.set(day, (days.get(day) ?? 0) + 1); }
  const byUrgency: Record<string, number> = {};
  for (const ring of outcome.rings) byUrgency[ring.urgency] = (byUrgency[ring.urgency] ?? 0) + 1;
  // The same task rung again within ten minutes.
  let repeats = 0;
  const lastOf = new Map<string, number>();
  for (const ring of outcome.rings) {
    const last = lastOf.get(ring.taskId);
    if (last !== undefined && ring.at - last < 600_000) repeats++;
    lastOf.set(ring.taskId, ring.at);
  }
  return { rings: outcome.rings.length, notifications: new Set(outcome.rings.map((ring) => ring.tag)).size, tasks: lastOf.size,
    repeatsWithin10Min: repeats, byUrgency, perDay: Object.fromEntries([...days].sort()), closes: outcome.closes };
}

const before = summary(await replay('before'));
const after = summary(await replay('after'));
console.log(JSON.stringify({ window: { from: new Date(Math.max(from, data.since)).toISOString(), days: Math.round((Date.now() - Math.max(from, data.since)) / 86_400_000) },
  quietHours: timeZone ? 'on (the given time zone)' : 'not applied (no time zone given)', before, after }, null, 2));
