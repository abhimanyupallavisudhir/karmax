import { describe, expect, it } from 'vitest';
import { runTurn, type TurnJournal } from '../src/agent/runtime.js';
import { OPEN_PR_WITHDRAWN, platformToolHandlers } from '../src/agent/tools.js';
import type { AgentAdapter, TurnInput } from '../src/agent/types.js';

/** A turn's tool outcomes are journaled as they happen, before the tool answers,
 * and an interrupted attempt's journal is part of the retried attempt's result. */
describe('turn journal', () => {
  const input = (): TurnInput => ({
    profile: { id: 'do', name: 'do', provider: 'mock', role: 'do', capabilities: [] } as any,
    world: { handle: { id: 'w', root: '/tmp' } } as any,
    messages: [{ id: 'm0', role: 'user', text: 'work', ts: 0 }],
    systemPrompt: '',
    role: 'do',
  });
  const adapterDoing = (act: (ctx: any) => Promise<void>): AgentAdapter => ({
    provider: 'mock',
    async runTurn(turnInput, ctx) {
      await act(ctx);
      return { termination: { kind: 'success', status: 'success' }, output: 'done', delivered: turnInput.messages.length };
    },
  });

  it('saves each outcome before the tool call returns', async () => {
    const saved: TurnJournal[] = [];
    const order: string[] = [];
    await runTurn(input(), {
      adapters: new Map([['mock', adapterDoing(async (ctx) => {
        const tools = platformToolHandlers({ handle: { id: 'w', root: '/tmp' } } as any, ctx, () => ({})) as Record<string, (args: any) => Promise<string>>;
        order.push(await tools.create_sub_task!({ title: 'child', prompt: 'do it' }));
        ctx.followUpsDelivered(3);
        order.push(await tools.open_pr!({}));
      })]]) as any,
      journal: { async save(journal) { order.push('saved'); saved.push(journal); } },
    });
    expect(order[0]).toBe('saved'); // before the agent is told the sub-task exists
    expect(order.indexOf('saved', 2)).toBeLessThan(order.findIndex((entry) => entry.startsWith('pull request requested')));
    expect(saved.at(-1)).toEqual({
      completed: true, openPrRequested: true, subTasks: [{ title: 'child', prompt: 'do it' }], delivered: 3,
    });
  });

  it('restores an interrupted attempt into the retried result', async () => {
    const result = await runTurn(input(), {
      adapters: new Map([['mock', adapterDoing(async (ctx) => {
        await ctx.saveSkill({ name: 'later', content: 'from the retry' });
      })]]) as any,
      journal: {
        restored: { openPrRequested: true, completed: true, subTasks: [{ title: 'child', prompt: 'do it' }],
          skills: [{ name: 'earlier', content: 'from the first attempt' }] },
        async save() {},
      },
    });
    expect(result).toMatchObject({
      openPrRequested: true, completed: true, subTasks: [{ title: 'child', prompt: 'do it' }],
      skills: [{ name: 'earlier', content: 'from the first attempt' }, { name: 'later', content: 'from the retry' }],
    });
  });

  it('keeps a requested wait and the jobs a turn started across an interruption', async () => {
    const saved: TurnJournal[] = [];
    await runTurn(input(), {
      adapters: new Map([['mock', adapterDoing(async (ctx) => {
        await ctx.jobStarted('job-0000000a');
        await ctx.requestWait({ minutes: 45, jobs: ['job-0000000a'] });
      })]]) as any,
      journal: { async save(journal) { saved.push(journal); } },
    });
    expect(saved.at(-1)).toEqual({ wait: { minutes: 45, jobs: ['job-0000000a'] }, jobsStarted: ['job-0000000a'] });

    const retried = await runTurn(input(), {
      adapters: new Map([['mock', adapterDoing(async () => {})]]) as any,
      journal: { restored: saved.at(-1), async save() {} },
    });
    expect(retried.wait).toEqual({ minutes: 45, jobs: ['job-0000000a'] });
  });
  // tavya-error bc2171db88797086 (2026-12-18): an agent paused 24 h for an
  // answer, the answer arrived mid-turn, it worked on and called open_pr, which
  // said "pull request requested" — and the turn's result carried both, so the
  // task slept the 24 h with no pull request. A turn ends one way: the last.
  describe('a turn ends the last way its agent chose', () => {
    // pause without jobs: the world has none to list (a task without a computer).
    const tools = (ctx: any) => platformToolHandlers({ handle: { id: 'w', root: '/tmp', kind: 'none' } } as any, ctx, () => ({})) as
      Record<string, (args: any) => Promise<string>>;

    it('open_pr replaces a pause asked earlier in the turn, and says so', async () => {
      const said: string[] = [];
      const saved: TurnJournal[] = [];
      const result = await runTurn(input(), {
        adapters: new Map([['mock', adapterDoing(async (ctx) => {
          said.push(await tools(ctx).pause!({ minutes: 1440 }));
          said.push(await tools(ctx).open_pr!({}));
        })]]) as any,
        journal: { async save(journal) { saved.push(journal); } },
      });
      expect(said[0]).toMatch(/^Pausing for 1440 min\./);
      expect(said[1]).toMatch(/^pull request requested; It replaces your pause of 1440 min from earlier in this turn, which no longer applies\. finish this turn now\./);
      expect(result.openPrRequested).toBe(true);
      expect(result.wait).toBeUndefined();
      expect(saved.at(-1)?.wait).toBeUndefined();
    });

    it('also when the pause came from an interrupted attempt of the turn', async () => {
      const result = await runTurn(input(), {
        adapters: new Map([['mock', adapterDoing(async (ctx) => { await tools(ctx).open_pr!({}); })]]) as any,
        journal: { restored: { wait: { minutes: 1440 } }, async save() {} },
      });
      expect(result).toMatchObject({ openPrRequested: true, completed: true });
      expect(result.wait).toBeUndefined();
    });

    it('a question asked with pause is replaced too, and the agent is told it is not asked', async () => {
      let said = '';
      const result = await runTurn(input(), {
        adapters: new Map([['mock', adapterDoing(async (ctx) => {
          await ctx.requestWait({ needsInput: { message: 'Which dataset?' } });
          said = await tools(ctx).open_pr!({});
        })]]) as any,
      });
      expect(said).toContain('It replaces the question you asked with pause earlier in this turn: nobody is asked it now.');
      expect(result.wait).toBeUndefined();
    });

    it('a pause after open_pr withdraws it, and says plainly that no pull request opens', async () => {
      const said: string[] = [];
      const result = await runTurn(input(), {
        adapters: new Map([['mock', adapterDoing(async (ctx) => {
          said.push(await tools(ctx).open_pr!({}));
          said.push(await tools(ctx).pause!({ minutes: 30 }));
        })]]) as any,
      });
      expect(said[1]!.startsWith(`${OPEN_PR_WITHDRAWN} Pausing`)).toBe(true);
      expect(said[1]).toMatch(/^This replaces your open_pr from earlier in this turn: no pull request opens now\. Call open_pr again when you are finished\. Pausing for 30 min\./);
      expect(result.openPrRequested).toBeUndefined();
      expect(result.wait).toEqual({ minutes: 30 });
    });

    it('says nothing of a replacement when there was none', async () => {
      const said: string[] = [];
      await runTurn(input(), {
        adapters: new Map([['mock', adapterDoing(async (ctx) => {
          said.push(await tools(ctx).pause!({ minutes: 30 }));
          said.push(await tools(ctx).pause!({ minutes: 60 }));
        })]]) as any,
      });
      expect(said.join('\n')).not.toContain('replaces');
    });
  });
});
