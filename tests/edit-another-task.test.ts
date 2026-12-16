import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findFreePortFrom } from '../src/util/ports.js';
import { Gateway } from '../src/gateway/server.js';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { KarmaxApi } from '../src/platform/api.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { Vault } from '../src/autonomy/vault.js';
import { platformToolHandlers } from '../src/agent/tools.js';
import { turnPlatformRequest } from '../src/agent/platform-request.js';
import { DEFAULT_AUTHORIZATION_PROFILES } from '../src/platform/authorization.js';
import type { TaskRecord } from '../src/domain/types.js';

/**
 * pramana#137 → #178: an agent asked its person to paste a paragraph into
 * another task's prompt, because get_task answered `null` for that armed task
 * (it could not read the prompt) and nothing said an edit would keep it armed.
 * An agent with the authority reads and edits a task of its project itself:
 * a draft, an armed task and a series alike, and an edit never disarms one
 * unless it asks to.
 */
describe('an agent reads and edits another task of its project', () => {
  let dir: string, store: Store, tokens: TokenAuthority, base: string, close: () => Promise<void>, projectId: string;
  const armed: string[] = [];
  const disarmed: string[] = [];
  const caps = (level: string) => DEFAULT_AUTHORIZATION_PROFILES.find((profile) => profile.id === level)!.capabilities;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-another-task-'));
    store = await Store.create(':memory:');
    tokens = new TokenAuthority(store);
    const worlds = new WorldRegistry();
    const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
    const client = { workflow: { getHandle: () => ({ query: async () => undefined }), start: async () => ({}) } } as any;
    const api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: dir, broker });
    api.setTriggerArmer({ arm: (task: TaskRecord) => void armed.push(task.id), disarm: (id: string) => void disarmed.push(id) });
    projectId = (await store.createProject('pramana')).id;
    const gateway = await Gateway.create({ store, tokens, worlds, client, api, broker, bus: new KarmaxBus(),
      contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: dir,
      agentInfo: { provider: 'mock', reason: 'edit another task test' } });
    const running = await gateway.listen(await findFreePortFrom(49180));
    base = running.url;
    close = running.close;
  });
  afterAll(async () => { await close?.(); await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  /** An agent's tools, signed in as a task of `level` authority in the project. */
  const agent = async (level: string) => {
    const task = await store.createTask({ projectId, title: 'Agent', workflow: 'software-dev', workflowVersion: '1.28.0', params: { prompt: 'p' } });
    const { token } = await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId,
      ceiling: caps(level), grantorCaps: caps(level) });
    const previous = process.env.KARMAX_GATEWAY_URL;
    process.env.KARMAX_GATEWAY_URL = base;
    const tools = platformToolHandlers({} as any, { platformRequest: (method: string, p: string, body?: unknown) =>
      turnPlatformRequest({ token, method, path: p, body }) } as any);
    const call = (name: string, args: Record<string, unknown>) => (tools as any)[name](args) as Promise<string>;
    return { task, call, request: (method: string, p: string, body?: unknown) => call('platform_request', { method, path: p, ...(body ? { body } : {}) }),
      restore: () => { process.env.KARMAX_GATEWAY_URL = previous; } };
  };
  const json = (text: string) => JSON.parse(text);
  /** What a refused call says: the tools throw the gateway's error text. */
  const refused = (call: Promise<string>) => call.then((text) => `not refused: ${text}`, (error: Error) => error.message);
  const duplicateTriggers = [{ kind: 'event', type: 'app.error', recurring: true, concurrency: { key: '{{$key}}', mode: 'continue' } }];
  const PROMPT = 'Fix the error.\n\n## A duplicate?\nCheck the open fixes first.';

  it('reads the prompt of an armed task, a series and a draft with get_task', async () => {
    const reader = await agent('maintainer');
    try {
      const waiting = await store.createTask({ projectId, title: 'Fix it', workflow: 'software-dev', workflowVersion: '1.28.0',
        params: { prompt: PROMPT, triggers: [{ kind: 'event', type: 'app.error' }], triggerState: 'armed' } as any });
      const series = await store.createTask({ projectId, title: 'Fix: {{summary}}', workflow: 'software-dev', workflowVersion: '1.28.0',
        params: { prompt: PROMPT, repeatable: true, triggers: duplicateTriggers } as any });
      const draft = await store.createTask({ projectId, title: 'Later', workflow: 'software-dev', workflowVersion: '1.28.0',
        params: { prompt: 'Draft prompt', draft: true } as any });

      // It answered "null" for an armed task and a series.
      const read = json(await reader.call('get_task', { task_id: waiting.id }));
      expect(read).toMatchObject({ taskId: waiting.id, state: 'armed', params: { prompt: PROMPT, triggers: [{ kind: 'event', type: 'app.error' }] } });
      expect(read.edit).toMatch(/stays armed with its triggers/);
      expect(read.params).not.toHaveProperty('triggerState');
      expect(json(await reader.call('get_task', { task_id: series.id, fields: ['state', 'params.prompt'] })))
        .toEqual({ state: 'series', params: { prompt: PROMPT } });
      // A draft keeps its view (its prompt as its one message).
      expect(json(await reader.call('get_task', { task_id: draft.id }))).toMatchObject({ state: { draft: true }, lastMessage: { text: 'Draft prompt' } });
      // The same read for any task, through the route the console's form writes.
      expect(json(await reader.request('GET', `/api/tasks/${draft.id}/params`))).toMatchObject({ state: 'draft', params: { prompt: 'Draft prompt' } });
    } finally { reader.restore(); }
  });

  it('edits an armed task\'s prompt without touching its triggers or disarming it', async () => {
    const editor = await agent('maintainer');
    try {
      const fired = Date.now() - 60_000;
      const waiting = await store.createTask({ projectId, title: 'Fix: {{summary}}', workflow: 'software-dev', workflowVersion: '1.28.0',
        params: { prompt: PROMPT, triggers: [{ kind: 'schedule', at: Date.now() + 86_400_000 }], triggerState: 'armed', triggerLastFiredAt: fired } as any });
      const series = await store.createTask({ projectId, title: 'Fix: {{summary}}', workflow: 'software-dev', workflowVersion: '1.28.0',
        params: { prompt: PROMPT, repeatable: true, triggers: duplicateTriggers } as any });
      for (const task of [waiting, series]) {
        const prompt = `${PROMPT}\nSearch is:open "Fix:" for the same symptom before starting.`;
        await editor.request('PATCH', `/api/tasks/${task.id}/params`, { params: { prompt } });
        const after = (await store.getTask(task.id))!;
        expect(after.params.prompt).toBe(prompt);
        expect(after.params.draft).toBeFalsy();
        expect(after.params.repeatable).toBe(task.params.repeatable);
        if (task === waiting) {
          expect(after.params.triggers).toEqual(task.params.triggers);
          expect(after.title).toBe('Fix: {{summary}}'); // a title of its own stays: no event fills it
        } else {
          // A series saved with its runs' title as its own: the title moves to its
          // event trigger, and the series is named by its prompt (task #1397).
          expect(after.params.triggers).toEqual((task.params.triggers as any[]).map((trigger) => ({ ...trigger, title: 'Fix: {{summary}}' })));
          expect(after.title).not.toContain('{{');
        }
        expect(disarmed.filter((id) => id === task.id).length).toBeLessThanOrEqual(armed.filter((id) => id === task.id).length);
      }
      const after = (await store.getTask(waiting.id))!;
      expect(after.params.triggerState).toBe('armed');
      // The dispatcher's bookkeeping stays: the edit is not a missed occurrence.
      expect(after.params.triggerLastFiredAt).toBe(fired);
      expect(armed).toContain(waiting.id);
      expect(armed).toContain(series.id);
    } finally { editor.restore(); }
  });

  it('refuses an edit that would leave an armed task or series no trigger, saying why, and disarms only when asked', async () => {
    const editor = await agent('maintainer');
    try {
      const waiting = await store.createTask({ projectId, title: 'Waiting', workflow: 'software-dev', workflowVersion: '1.28.0',
        params: { prompt: PROMPT, triggers: [{ kind: 'event', type: 'app.error' }], triggerState: 'armed' } as any });
      const series = await store.createTask({ projectId, title: 'Series', workflow: 'software-dev', workflowVersion: '1.28.0',
        params: { prompt: PROMPT, repeatable: true, triggers: duplicateTriggers } as any });
      // The console's auto-save between removing a trigger and adding its replacement.
      const refusal = await refused(editor.request('PATCH', `/api/tasks/${waiting.id}/params`, { params: { prompt: PROMPT, triggers: [] }, replace: true }));
      expect(refusal).toMatch(/no trigger left.*could not stay armed.*Return to draft/);
      expect((await store.getTask(waiting.id))!.params).toMatchObject({ triggerState: 'armed', triggers: [{ kind: 'event', type: 'app.error' }] });
      expect((await store.getTask(waiting.id))!.params.draft).toBeFalsy();

      const unticked = await refused(editor.request('PATCH', `/api/tasks/${series.id}/params`, { params: { prompt: PROMPT, repeatable: false, triggers: [] } }));
      expect(unticked).toMatch(/stop being a series/);
      expect((await store.getTask(series.id))!.params).toMatchObject({ repeatable: true, triggers: duplicateTriggers });

      // On purpose: keepArmed false returns it to a draft.
      await editor.request('PATCH', `/api/tasks/${waiting.id}/params`, { params: { prompt: PROMPT }, keepArmed: false });
      expect((await store.getTask(waiting.id))!.params).toMatchObject({ draft: true });
      expect(disarmed).toContain(waiting.id);
    } finally { editor.restore(); }
  });

  it('says what a started task\'s prompt is now, and what an agent without the authority lacks', async () => {
    const editor = await agent('maintainer');
    const viewer = await agent('viewer');
    try {
      const started = await store.createTask({ projectId, title: 'Running', workflow: 'software-dev', workflowVersion: '1.28.0',
        params: { prompt: 'Go' } as any });
      expect(json(await editor.request('GET', `/api/tasks/${started.id}/params`)))
        .toMatchObject({ state: 'started', params: { prompt: 'Go' }, edit: expect.stringMatching(/message_agent/) });

      const waiting = await store.createTask({ projectId, title: 'Waiting', workflow: 'software-dev', workflowVersion: '1.28.0',
        params: { prompt: PROMPT, triggers: [{ kind: 'event', type: 'app.error' }], triggerState: 'armed' } as any });
      // A viewer reads it, and is told in plain words what it lacks to change it.
      expect(json(await viewer.call('get_task', { task_id: waiting.id }))).toMatchObject({ state: 'armed', params: { prompt: PROMPT } });
      expect(await refused(viewer.request('PATCH', `/api/tasks/${waiting.id}/params`, { params: { prompt: 'x' } }))).toMatch(/task:edit/);
      expect((await store.getTask(waiting.id))!.params.prompt).toBe(PROMPT);

      expect(await refused(editor.request('GET', '/api/tasks/task_nonexistent/params'))).toMatch(/No task task_nonexistent/);
    } finally { editor.restore(); viewer.restore(); }
  });

  // A long prompt edit once failed with a JSON error. That one was the agent's
  // own tool call, refused by its harness before it reached tavya; tavya itself
  // took any prompt a JSON body can carry, but PostgreSQL refused a NUL or half
  // a surrogate pair in it (tests/store-nul.test.ts runs both backends).
  it('takes a prompt over 64 KB of quotes, backslashes, control characters and surrogates through platform_request, and names the body limit', async () => {
    const editor = await agent('maintainer');
    try {
      const draft = await store.createTask({ projectId, title: 'Long', workflow: 'software-dev', workflowVersion: '1.28.0',
        params: { prompt: 'short', draft: true } as any });
      const piece = 'He said "fix C:\\path\\to\\it" \\u0000 \u0000 \u0001\u001b\t\r\n 😀 lone \ud800 \udc00 }]{ ';
      const prompt = piece.repeat(Math.ceil(70_000 / piece.length));
      expect(Buffer.byteLength(JSON.stringify({ params: { prompt } }))).toBeGreaterThan(64 * 1024);
      json(await editor.request('PATCH', `/api/tasks/${draft.id}/params`, { params: { prompt } }));
      // Stored with a NUL as ␀ and a lone half of a pair as U+FFFD; the text "\u0000" stays.
      expect((await store.getTask(draft.id))!.params.prompt).toBe(prompt.replaceAll('\u0000', '␀').replace(/\ud800|\udc00/g, '\ufffd'));
      // An answer holds 60,000 characters: longer, it says so and names its fields' sizes.
      expect(json(await editor.request('GET', `/api/tasks/${draft.id}/params`))).toMatchObject({ truncated: true });
      // Past the body limit the refusal says the limit, not "invalid JSON".
      const huge = 'x'.repeat(2 * 1024 * 1024 + 1);
      expect(await refused(editor.request('PATCH', `/api/tasks/${draft.id}/params`, { params: { prompt: huge } })))
        .toMatch(/^the request body is larger than 2 MiB, the most a JSON request may carry/);
    } finally { editor.restore(); }
  });
});
