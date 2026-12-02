import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { PLATFORM_API_CATALOG } from '../src/platform/catalog.js';
import { projectBookmarkGallery } from '../src/platform/artifact-gallery.js';
import { routeCapability } from '../src/gateway/server.js';
import { bookmarkExcerpt, bookmarkText, sortBookmarks, BOOKMARK_TEXT_MAX, BOOKMARKS_PER_TASK_MAX } from '../src/domain/bookmarks.js';
import { storeBackends } from './helpers/store-backends.js';
import { artifactGalleryFixture } from './helpers/artifact-gallery-fixture.js';

/**
 * Bookmarks (wiki features/bookmarks): shared pins on a task's messages, kept
 * in the database beside the conversation, listed under Artifacts in Files.
 */

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const step of cleanup.reverse()) await step(); cleanup = []; });

describe('bookmark rules', () => {
  it('excerpts a message as a line of plain words, cut at a word', () => {
    expect(bookmarkExcerpt('## Report\n\nAll **green**: see [the run](https://x.y/1) and `npm test`.')).toBe('Report All green: see the run and npm test.');
    expect(bookmarkExcerpt('- one\n- two\n\n```ts\nconst x = 1;\n```')).toBe('one two const x = 1;');
    const long = bookmarkExcerpt('word '.repeat(100), 40);
    expect(long.length).toBeLessThanOrEqual(41);
    expect(long).toMatch(/word…$/);
    expect(bookmarkText('x'.repeat(BOOKMARK_TEXT_MAX + 5))).toHaveLength(BOOKMARK_TEXT_MAX + 3);
  });

  it('orders them as the conversation draws them: by when each was written, then where it is', () => {
    const sorted = sortBookmarks([{ messageId: 'a3', at: 30, index: 2 }, { messageId: 'm1', at: 20, index: 3 }, { messageId: 'm0', at: 10, index: 0 },
      { messageId: 'old', at: 0 }]);
    expect(sorted.map((item) => item.messageId)).toEqual(['old', 'm0', 'm1', 'a3']);
  });
});

const MESSAGES = [
  { id: 'm0', role: 'user', text: 'Ship the **report**', ts: 1_700_000_000_000 },
  { id: 'a1', role: 'agent', text: '## Done\n\nThe report is in `docs/report.md`.', ts: 1_700_000_100_000 },
  { id: 'n0c9f3e1a-1111-2222-3333-444455556666', role: 'user', text: '[Credential decision] approved', ts: 1_700_000_200_000 },
  { id: 'u1', role: 'user', author: 'user:dev', authorLabel: 'Dev', text: 'Thanks!', ts: 1_700_000_300_000 },
  { id: 'a4', role: 'agent', author: 'responder', text: 'You are welcome.', ts: 1_700_000_400_000 },
];

