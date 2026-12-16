// The /docs guides' pictures (web/media/guides/<guide>-{light,dark}.webp), shot
// from the console against a real hosted gateway holding the invented demo
// organization Harbor Studio (tests/helpers/demo-organization.ts): never a real
// organization's data, so nothing private can reach a public page.
//
// Without KARMAX_SHOTS it walks every scene once in each look and checks it
// rendered (so the pictures can't silently rot). With it, it writes the pictures:
//   KARMAX_SHOTS=1 npx vitest run tests/guide-screens.browser.test.ts
// Each is the whole window (1280×800 CSS pixels at 2×, saved 1600 wide): nothing
// cropped mid-element, in the look a reader has.
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser, BrowserContext, Page, Route } from 'playwright';
import { hostedGateway, launchChromium, type HostedGateway } from './helpers/browser.js';
import { DEMO, seedDemoOrganization, type DemoOrganization } from './helpers/demo-organization.js';
import { paintedAndStill, serveDemoFiles, webp } from './helpers/demo-console.js';

// Page functions run in the browser; the tests are typed without the DOM library.
declare const document: any;

const SHOOT = Boolean(process.env.KARMAX_SHOTS);
const MEDIA = path.resolve('web/media/guides');
const MINUTE = 60_000;
let browser: Browser, g: HostedGateway, demo: DemoOrganization, seeded: BrowserContext;
let parentNum = 0;

beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway(() => ({ hostLocal: true }));
  await g.store.setSettings('global', 'appearance', { icon: 'royal-gold-arrow' });
  seeded = await browser.newContext();
  demo = await seedDemoOrganization(g, seeded);
  await seedGuideExtras();
}, 90_000);
afterAll(async () => { await seeded?.close(); await g?.close(); await browser?.close(); });

/** What the guides show beyond the store pictures' seed: a task split into sub-tasks, a project's secrets. */
async function seedGuideExtras() {
  const website = demo.projects.Website!.id;
  const now = Date.now();
  const view = async (task: { id: string }, title: string, stage: 'do' | 'review' | 'done', status: 'active' | 'waiting' | 'done', ago: number, extra: Record<string, unknown> = {}) => {
    await g.store.saveView(task.id, { taskId: task.id, title, workflow: 'software-dev', stage, status, actions: [], state: {}, updatedAt: now - ago * MINUTE,
      messages: [{ id: 'm0', role: 'user', text: title, ts: now - (ago + 30) * MINUTE }],
      participants: [{ key: 'do', label: 'Agent', role: 'do', state: status === 'active' ? 'running' : 'idle', messages: 0 }], ...extra } as any);
  };
  const parentTitle = 'Redesign the checkout';
  const parent = await g.store.createTask({ projectId: website, title: parentTitle, workflow: 'software-dev', workflowVersion: '1.30.0',
    params: { prompt: 'Redesign the checkout. Split it into sub-tasks, one per part, and review each.' }, createdBy: { kind: 'user', userId: demo.userId } });
  parentNum = parent.num!;
  const parts: Array<[string, 'do' | 'review' | 'done', 'active' | 'waiting' | 'done']> = [
    ['Payment form', 'done', 'done'], ['Address autocomplete', 'review', 'waiting'], ['Order summary', 'do', 'active'],
    ['Checkout end-to-end tests', 'do', 'active'], ['Release notes', 'do', 'active']];
  const children: string[] = [];
  for (const [index, [title, stage, status]] of parts.entries()) {
    const child = await g.store.createTask({ projectId: website, title, workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: title }, parentTaskId: parent.id, createdBy: { kind: 'user', userId: demo.userId } });
    children.push(child.id);
    await view(child, title, stage, status, 3 + index * 4);
  }
  await view(parent, parentTitle, 'do', 'waiting', 2, { subTasks: children, waitingFor: { kind: 'children', summary: 'Waiting for 4 sub-tasks' },
    messages: [{ id: 'm0', role: 'user', text: 'Redesign the checkout. Split it into sub-tasks, one per part, and review each.', ts: now - 60 * MINUTE },
      { id: 'a1', role: 'agent', text: 'Split into five sub-tasks, each with its own agent and computer. The payment form has landed; I review each part as it finishes.', ts: now - 2 * MINUTE }] });
}

