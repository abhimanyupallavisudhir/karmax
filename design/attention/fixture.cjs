// A plausible Insights response with `attention` (GET …/attention) for screens:
//   node design/attention/fixture.cjs > /tmp/attention.json
// Deterministic (seeded): 30 days, two projects, two people.
const fs = require('node:fs');
const path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, '../../web/insights.browser.test.cjs'), 'utf8');
const insights = new Function(`${src.slice(src.indexOf('const NOW'), src.indexOf('const EMPTY'))};return fixture();`)();
const DAY = 86_400_000, MIN = 60_000;
const to = Date.parse('2026-12-03T15:00:00Z');
const from = Date.parse('2026-11-04T00:00:00Z');
let seed = 7;
const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const pick = (list) => list[Math.floor(rand() * list.length)];
const CAUSES = {
  crash: ['Crash or outage', 'avoidable', 'retry', 0.85], 'asked-again': ['Asked the same thing again', 'avoidable', 'question', 0.9],
  'approved-before': ['Approved before', 'avoidable', 'approval', 0.85], 'review-fell-through': ['Agent reviewer didn’t decide', 'avoidable', 'review', 0.8],
  'agent-wrong': ['Agent got it wrong', 'avoidable', 'message', 0.7], 'could-find-out': ['Agent could have found out', 'avoidable', 'question', 0.6],
  'silent-turn': ['Agent stopped without replying', 'avoidable', 'retry', 0.9],
  review: ['Accepting finished work', 'necessary', 'review', 0.7], access: ['First access', 'necessary', 'approval', 0.6],
  decision: ['A decision only you can make', 'necessary', 'question', 0.7], money: ['Money beyond budget', 'necessary', 'spend', 0.8],
  'real-world': ['A step outside tavya', 'necessary', 'todo', 0.65], unclassified: ['Not judged yet', 'unsure', 'message', 0],
};
const weights = { crash: 9, 'asked-again': 6, 'approved-before': 7, 'review-fell-through': 4, 'agent-wrong': 5, 'could-find-out': 3, 'silent-turn': 2,
  review: 12, access: 5, decision: 6, money: 1, 'real-world': 2, unclassified: 3 };
const bag = Object.entries(weights).flatMap(([cause, n]) => Array(n).fill(cause));
const tasks = [
  { taskId: 't1', projectId: 'web', num: 1190, title: 'Ship iOS 1.0.1 to TestFlight' }, { taskId: 't2', projectId: 'web', num: 1203, title: 'Re-asked questions pile up' },
  { taskId: 't3', projectId: 'api', num: 1121, title: 'Agent-reviewer handoff' }, { taskId: 't4', projectId: 'web', num: 1162, title: 'Desktop notarization' },
  { taskId: 't5', projectId: 'api', num: 1179, title: 'Host disk audit' }, { taskId: 't6', projectId: 'api', title: 'Secret plans' },
];
const touches = [];
for (let i = 0; i < 70; i++) {
  const cause = pick(bag);
  const [, verdict, kind, confidence] = CAUSES[cause];
  const at = from + Math.floor(Math.pow(rand(), 0.8) * (to - from));
  const wait = Math.floor(Math.exp(rand() * 7) * MIN);
  const task = pick(tasks);
  touches.push({ at, raisedAt: at - wait, kind, cause, verdict, confidence, acts: 1, ...task, ...(task.num ? {} : { title: undefined }),
    userId: rand() < 0.8 ? 'user:owner' : 'user:dev', detail: kind === 'question' ? 'Which region should the bucket live in?' : undefined });
}
// A co-ordinator chat this week: people's attention, but no landed task, so not per task.
const CHAT = { taskId: 't7', projectId: 'web', num: 2, title: 'CEO' };
for (const days of [1, 2, 3]) touches.push({ at: to - days * DAY, raisedAt: to - days * DAY - 20 * MIN, kind: 'question', cause: 'decision', verdict: 'necessary',
  confidence: 0.7, acts: 1, ...CHAT, userId: 'user:owner' });
