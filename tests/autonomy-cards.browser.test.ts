// Phase 2's ask cards in the shipped console against a real gateway (wiki
// features/autonomy § Cards): each new surface's ask — a Gmail send through a
// person's account, an app's question during a call (and one only the person
// may answer), a vault item's reveal, a payment from their own card, and a
// permission their task asks them to lend — made by the server's own code,
// shown on the task's Status card as one ask card: what · where · how much ·
// why, Allow once · Deny · Always ▾ for the person, never to anyone else.
// With KARMAX_SHOTS=<dir>: every card at desktop 1280 and phone 390, plus
// Profile → Autonomy, Profile → Vault & payments and Connections.
import { afterAll, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, Page } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';
import { policyVersions } from '../src/launch/legal.js';
import { organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { WorldRegistry } from '../src/world/registry.js';
import { BudgetService, MockPaymentProvider, PaymentRegistry, VaultCardProvider } from '../src/autonomy/payments.js';
import { PersonalCards } from '../src/autonomy/personal-cards.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { McpElicitations } from '../src/platform/mcp-elicitations.js';
import { AppAutonomy } from '../src/platform/autonomy/apps.js';
import { autonomyFor } from '../src/platform/autonomy/index.js';
import type { ServiceConnection } from '../src/integrations/service-connections.js';
import { CONNECTION_PREFIX } from '../src/integrations/connection-requests.js';
import type { TaskView } from '../src/domain/types.js';

const SHOTS = process.env.KARMAX_SHOTS;
const PASSWORD = 'correct horse battery staple 42';
const TEST_CARD = { number: '4242424242424242', cvc: '123', expMonth: 12, expYear: 2035 };
let browser: Browser;
let g: HostedGateway;
let registry: PaymentRegistry;
beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway(({ store, broker }) => {
    registry = new PaymentRegistry(store);
    registry.register(new MockPaymentProvider(store));
    registry.register(new VaultCardProvider(store, broker));
    return { paymentRegistry: registry, payments: registry.get('mock') as never };
  });
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

const shoot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};

// The account banners (confirm your email, set up alerts) are another page's subject: hidden in the shots.
const go = async (page: Page, url: string) => { await page.goto(url); await page.addStyleTag({ content: '.verify-banner { display: none !important; }' }); };
const closeMenus = (page: Page) => page.locator('details.ask-always[open]').evaluateAll((menus) => menus.forEach((menu) => menu.removeAttribute('open')));

