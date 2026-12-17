import { describe, it, expect } from 'vitest';
import { forkedRoleNotice } from '../src/domain/forks.js';

/**
 * #1391: a Responder forked from the CEO's agent took its own tool errors (it
 * may not edit the CEO's Notes or Status card) as proof that it was the task's
 * agent impersonating the CEO, retracted a right answer and asked a person.
 * A Responder or Reviewer forked from another task's agent is now told, at the
 * start of every turn, whose agent it is (runAgentTurn puts this ahead of the
 * message it acts on; the workflow test is tests/ask-route-agents.test.ts).
 */
describe('what a forked Responder or Reviewer is told at every turn', () => {
  const ceo = { num: 2, lastView: { participants: [{ key: 'do' }] } };

  it('a Responder: whose it is, how it answers, and that its source\'s Notes and card are not its own', () => {
    const notice = forkedRoleNotice('responder', 1391, { taskId: 'task_ceo', role: 'do' }, ceo, 'task_1391')!;
    expect(notice).toMatch(/^You are task #1391's Responder, forked from task #2's Agent/);
    expect(notice).toContain('Answer the question you were asked by your reply');
    expect(notice).toContain("Task #2's working memory and Status card are not yours to edit here: your tools act on task #1391");
    expect(notice).toContain('not that you are someone else');
  });

  it('a Reviewer decides with confirm_decision', () => {
    const notice = forkedRoleNotice('confirm', 7, { taskId: 'task_ceo', role: 'do' }, ceo, 'task_7')!;
    expect(notice).toMatch(/^You are task #7's Reviewer, forked from task #2's Agent/);
    expect(notice).toContain('decide with confirm_decision');
  });

  it('nothing for the main agent or a called-in agent, a fork of the task\'s own agent, or no fork', () => {
    expect(forkedRoleNotice('do', 7, { taskId: 'task_ceo' }, ceo, 'task_7')).toBeUndefined();
    expect(forkedRoleNotice('agent', 7, { taskId: 'task_ceo' }, ceo, 'task_7')).toBeUndefined();
    expect(forkedRoleNotice('responder', 7, { taskId: 'task_7' }, ceo, 'task_7')).toBeUndefined();
    expect(forkedRoleNotice('responder', 7, undefined, undefined, 'task_7')).toBeUndefined();
  });
});
