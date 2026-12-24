import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { messageOrigin } from '../src/domain/task-asks.js';

/** Who said a message: tavya's own notices are never shown as the task creator's words (wiki features/public-projects). */
describe('messageOrigin', () => {
  const user = (id: string, text = 'x') => ({ id, role: 'user' as const, text });

  it('reads tavya\'s notices as the platform\'s', () => {
    // A collaborator published its branch (notifyCollaborationRequest).
    expect(messageOrigin(user('collab-collab_mxxxxlujad93931342', '[Collaboration request collab_mxxxxlujad93931342 completed]'))).toBe('platform');
    expect(messageOrigin(user('branch-warning-3'))).toBe('platform');
    expect(messageOrigin(user('n0a1b2c3d-1'))).toBe('platform');
    expect(messageOrigin(user('u0a1b2c3d-7', '[tavya credential decision]\n\nApproved once.'))).toBe('platform');
  });

  it('reads anything else unsigned as the creator\'s, and a signed message as its author\'s', () => {
    expect(messageOrigin(user('m0', 'Fix the parser.'))).toBe('person');
    expect(messageOrigin(user('u0a1b2c3d-8', 'Looks good, thanks.'))).toBe('person');
    expect(messageOrigin(user('collaborate-1'))).toBe('person');
    expect(messageOrigin({ ...user('collab-x'), author: 'user:ada' })).toBe('person');
    expect(messageOrigin({ id: 'a1', role: 'agent', text: 'Done.' })).toBe('agent');
  });

  it('is read the same way by the console (web/app.js messageOrigin)', () => {
    const pattern = (file: string) => {
      const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
      const body = source.slice(source.indexOf('function messageOrigin('));
      return body.match(/return (\/\^n\[0-9a-f\]\{8\}-.*?\$\/)\.test/)?.[1];
    };
    expect(pattern('../web/app.js')).toBeTruthy();
    expect(pattern('../web/app.js')).toBe(pattern('../src/domain/task-asks.ts'));
  });
});