async function fixture(open: () => Promise<Store> = () => Store.create(':memory:'), messages: Array<Record<string, unknown>> = MESSAGES) {
  const store = await open();
  cleanup.push(() => store.close());
  await store.claimPersonalOrganization('owner');
  store.connectUserNames(() => [{ id: 'owner', name: 'Ann' }, { id: 'dev', name: 'Dev' }, { id: 'viewer', name: 'Vic' }]);
  const project = await store.createProject('Pins');
  const other = await store.createProject('Elsewhere');
  const authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'maintainer' });
  await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(project.id), profileId: 'developer' });
  await authorization.grant('system:test', { principalId: 'user:viewer', scopeKey: projectScope(project.id), profileId: 'viewer' });
  await authorization.grant('system:test', { principalId: 'user:stranger', scopeKey: projectScope(other.id), profileId: 'maintainer' });
  const tokens = new TokenAuthority(store);
  const tokenFor = async (principal: string, projectId = project.id) => (await tokens.mintPrincipal(
    principal, await authorization.capabilities(principal, projectId, 'org_personal'), projectId, undefined, 'org_personal')).token;
  const signals: unknown[][] = [];
  const client = { workflow: {
    getHandle: () => ({ signal: async (...args: unknown[]) => { signals.push(args); }, query: async () => undefined }),
    start: async () => ({}),
  } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, bus: new KarmaxBus() });
  const task = await store.createTask({ projectId: project.id, title: 'Ship', workflow: 'software-dev', workflowVersion: '1.30.0',
    createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'ship', 'agent:do': { provider: 'mock' } } as any });
  await store.numberTask(task.id);
  await store.saveView(task.id, { taskId: task.id, title: 'Ship', workflow: 'software-dev', stage: 'do', status: 'active',
    messages, participants: [{ key: 'do', label: 'Agent', role: 'do', state: 'idle', messages: 2 }, { key: 'responder', label: 'Responder', role: 'responder', state: 'idle', messages: 1 }],
    actions: [{ name: 'followUp', kind: 'signal', label: 'Send', enabled: true }], state: {}, updatedAt: 1 } as any);
  const agentToken = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId: project.id,
    ceiling: ['task:read', 'task:conversation:message'] as any, grantorCaps: ['task:read', 'task:conversation:message'] as any })).token;
  return { store, api, task, project, other, tokenFor, agentToken, signals };
}

