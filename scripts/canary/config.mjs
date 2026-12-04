// What the canary runs on (wiki ops/canary): the cheapest capable model of
// each harness, the computer, and the fixture projects setup.mjs makes.

export const CANARY_ORG = { name: 'Canary', slug: 'canary' };

/** Per harness, the cheapest model that does the scenarios reliably (list prices 2026-12: all $0.10/M in, ≤ $0.50/M out). */
export const MODELS = {
  claude: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' },
  codex: { provider: 'codex', model: 'gpt-6-luna', effort: 'low' },
  opencode: { provider: 'opencode', model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', effort: 'low' },
};

/** E2B's small machine: what most production tasks run on. CANARY_COMPUTER (JSON) replaces it, e.g.
 * {"provider":"worktree"} for a self-hosted instance on a laptop (the regression replays, wiki ops/canary). */
export const COMPUTER = process.env.CANARY_COMPUTER ? JSON.parse(process.env.CANARY_COMPUTER)
  : { provider: 'e2b', cpu: 2, memoryMb: 2048, diskGb: 10 };
export const NO_COMPUTER = { provider: 'none' };

/** Fixture projects, found by name in the canary organization. */
export const PROJECTS = [
  { name: 'Land', repository: 'canary-land', reviewer: true },
  { name: 'Land several', repository: 'canary-several', reviewer: true, multiPr: true },
  { name: 'Agents', repository: 'canary-agents' },
  { name: 'Resource', computer: COMPUTER.provider === 'e2b' ? { ...COMPUTER, diskGb: 12 } : COMPUTER },
  { name: 'Chat history' },
];

/** The task with thousands of steps (fixtures.mjs chat): found by this title in "Chat history". */
export const CHAT_FIXTURE_TITLE = 'Chat history fixture';
export const CHAT_FIXTURE = { minTurns: 320, minSteps: 2000 };

/** A public MCP server that needs no sign-in: B's app connection. DeepWiki's, by Cognition. */
export const NO_AUTH_MCP = 'https://mcp.deepwiki.com/mcp';

/** At most this many of the run's computers at once: E2B's Hobby team allows 20, shared with production tasks. */
export const MAX_COMPUTERS = 10;
