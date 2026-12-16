import { describe, expect, it } from 'vitest';
import { NUL_STANDIN } from '../src/store/sql.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * A NUL (U+0000) in text the store writes (src/store/sql.ts `bound`).
 * PostgreSQL's text refuses it ("invalid byte sequence for encoding UTF8:
 * 0x00"), failing the whole write, and SQLite cuts text at it. Each binds it
 * as ␀ instead. A conversation's JSON keeps it exactly, escaped; params, which
 * PostgreSQL reads as jsonb, store ␀ too (src/store/sql.ts jsonText).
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
      // Params are JSON PostgreSQL reads as jsonb, which refuses the escape: ␀ there too.
      expect((read!.params as any).prompt).toBe('p␀q');
      await store.saveView(task.id, { taskId: task.id, title: 'A', workflow: 'software-dev', stage: 'do', status: 'active', state: {},
        messages: [{ id: 'm0', role: 'agent', text: 'x\u0000y', ts: 1 }] } as any);
      expect((await store.taskSnapshotAsync(task.id))?.messages?.[0]?.text).toBe('x\u0000y');
      // A lookup by a value holding one finds what was stored.
      expect(await store.kvGet('nul\u0000')).toBeUndefined();
    } finally {
      await store.close();
    }
  });

  // A long prompt edit (PATCH /api/tasks/<id>/params → patchTaskParams) failed
  // on PostgreSQL only: `params::jsonb || ?::jsonb` refused the NUL and lone
  // surrogate escapes JSON.stringify writes ("unsupported Unicode escape sequence").
  it('patches a prompt over 64 KB holding quotes, backslashes, NUL, control characters and surrogates', async () => {
    const store = await open();
    try {
      await store.claimPersonalOrganization('owner');
      const project = await store.createProject('Long');
      const task = await store.createTask({ projectId: project.id, title: 'T', workflow: 'software-dev', workflowVersion: '1.30.0',
        createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'short', model: 'kept' } as any });
      const piece = 'He said "fix C:\\path\\to\\it" \\u0000 \u0000 \u0001\u001b\t\r\n 😀 lone \ud800 \udc00 end\ud83d';
      const prompt = piece.repeat(Math.ceil(70_000 / piece.length));
      await store.patchTaskParams(task.id, { prompt });
      const stored = (await store.getTask(task.id))!.params as any;
      expect(stored.prompt).toBe(prompt.replaceAll('\u0000', '␀').replace(/\ud800|\udc00|\ud83d(?!\ude00)/g, '\ufffd'));
      expect(stored.prompt).toContain('\\u0000 ␀ \u0001\u001b\t\r\n 😀');
      expect(stored.model).toBe('kept');
    } finally {
      await store.close();
    }
  });

  // A row written before (or by any writer other than the store's): its params
  // hold the escapes. One such task failed every PostgreSQL scan of tasks.params
  // (lists, armed triggers, follow-ups); each reads it through karmax_json.
  it('reads and edits params whose JSON text already holds NUL and lone surrogate escapes', async () => {
    const store = await open();
    try {
      await store.claimPersonalOrganization('owner');
      const project = await store.createProject('Legacy');
      const task = await store.createTask({ projectId: project.id, title: 'Old', workflow: 'software-dev', workflowVersion: '1.30.0',
        createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'x' } as any });
      const raw = JSON.stringify({ prompt: 'nul \u0000 lone \ud800 text \\u0000', triggerState: 'armed', triggers: [{ kind: 'event', type: 'x' }] });
      expect(raw).toContain('\\u0000');
      await (store as any).db.prepare('UPDATE tasks SET params = ? WHERE id = ?').run(raw, task.id);
      expect((await store.listArmedTasks()).map((t) => t.id)).toEqual([task.id]);
      expect((await store.listTasksAsync(project.id, false)).map((t) => t.id)).toEqual([task.id]);
      const pages: string[] = [];
      for await (const page of store.taskReadPages(project.id, { includeArchived: false, candidateIds: [] })) pages.push(...page.map((t) => t.id));
      expect(pages).toEqual([]);
      await store.setTaskArchived(task.id, true);
      await store.patchTaskParams(task.id, { title: 'edited' });
      const after = (await store.getTask(task.id))!.params as any;
      expect(after).toMatchObject({ title: 'edited', archived: true, triggerState: 'armed' });
      expect(after.prompt).toMatch(/^nul (\u0000|␀) lone (\ud800|\ufffd) text \\u0000$/);
    } finally {
      await store.close();
    }
  });
});
