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
  // Its Review route as creating it records it, shared by every attempt (a
  // new attempt's form sends it back unchanged).
  const manifest = (api as any).resolveStart('software-dev', '1.27.0').manifest;
  await store.setAttemptConfirmer(source.id, 'confirm', await (api as any).resolveTaskField(manifest, project, {}, 'confirm'), { inFlight: true });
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
    const menu = page.locator('.fork-menu');
    const forkAt = async (text: string, choice = 'New task') => {
      await row(text).hover();
      const made = page.waitForResponse((response) => response.url().endsWith('/fork-agent'));
      await row(text).locator('.msg-fork').click();
      await menu.getByRole('menuitem', { name: choice }).click();
      const draft = await (await made).json();
      await page.locator('#tf-body [data-field="prompt"]').waitFor();
      return draft;
    };
    const point = () => page.locator('#tf-body .fork-point-info');

    await open(source.num);
    expect(await row('First answer.').locator('.msg-fork').getAttribute('title')).toBe('Fork from here');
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

    // An inherited message forks the task it was said in, as a new task: a
    // new attempt is of the task the page shows, which did not say it.
    await open(child.num);
    await page.locator('#ck-thread .fork-point').waitFor();
    await row('Second answer.').hover();
    await row('Second answer.').locator('.msg-fork').click();
    const elsewhere = menu.getByRole('menuitem', { name: 'New attempt' });
    expect(await elsewhere.getAttribute('aria-disabled')).toBe('true');
    expect(await elsewhere.getAttribute('title')).toBe(`Said in #${source.num}: add an attempt there`);
    await elsewhere.click({ force: true }); // aria-disabled: still says why when picked
    await page.locator('.toast', { hasText: `Said in #${source.num}` }).first().waitFor();
    expect(await menu.count()).toBe(0);
    const inherited = await forkAt('Second answer.');
    expect(inherited.params['agent:do'].resumeFrom).toMatchObject({ taskId: source.id, at: 'a4' });

    // The task keeps Notes: a forked attempt reads them as they are now (one
    // page all its attempts share), and its draft says so.
    const wrote = await page.evaluate(async (id) => {
      const response = await fetch(`/api/tasks/${id}/agent-notes`, { method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '- plan', baseRevision: '' }) });
      return `${response.status} ${await response.text()}`;
    }, source.id);
    expect(wrote).toMatch(/^200 /);
    // Its new name answers the same: /working-memory is /agent-notes, read and written.
    const reread = await page.evaluate(async (id) => {
      const read = async (route: string) => ((await (await fetch(`/api/tasks/${id}/${route}?agent=do`)).json()) as { content: string }).content;
      const renamed = await fetch(`/api/tasks/${id}/working-memory`, { method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ edits: [{ old: '- plan', new: '- plan\n- next' }] }) });
      return { status: renamed.status, before: await read('agent-notes'), now: await read('working-memory') };
    }, source.id);
    expect(reread).toEqual({ status: 200, before: '- plan\n- next', now: '- plan\n- next' });
    await page.evaluate(async (id) => {
      const current = await (await fetch(`/api/tasks/${id}/agent-notes?agent=do`)).json() as { revision: string };
      await fetch(`/api/tasks/${id}/agent-notes`, { method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '- plan', baseRevision: current.revision }) });
    }, source.id);

    // As a new attempt, by keyboard: the button opens the menu on its first
    // item, arrows move, Esc gives focus back, Enter picks.
    await open(source.num);
    const button = row('First answer.').locator('.msg-fork');
    // The thread may still redraw as it settles, replacing a button focused a
    // moment before (CI #5481): press Enter on the button as it is now, again if
    // that one was replaced before its menu opened.
    let pressed = 0;
    await expect.poll(async () => {
      if (await menu.count()) return true;
      if (pressed++ % 4 === 0) await button.press('Enter');
      return false;
    }, { timeout: 15_000 }).toBe(true);
    await expect.poll(() => menu.getByRole('menuitem').allInnerTexts()).toEqual(['New task', 'New attempt']);
    expect(await button.getAttribute('aria-expanded')).toBe('true');
    await expect.poll(() => menu.locator(':focus').innerText()).toBe('New task');
    await page.keyboard.press('ArrowDown');
    await expect.poll(() => menu.locator(':focus').innerText()).toBe('New attempt');
    await page.keyboard.press('Escape');
    expect(await menu.count()).toBe(0);
    expect(await button.getAttribute('aria-expanded')).toBe('false');
    expect(await button.evaluate((element) => element === element.ownerDocument.activeElement)).toBe(true);
    if (process.env.KARMAX_SCREENSHOTS) {
      await row('First answer.').hover();
      await button.click();
      await menu.waitFor();
      await page.screenshot({ path: path.join(process.env.KARMAX_SCREENSHOTS, 'fork-menu.png') });
      await page.keyboard.press('Escape');
    }
    await button.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowDown');
    const made = page.waitForResponse((response) => response.url().endsWith('/fork-agent'));
    await page.keyboard.press('Enter');
    const response = await made;
    expect(JSON.parse(response.request().postData() || '{}')).toMatchObject({ at: 'a1', attempt: true, draft: true });
    const attempt = await response.json();
    expect(attempt).toMatchObject({ intentId: source.intentId, attemptNumber: 2 });
    // Its page is its form, among the task's attempts, saying where it starts.
    await page.locator('#tf-body [data-field="prompt"]').waitFor();
    await expect.poll(() => page.url()).toContain('attempt=2');
    expect(await page.locator('#tf-body [data-field="prompt"]').inputValue()).toBe('');
    await expect.poll(() => point().innerText()).toContain('First answer.');
    await expect.poll(() => point().innerText()).toContain('Working memory is the task’s current one');
    await expect.poll(() => page.locator('#tf-page [data-attempt-select]').count()).toBe(2);
    // It cannot wait for the attempt it forks: they are tries at the same task.
    expect(await page.locator('#tf-body .af-resume-dependency').isHidden()).toBe(true);
    // Its autosave keeps the point, as a forked task's does.
    const attemptSaved = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes(attempt.id));
    await page.locator('#tf-body [data-field="prompt"]').fill('Now the other way.');
    const attemptResponse = await attemptSaved;
    expect(attemptResponse.ok(), await attemptResponse.text()).toBe(true);
    const storedAttempt = (await store.getTask(attempt.id))!.params as any;
    expect(storedAttempt.prompt).toBe('Now the other way.');
    expect(storedAttempt['agent:do'].resumeFrom).toEqual({ taskId: source.id, role: 'do', at: 'a1' });
    expect(storedAttempt._forkWorld).toMatchObject({ point: { at: 'a1' } });
    if (process.env.KARMAX_SCREENSHOTS) {
      await page.waitForTimeout(600);
      await point().scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(process.env.KARMAX_SCREENSHOTS, 'fork-attempt-draft.png') });
    }

    // On a phone: a tap shows a message's tools, a tap on Fork its menu.
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
    const mobile = await phone.newPage();
    mobile.on('pageerror', (error) => errors.push(error.message));
    await mobile.goto(`${running.url}/personal/forks/tasks/${source.num}`);
    const mobileRow = (text: string) => mobile.locator('#ck-thread .msg', { hasText: text });
    await mobileRow('Review this.').locator('.msg-text').tap();
    await mobileRow('Review this.').locator('.msg-fork').tap();
    const mobileMenu = mobile.locator('.fork-menu');
    await mobileMenu.waitFor();
    if (process.env.KARMAX_SCREENSHOTS) {
      await mobile.waitForTimeout(600); // the tap's highlight fades
      await mobile.screenshot({ path: path.join(process.env.KARMAX_SCREENSHOTS, 'fork-menu-phone.png') });
    }
    const tapped = mobile.waitForResponse((r) => r.url().endsWith('/fork-agent'));
    await mobileMenu.getByRole('menuitem', { name: 'New attempt' }).tap();
    expect(await (await tapped).json()).toMatchObject({ attemptNumber: 3, params: { prompt: 'Review this.' } });
    await expect.poll(() => mobile.locator('#tf-body [data-field="prompt"]').inputValue()).toBe('Review this.');
    if (process.env.KARMAX_SCREENSHOTS) {
      await mobile.waitForTimeout(600);
      await mobile.locator('#tf-body .fork-point-info').scrollIntoViewIfNeeded();
      await mobile.screenshot({ path: path.join(process.env.KARMAX_SCREENSHOTS, 'fork-attempt-draft-phone.png') });
    }
    await phone.close();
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
