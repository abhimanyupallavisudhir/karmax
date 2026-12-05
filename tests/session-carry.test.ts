import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootHarness, type Harness } from './helpers/harness.js';
import { ConfigHomeManager } from '../src/autonomy/config-homes.js';
import { MockAdapter } from '../src/agent/mock.js';
import { makeCoordinatorActivities } from '../src/activities/coordinator.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { carryClaudeSession } from '../src/agent/remote-process.js';
import { readMeter } from '../src/activities/long-running.js';

/**
 * A session moves with its agent between logins (#1281). ceo #2's turns were
 * leased whichever Claude login the quota planner preferred, and a native
 * session is a file in the home of the login that made it, so every move
 * dropped the session: a long-running task briefed a fresh one ("New session —
 * the last one could not be resumed"), any other task replayed its whole
 * transcript. Now the scheduler keeps a turn on its session's login while that
 * login can take it, and when it cannot, the turn carries the transcript over.
 */
describe('carrying a Claude session to another login', () => {
  it('copies the transcript into the other home, never over a longer copy of it', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-carry-'));
    try {
      const a = path.join(root, 'a'), b = path.join(root, 'b');
      const id = '11111111-2222-4333-8444-555555555555';
      const at = (home: string) => path.join(home, 'projects', '-home-user-world', `${id}.jsonl`);
      fs.mkdirSync(path.dirname(at(a)), { recursive: true });
      fs.writeFileSync(at(a), '{"n":1}\n{"n":2}\n');
      expect(carryClaudeSession(a, b, 'not-there')).toBe(false);
      expect(carryClaudeSession(a, b, id)).toBe(true);
      expect(fs.readFileSync(at(b), 'utf8')).toBe('{"n":1}\n{"n":2}\n');
      expect(fs.statSync(at(b)).mode & 0o777).toBe(0o600);
      // An older copy at b (the session was there before) is replaced …
      fs.writeFileSync(at(b), '{"n":1}\n');
      carryClaudeSession(a, b, id);
      expect(fs.readFileSync(at(b), 'utf8')).toBe('{"n":1}\n{"n":2}\n');
      // … one that extends it (an earlier attempt of this turn ran at b) is kept.
      fs.writeFileSync(at(b), '{"n":1}\n{"n":2}\n{"n":3}\n');
      carryClaudeSession(a, b, id);
      expect(fs.readFileSync(at(b), 'utf8')).toBe('{"n":1}\n{"n":2}\n{"n":3}\n');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('a long-running task whose login changes between turns (real Temporal)', () => {
  let h: Harness;
  let root: string;
  let homes: ConfigHomeManager;
  const seen: { home: string; session?: string; held?: string; delivered?: number; briefing: boolean }[] = [];
  const mock = new MockAdapter();
  const transcript = (home: string, session: string) => path.join(home, 'projects', 'world', `${session}.jsonl`);

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-carry-e2e-'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(root, 'ambient-claude'));
    homes = new ConfigHomeManager(root);
    for (const name of ['first', 'second']) {
      const home = homes.ensure('claude', name);
      fs.writeFileSync(path.join(home, 'karmax-oauth.json'), JSON.stringify({ token: `${name}-setup-token` }));
    }
    h = await bootHarness('claude', {
      provider: 'claude',
      // Claude Code as far as sessions go: a transcript file in the leased login's home.
      async runTurn(input, ctx) {
        const home = input.resolvedAuth!.configHome!;
        const held = input.session && fs.existsSync(transcript(home, input.session))
          ? fs.readFileSync(transcript(home, input.session), 'utf8') : undefined;
        seen.push({ home, ...(input.session ? { session: input.session } : {}), ...(held !== undefined ? { held } : {}),
          ...(input.deliveredMessages !== undefined ? { delivered: input.deliveredMessages } : {}), briefing: input.briefing !== undefined });
        if (input.session && held === undefined) throw new Error(`No conversation found with session ID: ${input.session}`);
        const turn = await mock.runTurn(input, ctx);
        fs.mkdirSync(path.dirname(transcript(home, turn.session!)), { recursive: true });
        fs.appendFileSync(transcript(home, turn.session!), `{"turn":${seen.length}}\n`);
        return turn;
      },
    }, { configHomes: homes });
    await makeCoordinatorActivities({ client: h.client, taskQueue: TASK_QUEUE }).registerAccounts([
      { id: 'login:claude:first', provider: 'claude', kind: 'login', configHome: homes.ensure('claude', 'first'), maxConcurrent: 2 },
      { id: 'login:claude:second', provider: 'claude', kind: 'login', configHome: homes.ensure('claude', 'second'), maxConcurrent: 2 },
    ]);
  }, 60_000);
  afterAll(async () => { await h?.stop(); vi.unstubAllEnvs(); if (root) fs.rmSync(root, { recursive: true, force: true }); });

  it('stays on its login while it can, and carries its session when it must move: no fresh session, nothing replayed', async () => {
    const coordinator = makeCoordinatorActivities({ client: h.client, taskQueue: TASK_QUEUE });
    const repo = await h.makeRepo('session-carry');
    const project = await h.store.createProject('Carry', { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
    const token = (await h.tokens.mintPrincipal('user:a', ['*'], project.id)).token;
    const task = await h.api.createTask(token, { projectId: project.id, title: 'Run the firm',
      prompt: '@say Planned.\n@pause :: input -- Next?',
      params: { longRunning: true, 'agent:do': { provider: 'claude', model: 'claude-opus-5-5' } } });
    const handle = h.client.workflow.getHandle(task.id);
    const view = () => handle.query('view') as Promise<any>;
    const asking = async () => { const v = await view(); return `${v.status}/${v.waitingFor?.kind}`; };
    const say = async (id: string, text: string) => {
      const before = seen.length;
      await handle.signal('followUp', { id, role: 'user', ts: Date.now(), author: 'user:a', text });
      await expect.poll(() => seen.length, { timeout: 30_000, interval: 100 }).toBe(before + 1);
      await expect.poll(asking, { timeout: 30_000, interval: 100 }).toBe('waiting/human');
    };
    try {
      await expect.poll(asking, { timeout: 30_000, interval: 100 }).toBe('waiting/human');
      const [first] = seen;
      const session = (await readMeter(h.store, task.id, 'do'))!.session;
      const firstLogin = first!.home === homes.ensure('claude', 'first') ? 'login:claude:first' : 'login:claude:second';
      expect((await readMeter(h.store, task.id, 'do'))!.login).toBe(firstLogin);

      // Both logins free: the next turn stays where its session is.
      await say('u1', '@say Still here.\n@pause :: input -- Next?');
      // (a resumed session is handed only what it has not read: `delivered` leading messages are in it)
      expect(seen[1]).toMatchObject({ home: first!.home, session, briefing: false });
      expect(seen[1]!.delivered).toBeGreaterThan(0);

      // That login is now unusable: the turn runs on the other, with the same session carried there.
      await coordinator.setAccountAvailability({ accountId: firstLogin, status: 'needs-attention' });
      await say('u2', '@say Moved.\n@pause :: input -- Next?');
      const moved = seen[2]!;
      expect(moved.home).not.toBe(first!.home);
      expect(moved).toMatchObject({ session, held: '{"turn":1}\n{"turn":2}\n', briefing: false });
      expect(moved.delivered).toBeGreaterThan(seen[1]!.delivered!);
      expect((await h.store.eventsOfType(task.id, 'session.carried')).map((e: any) => e.payload))
        .toEqual([expect.objectContaining({ session, carried: true })]);
      // No fresh session: nothing for people to read, no briefing for the agent.
      expect(await h.store.eventsOfType(task.id, 'session.renewed')).toEqual([]);
      const meter = (await readMeter(h.store, task.id, 'do'))!;
      expect(meter).toMatchObject({ session, number: 1, turns: 3 });
      expect(meter.login).not.toBe(firstLogin);
    } finally {
      await coordinator.setAccountAvailability({ accountId: 'login:claude:first', status: 'available' }).catch(() => undefined);
      await coordinator.setAccountAvailability({ accountId: 'login:claude:second', status: 'available' }).catch(() => undefined);
      await handle.signal('cancel').catch(() => undefined);
      await handle.result().catch(() => undefined);
    }
  }, 120_000);
});
