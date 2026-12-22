import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { findFreePortFrom } from '../src/util/ports.js';
import { Gateway } from '../src/gateway/server.js';
import { Store } from '../src/store/db.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService } from '../src/platform/authorization.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { KarmaxApi } from '../src/platform/api.js';
import { seedProfiles } from '../src/agent/profiles.js';

/**
 * Attachments on a Status item end to end (wiki features/task-status §
 * Attachments): a CEO's agent attaches a chart and a report from its world to
 * an answer through the real API; the real console shows the chart's saved
 * copy as a thumbnail under the answer and opens both in the viewer — still as
 * they were when attached after the world changed them.
 * KARMAX_SCREENSHOT_DIR=<dir> writes the screens Review shows.
 */
it('an answer\'s attachments show and open from their saved copies in the real console', async () => {
  const priorHome = process.env.KARMAX_HOME;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'status-attachments-browser-'));
  process.env.KARMAX_HOME = dir;
  const store = await Store.create(':memory:');
  const objects = new LocalObjectStore(path.join(dir, 'objects'));
  const tokens = new TokenAuthority(store);
  const authorization = await AuthorizationService.create(store);
  const worlds = new WorldRegistry();
  const project = await store.createProject('Firm');
  await seedProfiles(store, 'mock');
  const client = { workflow: { getHandle: () => ({ query: async () => undefined, signal: async () => undefined }), start: async () => ({}) } } as any;
  const api = new KarmaxApi({ store, tokens, worlds, objects, client, authorization, taskQueue: 'test', contentDir: dir });
  const task = await store.createTask({ projectId: project.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.30.0',
    params: { prompt: 'Run the firm', 'agent:do': { provider: 'mock' } } });
  const world = await worlds.create('memory', { taskId: task.id, base: 'main' });
  const browser = await chromium.launch({ headless: true });
  let running: Awaited<ReturnType<Gateway['listen']>> | undefined;
  try {
    // The chart the agent made: drawn in a browser, as an agent would.
    const painter = await browser.newPage({ viewport: { width: 560, height: 320 } });
    await painter.setContent(`<body style="margin:0;background:#fff;font:15px system-ui"><div style="padding:20px 26px">
      <div style="font-weight:600;margin-bottom:14px;color:#222">Tasks landed per week</div>
      <div style="display:flex;align-items:flex-end;gap:22px;height:210px;border-bottom:1px solid #ccc">${[5, 7, 9, 12]
        .map((n, i) => `<div style="flex:1;text-align:center;color:#555"><div style="height:${n * 15}px;background:${i === 3 ? '#4f6bed' : '#b9c4f7'};border-radius:4px 4px 0 0"></div><div style="margin-top:6px">wk ${46 + i}</div></div>`).join('')}</div></div></body>`);
    const chart = await painter.screenshot();
    await painter.close();
    await world.writeFileBuffer!('out/landed.png', chart);
    await world.writeFile('out/report.md', '# Weekly report\n\n| Week | Landed |\n|---|---|\n| 48 | 9 |\n| 49 | 12 |\n');
    await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: 'software-dev', branch: `tavya/${task.id}`, targetBranch: 'main', state: {},
      stage: 'do', status: 'waiting', waitingFor: { kind: 'timer', until: Date.now() + 3_600_000 }, updatedAt: 10, world: world.handle,
      messages: [{ id: 'm0', role: 'user', text: 'How many tasks landed this week?', ts: 1 }, { id: 'a1', role: 'agent', text: 'Twelve, up from nine.', ts: Date.now() + 60_000 }],
      actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }] } as any);
    const agent = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId: project.id,
      ceiling: ['task:read', 'task:conversation:message'] as any, grantorCaps: ['task:read', 'task:conversation:message'] as any })).token;
    const { item } = await api.addTodo(agent, task.id, { id: 'q-landed', section: 'answers', title: 'How many tasks landed this week?',
      body: '**12**, up from 9: CI holds fell from 7 to 2 after #1240.', attachments: [
        { kind: 'open', label: 'Landed per week', target: 'out/landed.png' },
        { kind: 'open', label: 'Weekly report', target: 'out/report.md' },
        { kind: 'open', label: 'Metrics', target: 'https://example.com/metrics' },
      ] });
    await api.addTodo(agent, task.id, { id: 'plan', section: 'info', title: 'Next week: cut CI holds further', body: 'Two tasks on flaky tests.' });
    // The world moves on after attaching: the card keeps what was attached.
    await world.writeFile('out/report.md', '# Rewritten later');

    const bus = new KarmaxBus();
    store.onEventRecorded((event) => bus.emit(event));
    const gateway = await Gateway.create({ store, tokens, worlds, objects, client, api, authorization, bus,
      contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: path.resolve('web'),
      agentInfo: { provider: 'mock', reason: 'attachments test' } });
    running = await gateway.listen(await findFreePortFrom(48_995));
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${running.url}/personal/firm/tasks/${task.num}`);
    const card = page.locator('#task-status');
    const clip = card.locator('.todo-item[data-todo-id="q-landed"] .status-att-clip');
    await clip.waitFor();
    expect(await clip.innerText()).toBe('3');
    const screenshots = process.env.KARMAX_SCREENSHOT_DIR;
    if (screenshots) await page.locator('#tp-rail').screenshot({ path: path.join(screenshots, 'status-attachments-card.png') });

    // The answer in the Status tab: the chart's saved copy as its thumbnail, under the body.
    await card.locator('[data-todo-open="q-landed"]').click();
    const row = page.locator('#status-tab .todo-ov-item[data-todo-id="q-landed"]');
    const thumb = row.locator('.status-att-thumb img');
    await thumb.waitFor();
    await expect.poll(() => thumb.evaluate((img) => { const image = img as unknown as { complete: boolean; naturalWidth: number }; return image.complete && image.naturalWidth; })).toBe(560);
    expect(await thumb.getAttribute('src')).toMatch(/^\/api\/artifact-content\//);
    if (screenshots) await page.screenshot({ path: path.join(screenshots, 'status-attachments-tab.png') });

    // The report chip opens what was attached, not what the world says now.
    await row.locator('.status-att-chip', { hasText: 'Weekly report' }).click();
    await page.locator('.artifact-reader table').waitFor();
    expect(await page.locator('.artifact-reader-content').innerText()).toContain('Weekly report');
    expect(await page.locator('.artifact-reader-content').innerText()).not.toContain('Rewritten');
    expect(await page.locator('.artifact-reader-count').innerText()).toMatch(/2\D+2/);
    if (screenshots) await page.screenshot({ path: path.join(screenshots, 'status-attachments-viewer.png') });
    await page.keyboard.press('Escape');

    // The agent replaces them: the copy nothing shows any more is deleted; a reload shows the new list.
    await api.updateTodo(agent, task.id, 'q-landed', { attachments: [{ kind: 'open', label: 'Landed per week', target: 'out/landed.png' }] });
    expect((await store.listPromotedArtifacts(task.id)).map((artifact) => artifact.id)).toEqual([item.attachments![0]!.artifact]);
    await page.reload();
    await page.locator('#status-tab .todo-ov-item[data-todo-id="q-landed"]').waitFor();
    const after = page.locator('#status-tab .todo-ov-item[data-todo-id="q-landed"]');
    if (await after.locator('.todo-ov-title').getAttribute('aria-expanded') !== 'true') await after.locator('.todo-ov-title').click();
    await expect.poll(() => after.locator('.status-att > *').count()).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    await running?.close();
    await world.destroy();
    await store.close();
    if (priorHome === undefined) delete process.env.KARMAX_HOME;
    else process.env.KARMAX_HOME = priorHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);