/** The Website project's secrets and data, as Files Git ignores describes them. The test gateway keeps
 * no project resources, so they are served in the page: names and places only, as the real API answers. */
async function serveWebsiteResources(context: BrowserContext) {
  const website = demo.projects.Website!.id;
  const dotenv = { path: '.env', repository: 'website' };
  await context.route(`**/api/projects/${website}/secrets`, (route) => route.request().method() !== 'GET' ? route.continue() : route.fulfill({ json: {
    repositories: ['website'], suggested: [],
    secrets: [
      { id: 'secret-stripe', name: 'website/.env:STRIPE_SECRET_KEY', variable: 'STRIPE_SECRET_KEY', dotenv },
      { id: 'secret-database', name: 'website/.env:DATABASE_URL', variable: 'DATABASE_URL', dotenv },
      { id: 'secret-firebase', name: 'firebase-service-account.json', file: 'firebase-service-account.json', repository: 'website' },
      { id: 'secret-posthog', name: 'POSTHOG_API_KEY', variable: 'POSTHOG_API_KEY' },
    ] } }));
  const resource = (id: string, name: string, at: string, shape: string, bytes: number, access: 'read' | 'write') => ({ id, name, driver: 'volume@1',
    target: { kind: 'path', path: at, repository: 'website' }, access, publish: access === 'write' ? 'review' : 'discard', enabled: true,
    source: { shape }, storageLocationId: 'storage-managed', revision: { id: `revision-${id}`, bytes } });
  await context.route(`**/api/projects/${website}/resources`, (route) => route.request().method() !== 'GET' ? route.continue() : route.fulfill({ json: [
    resource('data-photos', 'Product photos', 'public/photos', 'directory', 2_870_000_000, 'read'),
    resource('data-orders', 'Orders database', 'data/orders.sqlite', 'file', 412_000_000, 'write'),
  ] }));
  await context.route(`**/api/organizations/*/storage`, (route) => route.fulfill({ json: [{ id: 'storage-managed', name: 'Managed storage', status: 'ready', isDefault: true }] }));
}

/** A window signed in as the demo organization's owner, in one look. */
async function window(look: 'light' | 'dark'): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, serviceWorkers: 'block',
    colorScheme: look, storageState: await seeded.storageState(), locale: 'en-US', timezoneId: 'Europe/Lisbon' });
  context.setDefaultTimeout(15_000);
  await context.addInitScript(() => {
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      style.textContent = '*{caret-color:transparent!important} ::-webkit-scrollbar{width:0!important;height:0!important}';
      document.head.appendChild(style);
    });
  });
  // Address confirmed, agents and computers set up: the banners a new account sees are not the app.
  await context.route('**/api/session', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), emailDelivery: false } });
  });
  await context.route('**/api/projects/*/readiness?*', (route) => route.fulfill({ json: {} }));
  await context.route('**/api/tasks/*/resources/inventory', (route) => route.fulfill({ json: { entries: [] } }));
  await context.route('**/api/tasks/*/resources?*', (route) => route.fulfill({ json: [] }));
  await serveDemoFiles(context, demo.projects.Research!.id);
  await serveWebsiteResources(context);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return { context, page, errors };
}

const org = () => `${g.url}/${DEMO.slug}`;
/** Scroll the settings section `id` to the top of its pane. */
const section = async (page: Page, id: string) => {
  await page.locator(`#${id}`).waitFor();
  await page.evaluate((target) => document.getElementById(target)?.scrollIntoView({ block: 'start' }), id);
};

/** A saved card, one spend over its task's budget and a payment: what the
 *  payments guide describes, without a real card in the vault. */
async function servePayments(page: Page) {
  const card = { id: 'card_demo', label: 'Team travel', last4: '4417', provider: 'vault-card', scope: 'organization',
    status: 'active', currency: 'usd', cap: 500_000, remaining: 136_000, merchantLock: ['booking.com', 'airbnb.com'],
    mayRaiseLimit: true, mayRevoke: true };
  await page.route(/\/api\/cards(\?|$)/, (route) => route.request().method() !== 'GET' ? route.continue() : route.fulfill({ json: [card] }));
  await page.route('**/api/organizations/*/payments/requests', (route) => route.fulfill({ json: [
    { id: 'spend_demo', amount: 364_000, currency: 'usd', merchant: 'booking.com', status: 'pending_approval',
      why: 'Offsite venue for 12 people, 14–16 May', mayApprove: true, mayDeny: true },
  ] }));
  await page.route('**/api/organizations/*/payments/transactions', (route) => route.fulfill({ json: [
    { id: 'tx_demo', amount: 18_900, currency: 'usd', merchant: 'airbnb.com', status: 'succeeded', provider: 'vault-card', createdAt: '2026-12-09T10:24:00Z' },
  ] }));
}

