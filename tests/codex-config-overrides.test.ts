import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CODEX_PLATFORM_ONLY_FLAGS, codexGatewayFlags } from '../src/agent/codex.js';
import { codexMcpFlags } from '../src/mcp/connections/runtime.js';
import { localProviderCli } from '../src/agent/provider-cli.js';
import { CODEX_VERSION } from '../src/agent/codex-history.js';

// Since 0.175.0 Codex reads `-c` as "Deprecated. Override a legacy configuration
// key", and every command but app-server refuses a key its config does not know
// ("unknown configuration field `…` for -c/--config"); app-server only warns
// (`configWarning`). A key Codex has dropped is then dead in app-server turns and
// fatal in `codex exec` ones. The pinned binary, no login and no model call.
const binary = localProviderCli('codex');
const version = spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: 5000 }).stdout ?? '';

describe.skipIf(!version.includes(CODEX_VERSION))('every -c override tavya gives Codex is a key the pinned Codex knows', () => {
  const overrides: Record<string, string[]> = {
    'a task without a computer': CODEX_PLATFORM_ONLY_FLAGS as string[],
    'tool selection and MCP servers': codexMcpFlags([{ name: 'karmax', command: 'node', args: ['relay.mjs'], env: { KARMAX_TOKEN: 't' }, forwardEnv: ['PATH'] } as any], true),
    'a model gateway': codexGatewayFlags('https://gateway.example/v1'),
    'reasoning effort': ['-c', 'model_reasoning_effort=high'],
  };
  for (const [what, flags] of Object.entries(overrides)) {
    it(what, () => {
      const home = fs.mkdtempSync(path.join(os.homedir(), '.karmax-codex-overrides-'));
      try {
        const run = spawnSync(binary, [...flags, 'features', 'list'], { env: { PATH: process.env.PATH!, HOME: home, CODEX_HOME: home }, encoding: 'utf8', timeout: 20_000 });
        expect(run.stderr).not.toMatch(/unknown configuration field|is ignored/);
        expect(run.status).toBe(0);
      } finally { fs.rmSync(home, { recursive: true, force: true }); }
    }, 30_000);
  }
});
