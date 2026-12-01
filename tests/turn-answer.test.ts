import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runTurn } from '../src/agent/runtime.js';
import { handsOver, restates } from '../src/agent/turn-answer.js';
import type { AgentActivity } from '../src/domain/types.js';
import type { PlatformToolContext, TurnInput } from '../src/agent/types.js';

// #1099: asked for its report, the agent wrote it, called open_pr ("finish this
// turn now"), then wrote "the full report is in my previous message". tavya
// kept only that last line; the report reached nobody.
const REPORT = 'Here is the report.\n\n## 1. Gemini 4 Neon: a tavya bug, not the model\n\n…';
const POINTER = "I've sent the task back to Review; the full report is in my previous message.";

const input = { profile: { provider: 'mock' }, world: { handle: { kind: 'memory' } }, systemPrompt: '', messages: [], role: 'do' } as unknown as TurnInput;
const message = (id: string, title: string): AgentActivity => ({ id, kind: 'message', phase: 'completed', title });
const tool = (id: string, title: string, kind: AgentActivity['kind'] = 'tool'): AgentActivity[] =>
  [{ id, kind, phase: 'started', title }, { id, kind, phase: 'completed', title }];

/** A harness that reports `steps` as activities and, as every harness did, only its last text as output. */
async function turn(steps: (AgentActivity | AgentActivity[] | ((ctx: PlatformToolContext) => void))[], output?: string) {
  const adapters = new Map([['mock' as const, { provider: 'mock' as const, runTurn: async (_input: TurnInput, ctx: PlatformToolContext) => {
    let last = '';
    for (const step of steps) {
      if (typeof step === 'function') { step(ctx); continue; }
      for (const activity of [step].flat()) {
        if (activity.kind === 'message') last = activity.title;
        await ctx.emitActivity(activity);
      }
    }
    return { session: 's', output: output ?? last, termination: { kind: 'success' as const, status: 'completed' } };
  } }]]);
  return runTurn(input, { adapters });
}

describe("a turn's answer keeps all its closing text (#1099)", () => {
  it('keeps the report written before open_pr, with the line after it (Claude Code)', async () => {
    const result = await turn([
      message('m1', 'Checking whether CI has finished.'),
      tool('t1', 'mcp__karmax_control__list_github_actions_runs'),
      message('m2', REPORT),
      tool('t2', 'mcp__karmax_control__open_pr'),
      (ctx) => ctx.openPr!(),
      message('m3', POINTER),
    ]);
    expect(result.openPrRequested).toBe(true);
    expect(result.output).toBe(`${REPORT.trim()}\n\n${POINTER}`);
    expect(result.outputActivities).toEqual(['m2', 'm3']);
  });

  it('keeps an answer given before pause (Codex)', async () => {
    const result = await turn([
      message('m1', 'Running the suite.'),
      tool('c1', 'npm test', 'command'),
      message('m2', 'All 40 tests pass. CI is still running; I will look again in 20 minutes.'),
      tool('t1', 'karmax_control · update_todo'),
      tool('t2', 'karmax_control · pause'),
      message('m3', 'Paused for 20 minutes.'),
    ]);
    expect(result.output).toBe('All 40 tests pass. CI is still running; I will look again in 20 minutes.\n\nPaused for 20 minutes.');
  });

  it("folds narration before the last work away, also where the harness joined every message (OpenCode)", async () => {
    const steps = [
      message('m1', 'Reading the model catalog.'),
      tool('r1', 'Read src/agent/models.ts', 'file'),
      message('m2', 'Found it: the effort levels are dropped.'),
      tool('t1', 'karmax_control_create_review_info'),
      tool('t2', 'karmax_control_open_pr'),
      message('m3', 'Opened the pull request.'),
    ];
    const result = await turn(steps, 'Reading the model catalog.\n\nFound it: the effort levels are dropped.\n\nOpened the pull request.');
    expect(result.output).toBe('Found it: the effort levels are dropped.\n\nOpened the pull request.');
    expect(result.outputActivities).toEqual(['m2', 'm3']);
  });

  it('a turn ending on work answers with its last words; one without message items keeps its output', async () => {
    const ended = await turn([message('m1', 'Starting the build.'), tool('c1', 'npm run build', 'command')]);
    expect(ended.output).toBe('Starting the build.');
    expect(ended.outputActivities).toEqual(['m1']);
    const silent = await turn([tool('c1', 'npm run build', 'command')], 'Built.');
    expect(silent.output).toBe('Built.');
    expect(silent.outputActivities).toBeUndefined();
  });

  it('a late progress update or a repeated item does not split or double the answer', async () => {
    const result = await turn([
      tool('c1', 'npm test', 'command'),
      message('m1', 'Done: all tests pass.'),
      { id: 'c1', kind: 'tool', phase: 'updated', title: 'Tool activity', detail: 'ran the tests' },
      message('m1-again', 'Done: all tests pass.'),
    ]);
    expect(result.output).toBe('Done: all tests pass.');
    expect(result.outputActivities).toEqual(['m1-again']);
  });

  it("looking up open_pr's schema is not work (Claude Code defers tavya's tools)", async () => {
    const result = await turn([
      message('m1', 'Reading the log.'),
      tool('c1', 'cat log', 'command'),
      message('m2', REPORT),
      tool('s1', 'ToolSearch', 'search'),
      tool('t1', 'TodoWrite'),
      tool('t2', 'mcp__karmax_control__open_pr'),
      message('m3', POINTER),
    ]);
    expect(result.outputActivities).toEqual(['m2', 'm3']);
  });

  it("a sub-agent still working in the background does not end the agent's answer", async () => {
    const result = await turn([
      message('m1', REPORT),
      { id: 'b1', kind: 'command', phase: 'started', title: 'npm test', bySubagent: true },
      { id: 'b1', kind: 'command', phase: 'completed', title: 'npm test', bySubagent: true },
      message('m2', POINTER),
    ]);
    expect(result.outputActivities).toEqual(['m1', 'm2']);
  });

  it("recognizes tavya's hand-over tools as each harness names them, and nothing else", () => {
    for (const title of ['mcp__karmax_control__open_pr', 'karmax_control · pause', 'karmax_control_signal_completion',
      'karmax_control.escalate_to_human', 'update_todo'])
      expect(handsOver(title), title).toBe(true);
    for (const title of ['mcp__karmax_control__platform_request', 'mcp__other__open_pr', 'Bash', 'karmax_control_create_sub_task', undefined])
      expect(handsOver(title), String(title)).toBe(false);
  });
});