describe('a task\'s bookmarks through the API', () => {
  it('bookmarks any message of the conversation once, with who wrote it and a copy of it; removing it removes it', async () => {
    const f = await fixture();
    const owner = await f.tokenFor('user:owner');
    const added = await f.api.addBookmark(owner, f.task.id, { messageId: 'a1' });
    expect(added).toMatchObject({ created: true, bookmark: { messageId: 'a1', role: 'do', messageRole: 'agent', author: 'agent:do', authorLabel: 'Agent',
      at: MESSAGES[1]!.ts, excerpt: 'Done The report is in docs/report.md.', createdBy: 'user:owner', createdByLabel: 'Ann', index: 1, mine: true } });
    // Toggling on again is not a second bookmark.
    expect(await f.api.addBookmark(owner, f.task.id, { messageId: 'a1' })).toMatchObject({ created: false });
    // A person's, tavya's own note, the opening prompt (its creator's), another agent's.
    await f.api.addBookmark(owner, f.task.id, { messageId: 'u1' });
    await f.api.addBookmark(owner, f.task.id, { messageId: MESSAGES[2]!.id });
    await f.api.addBookmark(owner, f.task.id, { messageId: 'a4' });
    await f.api.addBookmark(owner, f.task.id, { messageId: 'm0', role: 'do' });
    const { bookmarks } = await f.api.listBookmarks(owner, f.task.id);
    expect(bookmarks.map((item) => [item.messageId, item.authorLabel])).toEqual([['m0', 'Ann'], ['a1', 'Agent'], [MESSAGES[2]!.id, 'tavya'], ['u1', 'Dev'], ['a4', 'Responder']]);
    expect(bookmarks[0]!.text).toBeUndefined();
    expect(await f.api.getBookmark(owner, f.task.id, 'a1')).toMatchObject({ text: MESSAGES[1]!.text, path: '/personal/pins/tasks/1#message-a1' });
    expect((await f.api.listBookmarks(owner, f.task.id, { text: true })).bookmarks[1]!.text).toBe(MESSAGES[1]!.text);

    expect(await f.api.removeBookmark(owner, f.task.id, 'a1')).toEqual({ removed: true });
    expect(await f.api.removeBookmark(owner, f.task.id, 'a1')).toEqual({ removed: false });
    await expect(f.api.getBookmark(owner, f.task.id, 'a1')).rejects.toThrow(/not bookmarked/);
    expect((await f.api.listBookmarks(owner, f.task.id)).bookmarks).toHaveLength(4);
    // Only messages the conversation has.
    await expect(f.api.addBookmark(owner, f.task.id, { messageId: 'nope' })).rejects.toThrow(/no message nope/);
    await expect(f.api.addBookmark(owner, f.task.id, { messageId: 'a1', role: 'merge' })).rejects.toThrow(/no message a1/);
    await expect(f.api.addBookmark(owner, f.task.id, {})).rejects.toThrow(/messageId/);
    await expect(f.api.addBookmark(owner, f.task.id, { messageId: 'a1', role: '../x' })).rejects.toThrow(/role/);
  });

  it('bookmarks a person\'s message the workflow has not republished yet', async () => {
    const f = await fixture();
    await f.store.appendEvent({ taskId: f.task.id, ts: Date.now(), type: 'conversation.message',
      payload: { role: 'do', message: { id: 'p-late', role: 'user', author: 'user:dev', authorLabel: 'Dev', text: 'One more thing', ts: 1_700_000_500_000 } } } as any);
    const added = await f.api.addBookmark(await f.tokenFor('user:dev'), f.task.id, { messageId: 'p-late' });
    expect(added.bookmark).toMatchObject({ messageId: 'p-late', authorLabel: 'Dev', excerpt: 'One more thing' });
    expect(added.bookmark.index).toBeUndefined();
  });

  it('is shared: whoever reads the task sees them, whoever may message it changes them, and nobody else learns the task exists', async () => {
    const f = await fixture();
    const dev = await f.tokenFor('user:dev');
    const viewer = await f.tokenFor('user:viewer');
    await f.api.addBookmark(await f.tokenFor('user:owner'), f.task.id, { messageId: 'a1' });
    // A pin anyone may take down, like a chat's.
    expect((await f.api.listBookmarks(viewer, f.task.id)).bookmarks.map((item) => [item.messageId, item.createdByLabel, item.mine]))
      .toEqual([['a1', 'Ann', undefined]]);
    await expect(f.api.addBookmark(viewer, f.task.id, { messageId: 'u1' })).rejects.toThrow(/conversation:message/);
    await expect(f.api.removeBookmark(viewer, f.task.id, 'a1')).rejects.toThrow(/conversation:message/);
    expect(await f.api.removeBookmark(dev, f.task.id, 'a1')).toEqual({ removed: true });

    // Someone from another project gets the same answer for this task as for none at all.
    const stranger = await f.tokenFor('user:stranger', f.other.id);
    const theirs = await f.api.listBookmarks(stranger, f.task.id).catch((error: Error) => error);
    const none = await f.api.listBookmarks(stranger, 'task_does_not_exist').catch((error: Error) => error);
    expect(theirs).toBeInstanceOf(Error);
    expect(none).toBeInstanceOf(Error);
    expect((theirs as any).status).toBe(403);
    expect((none as any).status).toBe(403);
    expect((theirs as Error).message).not.toContain('Ship');
    await expect(f.api.addBookmark(stranger, f.task.id, { messageId: 'a1' })).rejects.toMatchObject({ status: 403 });
  });

  it('an agent reads and adds them through the same API, and no change ever wakes an agent', async () => {
    const f = await fixture();
    const added = await f.api.addBookmark(f.agentToken, f.task.id, { messageId: 'a1' });
    expect(added.bookmark).toMatchObject({ createdBy: 'agent', createdByLabel: 'Agent', mine: true });
    await f.api.addBookmark(await f.tokenFor('user:owner'), f.task.id, { messageId: 'u1' });
    await f.api.removeBookmark(await f.tokenFor('user:owner'), f.task.id, 'u1');
    expect((await f.api.listBookmarks(f.agentToken, f.task.id)).bookmarks.map((item) => item.messageId)).toEqual(['a1']);
    expect(f.signals).toEqual([]);
    // Agents find the routes in the catalogue platform_request reads.
    expect(JSON.stringify(PLATFORM_API_CATALOG)).toContain('/api/tasks/:taskId/bookmarks');
  });

  it('logs every change, by who made it', async () => {
    const f = await fixture();
    const owner = await f.tokenFor('user:owner');
    await f.api.addBookmark(owner, f.task.id, { messageId: 'a1' });
    await f.api.addBookmark(owner, f.task.id, { messageId: 'a1' });
    await f.api.removeBookmark(await f.tokenFor('user:dev'), f.task.id, 'a1');
    const audit = (await f.store.db.prepare("SELECT principalId, action, scopeKey, detail FROM audit_log WHERE action LIKE 'bookmark.%' ORDER BY seq").all()) as any[];
    expect(audit.map((row) => [row.action, row.principalId, row.scopeKey])).toEqual([
      ['bookmark.added', 'user:owner', `project:${f.project.id}`], ['bookmark.removed', 'user:dev', `project:${f.project.id}`]]);
    expect(JSON.parse(audit[1].detail)).toMatchObject({ taskId: f.task.id, role: 'do', messageId: 'a1', by: 'user:dev', excerpt: 'Done The report is in docs/report.md.' });
  });

  it('rides on the task view (no text), survives a new view, and leaves with the task', async () => {
    const f = await fixture();
    const owner = await f.tokenFor('user:owner');
    await f.api.addBookmark(owner, f.task.id, { messageId: 'u1' });
    await f.api.addBookmark(owner, f.task.id, { messageId: 'm0' });
    const view = await f.api.getTaskView(owner, f.task.id);
    expect(view?.bookmarks?.map((item) => [item.messageId, item.index, item.text])).toEqual([['m0', 0, undefined], ['u1', 3, undefined]]);
    // The workflow publishes again, a reply spliced in before the late message: the id stands, its place follows.
    await f.store.saveView(f.task.id, { ...(await f.store.taskSnapshotAsync(f.task.id))!,
      messages: [...MESSAGES.slice(0, 3), { id: 'a3', role: 'agent', text: 'Spliced', ts: 1_700_000_250_000 }, ...MESSAGES.slice(3)] } as any);
    expect((await f.api.getTaskView(owner, f.task.id))?.bookmarks?.map((item) => [item.messageId, item.index])).toEqual([['m0', 0], ['u1', 4]]);
    await f.store.deleteTask(f.task.id);
    expect(await f.store.bookmarkRows(f.task.id)).toEqual([]);
  });

  it('routes: task:read to read, task:conversation:message to change', () => {
    expect(routeCapability('GET', '/api/tasks/t1/bookmarks')).toBe('task:read');
    expect(routeCapability('GET', '/api/tasks/t1/bookmarks/a1')).toBe('task:read');
    expect(routeCapability('POST', '/api/tasks/t1/bookmarks')).toBe('task:conversation:message');
    expect(routeCapability('DELETE', '/api/tasks/t1/bookmarks/a1')).toBe('task:conversation:message');
  });
});

