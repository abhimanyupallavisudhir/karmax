import { describe, it, expect } from 'vitest';
import { runTurn } from '../src/agent/runtime.js';
import { MockAdapter } from '../src/agent/mock.js';
import { watchesJobs, leavesWorldIdle, lifecyclePublication } from '../src/domain/view-publication.js';
import { agentRoleDef } from '../src/contrib/manifests.js';
import { assemblePrompt } from '../src/agent/prompt.js';
import { TOOL_SCHEMAS } from '../src/agent/tools.js';

/**
 * What each agent of a task may do in a turn (software-dev-participant-waits-v1):
 * an agent called in is a peer of the main agent, so it pauses, asks and
 * adds branches too. The exceptions kept, and why, are in the wiki
 * (features/collaboration-model § Kept exceptions).
 */
describe('what each agent of a task can do in its turn', () => {
  const adapters = new Map<any, any>([['mock', new MockAdapter()]]);
  const profile: any = { id: 'p', name: 'm', provider: 'mock', capabilities: [] };
  const world: any = { handle: { id: 'w1', kind: 'memory', root: '/tmp/none', branch: 'tavya/t', base: 'main' },
    async exec() { return { code: 0, stdout: '', stderr: '' }; } };
  const turn = (role: string, text: string, resumable?: boolean) => runTurn(
    { profile, world, systemPrompt: '', role, agent: `t1:${role === 'do' ? 'do' : 'agent-1'}`, ...(resumable ? { resumable } : {}),
      messages: [{ id: 'm', role: 'user', text, ts: 0 }] } as any, { adapters });

  it('an agent called in pauses as the main agent does: the workflow resumes it', async () => {
    const res = await turn('agent', '@pause 5', true);
    expect(res.wait).toEqual({ minutes: 5 });
    expect(res.output).toContain('Pausing for 5 min');
    const asked = await turn('agent', '@pause :: input -- Which colour?', true);
    expect(asked.wait).toEqual({ needsInput: { message: 'Which colour?' } });
  });

  it('so do a Reviewer and a Responder of a shared conversation, and the main agent always', async () => {
    for (const role of ['confirm', 'responder']) expect((await turn(role, '@pause 5', true)).wait).toEqual({ minutes: 5 });
    expect((await turn('do', '@pause 5')).wait).toEqual({ minutes: 5 });
  });

  it("an older run's one-shot step is told nothing would resume it, instead of waiting for nothing", async () => {
    for (const role of ['confirm', 'resolve', 'merge']) {
      const res = await turn(role, '@pause 5');
      expect(res.wait).toBeUndefined();
      expect(res.output).toContain('nothing resumes this turn after a pause');
    }
  });

  it("finishing the task is the main agent's: an agent called in is told how its part reaches Review", async () => {
    const res = await turn('agent', '@tool open_pr {}', true);
    expect(res.openPrRequested).toBeFalsy();
    expect(res.output).toContain('open_pr refused: open_pr without a branch finishes the whole task');
    expect(res.output).toContain('call open_pr with that branch');
    expect((await turn('do', '@tool open_pr {}')).openPrRequested).toBe(true);
  });

  it('a verdict is for a turn asked for one: an agent called in is told so, not ignored', async () => {
    const res = await turn('agent', '@tool confirm_decision {"action":"confirm"}', true);
    expect(res.confirmDecision).toBeUndefined();
    expect(res.output).toContain('no Review asked you for a verdict');
    expect((await turn('confirm', '@tool confirm_decision {"action":"confirm"}', true)).confirmDecision).toMatchObject({ action: 'confirm' });
  });

  it("the called-in agent's prompt says what it can do, and no prompt says an agent cannot", () => {
    const called = agentRoleDef('agent')!.promptTemplate!;
    for (const said of ['start_job', 'pause with needs_input', 'wait_for_subtasks', 'create_branch', 'own session'])
      expect(called).toContain(said);
    expect(called).not.toMatch(/do not call open_pr/);
    for (const role of ['agent', 'confirm', 'responder']) expect(agentRoleDef(role)!.promptTemplate).not.toMatch(/do not call open_pr|only the Do agent|Do agents only/i);
    // The prompt each of them is given (tools preamble included), and every tool description.
    const world = { id: 'w', root: '/tmp/w', branch: 'tavya/t', base: 'main', target: 'main' } as any;
    const task = { taskId: 't', projectId: 'p', title: 'Fit', prompt: 'fit it', responder: { kind: 'agent' } } as any;
    for (const role of ['do', 'agent', 'confirm', 'responder'] as const) {
      const prompt = assemblePrompt({ profile: { id: role, name: role, provider: 'claude', role } as any, role, task, world });
      expect(prompt).not.toMatch(/Do agents only|only the Do agent|do not call open_pr/i);
      expect(prompt).toContain('- pause(minutes?, jobs?, needs_input?):');
    }
    // A called-in agent asks the task's agent Responder as the main agent does, and is answered itself.
    const calledPrompt = assemblePrompt({ profile: { id: 'agent', name: 'agent', provider: 'claude', role: 'agent' } as any, role: 'agent', task, world });
    expect(calledPrompt).toContain('returns the answer to you, in this same conversation');
    for (const tool of TOOL_SCHEMAS) expect(tool.description).not.toMatch(/Do agents only|only the Do agent/i);
    expect(agentRoleDef('confirm')!.promptTemplate).toContain('start_job, then pause');
  });
});

describe("an agent's own job keeps the world running", () => {
  const job = { kind: 'job' as const, jobs: ['job-00000001'], participant: 'agent-1' };
  it('while the task waits on something else (a Review), parking would freeze it', () => {
    const view: any = { status: 'waiting', waitingFor: { kind: 'human' }, participants: [{ key: 'do', state: 'idle' }, { key: 'agent-1', state: 'waiting', waitingFor: job }] };
    expect(watchesJobs(view)).toBe(true);
    expect(leavesWorldIdle(view)).toBe(false);
    // What the parking activity is handed carries it.
    expect(lifecyclePublication(view).participants).toEqual([{ key: 'agent-1', waitingFor: job }]);
    expect(leavesWorldIdle(lifecyclePublication(view))).toBe(false);
  });
  it('but an agent waiting only on time leaves it idle, as the main agent does', () => {
    const view: any = { status: 'waiting', waitingFor: { kind: 'human' }, participants: [{ key: 'agent-1', state: 'waiting', waitingFor: { kind: 'timer', until: 1 } }] };
    expect(leavesWorldIdle(view)).toBe(true);
    expect(lifecyclePublication(view).participants).toBeUndefined();
  });
});