// #1134: told to answer in full, agents wrote their report, called open_pr or
// pause, then wrote the report again in other words, and #1099's joining
// posted both. Each case is a reply's parts as production recorded them.
const replies: Record<string, { between: string; parts: string[] }> =
  JSON.parse(fs.readFileSync(new URL('./fixtures/repeated-replies.json', import.meta.url), 'utf8'));

describe('a reply that restates itself across open_pr or pause is said once (#1134)', () => {
  const sequence = (name: string, between = replies[name]!.between) => [
    message('m0', 'Committing and checking the branch.'),
    tool('c1', 'git status --short', 'command'),
    message('m1', replies[name]!.parts[0]!),
    tool('t1', between),
    message('m2', replies[name]!.parts[1]!),
  ];

  it("keeps only the later of #1119's two full reports around open_pr", async () => {
    const result = await turn(sequence('1119'));
    expect(result.output).toBe(replies['1119']!.parts[1]!.trim());
    expect(result.outputActivities).toEqual(['m2']);
  });

  it('does so as Codex and OpenCode name open_pr, and for #1121 too', async () => {
    for (const between of ['karmax_control · open_pr', 'karmax_control_open_pr', 'open_pr'])
      expect((await turn(sequence('1119', between))).outputActivities, between).toEqual(['m2']);
    expect((await turn(sequence('1121'))).outputActivities).toEqual(['m2']);
  });

  it('drops a short summary that the reply after pause says again at length', async () => {
    expect((await turn(sequence('1121-preview'))).outputActivities).toEqual(['m2']);
  });

  it("still shows #1099's report written before open_pr, with the short line after it", async () => {
    const result = await turn(sequence('1099-shape'));
    expect(result.output).toBe(`${replies['1099-shape']!.parts[0]!.trim()}\n\n${replies['1099-shape']!.parts[1]!.trim()}`);
    expect(result.outputActivities).toEqual(['m1', 'm2']);
    // …and #1099's own pointer, which repeats a few of the report's words.
    expect((await turn([message('m1', REPORT), tool('t1', 'mcp__karmax_control__open_pr'), message('m2', POINTER)])).outputActivities)
      .toEqual(['m1', 'm2']);
  });

  it('keeps two different things said around a pause', async () => {
    expect((await turn(sequence('1121-pause'))).outputActivities).toEqual(['m1', 'm2']);
  });

  it('never drops a later part, nor one with words it does not restate', () => {
    expect(restates('Opened the pull request.', REPORT)).toBe(false);
    expect(restates(REPORT, POINTER)).toBe(false);
    expect(restates('The tests pass and the pull request is open.', 'The tests pass; opening the pull request.')).toBe(true);
    expect(restates('The tests pass.', 'The tests pass, and the migration ran on staging.')).toBe(false);
    expect(restates('Anything at all.', 'OK.')).toBe(false);
  });
});