it('each new surface’s ask is one card on the Status card, with Always ▾ for its person only', async () => {
  const { user: ada, organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' });
  const org = organization.id;
  const dev = await g.identity.createUser({ name: 'Dana', email: 'dana@example.test', password: PASSWORD });
  await g.store.setOrganizationPlan(org, 'team');
  const project = await g.store.createProject('Events', {}, org);
  await g.store.setOrganizationMembership(org, dev.id, 'member');
  await g.authorization.grant('system:test', { principalId: `user:${ada.id}`, scopeKey: organizationScope(org), profileId: 'superadmin' });
  await g.authorization.grant('system:test', { principalId: `user:${dev.id}`, scopeKey: projectScope(project.id), profileId: 'developer' });
  await autonomyFor(g.store).deps.tables.change({ kind: 'user', id: ada.id }, (s) => ({ ...s, preset: 'balanced', cells: {} }), { by: `user:${ada.id}`, via: 'profile', mayLoosen: true });

  // Ada's task, started with her as its Authorizer field's person, a $60 budget.
  const task = await g.store.createTask({ projectId: project.id, title: 'Book the venue', workflow: 'software-dev', workflowVersion: '1.30.0',
    createdBy: { kind: 'user', userId: ada.id }, params: { prompt: 'Book the venue for the offsite',
      paymentPolicy: { cardIds: [], budget: 6_000, currency: 'usd' }, _authorization: { capabilities: ['use-card:*'] } } });
  await g.store.numberTask(task.id);
  await g.store.saveView(task.id, { taskId: task.id, title: 'Book the venue', workflow: 'software-dev', stage: 'do', status: 'active',
    messages: [{ id: 'm1', role: 'user', text: 'Book the venue for the offsite', ts: Date.now() - 60_000, author: `user:${ada.id}` }],
    actions: [], state: {}, updatedAt: Date.now() } as unknown as TaskView);
  await g.store.claimTaskStart(task.id, { authorizer: ['@creator'] }, 'start');
  const where = { organizationId: org, projectId: project.id, taskId: task.id, role: 'do' };

  // An app: Gmail send through Ada's own account (Sensitive: Balanced asks), and an MCP server's questions.
  const elicitations = new McpElicitations({ store: g.store, broker: g.broker, waitMs: 30, pollMs: 5 });
  const apps = new AppAutonomy({ store: g.store, autonomy: autonomyFor(g.store), elicitations: () => elicitations });
  const account = (fields: Partial<ServiceConnection>) => ({ status: 'active', organizationId: org, ownerId: ada.id, createdAt: Date.now(), ...fields }) as ServiceConnection;
  const gmail = account({ id: 'conn_gmail', label: 'ada@acme.test', toolkit: 'gmail' });
  const notion = account({ id: 'conn_notion', label: 'Ada’s Notion', toolkit: 'mcp:mcp.notion.example', mcp: { type: 'http', url: 'https://mcp.notion.example/mcp' } as never });
  // Kept as her accounts are (Profile → Vault & payments lists them).
  for (const c of [gmail, notion]) await g.store.kvSet(`${CONNECTION_PREFIX}${c.id}`, JSON.stringify({ ...c, projectIds: [], sharing: { visibility: 'organization' } }));
  expect(await apps.call({ ...where, account: gmail, tool: 'GMAIL_SEND_EMAIL',
    args: { recipient_email: 'events@venue.example', subject: 'Booking for 14 March', body: 'Hello' } })).toHaveProperty('waiting');
  // Ada's old answer policy for this server was “ask me” (the migration's app exception for its questions).
  await autonomyFor(g.store).deps.tables.change({ kind: 'user', id: ada.id }, (t) => ({ ...t, exceptions: [{ id: 'q', rows: '*', place: { kind: 'app', key: 'mcp:mcp.notion.example' },
    cell: 'ask', kinds: ['answer'], label: 'Ada’s Notion', at: 0, by: 'migration', via: 'migration' }] }), { by: 'migration', via: 'migration', mayLoosen: true });
  const ask = async (title: string, params: Record<string, unknown>) => {
    const routed = await apps.question({ ...where, account: notion, tool: 'create_page', args: { title }, params });
    if (!routed || 'decline' in routed) throw new Error(`not asked: ${JSON.stringify(routed)}`);
    return elicitations.ask({ ...where, params: params as never, tool: 'create_page', args: { title },
      source: { kind: 'account', connectionId: notion.id, label: notion.label, server: 'mcp.notion.example', accountId: notion.id },
      deciders: { userId: ada.id }, policy: routed.policy, autonomy: routed.autonomy });
  };
  await ask('Offsite', { mode: 'form', message: 'Publish “Offsite” to the whole workspace?', requestedSchema: { type: 'object', properties: {} } });
  await ask('Offsite guests', { mode: 'form', message: 'Notion needs your password to share outside the workspace.',
    requestedSchema: { type: 'object', properties: { password: { type: 'string', title: 'Password' } }, required: ['password'] } });

  // The vault: seeing (revealing) Ada's own login is Security: Balanced asks.
  const item = await VaultItems.personal(g.store, g.broker, ada.id, g.directory).save({ type: 'login', label: 'Venue portal', domains: ['venue.example'], secrets: { password: 'pw' } });
  const vault = new VaultItems(g.store, g.broker, g.directory, org, undefined, project.id, { taskId: task.id });
  expect(await vault.request({ taskId: task.id, caps: [], itemId: item.id, mode: 'reveal', why: 'The portal’s booking form needs it typed by hand' }))
    .toMatchObject({ status: 'needs_approval' });

  // Money: a payment from Ada's own card is her Money row: Balanced asks, one card per payment.
  const card = await new PersonalCards(g.store, registry).register(ada.id, { label: 'Visa', cap: 20_000, details: TEST_CARD });
  expect(card).toBeTruthy();
  expect(await new BudgetService(g.store, registry).request({ projectId: project.id, taskId: task.id, organizationId: org, capabilities: ['use-card:*'] },
    { amount: 4_900, why: 'Deposit for the venue on 14 March', merchant: 'venue.example' })).toMatchObject({ status: 'needs_approval' });

  // Lending: the task asks for authority Ada holds (its agent was attenuated to Developer).
  const api = new KarmaxApi({ store: g.store, tokens: g.tokens, worlds: new WorldRegistry(), client: { workflow: { getHandle: (id: string) => ({ executeUpdate: async () => ({}), signal: async () => undefined, terminate: async () => undefined, cancel: async () => undefined, result: async () => undefined,
      describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }),
      query: async () => (await g.store.getTask(id))?.lastView ?? Promise.reject(new Error('no view')) }), start: async () => ({}) } } as never,
    taskQueue: 'test', contentDir: g.directory, authorization: g.authorization, hosted: true });
  const caps = await g.authorization.capabilities(`user:${dev.id}`, project.id, org);
  const agent = (await g.tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}:do`,
    projectId: project.id, organizationId: org, ceiling: caps, grantorCaps: caps })).token;
  expect(await api.requestPermission(agent, { capabilities: ['review:approve'], reason: 'Approve the booking page’s pull request' })).toMatchObject({ status: 'needs_approval' });

  const num = (await g.store.getTask(task.id))!.num;
  for (const [suffix, viewport] of [['desktop', { width: 1280, height: 900 }], ['phone', { width: 390, height: 844 }]] as const) {
    const { page, context, errors, step } = await openConsole(browser, { ip: suffix === 'desktop' ? '192.0.2.61' : '192.0.2.62', viewport, ...(suffix === 'phone' ? { hasTouch: true, isMobile: true } : {}) });
    await signIn(context, g.url, 'ada@example.test', PASSWORD);
    await step(`Ada's task page (${suffix})`, async () => {
      await go(page, `${g.url}/acme/events/tasks/${num}${suffix === 'phone' ? '/status' : ''}`);
      // The rail's Status card on a desktop; the Status tab on a phone, whose rows open to their answers.
      const phone = suffix === 'phone';
      const items = page.locator(phone ? '#status-tab li.todo-ov-item' : '#task-status .todo-item');
      await items.filter({ hasText: 'in Gmail' }).first().waitFor();
      const opened = async (hasText: string) => {
        const one = items.filter({ hasText }).first();
        await one.scrollIntoViewIfNeeded();
        if (phone && !(await one.locator('summary', { hasText: 'Always' }).isVisible())) await one.locator('[data-todo-toggle]').first().click();
        await one.locator('summary', { hasText: 'Always' }).waitFor({ state: 'visible' });
        return one;
      };
      // One card per intent: each ask once (a permission in its own words, as For you asks it).
      const titles = await items.allInnerTexts();
      for (const asked of ['Let task #1 send email to events@venue.example in Gmail?', 'Publish “Offsite”', 'needs your password', 'Venue portal', 'pay 49.00 USD', 'approve Review gates'])
        expect(titles.filter((text) => text.includes(asked)), asked).toHaveLength(1);
      // Gmail's Always ▾: Always allow this in Gmail · Sensitive places · Delegated needs an Authorizer.
      const send = await opened('in Gmail');
      await shoot(page, `autonomy-cards-${suffix}`);
      await send.locator('summary', { hasText: 'Always' }).click();
      await send.getByRole('menuitem').first().waitFor({ state: 'visible' });
      expect(await send.getByRole('menuitem').allInnerTexts()).toEqual(['Always allow this in Gmail', 'Sensitive places: always allow', 'Delegated needs an Authorizer · Choose…']);
      await shoot(page, `autonomy-card-gmail-always-${suffix}`);
      await closeMenus(page);
      // Only the person can answer the password question: no Always ▾ on it.
      expect(await items.filter({ hasText: 'needs your password' }).locator('summary', { hasText: 'Always' }).count()).toBe(0);
      for (const [hasText, name] of [['Venue portal', 'vault'], ['pay 49.00 USD', 'spend'], ['approve Review gates', 'permission'], ['Publish “Offsite”', 'app-question']] as const) {
        const one = await opened(hasText);
        await one.locator('summary', { hasText: 'Always' }).click();
        await one.getByRole('menuitem').first().waitFor({ state: 'visible' });
        expect((await one.getByRole('menuitem').allInnerTexts()).length, name).toBeGreaterThan(0);
        await shoot(page, `autonomy-card-${name}-always-${suffix}`);
        await closeMenus(page);
      }
    });
    await step(`For you (${suffix})`, async () => {
      await go(page, `${g.url}/acme`);
      // The task's row answers its requests in place: the permission and the vault request each with their Always ▾.
      for (const row of ['[data-preq]', '[data-vreq]']) {
        const one = page.locator(`.row-decision${row}`).first();
        await one.waitFor();
        await one.scrollIntoViewIfNeeded();
        await one.locator('summary', { hasText: 'Always' }).waitFor({ state: 'visible' });
      }
      const permission = page.locator('.row-decision[data-preq]').first();
      await permission.locator('summary', { hasText: 'Always' }).click();
      await permission.getByRole('menuitem').first().waitFor({ state: 'visible' });
      expect((await permission.getByRole('menuitem').allInnerTexts())[0]).toMatch(/always/i);
      await shoot(page, `for-you-always-${suffix}`);
      await closeMenus(page);
    });
    if (suffix === 'desktop') {
      // Dana, who may see the task, gets none of Ada's Always ▾ (the server gives none to anyone but the card's person).
      const other = await openConsole(browser, { ip: '192.0.2.63', viewport });
      await g.store.recordPolicyAcceptance({ userId: dev.id, context: 'signup', versions: policyVersions('signup') });
      await signIn(other.context, g.url, 'dana@example.test', PASSWORD);
      const status = await consoleRequest<{ items: Array<{ shortcuts?: unknown[] }> }>(other.context, g.url, 'GET', `/api/tasks/${task.id}/status`);
      expect(status.items.length).toBeGreaterThan(0);
      expect(status.items.filter((item) => item.shortcuts)).toEqual([]);
      await other.context.close();
    }
    await step(`Profile → Autonomy and Vault & payments, Connections (${suffix})`, async () => {
      await go(page, `${g.url}/profile#autonomy`);
      await page.locator('[data-autonomy-table], .autonomy-table, #profile-autonomy').first().waitFor();
      // The table and its exceptions open: Lending's row, and items and apps by name.
      for (const summary of ['Customize table', 'Exceptions']) await page.locator('summary', { hasText: summary }).first().click();
      await page.getByText('Lending').first().waitFor();
      await page.locator('summary', { hasText: 'Customize table' }).first().scrollIntoViewIfNeeded();
      await shoot(page, `profile-autonomy-${suffix}`);
      await go(page, `${g.url}/profile#vault`);
      await page.locator('.personal-items').getByText('Venue portal').waitFor();
      await page.locator('.personal-apps .app-row > summary').getByText('ada@acme.test').waitFor(); // one account: its name is on its app's row
      await page.locator('.personal-items').getByText('Venue portal').scrollIntoViewIfNeeded();
      await shoot(page, `profile-vault-${suffix}`);
      await go(page, `${g.url}/acme/settings#settings-connections`);
      await page.locator('#settings-connections').waitFor();
      await page.locator('#settings-connections').scrollIntoViewIfNeeded();
      await shoot(page, `connections-${suffix}`);
    });
    expect(errors).toEqual([]);
    await context.close();
  }
}, 180_000);
