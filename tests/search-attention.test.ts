import { describe, it, expect } from 'vitest';
import { parseQuery, stringifyQuery } from '../src/domain/query-language.js';
import type { AttentionAsk } from '../src/domain/types.js';
import { evaluateQuery, fieldCatalogue, forClauseValues, attentionCandidates, SearchTask } from '../src/domain/search.js';

// `for:<person>` is the "what needs this person" view: the tasks with a live ask
// routed to them (the inbox projection, handed in as `attention`), most urgent
// first, then their own drafts, which ask nothing (#1520; `is:my-draft` lists only
// those). `project:` scopes the organization-wide list. Both are pure: the API
// resolves people and projects and passes them in.
const NOW = Date.UTC(2026, 9, 6);

function task(id: string, over: Record<string, any> = {}): SearchTask {
  return {
    id, projectId: 'p1', listId: 'l1', workflow: 'software-dev', workflowVersion: '1.0.0',
    params: {}, createdAt: NOW, order: 0, title: id, lastView: { status: 'active', stage: 'do', updatedAt: NOW },
    ...over,
  } as SearchTask;
}

const alice = 'u_alice', bob = 'u_bob';
const tasks = [
  task('review-me', { lastView: { status: 'waiting', stage: 'review', updatedAt: NOW } }),
  task('input-bob', { lastView: { status: 'waiting', stage: 'do', updatedAt: NOW } }),
  task('my-draft', { params: { draft: true }, createdBy: { kind: 'user', userId: alice } }),
  task('bobs-draft', { params: { draft: true }, createdBy: { kind: 'user', userId: bob } }),
  task('agent-busy'),
  task('child-asks-me', { parentTaskId: 'agent-busy', projectId: 'p2' }),
];
const ask = (...kinds: string[]) => ({ kinds, at: NOW });
const attention = new Map([
  [alice, new Map([['review-me', ask('review-requested')], ['child-asks-me', ask('escalated')]])],
  [bob, new Map([['input-bob', ask('escalated')], ['review-me', ask('mentioned')]])],
]);
const people = new Map([['bob', bob], ['bob@example.com', bob], ['alice', alice]]);
const ctx = { now: NOW, userId: alice, attention, people };
const ids = (q: string, extra: Record<string, unknown> = {}) =>
  evaluateQuery(tasks, parseQuery(q), { ...ctx, ...extra }).tasks.map((t) => t.id).sort();