/** What the first administrator connects on a self-hosted installation: GitHub
 *  and two compute accounts (the test gateway has neither). */
async function serveConnections(page: Page) {
  await page.route('**/api/organizations/*/git-connections', (route) => route.request().method() !== 'GET' ? route.continue() : route.fulfill({ json: [
    { id: 'gh_demo', accountLogin: 'harbor-studio', accountType: 'Organization', installationId: 1, permissionStatus: { ready: true } },
  ] }));
  await page.route('**/api/organizations/*/github/app', (route) => route.fulfill({ json: { configured: true } }));
  await page.route('**/api/organizations/*/world-providers', (route) => route.request().method() !== 'GET' ? route.continue() : route.fulfill({ json: [
    { provider: 'e2b', enabled: true, credentialConfigured: true, status: 'ready', limits: { cpu: 8, memoryMb: 8192, diskGb: 20 } },
    { provider: 'daytona', enabled: true, credentialConfigured: true, status: 'ready', limits: { cpu: 4, memoryMb: 8192, diskGb: 10 } },
  ] }));
}

/** A Claude Code subscription and a Codex sign-in, as Settings → Agents lists
 *  them once connected (signing in needs the vendor's own login page). */
async function serveAccounts(page: Page) {
  const H = 3_600_000;
  const login = (provider: string, account: string) =>
    ({ key: `login:org:${provider}:${account}`, label: `${provider}:${account}`, provider, kind: 'login', account, canManage: true });
  const credentials = [login('claude', 'team'), login('codex', 'team')];
  const [claude, codex] = credentials.map((c) => c.key) as [string, string];
  const json = (route: Route, body: unknown) => route.request().method() !== 'GET' ? route.continue() : route.fulfill({ json: body });
  await page.route(/\/api\/organizations\/[^/]+\/credentials(\?|$)/, (route) => json(route,
    { credentials, global: { own: {}, enabled: credentials.map((c) => c.key) } }));
  await page.route(/\/api\/organizations\/[^/]+\/accounts$/, (route) => json(route, { logins: credentials }));
  await page.route(/\/api\/organizations\/[^/]+\/accounts\/status$/, (route) => json(route, { accounts: [
    { id: claude, status: 'available', inUse: 2, maxConcurrent: 10 },
    { id: codex, status: 'available', inUse: 0, maxConcurrent: 10 },
  ] }));
  await page.route(/\/api\/organizations\/[^/]+\/accounts\/usage$/, (route) => json(route, { usage: {
    [claude]: { ok: true, at: Date.now(), session: { pct: 23, resetAt: Date.now() + 3 * H }, week: { pct: 41, resetAt: Date.now() + 90 * H } },
  }, pollable: [claude] }));
}

/** Scroll the page's scrolling pane by `dy` pixels (the console scrolls a pane, not the document). */
const nudge = (page: Page, selector: string, dy: number) => page.evaluate(([target, by]) => {
  let node = document.querySelector(target as string)?.parentElement;
  while (node && node.scrollHeight <= node.clientHeight) node = node.parentElement;
  if (node) node.scrollTop += by as number;
}, [selector, dy] as const);

