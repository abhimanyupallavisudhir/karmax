import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { bootHarness, type Harness } from './helpers/harness.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { MockAdapter } from '../src/agent/mock.js';
import { longRunningToldKey, readMeter } from '../src/activities/long-running.js';
import { LONG_RUNNING_GUIDE, WRITE_NOTES_NOW } from '../src/domain/long-running.js';

/**
 * Long-running mode end to end (wiki features/long-running): real Temporal +
 * git, mock agent. The workflow is unchanged — it passes the session it holds
 * and keeps the one a turn returns — so the session is replaced inside the
 * turn activity, only at a turn boundary.
 */
describe('software-dev: long-running mode', () => {
  let h: Harness;
  let gateway: Awaited<ReturnType<Harness['startGateway']>>;
  beforeAll(async () => {
    // OpenCode served by the mock too: its native fork needs no session file.
    h = await bootHarness('mock', new MockAdapter(), { alsoServe: ['opencode'] });
    // The agent's own platform tools (long_running) reach this gateway, as in production.
    gateway = await h.startGateway();
    process.env.KARMAX_GATEWAY_URL = gateway.internalUrl;
  }, 60_000);
  afterAll(async () => {
    delete process.env.KARMAX_GATEWAY_URL;
    await gateway?.close();
    await h?.stop();
  });

  const view = (handle: { query: (name: string) => Promise<unknown> }) => handle.query('view') as Promise<any>;
  const start = async (name: string, prompt: string, params: Record<string, unknown>, agents?: Record<string, unknown>,
    inProject?: { project: { id: string }; config: any }) => {
    const repo = inProject ? '' : await h.makeRepo(name);
    const config = inProject?.config ?? { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false };
    const project = inProject?.project ?? await h.store.createProject(`LR ${path.basename(repo)}`, config);
    const task = await h.store.createTask({ projectId: project.id, title: 'Keep going', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt, ...params, ...(agents?.do ? { 'agent:do': agents.do } : {}) }, createdBy: { kind: 'user', userId: 'a' } });
    const handle = await h.client.workflow.start('softwareDev@1.30.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id,
      args: [{ taskId: task.id, projectId: project.id, title: task.title, prompt, base: 'main', target: 'main', project: config,
        ...(agents ? { agents } : {}) }],
    });
    return { taskId: task.id, handle, project, config };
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

  const heardLast = async (handle: any, n: number) => {
    await expect.poll(async () => (await agentSaid(handle)).filter((text) => text.startsWith('heard last:')).length, { timeout: 30_000, interval: 100 }).toBe(n);
    return (await agentSaid(handle)).filter((text) => text.startsWith('heard last:'))[n - 1]!;
  };
  const say = (handle: any, id: string, text: string) => handle.signal('followUp', { id, role: 'user', ts: Date.now(), author: 'user:ann', authorLabel: 'Ann', text });

  it('tells a session switched on by a person how the mode works on its next turn, once', async () => {
    const { taskId, handle } = await start('long-running-switched', '@say Noted: Ann wants tabs.\n@pause :: input -- Next?', {});
    try {
      await expect.poll(() => asks(handle), { timeout: 30_000, interval: 100 }).toBe('waiting/human');
      // Switched on in Parameters mid-session: the same session goes on.
      await h.store.patchTaskParams(taskId, { longRunning: true });
      await say(handle, 'u-1', 'go on\n@heardlast\n@pause :: input -- Next?');
      const told = await heardLast(handle, 1);
      expect(told).toContain('Ann: go on');
      expect(told).toContain('this task is now in long-running mode');
      expect(told).toContain(LONG_RUNNING_GUIDE.trim().split('\n')[0]);
      expect(told).toContain(WRITE_NOTES_NOW);
      expect(await h.store.eventsOfType(taskId, 'session.renewed')).toHaveLength(0);
      await expect.poll(() => asks(handle), { timeout: 30_000, interval: 100 }).toBe('waiting/human');
      await say(handle, 'u-2', 'more\n@heardlast\n@pause :: input -- Next?');
      expect(await heardLast(handle, 2)).not.toContain('long-running mode');
    } finally {
      await handle.signal('cancel');
      await handle.result();
    }
  }, 180_000);

  it('an agent that switched itself on read the guide in long_running\'s answer: its next turn is not told again', async () => {
    const { taskId, handle } = await start('long-running-self', '@tool long_running {"enabled": true}\n@pause :: input -- Next?', {});
    try {
      await expect.poll(() => asks(handle), { timeout: 30_000, interval: 100 }).toBe('waiting/human');
      expect((await agentSaid(handle)).join('\n')).toMatch(/long_running: .*this task is now in long-running mode/);
      expect(Number(await h.store.kvGet(longRunningToldKey(taskId)))).toBeGreaterThan(0);
      await say(handle, 'u-1', 'go on\n@heardlast\n@pause :: input -- Next?');
      expect(await heardLast(handle, 1)).not.toContain('long-running mode');
    } finally {
      await handle.signal('cancel');
      await handle.result();
    }
  }, 180_000);

  it('a long-running fork of a task without Notes hears its source\'s whole conversation, never a briefing, and is told to write Notes from it', async () => {
    const source = await start('long-running-fork-source', 'Plan the launch.\n@say Noted: Ann wants every post reviewed by Bo first.\n@pause :: input -- Next?', {});
    try {
      await expect.poll(() => asks(source.handle), { timeout: 30_000, interval: 100 }).toBe('waiting/human');
      await say(source.handle, 'u-1', 'Also: never post on Fridays.\n@say Understood.\n@pause :: input -- Next?');
      await expect.poll(async () => (await agentSaid(source.handle)).includes('Understood.'), { timeout: 30_000, interval: 100 }).toBe(true);
      // The mock harness keeps no native session file: the source's conversation
      // reaches the fork as text in a fresh session, as from another harness.
      const fork = await start('long-running-fork', 'Go on.\n@heard\n@heardlast\n@pause :: input -- Next?', { longRunning: true },
        { do: { provider: 'mock', resumeFrom: { taskId: source.taskId, role: 'do' } } }, source);
      try {
        await expect.poll(async () => (await agentSaid(fork.handle)).some((text) => text.includes('heard last:')), { timeout: 30_000, interval: 100 }).toBe(true);
        const said = (await agentSaid(fork.handle)).join('\n');
        expect(said).toMatch(/heard: .*Plan the launch\..*Noted: Ann wants every post reviewed by Bo first\..*Also: never post on Fridays\..*Understood\./);
        expect(said).not.toContain('fresh session');
        expect(said).toContain(WRITE_NOTES_NOW);
        expect(await h.store.eventsOfType(fork.taskId, 'session.renewed')).toHaveLength(0);
        expect((await h.store.eventsOfType(fork.taskId, 'session.forked')).map((event: any) => event.payload)).toEqual([expect.objectContaining({ native: false })]);
      } finally {
        await fork.handle.signal('cancel');
        await fork.handle.result();
      }
    } finally {
      await source.handle.signal('cancel');
      await source.handle.result();
    }
  }, 240_000);

  it('a long-running fork that takes its source\'s native session (same harness) keeps it whole, and hears the guide and to write Notes', async () => {
    const source = await start('long-running-native-source', 'Plan the launch.\n@say Noted: Ann wants every post reviewed by Bo first.\n@pause :: input -- Next?', {});
    try {
      await expect.poll(() => asks(source.handle), { timeout: 30_000, interval: 100 }).toBe('waiting/human');
      const sourceSession = await h.store.kvGet(`session:${source.taskId}:do`);
      expect(sourceSession).toBeTruthy();
      // As OpenCode records it: its native fork (session/fork) needs no file here.
      await h.store.kvSet(`sessionmeta:${source.taskId}:do`, JSON.stringify({ provider: 'opencode' }));
      const fork = await start('long-running-native-fork', 'Go on.\n@heardlast\n@pause :: input -- Next?', { longRunning: true },
        { do: { provider: 'opencode', resumeFrom: { taskId: source.taskId, role: 'do' } } }, source);
      try {
        const last = await heardLast(fork.handle, 1);
        expect((await h.store.eventsOfType(fork.taskId, 'session.forked')).map((event: any) => event.payload))
          .toEqual([expect.objectContaining({ native: true, session: sourceSession })]);
        // The source's session, resumed whole: no briefing, the new message only.
        expect(await h.store.eventsOfType(fork.taskId, 'session.renewed')).toHaveLength(0);
        expect(last).toContain('Go on.');
        expect(last).toContain('this task is now in long-running mode');
        expect(last).toContain(WRITE_NOTES_NOW);
        expect(last).toContain('a fork of task');
      } finally {
        await fork.handle.signal('cancel');
        await fork.handle.result();
      }
    } finally {
      await source.handle.signal('cancel');
      await source.handle.result();
    }
  }, 240_000);

  it('tells an agent whose Notes passed half their cap to prune them, resumed and in a fresh session', async () => {
    // ceo #2 writes its Notes nearly every turn, so the upkeep step (the only
    // prompt to drop what is finished) never ran: the size line is what asks.
    const notes = '- DONE: an old thread, kept in full.\n'.repeat(1100); // 40.7k characters
    const { taskId, handle } = await start('long-running-notes-size',
      `@context 130000\n@tool update_notes ${JSON.stringify({ content: notes, base_revision: "" })}\n@pause :: input -- Next?`, { longRunning: true });
    try {
      await expect.poll(() => asks(handle), { timeout: 30_000, interval: 100 }).toBe('waiting/human');
      // A large session whose last turn wrote the Notes: renewed with no upkeep step; the briefing says it.
      await say(handle, 'u-1', 'go on\n@heard\n@pause :: input -- Next?');
      await expect.poll(async () => (await agentSaid(handle)).some((text) => text.startsWith('heard:')), { timeout: 30_000, interval: 100 }).toBe(true);
      const heard = (await agentSaid(handle)).find((text) => text.startsWith('heard:'))!;
      expect(heard).toMatch(/fresh session 2 .*Your Notes are 40k of 64k characters: drop finished threads and their detail \(search_history finds them\)\.\)/);
      expect(await h.store.eventsOfType(taskId, 'session.renewed')).toHaveLength(1);
      expect(await h.store.eventsOfType(taskId, 'session.upkeep')).toHaveLength(0);
      await expect.poll(() => asks(handle), { timeout: 30_000, interval: 100 }).toBe('waiting/human');
      // Resumed: the line rides on the newest message.
      await say(handle, 'u-2', 'more\n@heardlast\n@pause :: input -- Next?');
      expect(await heardLast(handle, 1)).toContain('Your Notes are 40k of 64k characters: drop finished threads');
      expect(await h.store.eventsOfType(taskId, 'session.renewed')).toHaveLength(1);
    } finally {
      await handle.signal('cancel');
      await handle.result();
    }
  }, 180_000);

  it('a session lost with no warning (refused) starts fresh from its Notes and a briefing, with no upkeep step', async () => {
    const { taskId, handle } = await start('long-running-lost',
      '@tool update_notes {"content": "- Ann (rule): Bo reviews every post; nothing goes out on a Friday.", "base_revision": ""}\n@pause :: input -- Next?', { longRunning: true });
    try {
      await expect.poll(() => asks(handle), { timeout: 30_000, interval: 100 }).toBe('waiting/human');
      // The provider refuses the session it holds: the stage runs again on a fresh one.
      await say(handle, 'u-1', 'post it Friday?\n@overflow\n@instructed Bo reviews every post\n@heard\n@heardlast\n@pause :: input -- Next?');
      await expect.poll(async () => (await agentSaid(handle)).some((text) => text.includes('heard last:')), { timeout: 30_000, interval: 100 }).toBe(true);
      const said = (await agentSaid(handle)).find((text) => text.includes('heard last:'))!;
      expect(said).toContain('instructed: Bo reviews every post');
      // Its first message is the briefing: fresh session 2, the last one lost.
      expect(said).toMatch(/heard: user: \(tavya: this is fresh session 2 of this long-running task — your last session could not be resumed/);
      expect((await h.store.eventsOfType(taskId, 'session.renewed')).map((event: any) => event.payload))
        .toEqual([expect.objectContaining({ reason: 'lost', upkeep: false })]);
      expect(await h.store.eventsOfType(taskId, 'session.upkeep')).toHaveLength(0);
    } finally {
      await handle.signal('cancel');
      await handle.result();
    }
  }, 180_000);
});