describe('for: — what needs a person', () => {
  it('parses like any field and round-trips', () => {
    expect(parseQuery('for:me').filters).toEqual([{ field: 'for', op: 'contains', values: ['me'] }]);
    expect(stringifyQuery(parseQuery('-for:"Bob Smith"'))).toBe('-for:"Bob Smith"');
    expect(fieldCatalogue().some((f) => f.key === 'for')).toBe(true);
  });

  it('me = the caller: the live asks routed to them, then their own drafts after every ask (#1520)', () => {
    expect(ids('for:me')).toEqual(['child-asks-me', 'my-draft', 'review-me']);
    // Drafts last, whatever came to them when: a draft asks nothing.
    const quiet = { ...ctx, attention: new Map([[alice, new Map([['review-me', { kinds: ['review-requested'], at: NOW - 86_400_000, urgency: 0 }]])]]) };
    const late = tasks.map((t) => (t.id === 'my-draft' ? { ...t, createdAt: NOW + 1, statusChangedAt: NOW + 1 } : t));
    const result = evaluateQuery(late, parseQuery('for:me'), quiet);
    expect(result.tasks.map((t) => t.id)).toEqual(['review-me', 'my-draft']);
    expect(result.reasons).toEqual({ 'review-me': ['review-requested'], 'my-draft': ['draft'] });
    // It has no urgency of its own: the list says none.
    expect(result.urgency).toEqual({ 'review-me': 'low' });
  });

  it('is:my-draft = the caller\'s own drafts: not someone else\'s, or one held for approval (that asks someone)', () => {
    const more = [...tasks,
      task('held', { params: { draft: true, _awaitingApproval: true }, createdBy: { kind: 'user', userId: alice } })];
    const run = (q: string, extra = {}) => evaluateQuery(more, parseQuery(q), { ...ctx, ...extra }).tasks.map((t) => t.id).sort();
    expect(run('is:my-draft')).toEqual(['my-draft']);
    expect(run('is:my-draft', { userId: bob })).toEqual(['bobs-draft']);
    expect(run('is:my-draft', { userId: undefined })).toEqual([]);
    // A co-ordinator draft is a draft like any other: its creator's (no platform CEO drafts any more, #1520).
    const coordinator = task('my-coordinator', { params: { draft: true, coordinator: { wakeHours: 24 } }, createdBy: { kind: 'user', userId: alice }, lastView: undefined });
    expect(evaluateQuery([coordinator], parseQuery('is:my-draft'), ctx).tasks.map((t) => t.id)).toEqual(['my-coordinator']);
  });

  it('resolves names, emails (case-insensitive) and user:<id>', () => {
    expect(ids('for:Bob')).toEqual(['bobs-draft', 'input-bob', 'review-me']);
    expect(ids('for:BOB@example.com')).toEqual(['bobs-draft', 'input-bob', 'review-me']);
    expect(ids(`for:user:${bob}`)).toEqual(['bobs-draft', 'input-bob', 'review-me']);
    expect(ids('for:me,bob')).toEqual(['bobs-draft', 'child-asks-me', 'input-bob', 'my-draft', 'review-me']);
  });

  it('the CEOs a list is about are always for whoever sees it, and lead it whatever the sort (wiki features/coordinator § CEOs)', () => {
    // The organization's CEO draft (the platform's: its CEO project's), and started CEOs.
    const ceo = (id: string, over: Record<string, any> = {}) => task(id, { params: { draft: true, prompt: '', coordinator: { wakeHours: 24 },
      _authorization: { principal: 'system:ceo' } }, createdBy: { kind: 'user', userId: alice }, lastView: undefined, ...over });
    const started = { params: { coordinator: { wakeHours: 24 } }, createdBy: { kind: 'user', userId: bob } };
    const all = [...tasks, ceo('ceo'), ceo('working-ceo', { ...started, lastView: { status: 'active', stage: 'do', updatedAt: NOW } }),
      ceo('cancelled-chief', { ...started, lastView: { status: 'cancelled', stage: 'cancelled', updatedAt: NOW } }),
      // Another project's CEO, which this list is not about: an ordinary row.
      ceo('other-projects-chief', started)];
    const about = { ...ctx, ceos: new Set(['ceo', 'working-ceo', 'cancelled-chief']) };
    const run = (q: string) => evaluateQuery(all, parseQuery(q), about);
    // Alice's For me: both live CEOs this list is about — a draft and one at work — not the cancelled one, not the other.
    const mine = run('for:me');
    expect(mine.tasks.map((t) => t.id).slice(0, 2).sort()).toEqual(['ceo', 'working-ceo']);
    expect(mine.tasks.map((t) => t.id)).not.toContain('cancelled-chief');
    expect(mine.tasks.map((t) => t.id)).not.toContain('other-projects-chief');
    expect(mine.reasons?.ceo).toEqual(['ceo']);
    expect(run('for:bob').tasks.map((t) => t.id)).toContain('working-ceo');
    // First in any list, under any sort; the other is where its sort puts it.
    for (const q of ['', 'sort:title', 'sort:created-asc', 'status:active'])
      expect(['ceo', 'working-ceo'], q).toContain(run(q).tasks[0]!.id);
    expect(run('sort:title').tasks.findIndex((t) => t.id === 'other-projects-chief')).toBeGreaterThan(1);
    // Without a list's CEOs, a co-ordinator is an ordinary task.
    expect(evaluateQuery(all, parseQuery('for:me'), ctx).tasks.map((t) => t.id)).not.toContain('working-ceo');
  });

  it('an unknown person, or me without a signed-in user, matches nothing; with no asks, only my drafts', () => {
    expect(ids('for:nobody')).toEqual([]);
    expect(ids('for:me', { userId: undefined })).toEqual([]);
    expect(ids('for:me', { attention: undefined })).toEqual(['my-draft']);
  });

  it('negates like other fields', () => {
    expect(ids('-for:me')).toEqual(['agent-busy', 'bobs-draft', 'input-bob']);
  });

  it('explains each row with the reasons of the people asked about', () => {
    const result = evaluateQuery(tasks, parseQuery('for:me'), ctx);
    expect(result.reasons).toEqual({ 'review-me': ['review-requested'], 'child-asks-me': ['escalated'], 'my-draft': ['draft'] });
    expect(evaluateQuery(tasks, parseQuery('-for:me'), ctx).reasons).toBeUndefined();
    expect(evaluateQuery(tasks, parseQuery(''), ctx).reasons).toBeUndefined();
  });

  it('says what each row asks of the caller in every list, not only for:me', () => {
    const own = { 'review-me': ['review-requested'], 'child-asks-me': ['escalated'] };
    expect(evaluateQuery(tasks, parseQuery(''), ctx).mine).toEqual(own);
    expect(evaluateQuery(tasks, parseQuery('for:me'), ctx).mine).toEqual(own);
    // A list for someone else still offers the caller's own asks, not theirs.
    expect(evaluateQuery(tasks, parseQuery('for:bob'), ctx).mine).toEqual({ 'review-me': ['review-requested'] });
    expect(evaluateQuery(tasks, parseQuery(''), { ...ctx, userId: undefined }).mine).toBeUndefined();
  });

  it('matches an ask raised on the attempt behind a logical task', () => {
    const attempt = task('logical', { intentId: 'logical', id: 'attempt-2' });
    const result = evaluateQuery([attempt], parseQuery('for:me'),
      { ...ctx, attention: new Map([[alice, new Map([['attempt-2', ask('review-requested')]])]]) });
    expect(result.tasks).toHaveLength(1);
  });

  it('lists the values to resolve and the candidates a store may narrow to', () => {
    expect(forClauseValues(parseQuery('for:me,"Bob Smith" -for:carol status:active'))).toEqual(['me', 'Bob Smith', 'carol']);
    expect(attentionCandidates(parseQuery('for:me status:waiting'), ctx)).toEqual(new Set(['review-me', 'child-asks-me']));
    // Negated or relational queries need every task.
    expect(attentionCandidates(parseQuery('-for:me'), ctx)).toBeUndefined();
    expect(attentionCandidates(parseQuery('for:me blocks:#3'), ctx)).toBeUndefined();
    expect(attentionCandidates(parseQuery('status:active'), ctx)).toBeUndefined();
  });
});

