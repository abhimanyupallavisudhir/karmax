import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { bootHarness, type Harness } from './helpers/harness.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { readMeter } from '../src/activities/long-running.js';

/**
 * Long-running mode end to end (wiki features/long-running): real Temporal +
 * git, mock agent. The workflow is unchanged — it passes the session it holds
 * and keeps the one a turn returns — so the session is replaced inside the
 * turn activity, only at a turn boundary.
 */
describe('software-dev: long-running mode', () => {
  let h: Harness;
  beforeAll(async () => { h = await bootHarness(); }, 60_000);
  afterAll(async () => { await h?.stop(); });

  const view = (handle: { query: (name: string) => Promise<unknown> }) => handle.query('view') as Promise<any>;
  const start = async (name: string, prompt: string, params: Record<string, unknown>) => {
    const repo = await h.makeRepo(name);
    const config = { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false };
    const project = await h.store.createProject(`LR ${path.basename(repo)}`, config);
    const task = await h.store.createTask({ projectId: project.id, title: 'Keep going', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt, ...params }, createdBy: { kind: 'user', userId: 'a' } });
    const handle = await h.client.workflow.start('softwareDev@1.30.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id,
      args: [{ taskId: task.id, projectId: project.id, title: task.title, prompt, base: 'main', target: 'main', project: config }],
    });
    return { taskId: task.id, handle };
  };
  const agentSaid = async (handle: any): Promise<string[]> => (await view(handle)).messages.filter((m: any) => m.role === 'agent').map((m: any) => String(m.text));
  const asks = async (handle: any) => { const v = await view(handle); return `${v.status}/${v.waitingFor?.kind}`; };

  it('replaces a large session at the next turn: an upkeep step in the old one, then a fresh one briefed with what it needs', async () => {
    const { taskId, handle } = await start('long-running-roll', '@context 130000\n@say Plan drafted.\n@pause :: input -- Start the rest?', { longRunning: true });
    try {
      await expect.poll(() => asks(handle), { timeout: 30_000, interval: 100 }).toBe('waiting/human');
      const first = await readMeter(h.store, taskId, 'do');
      expect(first).toMatchObject({ contextTokens: 130_000, number: 1, turns: 1 });
      // The person answers the form; the large session is replaced before the agent reads it.
      await handle.signal('followUp', { id: 'u-yes', role: 'user', ts: Date.now(), author: 'user:ann', authorLabel: 'Ann',
        text: 'yes, do that\n@heard\n@pause :: input -- Anything else?' });
      await expect.poll(async () => (await agentSaid(handle)).some((text) => text.startsWith('heard:')), { timeout: 30_000, interval: 100 }).toBe(true);
      const heard = (await agentSaid(handle)).find((text) => text.startsWith('heard:'))!;
      // Its memory first, then only what is new: never the whole transcript again.
      expect(heard).toMatch(/^heard: user: \(tavya: this is fresh session 2 of this long-running task — your last session had grown large\./);
      expect(heard).toContain('| user: Ann: yes, do that');
      expect(heard).not.toContain('@context');
      const renewed = (await h.store.eventsOfType(taskId, 'session.renewed')).map((event: any) => event.payload);
      expect(renewed).toEqual([expect.objectContaining({ reason: 'size', number: 2, upkeep: true, previousTokens: 130_000 })]);
      // The old session got its one upkeep step, shown as its own steps.
      expect(await h.store.eventsOfType(taskId, 'session.upkeep')).toHaveLength(1);
      expect((await h.store.eventsOfType(taskId, 'agent.activity')).some((event: any) => String(event.payload.id).startsWith('upkeep:'))).toBe(true);
      // The workflow keeps the fresh session; the meter counts it.
      const second = await readMeter(h.store, taskId, 'do');
      expect(second).toMatchObject({ number: 2, turns: 1 });
      expect(second!.session).not.toBe(first!.session);
      await expect.poll(async () => h.store.kvGet(`session:${taskId}:do`), { timeout: 10_000 }).toBe(second!.session);
      await expect.poll(() => asks(handle), { timeout: 30_000, interval: 100 }).toBe('waiting/human');
      // A small session is resumed: the next turn reads just its new message, with the context meter.
      await handle.signal('followUp', { id: 'u-more', role: 'user', ts: Date.now(), author: 'user:ann', authorLabel: 'Ann',
        text: 'no, thanks\n@heardlast\n@pause :: input -- Done?' });
      await expect.poll(async () => (await agentSaid(handle)).some((text) => text.startsWith('heard last:')), { timeout: 30_000, interval: 100 }).toBe(true);
      const last = (await agentSaid(handle)).find((text) => text.startsWith('heard last:'))!;
      expect(last).toContain('Ann: no, thanks');
      expect(last).toMatch(/Context: this task has used about \$/);
      expect(await h.store.eventsOfType(taskId, 'session.renewed')).toHaveLength(1);
      expect(await readMeter(h.store, taskId, 'do')).toMatchObject({ session: second!.session, number: 2, turns: 2 });
    } finally {
      await handle.signal('cancel');
      await handle.result();
    }
  }, 180_000);

  it('suggests long-running mode, once, to an agent whose session was compacted', async () => {
    const { handle } = await start('long-running-hint', '@context 60000 compacted\n@pause :: input -- Next?', {});
    try {
      await expect.poll(() => asks(handle), { timeout: 30_000, interval: 100 }).toBe('waiting/human');
      await handle.signal('followUp', { id: 'u-1', role: 'user', ts: Date.now(), text: 'go on\n@heardlast\n@pause :: input -- Next?' });
      await expect.poll(async () => (await agentSaid(handle)).some((text) => text.startsWith('heard last:')), { timeout: 30_000, interval: 100 }).toBe(true);
      expect((await agentSaid(handle)).find((text) => text.startsWith('heard last:'))).toMatch(/Your session was compacted .* long_running\(enabled: true/);
    } finally {
      await handle.signal('cancel');
      await handle.result();
    }
  }, 120_000);
});