describe('a fork shows its source\'s bookmarks in what it inherited', () => {
  it('names the bookmarked messages up to the fork, read-only', async () => {
    const f = await fixture();
    const owner = await f.tokenFor('user:owner');
    await f.api.addBookmark(owner, f.task.id, { messageId: 'a1' });
    await f.api.addBookmark(owner, f.task.id, { messageId: 'a4' });
    const fork = await f.store.createTask({ projectId: f.project.id, title: 'Ship again', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'again', 'agent:do': { provider: 'mock', resumeFrom: { taskId: f.task.id, role: 'do' } } } as any });
    // Forked after a1 was said and before a4.
    await f.store.appendEvent({ taskId: fork.id, ts: 1_700_000_350_000, type: 'session.forked', payload: { from: { taskId: f.task.id }, role: 'do' } } as any);
    const history = await f.api.taskForkHistory(owner, fork.id, 'do');
    expect(history).toHaveLength(1);
    expect(history[0]!.bookmarks).toEqual(['a1']);
    expect((await f.api.listBookmarks(owner, fork.id)).bookmarks).toEqual([]);
  });
});

describe.each(storeBackends)('bookmark queries ($name)', ({ open }) => {
  it('keeps one per message, lists a project\'s newest first with their tasks, and caps each task', async () => {
    const store = await open();
    const project = await store.createProject('Pins');
    const task = await store.createTask({ projectId: project.id, title: 'Ship', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'x' } });
    await store.numberTask(task.id);
    await store.saveView(task.id, { taskId: task.id, title: 'Ship', workflow: 'software-dev', stage: 'done', status: 'done', messages: [], actions: [], state: {}, updatedAt: 1 } as any);
    const row = (messageId: string, createdAt: number) => ({ taskId: task.id, role: 'do', messageId, messageRole: 'agent' as const, author: 'agent:do',
      authorLabel: 'Agent', messageTs: createdAt * 10, text: `Said ${messageId}`, createdBy: 'user:owner', createdAt });
    expect((await store.addBookmark(row('a1', 1), 2)).created).toBe(true);
    expect((await store.addBookmark({ ...row('a1', 5), text: 'other' }, 2))).toMatchObject({ created: false, row: { text: 'Said a1', createdAt: 1 } });
    await store.addBookmark(row('a2', 2), 2);
    await expect(store.addBookmark(row('a3', 3), 2)).rejects.toMatchObject({ status: 409 });
    const listed = await store.projectBookmarks(project.id);
    expect(listed.map((item) => [item.messageId, item.num, item.title, item.status])).toEqual([['a2', 1, 'Ship', 'done'], ['a1', 1, 'Ship', 'done']]);
    expect((await store.bookmarkedMessageIds([task.id])).get(task.id)).toEqual(expect.arrayContaining([{ role: 'do', messageId: 'a1' }, { role: 'do', messageId: 'a2' }]));
    expect(await projectBookmarkGallery(store, project.id)).toEqual([
      expect.objectContaining({ kind: 'message', taskId: task.id, num: 1, state: 'done', messageId: 'a2', excerpt: 'Said a2', written: 20, at: 2 }),
      expect.objectContaining({ messageId: 'a1' })]);
    expect((await store.removeBookmark(task.id, 'do', 'a1'))?.messageId).toBe('a1');
    expect(await store.removeBookmark(task.id, 'do', 'a1')).toBeUndefined();
    expect((await store.bookmarkRows(task.id)).map((item) => item.messageId)).toEqual(['a2']);
  });
});