describe('is:folded — sub-tasks and runs folded under their parent, unless they need you', () => {
  // pramana#149: a sub-task waiting on its creator was in For me (`for:me -is:archived`)
  // but not in Active (`-is:archived`), because lists hid every sub-task and `for:`
  // switched that off. Lists now fold only the nested rows that have nothing for the
  // viewer, so For me is exactly Active narrowed to the viewer's asks.
  const nested = [
    ...tasks,
    task('quiet-child', { parentTaskId: 'agent-busy' }),
    task('child-asks-bob', { parentTaskId: 'agent-busy' }),
    task('series', { params: { repeatable: true } }),
    task('run-asks-me', { params: { runOf: 'series' } }),
    task('quiet-run', { params: { runOf: 'series' } }),
  ];
  const withAsks = new Map([
    [alice, new Map([...attention.get(alice)!, ['run-asks-me', ask('mentioned')]])],
    [bob, attention.get(bob)!],
  ]);
  const listed = (q: string, extra: Record<string, unknown> = {}) =>
    evaluateQuery(nested, parseQuery(q), { ...ctx, attention: withAsks, ...extra }).tasks.map((t) => t.id).sort();

  it('folds a sub-task or run that has nothing for the viewer, and keeps one that needs them', () => {
    expect(listed('is:folded')).toEqual(['child-asks-bob', 'quiet-child', 'quiet-run']);
    expect(listed('-is:folded')).toEqual(['agent-busy', 'bobs-draft', 'child-asks-me', 'input-bob',
      'my-draft', 'review-me', 'run-asks-me', 'series']);
  });

  it('makes For me a filter of Active', () => {
    const active = new Set(listed('-is:archived -is:folded'));
    const forMe = listed('for:me -is:archived');
    expect(forMe).toEqual(['child-asks-me', 'my-draft', 'review-me', 'run-asks-me']);
    expect(forMe.filter((id) => !active.has(id))).toEqual([]);
  });

  it('folds every nested row when nobody is signed in or no asks were loaded', () => {
    expect(listed('is:folded', { userId: undefined })).toEqual(['child-asks-bob', 'child-asks-me', 'quiet-child', 'quiet-run', 'run-asks-me']);
    expect(listed('is:folded', { attention: undefined })).toEqual(['child-asks-bob', 'child-asks-me', 'quiet-child', 'quiet-run', 'run-asks-me']);
  });
});

