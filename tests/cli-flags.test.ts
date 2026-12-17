import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { agentFlag } from '../src/cli/main.js';

/** The CLI says the console's words (wiki reviews/concept-consolidation CC-3, CC-12). */
describe('tavya flags in the console’s words', () => {
  const help = execFileSync(process.execPath, [path.join(__dirname, '..', 'bin', 'tavya.js'), '--help'], { encoding: 'utf8' });

  it('names a token’s Role --role (--level still works)', () => {
    expect(help).toMatch(/token create\|list\|revoke .*\(--role, /);
    expect(help).not.toMatch(/--level/);
  });

  it('names a task’s agent --agent, keeping --role as its old name', () => {
    expect(help).toMatch(/bookmark .*\[--agent <name>\]/);
    expect(help).not.toMatch(/--role <name>/);
    expect(agentFlag({ agent: 'responder' })).toBe('responder');
    expect(agentFlag({ role: 'responder' })).toBe('responder');
    expect(agentFlag({})).toBeUndefined();
  });

  it('resumes a copy with --copy; --fork is no longer offered (it makes no task)', () => {
    expect(help).toMatch(/resume \[<task>\] \[--copy\]/);
    expect(help).not.toMatch(/--fork\b/);
  });
});