/** The columns each index of `table` holds, as the database itself reports them (an expression index reports `(expression)`). */
async function indexedColumns(store: Store, backend: string, table: string): Promise<Record<string, string[]>> {
  const db = (store as any).db;
  const out: Record<string, string[]> = {};
  if (backend === 'PostgreSQL') {
    const rows = await db.prepare(`SELECT ic.relname AS name, i.indexprs IS NOT NULL AS expr, array_to_string(ARRAY(
        SELECT a.attname FROM unnest(i.indkey) WITH ORDINALITY k(attnum, n) JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum ORDER BY k.n), ',') AS cols
      FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_class ic ON ic.oid = i.indexrelid
      WHERE c.relname = ? AND c.relnamespace = current_schema()::regnamespace`).all(table) as Array<{ name: string; expr: boolean; cols: string }>;
    for (const row of rows) out[row.name] = [...(row.cols ? row.cols.split(',') : []), ...(row.expr ? ['(expression)'] : [])];
  } else {
    const indexes = await db.prepare(`SELECT name FROM pragma_index_list(?)`).all(table) as Array<{ name: string }>;
    for (const { name } of indexes) {
      const cols = await db.prepare(`SELECT name FROM pragma_index_info(?) ORDER BY seqno`).all(name) as Array<{ name: string | null }>;
      out[name] = cols.map((col) => col.name ?? '(expression)');
    }
  }
  return out;
}

