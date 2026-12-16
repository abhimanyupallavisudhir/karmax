import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Store } from '../src/store/db.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { WorldRegistry } from '../src/world/registry.js';
import { hostedGateway, type HostedGateway } from './helpers/browser.js';

// Sharing Review info in the console (wiki features/share-review-info): a
// running app's Share beside its Stop, an attachment's Share in its viewer,
// one dialog for both, and the public pages a signed-out visitor opens.
// Screenshots: KARMAX_SHOTS=<dir> saves light, dark and phone views.

declare const document: any;

const SHOTS = process.env.KARMAX_SHOTS;
const shoot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};

/** The task's app, as its dev server answers. */
const APP = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>
body{margin:0;font:15px/1.5 system-ui,sans-serif;background:#f4f1ea;color:#1f2a44}nav{background:#1f2a44;color:#fff;padding:14px 22px;font-weight:600}
main{padding:28px 22px;max-width:640px}h1{margin:0 0 6px}.card{border:1px solid #d8d2c4;background:#fff;border-radius:10px;padding:14px 16px;margin:16px 0}
button{background:#d9643a;color:#fff;border:0;border-radius:8px;padding:10px 16px;font:inherit}</style></head>
<body><nav>Acme Shop</nav><main><h1>Checkout</h1><p>2 items · €48.00</p><div class="card">Shipping to Berlin · 2–3 days</div><button>Pay €48.00</button></main></body></html>`;

/** Run in the page: a screenshot-like PNG, base64. */
const DRAW_PNG = `(() => {
  const canvas = Object.assign(document.createElement('canvas'), { width: 1280, height: 800 });
  const c = canvas.getContext('2d');
  c.fillStyle = '#f4f1ea'; c.fillRect(0, 0, 1280, 800);
  c.fillStyle = '#1f2a44'; c.fillRect(0, 0, 1280, 96); c.fillRect(80, 180, 520, 56);
  c.fillStyle = '#9aa3b5'; c.fillRect(80, 270, 700, 26); c.fillRect(80, 316, 600, 26);
  c.fillStyle = '#d9643a'; c.fillRect(80, 400, 300, 84);
  c.fillStyle = '#fff'; c.strokeStyle = '#d8d2c4'; c.lineWidth = 4; c.fillRect(860, 170, 340, 420); c.strokeRect(860, 170, 340, 420);
  return canvas.toDataURL('image/png').split(',')[1];
})()`;

let g: HostedGateway;
let store: Store;
let browser: Browser;
let cookie = '';
let taskUrl = '';
let taskId = '';
let projectOrg = '';
const saved = { origin: process.env.KARMAX_PREVIEW_ORIGIN, legacy: process.env.KARMAX_LEGACY_PREVIEW_ORIGIN, publicUrl: process.env.KARMAX_PUBLIC_URL };

beforeAll(async () => {
  const worlds = new WorldRegistry();
  let objects!: LocalObjectStore;
  (worlds as any).open = async (handle: unknown) => ({
    handle,
    fetchPort: async () => ({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: Buffer.from(APP) }),
  });
  g = await hostedGateway(({ directory }) => {
    objects = new LocalObjectStore(path.join(directory, 'objects'));
    return { worlds, objects };
  });
  store = g.store;
  process.env.KARMAX_PREVIEW_ORIGIN = `http://usercontent.test:${new URL(g.url).port}`;
  process.env.KARMAX_PUBLIC_URL = g.url;
  delete process.env.KARMAX_LEGACY_PREVIEW_ORIGIN;
  const password = 'long-fixture-password';
  const { user, organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password, organization: 'Acme' });
  const project = await store.createProject('Shop', undefined, organization.id);
  projectOrg = organization.id;
  await store.kvSet(`conversation-sharing:organization:${organization.id}`, 'enabled');
  const task = await store.createTask({ projectId: project.id, title: 'Checkout redesign', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'Redesign checkout' } });
  taskId = task.id;
  const world = { kind: 'e2b', id: task.id, root: '/home/user/w', branch: 'task', base: 'main' };
  await store.registerWorld(world as any, project.id);
  browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.usercontent.test 127.0.0.1'] });
  // A saved screenshot the Review shows.
  const drawer = await browser.newPage();
  const png = Buffer.from(await drawer.evaluate<string>(DRAW_PNG), 'base64');
  await drawer.close();
  await objects.put('artifacts/checkout', png);
  await store.savePromotedArtifact({ id: 'review-checkout', organizationId: organization.id, projectId: project.id, taskId: task.id,
    objectKey: 'artifacts/checkout', sha256: crypto.createHash('sha256').update(png).digest('hex'), bytes: png.length,
    mediaType: 'image/png', name: 'checkout.png', createdAt: Date.now() } as any);
  const actions = [
    { kind: 'open', label: 'Checkout', target: 'out/checkout.png' },
    { kind: 'run', label: 'Run the app', command: 'npm run dev', server: true, openUrls: ['http://localhost:5173/'] },
    { kind: 'open', label: 'Worker', target: 'https://checkout.acme.workers.dev/' },
  ];
  await store.kvSet(`review-artifacts:${task.id}`, JSON.stringify({ [crypto.createHash('sha256').update('out/checkout.png').digest('hex')]: 'review-checkout' }));
  await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: 'just-do', stage: 'review', status: 'waiting', state: {}, actions: [],
    messages: [{ role: 'user', text: 'Redesign checkout', ts: Date.now() - 60_000 }, { role: 'agent', text: 'Done: the new checkout page.', ts: Date.now() - 30_000 }],
    updatedAt: Date.now(), world, reviewInfo: { caption: 'Check the new checkout page', actions } } as any);
  // The app's server is running in the task's world.
  await store.createExecution({ id: 'execution_app', organizationId: organization.id, projectId: project.id, taskId: task.id, worldId: task.id,
    generation: 1, kind: 'review-action', label: 'Run the app', command: 'npm run dev', server: true, openUrls: [] } as any);
  await store.setExecutionRunning('execution_app');
  const signIn = await fetch(`${g.url}/api/auth/sign-in/email`, { method: 'POST',
    headers: { origin: g.url, 'content-type': 'application/json' }, body: JSON.stringify({ email: user.email, password }) });
  expect(signIn.status).toBe(200);
  cookie = signIn.headers.get('set-cookie')!.match(/better-auth\.session_token=([^;]+)/)![1]!;
  const orgRecord = await store.getOrganization(organization.id);
  taskUrl = `${g.url}/${orgRecord!.slug}/${(project as { slug?: string }).slug ?? 'shop'}/tasks/${task.num}`;
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await g?.close();
  for (const [name, value] of [['KARMAX_PREVIEW_ORIGIN', saved.origin], ['KARMAX_LEGACY_PREVIEW_ORIGIN', saved.legacy], ['KARMAX_PUBLIC_URL', saved.publicUrl]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

async function signedIn(options: { colorScheme?: 'light' | 'dark'; phone?: boolean } = {}): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  const context = await browser.newContext({ serviceWorkers: 'block', colorScheme: options.colorScheme ?? 'light',
    viewport: options.phone ? { width: 390, height: 844 } : { width: 1280, height: 820 }, deviceScaleFactor: options.phone ? 2 : 1,
    ...(options.phone ? { isMobile: true, hasTouch: true } : {}) });
  await context.addCookies([{ name: 'better-auth.session_token', value: cookie, url: g.url }]);
  // A running action's output socket: held open, as while its server runs.
  await context.routeWebSocket(/\/ws\/review-action/, () => {});
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  // Starting the action is the world's job; here it is already running.
  await page.route('**/api/tasks/*/review-action', async (route) => {
    const body = route.request().postDataJSON();
    if (body?.target) return route.fallback();
    await route.fulfill({ json: { procId: 'execution_app', server: true, openUrls: [] } });
  });
  // The world's resource scan is not what this test is about.
  await page.route('**/api/tasks/*/resources**', (route) =>
    route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/inventory') ? { entries: [] } : [] }));
  return { context, page, errors };
}

async function outsider(options: { colorScheme?: 'light' | 'dark'; phone?: boolean } = {}) {
  return browser.newContext({ serviceWorkers: 'block', colorScheme: options.colorScheme ?? 'light',
    viewport: options.phone ? { width: 390, height: 844 } : { width: 1280, height: 820 }, deviceScaleFactor: options.phone ? 2 : 1 });
}

it('shares a running app: Share beside Stop, a one-time confirmation, then a public page with the header', async () => {
  const { context, page, errors } = await signedIn();
  try {
    await page.goto(taskUrl);
    await page.getByRole('button', { name: /Run the app/ }).click();
    const share = page.locator('.review-action-share');
    await share.waitFor();
    await shoot(page, 'review-running-light');
    await share.click();
    const dialog = page.locator('.files-share-dialog');
    await dialog.waitFor();
    // The first link asks to confirm, and lasts a day unless chosen otherwise.
    expect(await dialog.locator('[data-share-days]').inputValue()).toBe('1');
    expect(await dialog.locator('[data-create]').isDisabled()).toBe(true);
    await expect.poll(() => dialog.locator('.files-share-confirm').innerText()).toContain('Anyone with this link can use this app as you can');
    await shoot(page, 'share-dialog-confirm-light');
    await dialog.locator('[data-share-ack]').check();
    await dialog.locator('[data-create]').click();
    const link = await dialog.locator('[data-link]').inputValue().then(async (value) => value || (await dialog.locator('[data-link]').waitFor(), dialog.locator('[data-link]').inputValue()));
    expect(link).toMatch(/^http:\/\/share\.usercontent\.test:\d+\/p\/[A-Za-z0-9_-]{43}$/);
    await expect.poll(() => dialog.locator('.share-live').innerText()).toMatch(/Live · until/);
    await page.waitForFunction(() => !document.querySelector('.action-pending, .action-succeeded'));
    await shoot(page, 'share-dialog-live-light');

    // A signed-out visitor, on a computer and a phone, light and dark.
    for (const [name, options] of [['public-preview-light', {}], ['public-preview-dark', { colorScheme: 'dark' }], ['public-preview-phone', { phone: true }]] as const) {
      const visitor = await outsider(options);
      const shared = await visitor.newPage();
      const pageErrors: string[] = [];
      shared.on('pageerror', (error) => pageErrors.push(error.message));
      await shared.goto(link);
      await shared.locator('.shared-topbar .brand').waitFor();
      const frame = shared.frameLocator('iframe.preview-share-frame');
      await frame.locator('h1', { hasText: 'Checkout' }).waitFor();
      expect(await shared.locator('.preview-share-bar').innerText()).toContain('Run the app');
      await shoot(shared, name);
      expect(pageErrors).toEqual([]);
      await visitor.close();
    }

    // Another of the owner's pages, dark and on a phone: the Review marks the
    // shared app, and its dialog has the link.
    for (const [name, options] of [['share-dialog-live-dark', { colorScheme: 'dark' }], ['share-dialog-live-phone', { phone: true }]] as const) {
      const other = await signedIn(options);
      try {
        await other.page.goto(taskUrl);
        await other.page.locator('.review-shared').click();
        expect(await other.page.locator('.files-share-dialog [data-link]').inputValue()).toBe(link);
        await other.page.waitForFunction(() => !document.querySelector('.action-pending, .action-succeeded'));
        await shoot(other.page, name);
        expect(other.errors).toEqual([]);
      } finally { await other.context.close(); }
    }

    // Stopped: the same link says so, under the same header.
    await store.finishExecution('execution_app', 0, 'succeeded');
    for (const [name, options] of [['public-preview-stopped-light', {}], ['public-preview-stopped-phone', { phone: true, colorScheme: 'dark' }]] as const) {
      const visitor = await outsider(options);
      const stopped = await visitor.newPage();
      await stopped.goto(link);
      await stopped.locator('h1', { hasText: 'Not running right now' }).waitFor();
      await shoot(stopped, name);
      await visitor.close();
    }
    await store.createExecution({ id: 'execution_app_2', organizationId: projectOrg, projectId: (await store.getTask(taskId))!.projectId, taskId,
      worldId: taskId, generation: 1, kind: 'review-action', label: 'Run the app', command: 'npm run dev', server: true, openUrls: [] } as any);
    await store.setExecutionRunning('execution_app_2');

    // A link outlives the page that made it: reopened, the Review marks the app as shared.
    await page.keyboard.press('Escape');
    await page.reload();
    const mark = page.locator('.review-shared');
    await mark.waitFor();
    await shoot(page, 'review-shared-mark-light');
    await mark.click();
    await page.locator('.files-share-dialog [data-revoke]').click();
    await page.locator('.files-share-dialog [data-create]').waitFor();
    const visitor = await outsider();
    const revoked = await visitor.newPage();
    await revoked.goto(link);
    await revoked.locator('h1', { hasText: 'Link unavailable' }).waitFor();
    await visitor.close();
    expect(errors).toEqual([]);
  } finally { await context.close(); }
}, 120_000);

it('shares an attachment from its viewer as a snapshot on the shared-files page', async () => {
  for (const variant of ['light', 'dark', 'phone'] as const) {
    const { context, page, errors } = await signedIn({ colorScheme: variant === 'dark' ? 'dark' : 'light', phone: variant === 'phone' });
    try {
      await page.goto(taskUrl);
      try { await page.locator('.review-tile').first().click({ timeout: 15_000 }); }
      catch (error) { await shoot(page, `debug-${variant}`); throw error; }
      const viewer = page.locator('dialog.artifact-reader');
      await viewer.locator('img').waitFor();
      if (variant === 'phone') await viewer.locator('.artifact-reader-more').click();
      await viewer.locator('[data-share]').waitFor();
      await shoot(page, `viewer-share-${variant}`);
      await viewer.locator('[data-share]').click();
      const dialog = page.locator('.files-share-dialog');
      // The first variant creates the link; the others find it.
      await dialog.locator('[data-link], [data-create]').first().waitFor();
      if (!(await dialog.locator('[data-link]').count())) await dialog.locator('[data-create]').click();
      await dialog.locator('[data-link]').waitFor();
      const link = await dialog.locator('[data-link]').inputValue();
      expect(link).toMatch(/\/share\/files\/[A-Za-z0-9_-]{43}$/);
      await page.waitForFunction(() => !document.querySelector('.action-pending, .action-succeeded'));
      if (variant !== 'phone') await shoot(page, `attachment-dialog-${variant}`);
      const visitor = await outsider({ colorScheme: variant === 'dark' ? 'dark' : 'light', phone: variant === 'phone' });
      const shared = await visitor.newPage();
      await shared.goto(link);
      await shared.locator('.files-image img').waitFor();
      expect(await shared.locator('.shared-eyebrow').innerText()).toMatch(/shared file/i);
      await expect.poll(() => shared.locator('.files-image img').evaluate((img: any) => img.complete && img.naturalWidth)).toBe(1280);
      await shoot(shared, `public-attachment-${variant}`);
      await visitor.close();
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  }
}, 120_000);
