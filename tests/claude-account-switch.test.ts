import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// tavya carries a task's Claude session to whichever login its scheduler
// picks (carryClaudeSession) and resumes the same id there. Claude Code
// refuses to resume a session another account started ("This session was
// started with another account… add --allow-account-switch (same session)").
// On 2026-12-22 `claude -p` refused it on 2.1.348 and 2.1.354 alike (a
// rollout on Anthropic's side, no release needed), while the SDK's own
// entrypoint still resumed: tavya says up front that it continues the session
// on the login it chose, so that rollout reaching the SDK cannot stop every
// carried turn.
const seen = vi.hoisted(() => ({ options: [] as any[] }));
vi.mock('../src/agent/usage.js', () => ({ ensureClaudeAccessTokenFresh: vi.fn(), refreshClaudeAccessToken: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  createSdkMcpServer: (config: any) => config,
  tool: (name: string) => ({ name }),
  query: ({ prompt, options }: any) => (async function* () {
    seen.options.push(options);
    await prompt[Symbol.asyncIterator]().next();
    yield { type: 'system', subtype: 'init', session_id: options.resume ?? 'new-session' };
    yield { type: 'result', subtype: 'success', result: 'done', num_turns: 1 };
  })(),
}));
import { ClaudeAdapter } from '../src/agent/claude.js';

let home: string;
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); seen.options.length = 0; });

it('resumes a session on the login tavya chose, even one another account started', async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-account-switch-'));
  fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fake', refreshToken: 'fake' } }));
  const result = await new ClaudeAdapter().runTurn({ profile: { provider: 'claude' }, world: { handle: { root: home } },
    session: 'carried-session', messages: [{ role: 'user', text: 'go on' }], role: 'do', systemPrompt: 'test',
    resolvedAuth: { configHome: home } } as any, { emit() {}, emitActivity() {} } as any);
  expect(result.termination.kind).toBe('success');
  expect(seen.options[0].resume).toBe('carried-session');
  expect(seen.options[0].extraArgs).toMatchObject({ 'allow-account-switch': null, 'replay-user-messages': null });
});
