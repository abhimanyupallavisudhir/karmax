import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Message, TaskView } from '../src/domain/types.js';
import { conversationAfter, conversationAround, conversationSlice, conversationWindowChars, windowedConversation } from '../src/platform/conversation-window.js';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxApi } from '../src/platform/api.js';
import { Gateway } from '../src/gateway/server.js';
import { WorldRegistry } from '../src/world/registry.js';
import { WorktreeProvider } from '../src/world/worktree.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { findFreePortFrom } from '../src/util/ports.js';

// A long task's page reads the newest messages of its conversation, then
// earlier ones as the reader asks (wiki ops/performance-history, pramana#137:
// 940 messages made every open and every refresh carry 2.3 MB, the Do
// transcript twice).

const message = (i: number, role: Message['role'] = i % 2 ? 'agent' : 'user'): Message =>
  ({ id: `m${i}`, ts: 1_790_000_000_000 + i, role, text: `message ${i}` }) as Message;
const conversation = (n: number) => Array.from({ length: n }, (_, i) => message(i));

describe('conversation window', () => {
  it('keeps the newest messages, says where they start, and sends the Do transcript once', () => {
    const messages = conversation(10);
    const resolve = [message(0, 'user'), message(1, 'agent'), message(2, 'agent')];
    const view = { messages, transcripts: [{ role: 'do', label: 'Do agent', messages }, { role: 'resolve', label: 'Resolve agent', messages: resolve }] };
    const windowed = windowedConversation(view, 4);
    expect(windowed.messages!.map((m) => m.id)).toEqual(['m6', 'm7', 'm8', 'm9']);
    expect(windowed.transcripts).toEqual([{ role: 'do', label: 'Do agent', sameAsMessages: true },
      { role: 'resolve', label: 'Resolve agent', messages: resolve }]);
    expect(windowed.conversationWindow.roles).toEqual({ do: { from: 6, total: 10 }, resolve: { from: 0, total: 3 } });
    expect(windowed.conversationWindow.revision).toMatch(/^[\w-]{10,}$/);
    // Smaller than all of it.
    expect(windowedConversation(view, 100).conversationWindow.roles.do).toEqual({ from: 0, total: 10 });
  });

  it('names a revision that changes with a new or changed message in the window, and leaves out what the caller has', () => {
    const messages = conversation(10);
    const { revision } = windowedConversation({ messages, transcripts: [{ role: 'do', label: 'Do agent', messages }] }, 4).conversationWindow;
    expect(windowedConversation({ messages: conversation(10), transcripts: [{ role: 'do', label: 'Do agent', messages }] }, 4).conversationWindow.revision).toBe(revision);
    expect(windowedConversation({ messages: conversation(11) }, 4).conversationWindow.revision).not.toBe(revision);
    const edited = conversation(10);
    edited[9] = { ...edited[9]!, to: ['user:ada'] } as Message;
    expect(windowedConversation({ messages: edited }, 4).conversationWindow.revision).not.toBe(revision);
    // A window of another size is another revision.
    expect(windowedConversation({ messages }, 5).conversationWindow.revision).not.toBe(revision);

    const unchanged = windowedConversation({ messages, transcripts: [{ role: 'do', label: 'Do agent', messages }] }, 4, revision);
    expect(unchanged).not.toHaveProperty('messages');
    expect(unchanged).not.toHaveProperty('transcripts');
    expect(unchanged.conversationWindow).toEqual({ revision, unchanged: true, roles: { do: { from: 6, total: 10 } } });
  });

  it('slices earlier messages by index, for any transcript', () => {
    const messages = conversation(10);
    const resolve = conversation(3);
    const view = { messages, transcripts: [{ role: 'do', label: 'Do agent', messages }, { role: 'resolve', label: 'Resolve agent', messages: resolve }] };
    expect(conversationSlice(view, 'do', 6, 4)).toEqual({ role: 'do', from: 2, total: 10, messages: messages.slice(2, 6) });
    expect(conversationSlice(view, 'do', 3, 50)).toEqual({ role: 'do', from: 0, total: 10, messages: messages.slice(0, 3) });
    expect(conversationSlice(view, 'resolve', 3, 2)).toEqual({ role: 'resolve', from: 1, total: 3, messages: resolve.slice(1, 3) });
    expect(conversationSlice(view, 'merge', 3, 2)).toEqual({ role: 'merge', from: 0, total: 0, messages: [] });
  });

  it('keeps only as many of the newest as fit in a budget of characters, and always the newest (pramana#335)', () => {
    // 54 messages of 200 KB were all read and drawn before any showed: long ones come a few at a time.
    const long = (i: number, chars: number) => ({ ...message(i), text: 'x'.repeat(chars) }) as Message;
    const messages = [long(0, 5000), long(1, 30_000), long(2, 8000), long(3, 10_000), { ...long(4, 1000), images: [{ id: 'a', mediaType: 'image/png', bytes: 10 }] } as Message];
    const view = { messages, transcripts: [{ role: 'do', label: 'Do agent', messages }] };
    const windowed = windowedConversation(view, 100, undefined, 20_000);
    expect(windowed.messages!.map((m) => m.id)).toEqual(['m2', 'm3', 'm4']); // 8000 + 10000 + 1000 + an image's 200
    expect(windowed.conversationWindow.roles.do).toEqual({ from: 2, total: 5 });
    // The count still bounds it, and a budget smaller than the newest message still sends that message.
    expect(windowedConversation(view, 2, undefined, 1_000_000).messages!.map((m) => m.id)).toEqual(['m3', 'm4']);
    expect(windowedConversation({ messages: [long(0, 90_000)] }, 100, undefined, 10).messages!.map((m) => m.id)).toEqual(['m0']);
    // A different budget is a different window: its revision differs.
    expect(windowed.conversationWindow.revision).not.toBe(windowedConversation(view, 100).conversationWindow.revision);
    // Earlier messages by the same budget.
    expect(conversationSlice(view, 'do', 3, 50, 15_000).from).toBe(2);
    expect(conversationSlice(view, 'do', 2, 50, 10).messages.map((m) => m.id)).toEqual(['m1']);
    expect([conversationWindowChars(null), conversationWindowChars('40000'), conversationWindowChars('0'), conversationWindowChars('1.5'),
      conversationWindowChars('99999999')]).toEqual([0, 40_000, null, null, null]);
  });

  it('reads a window around one message by its id, and onward from an index: a jump never reads what lies between', () => {
    const messages = conversation(10_000);
    const view = { messages };
    // A page before it, it, and a page after: wherever it is.
    expect(conversationAround(view, 'do', 'm37', 100)).toEqual({ role: 'do', from: 0, total: 10_000, index: 37, messages: messages.slice(0, 138) });
    const middle = conversationAround(view, 'do', 'm5000', 100)!;
    expect([middle.from, middle.index, middle.messages.length, middle.messages[100]!.id]).toEqual([4900, 5000, 201, 'm5000']);
    expect(conversationAround(view, 'do', 'm9999', 100)).toMatchObject({ from: 9899, index: 9999 });
    expect(conversationAround(view, 'do', 'm9999', 100)!.messages).toHaveLength(101);
    expect(conversationAround(view, 'do', 'nope', 100)).toBeUndefined();
    expect(conversationAround(view, 'merge', 'm1', 100)).toBeUndefined();
    // Filling a gap downward: from an index on.
    expect(conversationAfter(view, 'do', 138, 3)).toEqual({ role: 'do', from: 138, total: 10_000, messages: messages.slice(138, 141) });
    expect(conversationAfter(view, 'do', 9_998, 50)).toEqual({ role: 'do', from: 9_998, total: 10_000, messages: messages.slice(9_998) });
    expect(conversationAfter(view, 'do', 20_000, 5)).toEqual({ role: 'do', from: 10_000, total: 10_000, messages: [] });
  });
});

