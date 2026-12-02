import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { findFreePortFrom } from '../src/util/ports.js';
import { Gateway } from '../src/gateway/server.js';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { KarmaxApi } from '../src/platform/api.js';
import { seedProfiles } from '../src/agent/profiles.js';

/** "Fork from here" through the real gateway: each message's button, and the
 * draft it opens, which must keep the message it forks at as it is edited. */
it('forks at a message into a draft that keeps its point', async () => {
  const priorHome = process.env.KARMAX_HOME;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-at-'));
  process.env.KARMAX_HOME = dir;
  const store = await Store.create(':memory:');
  const tokens = new TokenAuthority();
  const worlds = new WorldRegistry();
  const project = await store.createProject('Forks');
  await seedProfiles(store, 'mock');
  const client = { workflow: { getHandle: () => ({ query: async () => [] }), start: async () => ({}) } } as any;
  const api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: dir });
  const T = Date.now() - 3_600_000;
  const reply = (id: string, text: string, ts: number) => ({ id, role: 'agent', text, ts, sourceActivity: { turnId: `t-${id}`, id: `said-${id}`, attempt: 1 } });
  const source = await store.createTask({ projectId: project.id, title: 'The source', workflow: 'software-dev',
    workflowVersion: '1.27.0', params: { prompt: 'Begin.' } });
  await store.saveView(source.id, { taskId: source.id, status: 'waiting', stage: 'review', actions: [], state: {}, messages: [
    { id: 'm0', role: 'user', text: 'Begin.', ts: T }, reply('a1', 'First answer.', T + 60_000),
    { id: 'u2', role: 'user', text: 'Review this.', ts: T + 120_000 }, { id: 'u3', role: 'user', text: 'And that.', ts: T + 130_000 },
    reply('a4', 'Second answer.', T + 180_000),
  ] } as any);
  await store.kvSet(`session:${source.id}:do`, 'native');
  await store.kvSet(`sessionmeta:${source.id}:do`, JSON.stringify({ provider: 'codex' }));
  // An agent's reply is drawn from its timeline item, not from its message.
  await store.appendEvent({ type: 'agent.activity', taskId: source.id, ts: T + 60_000, payload: { role: 'do', turnId: 't-a1', attempt: 1,
    id: 'said-a1', kind: 'message', phase: 'completed', title: 'First answer.' } });
  // Its files are only from later: the turn after a1 began before they were saved.
  await store.registerWorld({ id: source.id, kind: 'worktree', root: '/w', branch: 'tavya/source', base: 'main', target: 'main' } as any, project.id);
  await store.appendEvent({ type: 'turn.prompt', taskId: source.id, ts: T + 125_000, payload: { role: 'do' } });
  await store.saveWorldCheckpoint({ id: 'cp-late', worldId: source.id, generation: 1, projectId: project.id, runnerPoolId: 'local',
    environmentDigest: 'x', repos: [], createdAt: T + 200_000 } as any);
  const child = await store.createTask({ projectId: project.id, title: 'A fork', workflow: 'software-dev', workflowVersion: '1.27.0',
    params: { prompt: 'Go on.', 'agent:do': { resumeFrom: { taskId: source.id, role: 'do' } } } });
  await store.appendEvent({ type: 'session.forked', taskId: child.id, ts: T + 300_000, payload: { from: { taskId: source.id }, role: 'do', native: true } });
  await store.saveView(child.id, { taskId: child.id, status: 'waiting', stage: 'review', actions: [], state: {},
    messages: [{ id: 'm0', role: 'user', text: 'Go on.', ts: T + 300_000 }, reply('a1', 'Went on.', T + 360_000)] } as any);
  await store.kvSet(`pending-messages:${source.id}`, JSON.stringify([{ role: 'do', at: T + 400_000,
    message: { id: 'p9', role: 'user', text: 'Still waiting.', ts: T + 400_000 } }]));
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, bus: new KarmaxBus(),
    contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: path.resolve('web'),
    agentInfo: { provider: 'mock', reason: 'fork at a message test' } });
  const running = await gateway.listen(await findFreePortFrom(48975));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const open = async (num?: number) => {
      await page.goto(`${running.url}/personal/forks/tasks/${num}`);
      await page.locator('#ck-thread .msg-text').first().waitFor();
    };
    const row = (text: string) => page.locator('#ck-thread .msg', { hasText: text });
    const forkAt = async (text: string) => {
      await row(text).hover();
      const made = page.waitForResponse((response) => response.url().endsWith('/fork-agent'));
      await row(text).locator('.msg-fork').click();
      const draft = await (await made).json();
      await page.locator('#tf-body [data-field="prompt"]').waitFor();
      return draft;
    };
    const point = () => page.locator('#tf-body .fork-point-info');

    await open(source.num);
    expect(await row('First answer.').locator('.msg-fork').getAttribute('title')).toMatch(/^Fork from here/);
    await row('Review this.').hover();
    // Bookmark, Fork, Copy (wiki features/bookmarks).
    expect(await row('Review this.').locator('.msg-meta button').evaluateAll((buttons) => buttons.map((each) => each.className.split(' ')[0])))
      .toEqual(['msg-bookmark', 'msg-fork', 'msg-copy']);
    await row('Still waiting.').waitFor();
    expect(await row('Still waiting.').locator('.msg-fork').count()).toBe(0);
    if (process.env.KARMAX_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.KARMAX_SCREENSHOTS, 'fork-from-here.png') });

    // Before someone's message, read with another: sent again, the one before left out, files from later.
    const draft = await forkAt('And that.');
    expect(await page.locator('#tf-body [data-field="prompt"]').inputValue()).toBe('And that.');
    await expect.poll(() => point().innerText()).toContain('First answer.');
    expect(await point().innerText()).toMatch(/1 earlier message left out/);
    expect(await point().innerText()).toMatch(/Files are from .+, after this message/);
    // The source ran on Codex, so the fork does, and takes its session as it is.
    expect(draft.params['agent:do'].provider).toBe('codex');
    expect(await point().innerText()).not.toContain('different agent');
    if (process.env.KARMAX_SCREENSHOTS) {
      await page.waitForTimeout(600);
      await point().scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(process.env.KARMAX_SCREENSHOTS, 'fork-draft.png') });
    }

    // Editing the draft keeps the point: dropped, it would fork the whole session.
    const saved = page.waitForResponse((response) => response.request().method() === 'PATCH' && response.url().includes(draft.id));
    await page.locator('#tf-body [data-field="prompt"]').fill('And that, please.');
    expect((await saved).ok()).toBe(true);
    const stored = (await store.getTask(draft.id))!.params as any;
    expect(stored.prompt).toBe('And that, please.');
    expect(stored['agent:do'].resumeFrom).toEqual({ taskId: source.id, role: 'do', at: 'u3' });
    expect(stored._forkWorld).toMatchObject({ point: { at: 'u3', provider: 'codex' }, files: { checkpointId: 'cp-late', exact: false } });
    expect(await store.kvGet(`fork-checkpoint:${draft.id}`)).toBe('cp-late');

    // After an agent's message: its prompt is to be written.
    await open(source.num);
    const after = await forkAt('First answer.');
    expect(after.params['agent:do'].resumeFrom.at).toBe('a1');
    expect(await page.locator('#tf-body [data-field="prompt"]').inputValue()).toBe('');

    // An inherited message forks the task it was said in.
    await open(child.num);
    await page.locator('#ck-thread .fork-point').waitFor();
    const inherited = await forkAt('Second answer.');
    expect(inherited.params['agent:do'].resumeFrom).toMatchObject({ taskId: source.id, at: 'a4' });
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    await running.close();
    await store.close();
    if (priorHome === undefined) delete process.env.KARMAX_HOME;
    else process.env.KARMAX_HOME = priorHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
