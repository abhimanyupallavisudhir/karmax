/**
 * Who may answer a task waiting on people (decide-request `confirmation`,
 * src/platform/authz/rules/requests.ts `judgeConfirmation`), judged from facts:
 * routing decides who is notified, not who may decide (#1093, #1704). A person
 * holding review:approve in the project may Confirm (or open a held proposal)
 * for those a wait names; a question stays with those it asks; an agent never
 * uses rank over a named person.
 */
import { describe, expect, it } from 'vitest';
import { confirmedAsMaintainer, judgeConfirmation, judgeElicitation, type ConfirmationAnswerer } from '../src/platform/authz/rules/requests.js';
import type { McpElicitation } from '../src/platform/mcp-elicitations.js';

const NAMES: Record<string, string> = { 'user:dana': 'Dana Dev', 'user:max': 'Max Maintainer', 'user:olga': 'Olga Owner' };
const names = async (principals: string[]) => principals.map((id) => NAMES[id] ?? id).join(' or ') || undefined;

/** A task in Review (or held in Do) whose wait names Dana; Max and Olga maintain the project. */
function fixture(stage: 'review' | 'do' = 'review') {
  const persons: Record<string, string> = { task_max: 'max', task_dana: 'dana' };
  const store = {
    humanAudience: async () => ['dana'],
    taskPersonUserId: async (taskId: string) => persons[taskId],
  } as never;
  const task = { id: 'task_waiting', projectId: 'proj_p', lastView: { stage, waitingFor: { kind: 'human', audience: ['@creator'] } } } as never;
  const maintainers = async () => ['user:olga', 'user:max'];
  const judge = (who: ConfirmationAnswerer, signal: 'confirm' | 'openPr' | 'answer' = 'confirm') =>
    judgeConfirmation(store, task, who, signal, names, maintainers);
  return { judge };
}

describe('judgeConfirmation: who may answer a task waiting on people', () => {
  it('lets anyone the wait names confirm, as before', async () => {
    const decision = await fixture().judge({ signals: true, person: 'dana' });
    expect(decision.allow).toBe(true);
    expect(confirmedAsMaintainer(decision)).toBe(false);
  });

  it('lets a maintainer the wait does not name confirm it, recorded as a maintainer\'s decision', async () => {
    const { judge } = fixture();
    const decision = await judge({ signals: true, person: 'max', maintains: true });
    expect(decision.allow).toBe(true);
    expect(confirmedAsMaintainer(decision)).toBe(true);
    expect(decision.reasons.map((reason) => [reason.rule, reason.ok])).toEqual([['confirmation.audience', false], ['confirmation.maintainer', true]]);
    // Opening a held proposal is the project's business too.
    expect((await fixture('do').judge({ signals: true, person: 'max', maintains: true }, 'openPr')).allow).toBe(true);
  });

  it('refuses a developer, naming what is missing and who can, in plain words', async () => {
    const decision = await fixture().judge({ signals: true, person: 'eve' });
    expect(decision.allow).toBe(false);
    expect(decision.missing).toEqual({ capability: 'review:approve', text: 'a maintainer\'s role in this project' });
    expect(decision.whoCanGrant).toEqual(['user:dana', 'user:olga', 'user:max']);
    expect(decision.summary).toBe('It waits on Dana Dev. To confirm it for them, you need to be a maintainer of this project; {grantors} can');
    expect(decision.whoCanGrantText).toBe('Dana Dev or Olga Owner or Max Maintainer');
    // No rule names in what the person reads.
    expect(decision.summary).not.toMatch(/review:approve|capability/);
  });

  it('keeps a question with the people it asks: rank answers no question', async () => {
    const decision = await fixture('do').judge({ signals: true, person: 'max', maintains: true }, 'answer');
    expect(decision.allow).toBe(false);
    expect(decision.summary).toBe('this is waiting on {grantors}; only they can answer it');
    expect(decision.whoCanGrant).toEqual(['user:dana']);
  });

  it('keeps an agent standing in only for its own person: never by rank', async () => {
    const { judge } = fixture();
    // Max's task's agent holds review:approve: it stands in for Max, whom the wait does not name.
    const maxAgent = await judge({ signals: true, agent: { taskId: 'task_max', reviewer: true } });
    expect(maxAgent.allow).toBe(false);
    expect(maxAgent.summary).toBe('this is waiting on {grantors}; only they can answer it');
    // An agent's token that carries its person, and even says they maintain, gains nothing from it.
    expect((await judge({ signals: true, person: 'max', maintains: true, agent: { taskId: 'task_max', reviewer: true } })).allow).toBe(false);
    // Dana's task's agent stands in for Dana, whom it names.
    expect((await judge({ signals: true, agent: { taskId: 'task_dana', reviewer: true } })).allow).toBe(true);
    // Without review:approve, no agent confirms.
    expect((await judge({ signals: true, agent: { taskId: 'task_dana', reviewer: false } })).missing?.capability).toBe('review:approve');
  });

  it('still needs task:signal, maintainer or not', async () => {
    const decision = await fixture().judge({ signals: false, person: 'max', maintains: true });
    expect(decision.allow).toBe(false);
    expect(decision.missing?.capability).toBe('task:signal');
  });

  it('answers nothing for a task not waiting on a person', async () => {
    const store = { humanAudience: async () => [], taskPersonUserId: async () => undefined } as never;
    const task = { id: 't', projectId: 'p', lastView: { stage: 'do', waitingFor: { kind: 'job' } } } as never;
    expect((await judgeConfirmation(store, task, { signals: true, person: 'max', maintains: true }, 'confirm', names)).allow).toBe(false);
  });
});

describe('personal things stay their owner\'s (unchanged by #1704)', () => {
  it('an app question about a person\'s own account is theirs alone, whatever a maintainer holds', async () => {
    const record = { id: 'el_1', taskId: 'task_waiting', source: { kind: 'connection', label: 'Mail' }, deciders: { userId: 'dana' },
      request: { message: 'Send?', requestedSchema: { type: 'object', properties: {} } } } as unknown as McpElicitation;
    const audience = { people: async () => ['dana'], store: { userDisplayName: async (id: string) => NAMES[`user:${id}`], getAvatar: async () => undefined } } as never;
    const maintainer = { kind: 'person' as const, userId: 'max', holds: async () => true };
    const decision = await judgeElicitation(audience, record, 'ask', 'approve', maintainer);
    expect(decision.allow).toBe(false);
    expect(decision.summary).toBe('only {grantors} can answer Mail\'s request');
    expect((await judgeElicitation(audience, record, 'ask', 'approve', { kind: 'person', userId: 'dana', holds: async () => false })).allow).toBe(true);
  });
});
