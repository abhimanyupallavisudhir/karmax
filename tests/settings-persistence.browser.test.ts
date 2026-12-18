import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium, type Browser, type Page } from 'playwright';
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
import { seedProfiles } from '../src/agent/profiles.js';
import { manifest } from '../src/contrib/manifests.js';
import { projectSettingsFor, globalSettingsFor, resolveParams } from '../src/platform/params.js';
import type { Project } from '../src/domain/types.js';

/**
 * What Task defaults save is what a reload shows and what tasks get: a field
 * saved as "same as inherited" is dropped, so nothing may shadow the shared row
 * and a field's inherited value may never depend on its own saved value.
 */
describe('Task defaults survive a reload', () => {
  let dir: string, store: Store, project: Project, browser: Browser, base: string, close: () => Promise<void>;
  let priorHome: string | undefined;

  beforeAll(async () => {
    priorHome = process.env.KARMAX_HOME;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-persistence-'));
    process.env.KARMAX_HOME = dir;
    // A repository whose own default branch is `develop`.
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
    git('init', '-q', '-b', 'develop');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    store = await Store.create(':memory:');
    await seedProfiles(store, 'mock');
    const tokens = new TokenAuthority();
    const worlds = new WorldRegistry();
    const client = { workflow: { getHandle: () => ({ query: async () => [] }), start: async () => ({}) } } as any;
    const providerConnections = { available: async () => false, list: async () => [] } as any;
    const api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: dir, providerConnections });
    project = await store.createProject('Branches', { repos: [repo] });
    const gateway = await Gateway.create({ store, tokens, worlds, client, api, bus: new KarmaxBus(), providerConnections,
      contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: path.resolve('web'),
      agentInfo: { provider: 'mock', reason: 'settings persistence test' } });
    const running = await gateway.listen(await findFreePortFrom(49010));
    base = running.url;
    close = running.close;
    browser = await chromium.launch({ headless: true });
  });
  afterAll(async () => {
    await browser?.close();
    await close?.();
    if (priorHome === undefined) delete process.env.KARMAX_HOME; else process.env.KARMAX_HOME = priorHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // `defaults`: how the page's reads of the Task defaults are answered (held
  // until released, or failed) — the card's state before it has loaded.
  const open = async (route: string, defaults?: 'hold' | 'fail'): Promise<{ page: Page; errors: string[]; release: () => void; writes: string[] }> => {
    let mode = defaults;
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 1000 } });
    const page = await context.newPage();
    const errors: string[] = [];
    const writes: string[] = [];
    let resolveHeld = () => {};
    const held = new Promise<void>((resolve) => { resolveHeld = resolve; });
    // From now on the reads answer normally (and held ones go through).
    const release = () => { mode = undefined; resolveHeld(); };
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('request', (request) => { if (/\/settings\//.test(request.url()) && request.method() !== 'GET') writes.push(`${request.method()} ${request.url()} ${request.postData()}`); });
    if (defaults) await page.route(/\/api\/defaults\//, async (request) => {
      if (mode === 'fail') return request.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'database unavailable' }) });
      if (mode === 'hold') await held;
      await request.continue().catch(() => {});
    });
    await page.goto(`${base}${route}`, { waitUntil: defaults ? 'domcontentloaded' : 'networkidle' });
    if (defaults) await page.locator('[data-save-task-defaults]').first().waitFor();
    else await page.locator('#task-defaults-project [data-field="base"], #task-defaults-global [data-field="base"]').first().waitFor();
    return { page, errors, release, writes };
  };
  const settingsFor = async () => {
    const get = async (scope: string, workflow: string) => (await store.getSettings(scope, workflow));
    return resolveParams(manifest('software-dev')!, { project: await projectSettingsFor(get, project, 'software-dev'),
      global: await globalSettingsFor(get, 'software-dev', project.organizationId) });
  };
  const save = async (page: Page, scope = 'project') => {
    const button = page.locator(`#task-defaults-${scope} [data-save-task-defaults]`);
    await button.click();
    await expect.poll(() => button.textContent()).toContain('Saved');
  };

  it('turns "Allow several branches per task" back on, by the switch and by Reset to default', async () => {
    // Production's state: an old workflow row still says off, beside the shared row.
    await store.db.prepare('INSERT INTO settings (scopeKey, workflow, json) VALUES (?, ?, ?)')
      .run(project.id, 'software-dev', JSON.stringify({ multiPr: false }));
    await store.setSettings(project.id, '__common__', { otherAttempts: 'cancel', multiPr: false });
    const route = '/personal/branches/settings#project-defaults';
    const toggle = (page: Page) => page.locator('#task-defaults-project [data-field="multiPr"]');

    let { page, errors } = await open(route);
    expect(await toggle(page).isChecked()).toBe(false);
    await toggle(page).check();
    await save(page);
    ({ page } = await open(route));
    expect(await toggle(page).isChecked()).toBe(true);
    expect((await settingsFor()).multiPr).toBe(true);

    await toggle(page).uncheck();
    await save(page);
    ({ page } = await open(route));
    expect(await toggle(page).isChecked()).toBe(false);
    expect((await settingsFor()).multiPr).toBe(false);

    await page.locator('#task-defaults-project .field-reset[data-reset="multiPr"]').click();
    await save(page);
    ({ page } = await open(route));
    expect(await toggle(page).isChecked()).toBe(true);
    expect((await settingsFor()).multiPr).toBe(true);
    expect(await store.getSettings(project.id, '__common__')).toEqual({ otherAttempts: 'cancel' });
    expect(errors).toEqual([]);
  });

  it('keeps a project base branch that differs from the repository\'s when saving again', async () => {
    const route = '/personal/branches/settings#project-defaults';
    const baseField = (page: Page) => page.locator('#task-defaults-project [data-field="base"]');
    let { page, errors } = await open(route);
    expect(await baseField(page).inputValue()).toBe('develop');
    await baseField(page).fill('main');
    await save(page);
    ({ page } = await open(route));
    expect(await baseField(page).inputValue()).toBe('main');
    // Saving the card again for something else keeps it.
    await page.locator('#task-defaults-project [data-field="landingAuthority"]').selectOption('external');
    await save(page);
    ({ page } = await open(route));
    expect(await baseField(page).inputValue()).toBe('main');
    expect((await settingsFor()).base).toBe('main');
    expect(errors).toEqual([]);
  });

  // 2026-12-07: saving the organization's Task defaults to turn on "Allow
  // several branches per task" also removed its base and target branch (master).
  const organizationRow = {
    base: 'master', target: 'master', remote: 'pr', landingAuthority: 'external', multiPr: false,
    responder: { kind: 'human', audience: ['@all'] }, confirm: { layers: [{ kind: 'human', audience: ['@all'] }] },
  };
  const projectRow = { ...organizationRow, base: 'develop', target: 'release', otherAttempts: 'cancel' };
  const forget = async (scope: string) => { await store.db.prepare('DELETE FROM settings WHERE scopeKey = ? AND workflow = ?').run(scope, '__common__'); };

  it.each([
    ['organization', '/personal/settings#settings-defaults', 'global', () => `organization:${project.organizationId}`, organizationRow],
    ['project', '/personal/branches/settings#project-defaults', 'project', () => project.id, projectRow],
  ])('%s Task defaults: saving one field leaves every other stored field as it was', async (_name, route, scope, key, row) => {
    await store.setSettings(key(), '__common__', row);
    const { page, errors, writes } = await open(route);
    const toggle = page.locator(`#task-defaults-${scope} [data-field="multiPr"]`);
    expect(await toggle.isChecked()).toBe(false);
    await toggle.check();
    await save(page, scope);
    // On is what it inherits, so its own value goes; nothing else changes.
    const { multiPr: _multiPr, ...rest } = row;
    expect(await store.getSettings(key(), '__common__')).toEqual(rest);
    expect(writes).toEqual([expect.stringMatching(/^PATCH .*\/__common__ \{"values":\{"multiPr":null\}\}$/)]);
    expect((await settingsFor()).multiPr).toBe(true);
    // Saving again with nothing changed writes nothing.
    await save(page, scope);
    expect(writes).toHaveLength(1);
    expect(await store.getSettings(key(), '__common__')).toEqual(rest);
    expect(errors).toEqual([]);
    await forget(key());
  });

  it('Task defaults cannot be saved, or show a value, until they have loaded', async () => {
    const key = `organization:${project.organizationId}`;
    await store.setSettings(key, '__common__', { ...organizationRow, multiPr: true });
    const { page, errors, release, writes } = await open('/personal/settings#settings-defaults', 'hold');
    const card = page.locator('#task-defaults-global');
    const button = card.locator('[data-save-task-defaults]');
    // Loading: no controls (the several-branches switch never shows "off"
    // for a value nobody knows yet) and Save is off.
    expect(await card.locator('[data-field="base"], [data-field="multiPr"]').count()).toBe(0);
    expect(await card.locator('.td-where').textContent()).toContain('Loading…');
    expect(await button.isDisabled()).toBe(true);
    release();
    await card.locator('[data-field="base"]').waitFor();
    await expect.poll(() => button.isDisabled()).toBe(false);
    expect(await card.locator('[data-field="base"]').inputValue()).toBe('master');
    expect(await card.locator('[data-field="multiPr"]').isChecked()).toBe(true);
    expect(writes).toEqual([]);
    expect(errors).toEqual([]);
    await forget(key);
  });

  it('Task defaults that failed to load say so, cannot be saved, and load on Retry', async () => {
    await store.setSettings(project.id, '__common__', projectRow);
    const { page, errors, writes, release } = await open('/personal/branches/settings#project-defaults', 'fail');
    const card = page.locator('#task-defaults-project');
    const where = card.locator('.td-where');
    await where.getByRole('button', { name: 'Retry' }).waitFor();
    expect(await where.textContent()).toContain('Couldn’t load');
    expect(await card.locator('[data-field="base"], [data-field="multiPr"]').count()).toBe(0);
    expect(await card.locator('[data-save-task-defaults]').isDisabled()).toBe(true);
    // Retry once the server answers again: every part that failed loads.
    release();
    const retry = card.getByRole('button', { name: 'Retry' });
    while (await retry.count()) await retry.first().click();
    await card.locator('[data-field="base"]').waitFor();
    await expect.poll(() => card.locator('[data-save-task-defaults]').isDisabled()).toBe(false);
    expect(await card.locator('[data-field="base"]').inputValue()).toBe('develop');
    expect(writes).toEqual([]);
    expect(await store.getSettings(project.id, '__common__')).toEqual(projectRow);
    expect(errors).toEqual([]);
    await forget(project.id);
  });

  it('a field set and then cleared is removed; untouched fields stay', async () => {
    const key = `organization:${project.organizationId}`;
    await store.setSettings(key, '__common__', organizationRow);
    const route = '/personal/settings#settings-defaults';
    const target = (page: Page) => page.locator('#task-defaults-global [data-field="target"]');
    let { page, errors } = await open(route);
    await target(page).fill('release');
    await save(page, 'global');
    ({ page } = await open(route));
    expect(await target(page).inputValue()).toBe('release');
    await target(page).fill('');
    await save(page, 'global');
    ({ page } = await open(route));
    expect(await target(page).inputValue()).toBe('');
    const { target: _target, ...rest } = organizationRow;
    expect(await store.getSettings(key, '__common__')).toEqual(rest);
    expect(errors).toEqual([]);
    await forget(key);
  });

  it('two tabs: different fields both land; the same field, the last save wins', async () => {
    const key = `organization:${project.organizationId}`;
    await store.setSettings(key, '__common__', organizationRow);
    const route = '/personal/settings#settings-defaults';
    const field = (page: Page, name: string) => page.locator(`#task-defaults-global [data-field="${name}"]`);
    const { page: first } = await open(route);
    const { page: second } = await open(route);
    await field(first, 'landingAuthority').selectOption('karmax');
    await field(first, 'target').fill('release');
    await field(second, 'multiPr').check();
    await field(second, 'target').fill('hotfix');
    await save(first, 'global');
    await save(second, 'global');
    const { multiPr: _multiPr, ...rest } = organizationRow;
    expect(await store.getSettings(key, '__common__')).toEqual({ ...rest, landingAuthority: 'karmax', target: 'hotfix' });
    await forget(key);
  });

  it('stores an organization base branch even when it is "main"', async () => {
    const route = '/personal/settings#settings-defaults';
    const baseField = (page: Page) => page.locator('#task-defaults-global [data-field="base"]');
    let { page, errors } = await open(route);
    // Unset, a task uses its repository's branch: nothing to show but that.
    expect(await baseField(page).inputValue()).toBe('');
    expect(await baseField(page).getAttribute('placeholder')).toBe('Repository default');
    await baseField(page).fill('main');
    await save(page, 'global');
    ({ page } = await open(route));
    expect(await baseField(page).inputValue()).toBe('main');
    expect(await store.getSettings(`organization:${project.organizationId}`, '__common__')).toMatchObject({ base: 'main' });
    expect(errors).toEqual([]);
  });
});