describe('for: — order', () => {
  const HOUR = 3600e3;
  // Each task last changed status an hour apart; the asks arrived later.
  const listed = [
    task('reviewed-long-ago', { createdAt: NOW - 9 * HOUR, statusChangedAt: NOW - 5 * HOUR }),
    task('mentioned-just-now', { createdAt: NOW - 8 * HOUR, statusChangedAt: NOW - 6 * HOUR }),
    task('input-recently', { createdAt: NOW - 7 * HOUR, statusChangedAt: NOW - HOUR }),
    task('my-draft', { params: { draft: true }, createdBy: { kind: 'user', userId: alice }, createdAt: NOW - 2 * HOUR }),
    task('unrelated-newer', { createdAt: NOW }),
  ];
  const asks = new Map([[alice, new Map([
    ['reviewed-long-ago', { kinds: ['review-requested'], at: NOW - 5 * HOUR }],
    ['mentioned-just-now', { kinds: ['mentioned'], at: NOW - 60e3 }],
    ['input-recently', { kinds: ['escalated'], at: NOW - HOUR }],
  ])]]);
  const order = (q: string) => evaluateQuery(listed, parseQuery(q), { ...ctx, attention: asks }).tasks.map((t) => t.id);

  it('puts the task that most recently came to the person first', () => {
    // A mention on a task whose status has not moved still brings it to the top;
    // a draft of theirs comes after every ask, however new (#1520).
    expect(order('for:me')).toEqual(['mentioned-just-now', 'input-recently', 'reviewed-long-ago', 'my-draft']);
  });

  it('puts the loudest ask first — critical, high, then normal and low — each by time (#1495)', () => {
    const loud = new Map([[alice, new Map<string, AttentionAsk>([
      ['reviewed-long-ago', { kinds: ['review-requested'], at: NOW - 5 * HOUR, urgency: 3 }],
      ['mentioned-just-now', { kinds: ['mentioned'], at: NOW - 60e3, urgency: 0 }],
      ['input-recently', { kinds: ['escalated'], at: NOW - HOUR, urgency: 2 }],
      ['my-draft', { kinds: ['needs-you'], at: NOW - 2 * HOUR }],
    ])]]);
    const result = evaluateQuery(listed, parseQuery('for:me'), { ...ctx, attention: loud });
    expect(result.tasks.map((t) => t.id)).toEqual(['reviewed-long-ago', 'input-recently', 'my-draft', 'mentioned-just-now']);
    // Each row says how loudly it asks; one with no level of its own (a Needs-you step) is normal.
    expect(result.urgency).toEqual({ 'reviewed-long-ago': 'critical', 'input-recently': 'high', 'my-draft': 'normal', 'mentioned-just-now': 'low' });
    // An explicit sort still wins.
    expect(evaluateQuery(listed, parseQuery('for:me sort:updated-desc'), { ...ctx, attention: loud }).tasks[0]!.id).toBe('mentioned-just-now');
  });

  it('says when each row came to them, so a list can show it', () => {
    expect(evaluateQuery(listed, parseQuery('for:me'), { ...ctx, attention: asks }).updated).toEqual({
      'mentioned-just-now': NOW - 60e3, 'input-recently': NOW - HOUR, 'reviewed-long-ago': NOW - 5 * HOUR, 'my-draft': NOW - 2 * HOUR,
    });
    expect(evaluateQuery(listed, parseQuery(''), { ...ctx, attention: asks }).updated).toBeUndefined();
  });

  it('leaves other lists ordered by status change alone', () => {
    expect(order('')).toEqual(['unrelated-newer', 'input-recently', 'my-draft', 'reviewed-long-ago', 'mentioned-just-now']);
  });
});