describe.each(storeBackends)('bookmarks on $name: bounded keys, big and multi-byte copies, the limit', ({ name, open }) => {
  it('indexes only the bounded key (task, transcript, message id), never the copy or a label', async () => {
    const store = await open();
    const indexes = await indexedColumns(store, name, 'task_bookmarks');
    // The primary key, read back column by column (so an empty read cannot pass).
    expect(Object.values(indexes)).toContainEqual(['taskId', 'role', 'messageId']);
    for (const cols of Object.values(indexes)) expect(cols.every((col) => ['taskId', 'role', 'messageId'].includes(col))).toBe(true);
    await store.close();
  });

  it('keeps a 200 KB message, an emoji one and a NUL whole, cuts an outsized one between characters, and takes the longest message id', async () => {
    const big = 'x'.repeat(BOOKMARK_TEXT_MAX);
    const emoji = '🙂'.repeat(BOOKMARK_TEXT_MAX / 2);
    const longId = '界'.repeat(200);
    const messages = [
      { id: 'big', role: 'agent', text: big, ts: 1_700_000_000_000 },
      { id: 'emoji', role: 'agent', text: emoji, ts: 1_700_000_001_000 },
      { id: 'over', role: 'agent', text: `a${emoji}`, ts: 1_700_000_002_000 },
      { id: 'nul', role: 'user', text: 'before\u0000after', ts: 1_700_000_003_000 },
      { id: longId, role: 'user', text: 'a long id', ts: 1_700_000_004_000 },
      { id: `${longId}界`, role: 'user', text: 'too long an id', ts: 1_700_000_005_000 },
    ];
    const f = await fixture(open, messages);
    const owner = await f.tokenFor('user:owner');
    for (const message of messages.slice(0, 5)) expect((await f.api.addBookmark(owner, f.task.id, { messageId: message.id })).created).toBe(true);
    await expect(f.api.addBookmark(owner, f.task.id, { messageId: `${longId}界` })).rejects.toThrow(/messageId/);
    const text = async (id: string) => (await f.api.getBookmark(owner, f.task.id, id)).text!;
    expect(await text('big')).toBe(big);
    // 400 KB of UTF-8, whole.
    expect(await text('emoji')).toBe(emoji);
    // One character over: cut before the emoji the limit would split, never half of one.
    const over = await text('over');
    expect(over).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    expect(over).toBe(`a${'🙂'.repeat(BOOKMARK_TEXT_MAX / 2 - 1)}\n\n…`);
    // PostgreSQL's text cannot hold U+0000: it stands as U+FFFD on both.
    expect(await text('nul')).toBe('before�after');
    expect((await f.api.getBookmark(owner, f.task.id, longId)).messageId).toBe(longId);
    expect((await f.api.listBookmarks(owner, f.task.id)).bookmarks.map((item) => item.messageId)).toEqual(['big', 'emoji', 'over', 'nul', longId]);
    expect(await f.api.removeBookmark(owner, f.task.id, longId)).toEqual({ removed: true });
  });

  it(`stops at ${BOOKMARKS_PER_TASK_MAX} per task, also when many are added at once`, async () => {
    const messages = Array.from({ length: BOOKMARKS_PER_TASK_MAX + 5 }, (_, i) => ({ id: `m${i}`, role: 'agent', text: `Message ${i} 🙂`, ts: 1_700_000_000_000 + i }));
    const f = await fixture(open, messages);
    const owner = await f.tokenFor('user:owner');
    // Fifty at a time: concurrent enough to race the count, within the store's request capacity (#1104).
    const results: PromiseSettledResult<unknown>[] = [];
    for (let i = 0; i < messages.length; i += 50) {
      results.push(...await Promise.allSettled(messages.slice(i, i + 50).map((message) => f.api.addBookmark(owner, f.task.id, { messageId: message.id }))));
    }
    const refused = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(BOOKMARKS_PER_TASK_MAX);
    expect(refused).toHaveLength(5);
    for (const result of refused) expect(result.reason).toMatchObject({ status: 409 });
    expect((await f.api.listBookmarks(owner, f.task.id)).bookmarks).toHaveLength(BOOKMARKS_PER_TASK_MAX);
    // Taking one down makes room for one.
    const kept = (await f.store.bookmarkRows(f.task.id)).map((row) => row.messageId);
    const missing = messages.find((message) => !kept.includes(message.id))!.id;
    await f.api.removeBookmark(owner, f.task.id, kept[0]!);
    expect((await f.api.addBookmark(owner, f.task.id, { messageId: missing })).created).toBe(true);
    await expect(f.api.addBookmark(owner, f.task.id, { messageId: kept[0]! })).rejects.toMatchObject({ status: 409 });
  }, 120_000);
});

