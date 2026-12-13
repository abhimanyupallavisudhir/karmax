import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { findFreePortFrom } from '../src/util/ports.js';
import { Gateway } from '../src/gateway/server.js';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService } from '../src/platform/authorization.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { KarmaxApi } from '../src/platform/api.js';
import { seedProfiles } from '../src/agent/profiles.js';

/**
 * A long-running task's page against the real gateway, API and store (wiki
 * features/long-running): its Notes card shows the agent's Notes and follows
 * the agent's writes live; a person edits them there; a write that crossed
 * theirs is not lost; the mode switches off and on; and the conversation
 * stays one thread with a quiet marker where a fresh session began.
 */
it('shows, edits and follows a long-running task\'s Notes, its mode, and a fresh session as one of the agent\'s steps', async () => {
  const priorHome = process.env.KARMAX_HOME;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'long-running-ui-'));
  process.env.KARMAX_HOME = dir;
  const store = await Store.create(':memory:');
  const tokens = new TokenAuthority(store);
  const authorization = await AuthorizationService.create(store);
  const worlds = new WorldRegistry();
  const project = await store.createProject('Firm');
  await seedProfiles(store, 'mock');
  const client = { workflow: { getHandle: () => ({ query: async () => undefined, signal: async () => undefined,
    executeUpdate: async () => ({ applied: [] }) }), start: async () => ({}) } } as any;
  const api = new KarmaxApi({ store, tokens, worlds, client, authorization, taskQueue: 'test', contentDir: dir });
  const task = await store.createTask({ projectId: project.id, title: 'Run the firm', workflow: 'software-dev', workflowVersion: '1.30.0',
    params: { prompt: 'Run the firm', longRunning: true, 'agent:do': { provider: 'mock' } } });
  await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: 'software-dev', branch: `tavya/${task.id}`, targetBranch: 'main', state: {},
    stage: 'do', status: 'active', updatedAt: 10, actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }],
    messages: [{ id: 'm0', role: 'user', text: 'Run the firm', ts: 1_796_000_000_000 }, { id: 'a1', role: 'agent', text: 'Planned the week.', ts: 1_796_000_100_000 },
      { id: 'u2', role: 'user', text: 'Start the metrics task', ts: 1_796_000_200_000 }, { id: 'a3', role: 'agent', text: 'Started #12.', ts: 1_796_000_300_000 }] } as any);
  // The second turn began a fresh session: a step of that turn's work.
  await store.appendEvent({ taskId: task.id, type: 'agent.activity', ts: 1_796_000_250_000, payload: { id: 'session-renewed', kind: 'status', phase: 'completed',
    title: 'New session — the last one had grown large', detail: 'Fresh session 2: it starts from the agent\'s Notes…', role: 'do', turnId: 't2', attempt: 1 } });
  const caps = ['project:read', 'skill:write', 'task:read', 'task:conversation:read'] as any;
  const agent = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId: project.id,
    ceiling: caps, grantorCaps: caps })).token;
  await api.saveTaskNotes(agent, task.id, { content: '## Open threads\n- #12 metrics: waits on CI', baseRevision: '' });
  const bus = new KarmaxBus();
  store.onEventRecorded((event) => bus.emit(event));
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, bus,
    contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: path.resolve('web'),
    agentInfo: { provider: 'mock', reason: 'long-running test' } });
  const running = await gateway.listen(await findFreePortFrom(49185));
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${running.url}/personal/firm/tasks/${task.num}`);
    const card = page.locator('#agent-notes');
    await card.locator('.notes-body', { hasText: '#12 metrics: waits on CI' }).waitFor();
    expect(await card.locator('#long-running-toggle').isChecked()).toBe(true);
    expect(await card.locator('a[title="Open in the wiki"]').getAttribute('href')).toContain(`#tasks%2F${task.num}%2Fnotes`);
    // One thread: a fresh session is the agent's own affair, one of its folded
    // steps, never a line in what people read.
    await page.locator('.msg.agent', { hasText: 'Started #12.' }).waitFor();
    expect(await page.locator('.session-marker, [role="separator"]').count()).toBe(0);
    expect(await page.locator('.agent-activity', { hasText: 'New session — the last one had grown large' }).count()).toBe(1);
    const screenshots = process.env.KARMAX_SCREENSHOT_DIR;
    if (screenshots) await page.screenshot({ path: path.join(screenshots, 'long-running-task.png') });

    // The agent writes: the card follows without a reload.
    await api.saveTaskNotes(agent, task.id, { edits: [{ old: 'waits on CI', new: 'CI green, in Review' }] });
    await card.locator('.notes-body', { hasText: 'CI green, in Review' }).waitFor();

    // A person edits; the agent writes meanwhile: their Save is refused, kept, and a second Save is deliberate.
    await card.locator('#agent-notes-edit').click();
    await card.locator('#agent-notes-text').fill('## Open threads\n- #12 metrics: Ann wants it by Friday');
    await api.saveTaskNotes(agent, task.id, { edits: [{ old: 'in Review', new: 'approved' }] });
    await card.locator('#agent-notes-save').click();
    await page.locator('.toast', { hasText: 'changed while you edited' }).waitFor();
    expect((await api.taskNotes(agent, task.id)).content).toContain('approved');
    expect(await card.locator('#agent-notes-text').inputValue()).toContain('Ann wants it by Friday');
    await card.locator('#agent-notes-save').click();
    await expect.poll(async () => (await api.taskNotes(agent, task.id)).content).toBe('## Open threads\n- #12 metrics: Ann wants it by Friday');
    await card.locator('.notes-body', { hasText: 'Ann wants it by Friday' }).waitFor();
    if (screenshots) await page.locator('#tp-rail').screenshot({ path: path.join(screenshots, 'long-running-notes.png') });

    // The mode switches off from the card, which goes (the Notes stay in the
    // wiki); the rail's Long-running link switches it back on. A click, not
    // uncheck(): the switch's own effect removes it, so there is no box left
    // for uncheck() to confirm (CI #3719 timed out waiting for one).
    await card.locator('#long-running-toggle').click();
    await expect.poll(async () => (await store.getTask(task.id))?.params.longRunning).toBe(false);
    await card.waitFor({ state: 'detached' });
    await page.locator('#long-running-on').click();
    await expect.poll(async () => (await store.getTask(task.id))?.params.longRunning).toBe(true);
    await card.locator('#long-running-toggle:checked').waitFor();

    // An agent called in with @ keeps its own page: the card gains a switch,
    // shows whose page, follows that page live, and saves to it.
    expect(await card.locator('.notes-pages').count()).toBe(0);
    const agent1 = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'agent', participant: 'agent-1', principal: `task-agent:${task.id}`,
      projectId: project.id, ceiling: caps, grantorCaps: caps })).token;
    await api.saveTaskNotes(agent1, task.id, { content: '- Ann (rule): never touch prod', baseRevision: '' });
    const pages = card.locator('.notes-pages');
    await pages.locator('button', { hasText: 'Agent 1' }).waitFor();
    // Beside Agent 1 the main agent's page is "Agent 0", as the conversation names it.
    expect(await pages.locator('button[aria-pressed="true"]').innerText()).toBe('Agent 0');
    await card.locator('.notes-body', { hasText: 'Ann wants it by Friday' }).waitFor();
    await pages.locator('button', { hasText: 'Agent 1' }).click();
    await card.locator('.notes-body', { hasText: 'never touch prod' }).waitFor();
    expect(await card.locator('a[title="Open in the wiki"]').getAttribute('href')).toContain(`#tasks%2F${task.num}%2Fnotes-agent-1`);
    await api.saveTaskNotes(agent1, task.id, { edits: [{ old: 'prod', new: 'prod or staging' }] });
    await card.locator('.notes-body', { hasText: 'never touch prod or staging' }).waitFor();
    // The main agent writes its own meanwhile: the card stays on Agent 1's.
    await api.saveTaskNotes(agent, task.id, { edits: [{ old: 'by Friday', new: 'by Thursday' }] });
    await page.waitForTimeout(500);
    expect(await card.locator('.notes-body').innerText()).toContain('never touch prod or staging');
    await card.locator('#agent-notes-edit').click();
    await card.locator('#agent-notes-text').fill('- Ann (rule): never touch prod or staging\n- measured: $3');
    await card.locator('#agent-notes-save').click();
    await expect.poll(async () => (await api.taskNotes(agent1, task.id)).content).toBe('- Ann (rule): never touch prod or staging\n- measured: $3');
    expect((await api.taskNotes(agent, task.id)).content).toContain('by Thursday');
    if (screenshots) await page.locator('#tp-rail').screenshot({ path: path.join(screenshots, 'long-running-notes-agents.png') });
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
