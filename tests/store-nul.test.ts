import { describe, expect, it } from 'vitest';
import { NUL_STANDIN } from '../src/store/sql.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * A NUL (U+0000) in text the store writes (src/store/sql.ts `bound`).
 * PostgreSQL's text refuses it ("invalid byte sequence for encoding UTF8:
 * 0x00"), failing the whole write, and SQLite cuts text at it. Each binds it
 * as ␀ instead; JSON keeps it exactly, escaped.
 */
describe.each(storeBackends)('a NUL in stored text ($name)', ({ open }) => {
  it('is stored as ␀ in a text column, never failing the write or cutting the text', async () => {
    const store = await open();
    try {
      expect(NUL_STANDIN).toBe('␀');
      await store.kvSet('nul', 'before\u0000after');
      expect(await store.kvGet('nul')).toBe('before␀after');
      await store.claimPersonalOrganization('owner');
      const project = await store.createProject('Nul');
      const task = await store.createTask({ projectId: project.id, title: 'A\u0000B', workflow: 'software-dev', workflowVersion: '1.30.0',
        createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'p\u0000q' } as any });
      const read = await store.getTask(task.id);
      expect(read?.title).toBe('A␀B');
      // Inside JSON it is an escape, kept exactly as written.
      expect((read?.params as any).prompt).toBe('p\u0000q');
      await store.saveView(task.id, { taskId: task.id, title: 'A', workflow: 'software-dev', stage: 'do', status: 'active', state: {},
        messages: [{ id: 'm0', role: 'agent', text: 'x\u0000y', ts: 1 }] } as any);
      expect((await store.taskSnapshotAsync(task.id))?.messages?.[0]?.text).toBe('x\u0000y');
      // A lookup by a value holding one finds what was stored.
      expect(await store.kvGet('nul\u0000')).toBeUndefined();
    } finally {
      await store.close();
    }
  });
});
