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
 * A Review that another task's agent holds (ConfirmLayer.live, e.g. the CEO
 * task that created this one) can still be decided by a person (#1629): the
 * page shows who holds it and Finish beside it, and the gateway passes the
 * Finish on, naming who sent it. Only a Reviewer agent of the task's own,
 * deciding now, keeps Finish back.
 *
 * KARMAX_SCREENSHOT_DIR saves the page at desktop and phone width.
 */
it('offers Finish beside "<reviewer> reviews it" and passes it on with who finished', async () => {
  const priorHome = process.env.KARMAX_HOME;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'confirm-live-reviewer-'));
  process.env.KARMAX_HOME = dir;
  const store = await Store.create(':memory:');
  const tokens = new TokenAuthority(store);
  const authorization = await AuthorizationService.create(store);
  const worlds = new WorldRegistry();
  const project = await store.createProject('Release');
  await seedProfiles(store, 'mock');
  const signals: Array<{ name: string; args: unknown[] }> = [];
  const client = { workflow: { getHandle: () => ({ query: async () => undefined,
    signal: async (name: string, ...args: unknown[]) => { signals.push({ name, args }); } }), start: async () => ({}) } } as any;
  const api = new KarmaxApi({ store, tokens, worlds, client, authorization, taskQueue: 'test', contentDir: dir });
  const ceo = await store.createTask({ projectId: project.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'Coordinate' } });
  const task = await store.createTask({ projectId: project.id, title: 'Ship the release', workflow: 'software-dev', workflowVersion: '1.30.0',
    params: { prompt: 'Ship the release', 'agent:do': { provider: 'mock' } }, createdBy: { kind: 'task-agent', taskId: ceo.id, role: 'do' } });
  const cancel = { name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true, danger: true };
  const followUp = { name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true,
    args: [{ name: 'text', type: 'text', label: 'Message', required: true }] };
  const confirm = { name: 'confirm', kind: 'signal', label: 'Confirm PR', enabled: true };
  const held = { taskId: task.id, title: task.title, workflow: 'software-dev', stage: 'review', status: 'waiting',
    waitingFor: { kind: 'confirm', reviewerTask: ceo.id, detail: `Task #${ceo.num} reviews it` }, reviewerTask: ceo.id,
    branch: `tavya/${task.id}`, targetBranch: 'main', state: {}, updatedAt: 4100,
    messages: [{ id: 'm0', role: 'user', text: 'Ship the release', ts: 1 }, { id: 'a1', role: 'agent', text: 'Ready for review.', ts: 2 }] } as any;
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, bus: new KarmaxBus(),
    contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: path.resolve('web'),
    agentInfo: { provider: 'mock', reason: 'live reviewer test' } });
  const running = await gateway.listen(await findFreePortFrom(48975));
  // Whoever this console signs in as is named Ada Lovelace.
  store.userDisplayName = async () => 'Ada Lovelace';
  const browser = await chromium.launch({ headless: true });
  const screenshots = process.env.KARMAX_SCREENSHOT_DIR;
  const shoot = async (page: import('playwright').Page, name: string) => {
    if (!screenshots) return;
    for (const [width, height, size] of [[1280, 820, 'desktop'], [390, 844, 'phone']] as const) {
      const shot = await browser.newPage({ viewport: { width, height } });
      // This test has no workspace to scan: show the Review as a real one with nothing to add.
      await shot.route(/\/api\/tasks\/[^/]+\/resources/, (route) => route.fulfill({ json: route.request().url().includes('/inventory') ? { entries: [] } : [] }));
      await shot.goto(page.url());
      await shot.locator('#tp-foot [data-act="cancel"]').waitFor();
      await shot.waitForTimeout(300);
      await shot.screenshot({ path: path.join(screenshots, `review-live-reviewer-${name}-${size}.png`) });
      await shot.close();
    }
  };
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const foot = page.locator('#tp-foot');
    const url = `${running.url}/personal/release/tasks/${task.num}`;

    // Before: the workflow left Finish out while the other task's agent held the Review.
    await store.saveView(task.id, { ...held, actions: [followUp, cancel] });
    await page.goto(url);
    await foot.locator('[data-act="cancel"]').waitFor();
    await shoot(page, 'before');

    // Now: Finish is offered, with who holds the Review in view beside it. (The fixture is a
    // view published before the rename, still labelled Confirm PR: it reads Finish too.)
    await store.saveView(task.id, { ...held, updatedAt: 4101, actions: [confirm, followUp, cancel] });
    await page.reload();
    const button = foot.locator('[data-act="confirm"]');
    await button.waitFor();
    expect(await button.innerText()).toMatch(/^Finish/);
    expect(await button.getAttribute('title')).toBe('Approve and merge the PR');
    // In the conversation, right above the buttons (the header's chip is a dot on a phone).
    const notice = page.locator('#ck-thread .wait-notice');
    expect(await notice.innerText()).toBe(`Task #${ceo.num} reviews it`);
    expect(await notice.getAttribute('title')).toBe('Or finish it yourself.');
    expect(await page.locator('.conversation-presence .presence-label').innerText()).toBe(`Task #${ceo.num} reviews it`);
    await shoot(page, 'after');

    // The gateway takes it (it refuses only an in-task Reviewer agent's step) and says who sent it.
    await button.click();
    await expect.poll(() => signals.map((signal) => signal.name)).toEqual(['confirm']);
    // Who confirmed, for the note in its conversation ("<person> confirmed it").
    expect(signals[0]!.args).toEqual([{ by: 'Ada Lovelace' }]);
    expect(errors).toEqual([]);

    // A Reviewer agent of the task's own deciding (here a fork of the live
    // reviewer): Finish would pass its step unseen, so the gateway refuses it.
    await store.saveView(task.id, { ...held, updatedAt: 4102, waitingFor: { kind: 'confirm' }, actions: [followUp, cancel] });
    const refused = await page.request.post(`${running.url}/api/tasks/${task.id}/signal`, { data: { signal: 'confirm' } });
    expect(refused.status()).toBe(400);
    expect(await refused.text()).toMatch(/a Reviewer agent is reviewing this proposal/);
    expect(signals).toHaveLength(1);
  } finally {
    await browser.close();
    await running.close();
    await store.close();
    if (priorHome === undefined) delete process.env.KARMAX_HOME;
    else process.env.KARMAX_HOME = priorHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