describe('bookmarks under Artifacts in Files', () => {
  it('lists a bookmarked message beside the files, to whoever may read the task, until it is removed', async () => {
    const f = await artifactGalleryFixture(cleanup);
    const taskId = f.tasks.active.id;
    await f.store.saveView(taskId, { ...(await f.store.taskSnapshotAsync(taskId))!,
      messages: [{ id: 'm0', role: 'user', text: 'Redesign it', ts: 1_700_000_000_000 }, { id: 'a1', role: 'agent', text: '# Final report\n\nShipped **v2**.', ts: 1_700_000_005_000 }] } as any);
    const owner = await f.tokenFor(['task:read', 'task:conversation:message', 'project:read', 'organization:read', 'repository:read']);
    const request = (method: string, path: string, body?: unknown, token = owner) => fetch(`${f.server.url}${path}`, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const added = await request('POST', `/api/tasks/${taskId}/bookmarks`, { messageId: 'a1' });
    expect(added.status).toBe(201);
    expect((await request('POST', `/api/tasks/${taskId}/bookmarks`, { messageId: 'a1' })).status).toBe(200);

    const gallery = async (path: string, token = f.viewer) => ((await (await request('GET', path, undefined, token)).json()) as { artifacts: any[] }).artifacts;
    const items = await gallery(`/api/projects/${f.project.id}/artifacts`);
    const message = items.find((item) => item.kind === 'message');
    expect(message).toMatchObject({ projectId: f.project.id, taskId, num: f.tasks.active.num, title: 'Redesign the home page', state: 'active',
      role: 'do', messageId: 'a1', authorLabel: 'Agent', excerpt: 'Final report Shipped v2.', written: 1_700_000_005_000 });
    // Newest first, with the files: it was bookmarked just now.
    expect(items[0]).toBe(message);
    expect(items.filter((item) => item.kind !== 'message')).toHaveLength(5);
    expect((await gallery(`/api/organizations/${f.project.organizationId}/artifacts`)).some((item) => item.messageId === 'a1')).toBe(true);
    // Opening it reads the message in full.
    const one = await (await request('GET', `/api/tasks/${taskId}/bookmarks/a1`, undefined, f.viewer)).json() as { text: string };
    expect(one.text).toBe('# Final report\n\nShipped **v2**.');

    // Not to someone who cannot read the project's tasks, and changing it takes the right to message.
    const outsider = await f.tokenFor(['repository:read']);
    expect((await request('GET', `/api/tasks/${taskId}/bookmarks`, undefined, outsider)).status).toBe(403);
    expect((await request('DELETE', `/api/tasks/${taskId}/bookmarks/a1`, undefined, f.viewer)).status).toBe(403);

    expect((await request('DELETE', `/api/tasks/${taskId}/bookmarks/a1`)).status).toBe(200);
    expect((await gallery(`/api/projects/${f.project.id}/artifacts`)).some((item) => item.kind === 'message')).toBe(false);
  });
});
