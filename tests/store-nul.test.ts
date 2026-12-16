import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { Store, openStore } from '../src/store/db.js';
import { NUL_STANDIN } from '../src/store/sql.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * A NUL (U+0000) in text the store writes (src/store/sql.ts `bound`).
 * PostgreSQL's text refuses it ("invalid byte sequence for encoding UTF8:
 * 0x00"), failing the whole write, and SQLite cuts text at it. Each binds it
 * as ␀ instead. A conversation's JSON keeps it exactly, escaped; params, which
 * PostgreSQL reads as jsonb, store ␀ too (src/store/sql.ts jsonText).
 */
describe.each(storeBackends)('a NUL in stored text ($name)', ({ name, open }) => {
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

  // Written by the store, a value jsonb refuses never reaches a column
  // PostgreSQL reads as jsonb: params, "lastView" and event payloads go through
  // jsonText, and every list and scan reads them plainly.
  it('writes a NUL and lone surrogates in params, a status and an event payload as ␀ and U+FFFD, and lists and scans them', async () => {
    const store = await open();
    try {
      await store.claimPersonalOrganization('owner');
      const project = await store.createProject('Written');
      const bad = 'nul \u0000 lone \ud800 text \\u0000';
      const task = await store.createTask({ projectId: project.id, title: 'T', workflow: 'software-dev', workflowVersion: '1.30.0',
        createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: bad, triggerState: 'armed', triggers: [{ kind: 'event', type: 'x' }] } as any });
      await store.saveView(task.id, { taskId: task.id, title: 'T', workflow: 'software-dev', stage: 'do', status: 'blocked', error: bad,
        messages: [], state: {} } as any);
      await store.appendEvent({ type: 'test.nul', taskId: task.id, ts: 1, payload: { text: bad } });
      const read = (await store.getTask(task.id))!;
      expect((read.params as any).prompt).toBe('nul ␀ lone � text \\u0000');
      expect((read.lastView as any).error).toBe('nul ␀ lone � text \\u0000');
      expect(((await store.eventsOfType(task.id, 'test.nul'))[0]!.payload as any).text).toBe('nul ␀ lone � text \\u0000');
      expect((await store.listArmedTasks()).map((t) => t.id)).toEqual([task.id]);
      const pages: string[] = [];
      for await (const page of store.taskReadPages(project.id, { includeArchived: false })) pages.push(...page.map((t) => t.id));
      expect(pages).toEqual([task.id]);
    } finally {
      await store.close();
    }
  });

  // PostgreSQL checks params and "lastView" when they are written (a trigger,
  // Store.migrateJsonChecks), so reads need not tolerate them: a raw write
  // jsonb refuses fails alone, an update of another column is not checked, and
  // rows written before are rewritten once, as jsonText would.
  it.runIf(name === 'PostgreSQL')('refuses a raw write jsonb refuses, checks only writes of the column, and rewrites old rows once', async () => {
    const store = await open();
    try {
      const db = (store as any).db;
      await store.claimPersonalOrganization('owner');
      const project = await store.createProject('Checked');
      const task = await store.createTask({ projectId: project.id, title: 'T', workflow: 'software-dev', workflowVersion: '1.30.0',
        createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'x' } as any });
      const rawParams = JSON.stringify({ prompt: 'nul \u0000 text \\u0000' });
      const rawView = JSON.stringify({ status: 'blocked', error: 'lone \ud800' });
      expect(rawParams).toContain('nul \\u0000');
      expect(rawView).toContain('\\ud800');
      await expect(db.prepare('UPDATE tasks SET params = ? WHERE id = ?').run(rawParams, task.id)).rejects.toThrow(/Unicode escape|type json/);
      await expect(db.prepare('UPDATE tasks SET lastView = ? WHERE id = ?').run(rawView, task.id)).rejects.toThrow(/surrogate|type json/);
      // Rows from before the check: written with it off.
      for (const trigger of ['tasks_params_json', 'tasks_lastview_json']) await db.exec(`ALTER TABLE tasks DISABLE TRIGGER ${trigger}`);
      await db.prepare('UPDATE tasks SET params = ?, lastView = ? WHERE id = ?').run(rawParams, rawView, task.id);
      for (const trigger of ['tasks_params_json', 'tasks_lastview_json']) await db.exec(`ALTER TABLE tasks ENABLE TRIGGER ${trigger}`);
      // An update of another column does not read them.
      await db.prepare('UPDATE tasks SET ord = ord + 1, title = ? WHERE id = ?').run('Renamed', task.id);
      await expect(db.prepare('UPDATE tasks SET params = params WHERE id = ?').run(task.id)).rejects.toThrow();
      // The migration rewrites them once, and runs again without effect.
      await store.kvDelete('migration:tasks-json-checked');
      await (store as any).migrateJsonChecks();
      await (store as any).migrateJsonChecks();
      const row = await db.prepare('SELECT params, lastView FROM tasks WHERE id = ?').get(task.id);
      expect(JSON.parse(row.params).prompt).toBe('nul ␀ text \\u0000');
      expect(JSON.parse(row.lastView).error).toBe('lone �');
      const triggers = await db.prepare("SELECT tgname FROM pg_trigger WHERE tgrelid = 'tasks'::regclass AND tgname LIKE 'tasks_%_json' ORDER BY tgname").all();
      expect(triggers.map((t: any) => t.tgname)).toEqual(['tasks_lastview_json', 'tasks_params_json']);
      await db.prepare('UPDATE tasks SET params = params, lastView = lastView WHERE id = ?').run(task.id);
    } finally {
      await store.close();
    }
  });

  // The SQLite → PostgreSQL import copies rows as they are: an old SQLite row
  // holding these escapes (SQLite takes them) must not fail the import on the check.
  it.runIf(name === 'PostgreSQL')('imports a SQLite store whose tasks hold escapes jsonb refuses, as jsonText would write them', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nul-import-'));
    const schema = `karmax_test_${crypto.randomBytes(6).toString('hex')}`;
    const base = process.env.KARMAX_TEST_POSTGRES_URL!;
    const admin = async (sql: string) => { const client = new pg.Client({ connectionString: base }); await client.connect(); try { await client.query(sql); } finally { await client.end(); } };
    try {
      const file = path.join(dir, 'karmax.db');
      const legacy = await Store.create(file);
      await legacy.claimPersonalOrganization('owner');
      const project = await legacy.createProject('Legacy');
      const task = await legacy.createTask({ projectId: project.id, title: 'T', workflow: 'software-dev', workflowVersion: '1.30.0',
        createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'x' } as any });
      await (legacy as any).db.prepare('UPDATE tasks SET params = ?, lastView = ? WHERE id = ?')
        .run(JSON.stringify({ prompt: 'nul \u0000 text \\u0000' }), JSON.stringify({ status: 'done', error: 'lone \ud800' }), task.id);
      await legacy.close();
      await admin(`CREATE SCHEMA ${schema}`);
      const url = new URL(base);
      url.searchParams.set('options', `-c search_path=${schema}`);
      const { store, migration } = await openStore(file, url.toString());
      try {
        expect(migration?.rows).toBeGreaterThan(0);
        const read = (await store.getTask(task.id))!;
        expect((read.params as any).prompt).toBe('nul ␀ text \\u0000');
        expect((read.lastView as any).error).toBe('lone �');
      } finally { await store.close(); }
    } finally {
      await admin(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
