import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Page } from 'playwright';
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
 * Memory (formerly the wiki) and an agent's working memory (formerly its Notes)
 * as a person sees them, against the real gateway, API and store (wiki
 * features/memory): the rail, the project's Memory with a skill and a fact,
 * the entry editor's kinds, an old /wiki#entry link, and a long-running task's
 * Working memory card — in light, dark and on a phone. With
 * KARMAX_SCREENSHOT_DIR set it saves each view there.
 */
it('shows Memory, its skills and facts, and an agent\'s working memory, in light, dark and on a phone', async () => {
  const priorHome = process.env.KARMAX_HOME;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-screens-'));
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
    messages: [{ id: 'm0', role: 'user', text: 'Run the firm', ts: 1_796_000_000_000 }, { id: 'a1', role: 'agent', text: 'Planned the week; the release checklist is in Memory.', ts: 1_796_000_100_000 }] } as any);
  const caps = ['project:read', 'skill:write', 'task:read', 'task:conversation:read'] as any;
  const agent = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId: project.id,
    ceiling: caps, grantorCaps: caps })).token;
  await api.saveTaskNotes(agent, task.id, { content: '## Plan\n- Ship the metrics page by Friday (Ann, 14 Dec)\n\n## Open threads\n- #12 metrics: waits on CI', baseRevision: '' });
  // A skill and a fact, the second written with the new word for its kind.
  for (const [entry, content, kind] of [
    ['ops/release-checklist', '---\nname: Release checklist\ndescription: Read before shipping a release.\n---\n1. Run the tests.\n2. Deploy to staging, then promote.', 'skill'],
    ['ops/staging-host', '---\nname: Staging host\ndescription: Where staging runs and how to reach it.\n---\nStaging runs at staging.example.com; its logs are in the ops dashboard.', 'fact'],
  ] as const) {
    await api.saveWikiPageResolved(agent, 'project', project.id, { path: entry, content, kind: kind === 'fact' ? 'memory' : 'skill', create: true });
  }
  const bus = new KarmaxBus();
  store.onEventRecorded((event) => bus.emit(event));
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, bus,
    contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: path.resolve('web'),
    agentInfo: { provider: 'mock', reason: 'memory screens' } });
  const running = await gateway.listen(await findFreePortFrom(49285));
  const browser = await chromium.launch({ headless: true });
  const screenshots = process.env.KARMAX_SCREENSHOT_DIR;
  const shot = async (page: Page, name: string) => { if (screenshots) await page.screenshot({ path: path.join(screenshots, `${name}.png`) }); };
  try {
    for (const [mode, options] of [
      ['light', { viewport: { width: 1280, height: 800 }, colorScheme: 'light' }],
      ['dark', { viewport: { width: 1280, height: 800 }, colorScheme: 'dark' }],
      ['mobile', { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: 'light' }],
    ] as const) {
      const context = await browser.newContext(options);
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));

      // An old link to an entry opens it in Memory, its address rewritten.
      await page.goto(`${running.url}/personal/firm/wiki#ops%2Fstaging-host`);
      await page.locator('#wiki-pane', { hasText: 'staging.example.com' }).waitFor();
      expect(new URL(page.url()).pathname).toBe('/personal/firm/memory');
      expect(decodeURIComponent(new URL(page.url()).hash)).toBe('#ops/staging-host');
      const body = await page.locator('body').innerText();
      expect(body).toContain('Memory');
      expect(body).not.toMatch(/\bwiki\b/i);
      await shot(page, `memory-fact-${mode}`);

      await page.goto(`${running.url}/personal/firm/memory`);
      await page.locator('#wiki-nav', { hasText: 'Release checklist' }).waitFor();
      expect(await page.locator('body').innerText()).not.toMatch(/\bwiki\b/i);
      await shot(page, `memory-${mode}`);

      if (mode !== 'mobile') {
        // The editor names the two kinds Skill and Fact.
        await page.goto(`${running.url}/personal/firm/memory#ops%2Fstaging-host`);
        await page.locator('#wiki-pane', { hasText: 'staging.example.com' }).waitFor();
        await page.locator('#wiki-pane button', { hasText: 'Edit' }).first().click();
        const kind = page.locator('#wiki-kind');
        await kind.waitFor();
        expect(await kind.locator('option').allInnerTexts()).toEqual(['Skill', 'Fact']);
        expect(await kind.inputValue()).toBe('memory');
        await shot(page, `memory-editor-${mode}`);
      }

      // The task's Working memory card.
      await page.goto(`${running.url}/personal/firm/tasks/${task.num}`);
      // On a phone the rail is folded away: Details in the toolbar's ⋯ opens it.
      if (mode === 'mobile') {
        await page.locator('#task-tools-more').click();
        await page.getByRole('menuitem', { name: 'Details' }).click();
      }
      const card = page.locator('#agent-notes');
      await card.locator('.notes-body', { hasText: '#12 metrics: waits on CI' }).waitFor();
      expect(await card.innerText()).toContain('Working memory');
      expect(await card.innerText()).not.toMatch(/\bNotes\b|\bwiki\b/i);
      await card.scrollIntoViewIfNeeded();
      await shot(page, `working-memory-${mode}`);
      expect(errors).toEqual([]);
      await context.close();
    }
  } finally {
    await browser.close();
    await running.close();
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
    if (priorHome === undefined) delete process.env.KARMAX_HOME; else process.env.KARMAX_HOME = priorHome;
  }
}, 180_000);
