import { describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CODEX_PLATFORM_ONLY_FLAGS, codexGatewayFlags } from '../src/agent/codex.js';
import { codexMcpFlags } from '../src/mcp/connections/runtime.js';
import { localProviderCli } from '../src/agent/provider-cli.js';
import { CODEX_VERSION } from '../src/agent/codex-history.js';

// Since 0.175.0 Codex reads `-c` as "Deprecated. Override a legacy configuration
// key", and refuses a key its config does not know ("unknown configuration field
// `…` for -c/--config"). Until 0.180.0 app-server only warned (`configWarning`);
// since 0.180.0 (#67348) it refuses too, and exits before `initialize`. A key
// Codex has dropped then fails every turn at start, app-server and `codex exec`
// alike. The pinned binary, no login and no model call.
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
    // What tavya runs: app-server must start with these flags and answer
    // `initialize`. Its stdin stays open until it has: closed at once, it may
    // exit before reading the request.
    it(`${what}: app-server starts`, async () => {
      const home = fs.mkdtempSync(path.join(os.homedir(), '.karmax-codex-overrides-'));
      try {
        const child = spawn(binary, [...flags, 'app-server'], { env: { PATH: process.env.PATH!, HOME: home, CODEX_HOME: home } });
        let stdout = '', stderr = '';
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        const exited = new Promise<void>((resolve) => child.on('close', () => resolve()));
        const answered = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), 20_000);
          child.stdout.on('data', (chunk) => {
            stdout += chunk;
            if (stdout.includes('"id":1,"result"')) { clearTimeout(timer); resolve(true); }
          });
          child.on('close', () => { clearTimeout(timer); resolve(false); });
          child.stdin.write(`${JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'tavya-test', version: '1' } } })}\n`);
        });
        child.stdin.end();
        await exited;
        expect(stderr).not.toMatch(/unknown configuration field|is ignored/);
        expect(answered, stderr).toBe(true);
      } finally { fs.rmSync(home, { recursive: true, force: true }); }
    }, 30_000);
  }
});
