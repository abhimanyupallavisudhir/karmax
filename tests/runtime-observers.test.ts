import { describe, expect, it } from 'vitest';
import { runTurn } from '../src/agent/runtime.js';
import type { TurnInput, PlatformToolContext } from '../src/agent/types.js';

const input = { profile: { provider: 'mock' }, world: { handle: { kind: 'memory' } }, systemPrompt: '', messages: [], role: 'do' } as unknown as TurnInput;
const result = { session: 'session', output: '', termination: { kind: 'success' as const, status: 'completed' } };
const adapters = (run: (ctx: PlatformToolContext) => Promise<void>) => new Map([['mock' as const, {
  provider: 'mock' as const, runTurn: async (_input: TurnInput, ctx: PlatformToolContext) => { await run(ctx); return result; },
}]]);

describe('runtime observer delivery', () => {
  it('starts observers at the event boundary and catches synchronous failures', async () => {
    let observed = false;
    const failure = new Error('synchronous observer failure');
    await expect(runTurn(input, { adapters: adapters(async ctx => {
      ctx.emit('hello');
      expect(observed).toBe(true);
    }), onEmit: () => { observed = true; throw failure; },
    })).rejects.toBe(failure);
  });

  it('waits for asynchronous output/session observers even when adapters do not await them', async () => {
    const delivered: string[] = [];
    const later = async (name: string) => { await new Promise(resolve => setTimeout(resolve, 10)); delivered.push(name); };
    await runTurn(input, { adapters: adapters(async ctx => { ctx.emit('hello'); ctx.onSession?.('session'); }),
      onEmit: () => later('output'), onSession: () => later('session'),
      onActivity: activity => later(activity.phase!),
    });
    expect(delivered).toEqual(expect.arrayContaining(['output', 'session', 'started', 'completed']));
  });

  it('catches ignored rejected notifications and reports their error through the turn', async () => {
    const failure = new Error('session persistence unavailable');
    await expect(runTurn(input, { adapters: adapters(async ctx => { ctx.onSession?.('session'); }),
      onSession: async () => { throw failure; },
    })).rejects.toBe(failure);
  });

  // nonvf #2: one OpenCode command reported its clipped output 700 times, identically.
  it('records a step update once, however often the harness repeats it', async () => {
    const recorded: string[] = [];
    const update = (phase: 'started' | 'updated' | 'completed', detail: string) => ({ id: 'c', kind: 'command' as const, phase, title: 'make', detail });
    await runTurn(input, { adapters: adapters(async ctx => {
      ctx.emitActivity(update('started', ''));
      for (let i = 0; i < 100; i++) ctx.emitActivity(update('updated', 'first 1600 characters'));
      ctx.emitActivity(update('updated', 'more'));
      ctx.emitActivity(update('completed', 'done'));
    }), onActivity: activity => { if (activity.id === 'c') recorded.push(`${activity.phase} ${activity.detail}`); } });
    expect(recorded).toEqual(['started ', 'updated first 1600 characters', 'updated more', 'completed done']);
  });

  // tavya-error 109153baee9d0eb3: Claude's thinking blocks were identified by
  // their signature, up to 94 KB, recorded and sent with every such event.
  it('records a step under a short id however long the id its harness gave', async () => {
    const recorded: string[] = [];
    const signature = 'CAQS'.padEnd(94_000, 'abc+/');
    await runTurn(input, { adapters: adapters(async ctx => {
      for (const id of [signature, 'toolu_01', signature]) ctx.emitActivity({ id, kind: 'reasoning', phase: 'completed', title: 'Reasoning' });
    }), onActivity: activity => { if (activity.kind === 'reasoning') recorded.push(activity.id); } });
    expect(recorded[1]).toBe('toolu_01');
    expect(recorded[0]).toBe(recorded[2]);
    expect(Buffer.byteLength(recorded[0]!)).toBeLessThanOrEqual(128);
  });

  it('awaits the spend observer before acknowledging a payment request', async () => {
    let recorded = false;
    await runTurn(input, { adapters: adapters(async ctx => {
      await ctx.requestSpend({ amount: 1 });
      expect(recorded).toBe(true);
    }), budget: { request: async () => ({ status: 'granted' }) }, spendCtx: { projectId: 'p', taskId: 't' },
    onSpend: async () => { await new Promise(resolve => setTimeout(resolve, 10)); recorded = true; },
    });
  });
});