touches.sort((a, b) => a.at - b.at);
const count = (list, key) => list.filter((t) => t.verdict === key).length;
const verdicts = (list) => ({ touches: list.length, avoidable: count(list, 'avoidable'), necessary: count(list, 'necessary'), unsure: count(list, 'unsure') });
const total = (list, landed) => { const work = list.filter((t) => t.taskId !== CHAT.taskId);
  return { ...verdicts(list), waitedMs: list.reduce((s, t) => s + t.at - t.raisedAt, 0), medianWaitMs: 40 * MIN, landed, inChats: list.length - work.length,
    perTask: landed ? +(work.length / landed).toFixed(2) : null, work: verdicts(work) }; };
const weeks = Array.from({ length: 12 }, (_, i) => {
  const wTo = to - (11 - i) * 7 * DAY, wFrom = wTo - 7 * DAY;
  const list = touches.filter((t) => t.at >= wFrom && t.at < wTo);
  return { from: wFrom, to: wTo, covered: wFrom >= from - DAY, ...total(list, list.length ? Math.round(list.length / (1.4 + i * 0.12)) : 0) };
});
const KINDS = { question: ['Questions', 'Answering an agent’s question or form'], approval: ['Requests', 'Allowing or refusing a request'], spend: ['Spending', 'Approving a payment'],
  review: ['Reviews', 'Confirming finished work'], retry: ['Retries', 'Getting a failed task going'], todo: ['Your steps', 'A step outside tavya'], message: ['Follow-ups', 'Steering or correcting an agent'] };
const kinds = Object.entries(KINDS).map(([kind, [label, tip]]) => { const list = touches.filter((t) => t.kind === kind);
  return { kind, label, tip, touches: list.length, avoidable: count(list, 'avoidable'), necessary: count(list, 'necessary'), unsure: count(list, 'unsure'), waitedMs: list.reduce((s, t) => s + t.at - t.raisedAt, 0) }; })
  .filter((k) => k.touches).sort((a, b) => b.touches - a.touches);
const causes = Object.entries(CAUSES).map(([cause, [label, verdict, , confidence]]) => { const list = touches.filter((t) => t.cause === cause);
  const seen = new Set(); const examples = [];
  for (const t of [...list].reverse()) if (!seen.has(t.taskId) && examples.length < 3) { seen.add(t.taskId); examples.push({ taskId: t.taskId, projectId: t.projectId, ...(t.num ? { num: t.num, title: t.title } : {}) }); }
  return { cause, label, tip: label, verdict, touches: list.length, waitedMs: list.reduce((s, t) => s + t.at - t.raisedAt, 0), confidence, examples }; })
  .filter((c) => c.touches).sort((a, b) => ({ avoidable: 0, necessary: 1, unsure: 2 }[a.verdict] - { avoidable: 0, necessary: 1, unsure: 2 }[b.verdict]) || b.touches - a.touches);
const window = touches;
const attention = {
  days: 30, from, to, utcOffsetMinutes: 0, filter: {},
  totals: total(window, 24), previous: { ...total(window, 24), touches: 92, perTask: 3.6, avoidable: 60 },
  weeks, kinds, causes, judgedBy: { rule: 58, model: 9, none: 3 }, judge: { okAt: to - 3600_000, gaveUp: 0 }, touches,
  projects: [{ id: 'web', name: 'Storefront', touches: 40 }, { id: 'api', name: 'Payments API', touches: 30 }],
  people: [{ id: 'user:owner', name: 'Abhimanyu', touches: 56 }, { id: 'user:dev', name: 'Robin', touches: 14 }],
  coverage: { from, notBackfilled: ['Who pressed Retry or Send to Review (counted, the person unknown; an agent may have)', 'Why a retried task had failed (its error was not in its events)'] },
};
process.stdout.write(JSON.stringify({ ...insights, days: 30, to, attention }));