/** Each guide's scene: get the window to it; the shot follows. */
const SCENES: Record<string, (page: Page) => Promise<void>> = {
  // Run Claude Code in the cloud: where a Claude plan or key is connected.
  'claude-code-in-the-cloud': async (page) => {
    await serveAccounts(page);
    await page.goto(`${org()}/settings#settings-agents`);
    await page.locator('.cred-row.acct').nth(1).waitFor();
    await section(page, 'settings-agents');
    await nudge(page, '#settings-agents', -1000);
  },
  // Run many agents in parallel: one task split into sub-tasks, each with its own agent.
  'parallel-agents': async (page) => {
    await page.goto(`${org()}/website/tasks/${parentNum}`);
    await page.locator('.subtasks .subtask-row').nth(4).waitFor();
  },
  // Schedule tasks and react to events: the Task store's repeatable tasks.
  'scheduled-tasks': async (page) => {
    await page.goto(`${org()}/website/tasks?q=is:store`);
    await page.getByRole('button', { name: /^Install/ }).first().waitFor();
  },
  // Let one agent review another: a task waiting in Review, with its changes.
  'agent-review': async (page) => {
    await page.goto(`${org()}/website/tasks/${demo.tasks['Fix the flaky checkout test']}`);
    await page.getByRole('button', { name: 'Confirm' }).first().waitFor();
  },
  // Give an agent a card with a budget: Passwords & payments.
  'agent-payments': async (page) => {
    await servePayments(page);
    await page.goto(`${org()}/settings#settings-payments`);
    const cards = page.locator('[data-payments="global"]');
    await cards.getByText('Team travel').waitFor();
    await cards.getByRole('button', { name: 'Approve' }).waitFor();
    // The pane cannot scroll a card edge to the top with the cards' end in view, so the window
    // is as tall as the cards from Credential requests down: no row cut at either edge.
    const above = await page.getByText('Credential requests').first().evaluate((label) => {
      const card = label.closest('.card');
      let pane = card.parentElement;
      while (pane && pane.scrollHeight <= pane.clientHeight) pane = pane.parentElement;
      if (pane) pane.scrollTop = pane.scrollHeight;
      // Half the gap to the card above stays in view, and none of that card.
      const gap = card.getBoundingClientRect().top - (card.previousElementSibling?.getBoundingClientRect().bottom ?? 0);
      return card.getBoundingClientRect().top - (pane?.getBoundingClientRect().top ?? 0) - Math.max(0, Math.min(gap, 32)) / 2;
    });
    await page.setViewportSize({ width: 1280, height: Math.round(800 - above) });
    await page.getByText('Credential requests').first().evaluate((label) => label.closest('.card')?.scrollIntoView({ block: 'start' }));
  },
  // Files Git ignores: a project's secrets and data.
  'ignored-files': async (page) => {
    await page.goto(`${org()}/website/settings#project-secrets`);
    await page.locator('#project-secrets-box').getByText('STRIPE_SECRET_KEY').first().waitFor();
    await section(page, 'project-secrets');
    await nudge(page, '#project-secrets', -72);
  },
  // Host tavya yourself: what the first administrator connects, in the organization's settings.
  'self-hosting': async (page) => {
    await serveConnections(page);
    await page.goto(`${org()}/settings#settings-computers`);
    await page.locator('#org-github').getByText('harbor-studio').waitFor();
    await section(page, 'settings-computers');
    await nudge(page, '#settings-computers', -1000);
  },
};

it('shoots every guide\'s scene from the demo organization, in both looks', async () => {
  const encoder = await browser.newPage();
  try {
    for (const look of ['light', 'dark'] as const) {
      const { context, page, errors } = await window(look);
      try {
        for (const [guide, go] of Object.entries(SCENES)) {
          await page.setViewportSize({ width: 1280, height: 800 });
          await go(page);
          await paintedAndStill(page);
          const screen = await page.screenshot();
          expect(screen.length, `${guide} ${look}`).toBeGreaterThan(20_000);
          if (SHOOT) await webp(encoder, screen, 1600, path.join(MEDIA, `${guide}-${look}.webp`));
        }
        expect(errors).toEqual([]);
      } finally { await context.close(); }
    }
  } finally { await encoder.close(); }
  // Every guide's page shows its picture, and both looks of it are served.
  for (const guide of Object.keys(SCENES)) {
    const html = await (await fetch(`${g.url}/docs/${guide}`)).text();
    expect(html, guide).toContain(`<img src="${g.url}/media/guides/${guide}-light.webp"`);
    for (const look of ['light', 'dark']) {
      const picture = await fetch(`${g.url}/media/guides/${guide}-${look}.webp`);
      expect([picture.status, picture.headers.get('content-type')], `${guide}-${look}`).toEqual([200, 'image/webp']);
    }
  }
}, 600_000);