describe('the task view route', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  let fixtures = 0;
  async function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-conversation-window-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = await Store.create(':memory:');
    cleanups.push(() => store.close());
    const project = await store.createProject('Long task');
    const tokens = new TokenAuthority(store);
    const worlds = new WorldRegistry();
    worlds.register(new WorktreeProvider(path.join(dir, 'worlds')));
    const client = { workflow: { getHandle: () => ({}) } } as any;
    const api = new KarmaxApi({ store, tokens, client, worlds, taskQueue: 'test' });
    const gateway = await Gateway.create({ api, store, tokens, client, worlds, taskQueue: 'test',
      bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(), staticDir: 'web',
      agentInfo: { provider: 'mock', reason: 'conversation window test' } });
    const server = await gateway.listen(await findFreePortFrom(49_900 + 10 * fixtures++));
    cleanups.push(() => server.close());
    const task = await store.createTask({ projectId: project.id, title: 'Long', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'go' } });
    const messages = conversation(12);
    await store.saveView(task.id, { taskId: task.id, title: 'Long', workflow: 'software-dev', stage: 'do', status: 'active', messages,
      transcripts: [{ role: 'do', label: 'Do agent', messages }], actions: [], state: {}, updatedAt: 1 } as TaskView);
    const reader = (await tokens.mintPrincipal('user:ada', ['task:read', 'project:read', 'organization:read'], project.id)).token;
    const get = async (route: string, token = reader) => {
      const response = await fetch(`${server.url}${route}`, { headers: { authorization: `Bearer ${token}` } });
      return { status: response.status, body: await response.json() as any };
    };
    return { store, task, messages, get, tokens, project };
  }

  it('serves the whole conversation by default, and a window on request', async () => {
    const f = await fixture();
    const full = await f.get(`/api/tasks/${f.task.id}`);
    expect(full.status).toBe(200);
    expect(full.body.messages).toHaveLength(12);
    expect(full.body.transcripts[0].messages).toHaveLength(12);
    expect(full.body).not.toHaveProperty('conversationWindow');

    const windowed = await f.get(`/api/tasks/${f.task.id}?messages=5`);
    expect(windowed.body.messages.map((m: Message) => m.id)).toEqual(['m7', 'm8', 'm9', 'm10', 'm11']);
    expect(windowed.body.transcripts).toEqual([{ role: 'do', label: 'Do agent', sameAsMessages: true }]);
    expect(windowed.body.conversationWindow.roles).toEqual({ do: { from: 7, total: 12 } });
    expect(windowed.body.stage).toBe('do');

    const again = await f.get(`/api/tasks/${f.task.id}?messages=5&known=${windowed.body.conversationWindow.revision}`);
    expect(again.body).not.toHaveProperty('messages');
    expect(again.body.conversationWindow.unchanged).toBe(true);
    expect(again.body.stage).toBe('do');

    // A new message: the window moves and says so.
    const grown = [...f.messages, message(12)];
    await f.store.saveView(f.task.id, { taskId: f.task.id, title: 'Long', workflow: 'software-dev', stage: 'do', status: 'active', messages: grown,
      transcripts: [{ role: 'do', label: 'Do agent', messages: grown }], actions: [], state: {}, updatedAt: 2 } as TaskView);
    const moved = await f.get(`/api/tasks/${f.task.id}?messages=5&known=${windowed.body.conversationWindow.revision}`);
    expect(moved.body.messages.map((m: Message) => m.id)).toEqual(['m8', 'm9', 'm10', 'm11', 'm12']);
    expect(moved.body.conversationWindow.roles.do).toEqual({ from: 8, total: 13 });
  });

  it('serves a window by characters too, for the view and for earlier messages', async () => {
    const f = await fixture();
    const windowed = await f.get(`/api/tasks/${f.task.id}?messages=5&chars=20`);
    expect(windowed.body.messages.map((m: Message) => m.id)).toEqual(['m10', 'm11']);
    expect(windowed.body.conversationWindow.roles).toEqual({ do: { from: 10, total: 12 } });
    expect((await f.get(`/api/tasks/${f.task.id}?messages=5&chars=lots`)).status).toBe(400);
    const earlier = await f.get(`/api/tasks/${f.task.id}/transcript?role=do&before=7&limit=5&chars=18`);
    expect(earlier.body).toEqual({ role: 'do', from: 5, total: 12, messages: f.messages.slice(5, 7) });
    expect((await f.get(`/api/tasks/${f.task.id}/transcript?role=do&before=7&limit=5&chars=-1`)).status).toBe(400);
  });

  it('serves earlier messages to those who may read the task', async () => {
    const f = await fixture();
    const page = await f.get(`/api/tasks/${f.task.id}/transcript?role=do&before=7&limit=3`);
    expect(page.status).toBe(200);
    expect(page.body).toEqual({ role: 'do', from: 4, total: 12, messages: f.messages.slice(4, 7) });
    expect((await f.get(`/api/tasks/${f.task.id}/transcript?before=7&limit=0`)).status).toBe(400);
    const outsider = (await f.tokens.mintPrincipal('user:eve', ['project:read'], f.project.id)).token;
    expect((await f.get(`/api/tasks/${f.task.id}/transcript?role=do&before=7&limit=3`, outsider)).status).toBe(403);
  });

  it('serves a window around a message, and messages after an index, to those who may read the task', async () => {
    const f = await fixture();
    const around = await f.get(`/api/tasks/${f.task.id}/transcript?role=do&around=m3&limit=2`);
    expect(around.status).toBe(200);
    expect(around.body).toEqual({ role: 'do', from: 1, total: 12, index: 3, messages: f.messages.slice(1, 6) });
    expect((await f.get(`/api/tasks/${f.task.id}/transcript?role=do&around=nope&limit=2`)).status).toBe(404);
    const after = await f.get(`/api/tasks/${f.task.id}/transcript?role=do&after=6&limit=3`);
    expect(after.body).toEqual({ role: 'do', from: 6, total: 12, messages: f.messages.slice(6, 9) });
    expect((await f.get(`/api/tasks/${f.task.id}/transcript?role=do&after=-1&limit=3`)).status).toBe(400);
    // Nobody else learns whether the task, or that message, exists.
    const outsider = (await f.tokens.mintPrincipal('user:eve', ['project:read'], f.project.id)).token;
    expect((await f.get(`/api/tasks/${f.task.id}/transcript?role=do&around=m3&limit=2`, outsider)).status).toBe(403);
    expect((await f.get(`/api/tasks/${f.task.id}/transcript?role=do&around=nope&limit=2`, outsider)).status).toBe(403);
  });
});