describe('for: — asks a task\'s pull requests make', () => {
  // pramana#102: a task in Do, paused, whose pull request waits for review is
  // listed for its reviewer, and the list knows it is the pull request asking.
  it('says which pull request asks, apart from what the task itself asks', () => {
    const asks = new Map([[alice, new Map<string, AttentionAsk>([
      ['agent-busy', { kinds: ['review-requested'], at: NOW, pullRequests: [{ checkout: 'docs', kind: 'review-requested' }] }],
      ['review-me', ask('review-requested')],
    ])]]);
    const result = evaluateQuery(tasks, parseQuery('for:me'), { ...ctx, attention: asks });
    expect(result.reasons?.['agent-busy']).toEqual(['review-requested']);
    expect(result.pullRequestAsks).toEqual({ 'agent-busy': [{ checkout: 'docs', kind: 'review-requested' }] });
  });
  it("leaves out of the caller's own asks those only a pull request makes", () => {
    const asks = new Map([[alice, new Map<string, AttentionAsk>([
      ['agent-busy', { kinds: ['review-requested'], at: NOW, pullRequests: [{ checkout: 'docs', kind: 'review-requested' }] }],
      ['review-me', { kinds: ['approval-requested', 'review-requested'], at: NOW, pullRequests: [{ checkout: 'docs', kind: 'review-requested' }] }],
    ])]]);
    expect(evaluateQuery(tasks, parseQuery('-is:archived'), { ...ctx, attention: asks }).mine).toEqual({ 'review-me': ['approval-requested'] });
  });
});

describe('project: — the organization list filter', () => {
  const projects = new Map([['p1', { name: 'Website Redesign', slug: 'website-redesign' }], ['p2', { name: 'Mobile', slug: 'mobile' }]]);
  it('matches a project id, slug or name, case-insensitively', () => {
    expect(ids('project:p2', { projects })).toEqual(['child-asks-me']);
    expect(ids('project:website-redesign', { projects })).toHaveLength(5);
    expect(ids('project:"website redesign"', { projects })).toHaveLength(5);
    expect(ids('project:MOBILE', { projects })).toEqual(['child-asks-me']);
    expect(ids('-project:mobile', { projects })).toHaveLength(5);
    expect(ids('project:mob', { projects })).toEqual([]);
  });
  it('groups by project name', () => {
    const groups = evaluateQuery(tasks, parseQuery('group:project'), { ...ctx, projects }).groups!;
    expect(groups.map((g) => [g.label, g.count])).toEqual([['Mobile', 1], ['Website Redesign', 5]]);
  });
});

// xatra#38 (2026-12-31): a person's Review whose agent they had just called in for
// more work read "Needs you" in For you, the sidebar and the bell while Agent 1
// worked. The Review waits for that work: off For you until it ends.
describe('for: — a Review one of its agents is still working on', () => {
  const review = { status: 'waiting', stage: 'review', updatedAt: NOW, waitingFor: { kind: 'human', audience: ['@creator'] } };
  const agent1 = (state: string) => [{ key: 'do', label: 'Agent 0', role: 'do', state: 'idle' },
    { key: 'agent-1', label: 'Agent 1', role: 'agent', state, ...(state === 'running' ? { turn: { turnId: 't#1', state: 'running' } } : {}) }];
  const forMe = (view: Record<string, unknown>, asked: AttentionAsk = ask('review-requested')) => {
    const result = evaluateQuery([task('xatra-38', { lastView: { ...review, ...view } })], parseQuery('for:me'),
      { now: NOW, userId: alice, attention: new Map([[alice, new Map([['xatra-38', asked]])]]) });
    return { ids: result.tasks.map((t) => t.id), reasons: result.reasons };
  };

  it('is not for them while Agent 1 works, and is again once it stops', () => {
    expect(forMe({ participants: agent1('running') }).ids).toEqual([]);
    expect(forMe({ participants: agent1('idle') })).toEqual({ ids: ['xatra-38'], reasons: { 'xatra-38': ['review-requested'] } });
    expect(forMe({}).ids).toEqual(['xatra-38']);
    // The main agent's own turn counts too.
    expect(forMe({ agentTurn: { turnId: 't', role: 'do', state: 'running' } }).ids).toEqual([]);
  });

  it('keeps every other ask: a question, a request, a pull request\'s Review, a hold with a reason', () => {
    const working = { participants: agent1('running') };
    expect(forMe(working, ask('review-requested', 'escalated')).reasons).toEqual({ 'xatra-38': ['escalated'] });
    expect(forMe(working, ask('approval-requested')).ids).toEqual(['xatra-38']);
    expect(forMe(working, { ...ask('review-requested'), pullRequests: [{ checkout: 'web', kind: 'review-requested' }] }).ids).toEqual(['xatra-38']);
    expect(forMe({ ...working, waitingFor: { kind: 'human', reason: 'merge' } }).ids).toEqual(['xatra-38']);
    expect(forMe({ ...working, stage: 'do', waitingFor: { kind: 'human' } }, ask('escalated')).ids).toEqual(['xatra-38']);
  });
});
