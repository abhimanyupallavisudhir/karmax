import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findFreePortFrom } from '../src/util/ports.js';
import { Gateway } from '../src/gateway/server.js';
import { Store } from '../src/store/db.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { KarmaxApi } from '../src/platform/api.js';
import { seedProfiles } from '../src/agent/profiles.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { ObjectSnapshotEngine, ProjectResourceService } from '../src/world/resources.js';
import type { Project, ResourceAttachment } from '../src/domain/types.js';

/**
 * The task form's Data rows (wiki features/resource-storage § A task chooses
 * its data): one per data resource, All · None · Some…; Some opens its
 * top-level folders with their sizes and a box for deeper paths. Only what
 * differs from the resource's own default is stored. Screens land in
 * design/task-data/ when SHOTS=1.
 */
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'task-data') : '';
const shoot = async (page: Page, name: string) => {
  if (!shots) return;
  fs.mkdirSync(shots, { recursive: true });
  await page.locator('#tf-data').screenshot({ path: path.join(shots, `${name}.png`) });
};

describe('the task form\'s Data rows', () => {
  let dir: string, store: Store, project: Project, browser: Browser, base: string, close: () => Promise<void>;
  let corpus: ResourceAttachment, notes: ResourceAttachment, archive: ResourceAttachment;
  let priorHome: string | undefined;

  beforeAll(async () => {
    priorHome = process.env.KARMAX_HOME;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-data-form-'));
    process.env.KARMAX_HOME = dir;
    store = await Store.create(':memory:');
    await seedProfiles(store, 'mock');
    const tokens = new TokenAuthority();
    const worlds = new WorldRegistry();
    const client = { workflow: { getHandle: () => ({ query: async () => [] }), start: async () => ({}) } } as any;
    const api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: dir });
    const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
    const resources = new ProjectResourceService(store, worlds,
      new ObjectSnapshotEngine(new LocalObjectStore(path.join(dir, 'objects')), broker), broker);
    project = await store.createProject('Corpus');
    const resource = async (name: string, bytes: number, options: { onDemand?: boolean; parts?: Record<string, number> } = {}) => {
      const attachment = await store.createResourceAttachment({ organizationId: project.organizationId!, projectId: project.id, name,
        driver: 'volume@1', target: { kind: 'path', path: `data/${name}` }, access: 'write', isolation: 'fork', source: {},
        credentialHandles: [], publish: 'review', onDemand: options.onDemand ?? false });
      const sealedRef = JSON.stringify(options.parts ? { parts: Object.fromEntries(Object.entries(options.parts)
        .map(([part, size], index) => [part, { snapshot: `s${index}`, bytes: size, files: 100 }])) } : {});
      await store.saveAndPromoteResourceRevision({ attachmentId: attachment.id, engine: 'restic', sealedRef, rootDigest: name, bytes, files: 1000 }, undefined);
      return attachment;
    };
    corpus = await resource('raw_data', 204e9, { parts: { '.': 2e6, mt: 31e9, ocr: 120e9, plans: 40e6, texts: 53e9 } });
    notes = await resource('notes', 20e6);
    archive = await resource('archive', 3.2e9, { onDemand: true });
    // A secret is not data a task takes in part: no row.
    const gateway = await Gateway.create({ store, tokens, worlds, client, api, bus: new KarmaxBus(), resources,
      contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: path.resolve('web'),
      agentInfo: { provider: 'mock', reason: 'task data form test' } });
    const running = await gateway.listen(await findFreePortFrom(49120));
    base = running.url;
    close = running.close;
    browser = await chromium.launch({ headless: true });
  });
  afterAll(async () => {
    await browser?.close();
    await close?.();
    await store?.close();
    if (priorHome === undefined) delete process.env.KARMAX_HOME; else process.env.KARMAX_HOME = priorHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const open = async (options: { colorScheme?: 'light' | 'dark'; phone?: boolean } = {}) => {
    const context = await browser.newContext({ serviceWorkers: 'block', colorScheme: options.colorScheme ?? 'light',
      viewport: options.phone ? { width: 390, height: 844 } : { width: 1280, height: 1000 },
      ...(options.phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${base}/personal/corpus`);
    await page.locator('#expand-task').click();
    await page.locator('#tf-data .tf-data-row').first().waitFor();
    return { page, errors, context };
  };
  const rows = (page: Page) => page.locator('#tf-data .tf-data-row');
  const row = (page: Page, id: string) => page.locator(`#tf-data .tf-data-row[data-data-resource="${id}"]`);

  it('shows each resource with its default, and stores only what someone changed', async () => {
    const { page, errors, context } = await open();
    try {
      expect(await rows(page).count()).toBe(3);
      expect(await row(page, corpus.id).locator('.tf-data-choice').inputValue()).toBe('all');
      expect(await row(page, archive.id).locator('.tf-data-choice').inputValue()).toBe('none');
      expect(await row(page, corpus.id).locator('.tf-data-some').isHidden()).toBe(true);
      await shoot(page, 'light');
      await page.locator('textarea[data-field="prompt"]').fill('Edit the plan');
      // Some…: its top-level folders, with sizes, and a box for deeper paths.
      await row(page, corpus.id).locator('.tf-data-choice').selectOption('some');
      const some = row(page, corpus.id).locator('.tf-data-some');
      expect(await some.isVisible()).toBe(true);
      expect(await some.locator('.tf-data-part').allInnerTexts()).toEqual(['mt\n28.9 GB', 'ocr\n112 GB', 'plans\n38.1 MB', 'texts\n49.4 GB']);
      await some.locator('.tf-data-part', { hasText: 'plans' }).click();
      await some.locator('.tf-data-paths').fill('texts/vol2/p1.txt');
      await some.locator('.tf-data-paths').dispatchEvent('change');
      await row(page, notes.id).locator('.tf-data-choice').selectOption('none');
      const draft = () => store.listTasks(project.id).then((tasks) => tasks.find((task) => task.params?.prompt === 'Edit the plan'));
      await expect.poll(async () => (await draft())?.params?.data, { timeout: 15_000 })
        .toEqual({ [corpus.id]: ['plans', 'texts/vol2/p1.txt'], [notes.id]: 'none' });
      await shoot(page, 'some-light');
      // Back to the defaults: nothing stored.
      await row(page, corpus.id).locator('.tf-data-choice').selectOption('all');
      await row(page, notes.id).locator('.tf-data-choice').selectOption('all');
      await expect.poll(async () => (await draft())?.params?.data, { timeout: 15_000 }).toBeUndefined();
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  });

  it('reads well dark and on a phone', async () => {
    for (const options of [{ colorScheme: 'dark' as const }, { phone: true }]) {
      const { page, errors, context } = await open(options);
      try {
        await row(page, corpus.id).locator('.tf-data-choice').selectOption('some');
        await row(page, corpus.id).locator('.tf-data-part', { hasText: 'plans' }).click();
        // Nothing overflows its row on a narrow screen.
        const overflow = await page.locator('#tf-data').evaluate((section) => section.scrollWidth - section.clientWidth);
        expect(overflow).toBeLessThanOrEqual(1);
        await shoot(page, options.phone ? 'phone' : 'dark');
        expect(errors).toEqual([]);
      } finally { await context.close(); }
    }
  });
});
