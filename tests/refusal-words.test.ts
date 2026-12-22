import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { capabilityAction, REFUSAL_JARGON } from '../src/platform/authz/refusal-words.js';
import { CAPABILITIES } from '../src/platform/capabilities.js';

/**
 * Refusals people read are in plain words (wiki features/permission-engine §
 * Refusals people read): what they can't do, where, and who can fix it —
 * never an id, a capability, a rule's name or token jargon. The worded paths
 * are tested end to end in tests/person-acts-elsewhere.test.ts; this file keeps
 * the hand-written ones from growing back.
 */
describe('refusals people read', () => {
  it('has words for every capability', () => {
    const wordless = CAPABILITIES.filter((capability) => capabilityAction(capability) === 'do that');
    expect(wordless).toEqual([]);
    for (const capability of CAPABILITIES) expect(capabilityAction(capability)).not.toMatch(REFUSAL_JARGON);
  });

  it('knows jargon when it sees it', () => {
    for (const text of ['token is scoped to project proj_mslcziw9448362c77d', 'missing capability task:create in project "tavya"',
      'delegation is scoped to …', 'Payment:write is not held in a project you can\'t see', 'needs project:settings:write', 'org_mvc72vq307e7a5da6d'])
      expect(text).toMatch(REFUSAL_JARGON);
    for (const text of ['You can’t start tasks in project tavya. Abhi can give you access.', 'This token (site script) can’t start tasks in project CEO: it was given less access than you have. Make one with that access in Apps and tokens.',
      'Only this installation’s operator can see everyone’s accounts.', 'This project is being moved. Try again when the move finishes.'])
      expect(text).not.toMatch(REFUSAL_JARGON);
  });

  /**
   * A ratchet: hand-written refusal messages (`new CapabilityError('…')`,
   * `new FileAccessError('…')`) that still carry jargon. They may only go down:
   * write a new one for people, and put the capability in `{ missing }` (and the
   * precise reason in `{ detail }`), which agents and the audit log get instead.
   * The five left reach agents only (propose_project_resource, save_skill, and an agent confirming a Review or
   * re-routing its reviewers or Responder without review:approve), which keep the precise reason.
   */
  it('lets no new hand-written refusal carry jargon', () => {
    const BUDGET = 5;
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const at = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(at);
        else if (at.endsWith('.ts')) files.push(at);
      }
    };
    walk('src');
    const thrown = /new (?:Capability|FileAccess)Error\(\s*(`(?:\\.|\$\{(?:[^{}]|\{[^{}]*\})*\}|[^`\\])*`|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")/g;
    const found: string[] = [];
    for (const file of files) {
      const source = fs.readFileSync(file, 'utf8');
      for (const match of source.matchAll(thrown)) {
        // What a template interpolates is checked where it is worded (refusal-words.ts), not here.
        const literal = match[1]!.slice(1, -1).replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, '…');
        if (REFUSAL_JARGON.test(literal)) found.push(`${file}:${source.slice(0, match.index).split('\n').length} ${literal.slice(0, 100)}`);
      }
      // A check's raw reason thrown as it is reaches whoever called, people too: word it (engine.requireCapability).
      for (const match of source.matchAll(/new CapabilityError\((\w+)\.reason\b/g))
        found.push(`${file}:${source.slice(0, match.index).split('\n').length} raw reason`);
    }
    expect(found.length, `refusals with jargon (word them for people; lower BUDGET when you fix one):\n${found.join('\n')}`).toBeLessThanOrEqual(BUDGET);
    expect(found.length, `fewer refusals with jargon than BUDGET: lower it to ${found.length}`).toBe(BUDGET);
  });
});
