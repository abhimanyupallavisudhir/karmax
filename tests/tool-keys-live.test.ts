import { describe, expect, it } from 'vitest';
import { TOOL_SCHEMAS } from '../src/agent/tools.js';
import { colonAgentKeys } from '../src/platform/agent-params.js';

/**
 * #1337 (2026-12-09): Gemini 4 Neon cannot write an object key that holds a
 * colon in a tool call. Asked for create_sub_task params {"agent:do": …} it
 * sent {"agent": null} (free-form params), or ended the response with
 * MALFORMED_FUNCTION_CALL (a declared "agent:do"; also its usual answer deep in
 * a long conversation), so the sub-task on another model was never created.
 * The tools now show `agent_do`, which every params path reads as `agent:do`.
 *
 * Asks the real model, with the real create_sub_task description and schema,
 * for a sub-task on another model, in plain words. Requires KARMAX_RUN_LIVE=1
 * and OPENROUTER_KEY; KARMAX_LIVE_TOOL_KEYS_MODEL picks the model (default
 * google/gemini-4-neon). About $0.01 a call. Run it when a model joins the
 * pickers or a tool's params change.
 */
const live = process.env.KARMAX_RUN_LIVE === '1' && !!process.env.OPENROUTER_KEY;
const MODEL = process.env.KARMAX_LIVE_TOOL_KEYS_MODEL ?? 'google/gemini-4-neon';
const TRIES = 3;

async function callOnce(): Promise<{ finish: string[]; args: string }> {
  const tool = TOOL_SCHEMAS.find((t) => t.name === 'create_sub_task')!;
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST', signal: AbortSignal.timeout(240_000),
    headers: { authorization: `Bearer ${process.env.OPENROUTER_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, stream: true, reasoning: { effort: 'high' }, max_tokens: 64_000,
      messages: [{ role: 'user', content: 'Create one sub-task titled "Launch video" with the prompt "Read design/launch-video/BRIEF.md and make '
        + 'the video it describes." It must run on Claude Opus 5.5 (model claude-opus-5-5). Call the tool now; do not answer in text.' }],
      tools: [{ type: 'function', function: { name: 'karmax_control_create_sub_task', description: tool.description, parameters: tool.parameters } }] }),
  });
  const finish = new Set<string>();
  let args = '';
  for (const line of (await res.text()).split('\n')) {
    if (!line.startsWith('data: {')) continue;
    const choice = JSON.parse(line.slice(6)).choices?.[0];
    for (const call of choice?.delta?.tool_calls ?? []) args += call.function?.arguments ?? '';
    if (choice?.finish_reason) finish.add(`${choice.finish_reason}/${choice.native_finish_reason}`);
  }
  return { finish: [...finish], args };
}

describe.skipIf(!live)(`${MODEL} choosing a sub-task's agent with create_sub_task`, () => {
  it('writes a call whose params name that agent', async () => {
    const calls = await Promise.all(Array.from({ length: TRIES }, callOnce));
    for (const call of calls) {
      expect(call.finish.join(','), call.args).toMatch(/^tool_calls\//);
      const params = colonAgentKeys(JSON.parse(call.args).params);
      expect(params?.['agent:do']?.model, call.args).toBe('claude-opus-5-5');
    }
  }, 300_000);
});
