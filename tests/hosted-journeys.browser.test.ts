import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import type { Browser, Page } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';
import { MANAGED_COMPUTE, WorldProviderConnectionService } from '../src/world/connections.js';
import { PaidLaunchSettingsService } from '../src/launch/settings.js';
import { PaddleSubscriptionProvider } from '../src/billing/paddle.js';
import { SubscriptionBillingService } from '../src/billing/subscriptions.js';

const PASSWORD = 'long-journey-password';
const PADDLE = { environment: 'live', apiKey: 'pdl_live_apikey_journey', webhookSecret: 'pdl_ntfset_journey',
  clientToken: 'live_journey', individualPriceId: `pri_${'i'.repeat(26)}`, teamBasePriceId: `pri_${'t'.repeat(26)}`,
  teamSeatPriceId: `pri_${'s'.repeat(26)}`, storagePackPriceId: `pri_${'p'.repeat(26)}` } as const;
// An operator ready for paid launch: reviewed policies and published contacts.
const LAUNCH_ENV = {
  KARMAX_LEGAL_ENTITY_NAME: 'Journey Operator Ltd',
  KARMAX_LEGAL_ENTITY_COUNTRY: 'United Kingdom', KARMAX_GOVERNING_LAW: 'England and Wales',
  KARMAX_LEGAL_NOTICE_ADDRESS: '1 Journey Street, London',
  ...Object.fromEntries(['LEGAL', 'PRIVACY', 'SECURITY', 'INCIDENT', 'DPA', 'BILLING']
    .map((kind) => [`KARMAX_${kind}_EMAIL`, `${kind.toLowerCase()}@operator.example`])),
};

/** Paddle's transactions API, in memory: a checkout creates a ready
 *  transaction the way Paddle does; anything else is refused, so no request
 *  can ever leave the process. */
class PaddleStub {
  readonly transactions = new Map<string, any>();
  readonly subscriptions = new Map<string, any>();
  readonly patches: any[] = [];
  readonly fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input)), method = init?.method ?? 'GET';
    if (url.origin !== 'https://api.paddle.com') throw new Error(`unexpected request to ${url.origin}`);
    if (method === 'POST' && url.pathname === '/transactions') {
      const body = JSON.parse(String(init!.body));
      const id = `txn_${crypto.randomBytes(20).toString('hex').slice(0, 26)}`;
      const transaction = { id, status: 'ready', origin: 'api', collection_mode: body.collection_mode, custom_data: body.custom_data,
        items: body.items.map((item: any) => ({ price: { id: item.price_id }, quantity: item.quantity })) };
      this.transactions.set(id, transaction);
      return Response.json({ data: transaction }, { status: 201 });
    }
    const subscription = this.subscriptions.get(url.pathname.match(/^\/subscriptions\/([^/]+)$/)?.[1] ?? '');
    if (subscription && method === 'GET') return Response.json({ data: subscription });
    if (subscription && method === 'PATCH') {
      const body = JSON.parse(String(init!.body));
      this.patches.push(body);
      subscription.items = body.items.map((item: any) => ({ price: { id: item.price_id, product_id: 'pro_journey' }, quantity: item.quantity }));
      return Response.json({ data: subscription });
    }
    if (method === 'GET' && url.pathname === '/transactions')
      return Response.json({ data: [...this.transactions.values()], meta: { pagination: { has_more: false } } });
    const one = this.transactions.get(url.pathname.match(/^\/transactions\/([^/]+)$/)?.[1] ?? '');
    if (method === 'GET' && one) return Response.json({ data: one });
    return Response.json({ error: { code: 'not_found' } }, { status: 404 });
  }) as typeof fetch;

  /** The signed notification Paddle sends once the buyer has paid. */
  subscriptionCreated(transactionId: string, subscriptionId = 'sub_journey') {
    const subscription = { id: subscriptionId, customer_id: 'ctm_journey', transaction_id: transactionId, status: 'active',
      current_billing_period: { ends_at: new Date(Date.now() + 30 * 86_400_000).toISOString() }, scheduled_change: null,
      items: this.transactions.get(transactionId).items.map((item: any) => ({ ...item, price: { ...item.price, product_id: 'pro_journey' } })) };
    this.subscriptions.set(subscriptionId, subscription);
    const raw = JSON.stringify({ event_id: `evt_${transactionId}`, event_type: 'subscription.created', occurred_at: new Date().toISOString(),
      data: subscription });
    const timestamp = Math.floor(Date.now() / 1000);
    return { raw, signature: `ts=${timestamp};h1=${crypto.createHmac('sha256', PADDLE.webhookSecret).update(`${timestamp}:${raw}`).digest('hex')}` };
  }
}

/** Fills and submits the sign-up form of the console's sign-in page. */
async function signUp(page: Page, name: string, email: string) {
  const form = page.getByRole('form', { name: 'Create account' });
  await form.getByLabel('Name').fill(name);
  await form.getByLabel('Email').fill(email);
  await form.getByLabel('Password (10+ characters)').fill(PASSWORD);
  await page.locator('#signup-policy-acceptance').check();
  await page.locator('#signup-btn').click();
}

// Hosted (multi-tenant) journeys through the shipped console against a real
// gateway, identity service, authorization and billing. Nothing here starts a
// workflow, so one gateway without Temporal serves the whole file. Paid
// providers are stubbed: Paddle's API and checkout script, and the E2B
// connection check.
describe('hosted console journeys (real gateway, stubbed paid providers)', () => {
  let g: HostedGateway;
  let browser: Browser;
  let subscriptions: SubscriptionBillingService;
  let providers: WorldProviderConnectionService;
  const paddle = new PaddleStub();

  beforeAll(async () => {
    g = await hostedGateway(async ({ store, broker, url }) => {
      const paidLaunchSettings = new PaidLaunchSettingsService(store, broker, LAUNCH_ENV);
      await paidLaunchSettings.configure({ billingProvider: 'paddle', paidLaunch: true, paddle: PADDLE }, url);
      const providerConnections = new WorldProviderConnectionService(store, broker);
      providers = providerConnections;
      // Verifying an E2B key lists sandboxes on E2B's API; the journey only
      // needs the saved connection.
      providerConnections.test = async (organizationId, provider) =>
        (await providerConnections.list(organizationId)).find((connection) => connection.provider === provider)!;
      subscriptions = new SubscriptionBillingService(store, new PaddleSubscriptionProvider(() => paidLaunchSettings.paddleConfig(), paddle.fetch), true);
      return { paidLaunchSettings, providerConnections, subscriptions };
    });
    // The installation's first account, so sign-up is open to everyone else.
    await g.owner({ name: 'Operator', email: 'operator@example.test', password: PASSWORD, organization: 'Operator workspace' });
    browser = await launchChromium();
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    await g?.close();
  });

  it('signs up from the landing page and finishes the setup guide (CI-38t)', async () => {
    const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.11' });
    try {
      await step('open the landing page', () => page.goto(`${g.url}/`));
      await page.locator('#landing-hero-start').click();
      await signUp(page, 'Nadia New', 'nadia@example.test');
      const guide = page.locator('#hosted-onboarding .onboarding-card');
      await step('the setup guide opens', () => guide.waitFor());
      // A new person's first organization comes with a free trial: shown, but no step is done by it.
      expect(await guide.locator('.onboarding-trial').innerText()).toMatch(/^Free trial: \$5 of tavya credits/);
      expect(await guide.locator('.onboarding-progress').getAttribute('aria-valuenow')).toBe('0');
      // A step's link tucks the guide into its progress pill while the person works.
      const completed = () => page.locator('#onboarding-expand small').innerText();
      const [user] = (await g.identity.listUsers()).filter((candidate) => candidate.email === 'nadia@example.test');
      const organization = (await g.store.defaultOrganization(user!.id))!;

      await guide.getByRole('link', { name: 'Add agent login' }).click();
      await page.locator('#acct-provider').selectOption('openai');
      await page.locator('#acct-name').fill('work');
      await page.locator('#acct-key').fill('sk-journey');
      await page.locator('#acct-add').click();
      await step('the agent key counts', () => expect.poll(completed, { timeout: 15_000 }).toBe('1 of 4 required steps'));

      // GitHub is connected on github.com: its installation callback records
      // the connection and sends the browser back to the console.
      await g.store.upsertGitConnection({ organizationId: organization.id, provider: 'github',
        installationId: 'journey-installation', accountLogin: 'nadia', accountType: 'User' });
      await page.goto(`${g.url}/${organization.slug}/settings?github=ready&organizationId=${organization.id}`);
      await step('GitHub counts', () => expect.poll(completed, { timeout: 15_000 }).toBe('2 of 4 required steps'));
      // A computer account of its own (the trial's computers are not one).
      await consoleRequest(context, g.url, 'PUT', `/api/organizations/${organization.id}/world-providers/e2b`, { apiKey: 'e2b_journey' });
      await page.reload();
      await step('its own compute counts', () => expect.poll(completed, { timeout: 15_000 }).toBe('3 of 4 required steps'));

      await page.locator('#onboarding-expand').click();
      await page.locator('#onboarding-new-project').click();
      await page.locator('#new-project-name').fill('First project');
      await page.locator('.new-project-dialog').getByRole('button', { name: 'Create project' }).click();
      await step('the new project opens', () => page.waitForURL((url) => url.pathname === `/${organization.slug}/first-project`));
      await step('setup completes', () => expect.poll(() => page.evaluate((id) => fetch(`/api/user/onboarding?organizationId=${id}`)
        .then((response) => response.json()), organization.id)).toMatchObject({ complete: true, completedRequired: 4 }));
      await step('the guide steps aside', () => page.locator('#hosted-onboarding .onboarding-card').waitFor({ state: 'detached' }));
      // The step that finished setup navigated; the person is still told so.
      await step('setup completion is confirmed', () => page.locator('#hosted-onboarding .onboarding-complete').getByText('Setup complete').waitFor());
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  }, 90_000);

  it('names what a new task still needs in its form, and stops once it is set up', async () => {
    const { user, organization } = await g.owner({ name: 'Rita Ready', email: 'rita@example.test', password: PASSWORD, organization: 'Rita Lab' });
    const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.51' });
    try {
      await signIn(context, g.url, user.email, PASSWORD);
      const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Lab', config: {} });
      await step('open the project', () => page.goto(`${g.url}/${organization.slug}/${project.slug}`));
      await page.locator('#expand-task').click();
      const notice = page.locator('#tf-ready');
      await step('the form says there is no computer', () => notice.getByRole('link', { name: 'Connect a computer' }).waitFor());
      expect(await notice.innerText()).toMatch(/^!?\s*Can’t start yet:/);
      // At the top of the form, seen before anything is written.
      expect(await page.locator('.tf-main > .tf-ready:first-child').count()).toBe(1);
      expect(await notice.getByRole('link', { name: 'Connect a computer' }).getAttribute('href'))
        .toBe(`/${organization.slug}/settings#settings-computers`);

      // Connected elsewhere meanwhile: the next look at the form agrees.
      await consoleRequest(context, g.url, 'PUT', `/api/organizations/${organization.id}/world-providers/e2b`, { apiKey: 'e2b_ready' });
      // An Anthropic key runs the default Claude agent.
      await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/accounts`,
        { provider: 'anthropic', account: 'lab', apiKey: 'sk-ant-ready' });
      await page.locator('#tf-close').click();
      await page.locator('#expand-task').click();
      await page.locator('#tf-queue').waitFor();
      await step('nothing is missing', () => expect.poll(async () => await notice.isHidden() ? '' : notice.innerText(), { timeout: 8_000 }).toBe(''));
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  }, 90_000);

  // An organization with only an OpenRouter key, switched off for its project
  // while "explainer-only" existed, picks Gemini 4 Argon: the form said "Add a
  // OpenCode account". It names the key, and switching it on is one click away.
  it('says an OpenCode model needs its vendor’s key switched on, and where', async () => {
    const { user, organization } = await g.owner({ name: 'Otto Router', email: 'otto@example.test', password: PASSWORD, organization: 'Otto Lab' });
    const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.54' });
    try {
      await signIn(context, g.url, user.email, PASSWORD);
      await consoleRequest(context, g.url, 'PUT', `/api/organizations/${organization.id}/world-providers/e2b`, { apiKey: 'e2b_ready' });
      await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/accounts`,
        { provider: 'openrouter', account: 'lab', apiKey: 'sk-or-ready' });
      const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Lab', config: {} });
      const home = `/${organization.slug}/${project.slug ?? 'lab'}`;
      const { credentials } = await consoleRequest(context, g.url, 'GET', `/api/organizations/${organization.id}/credentials`);
      const key = credentials.find((credential: any) => credential.provider === 'openrouter').key;
      await g.store.kvSet(`credpolicy:project:${project.id}`, JSON.stringify({ explainerOnly: [key] }));

      await step('open the project', () => page.goto(`${g.url}${home}`));
      await page.locator('#expand-task').click();
      // Do picks the model; the form's other agents (folded away) follow it.
      const pick = async (ref: string) => {
        await page.locator('#tf-page .agent-field .af-ref').first().fill(ref);
        await page.keyboard.press('Enter');
        await page.evaluate(`for (const field of document.querySelectorAll('#tf-page .agent-field .af-ref')) {
          if (field.value === ${JSON.stringify(ref)}) continue;
          field.value = ${JSON.stringify(ref)};
          field.dispatchEvent(new Event('change', { bubbles: true }));
        }`);
      };
      await pick('opencode:openrouter/google/gemini-4-argon');
      const notice = page.locator('#tf-ready');
      const turnOn = notice.getByRole('link', { name: 'Turn on OpenRouter' });
      await step('the form names the key that is switched off', () => turnOn.waitFor());
      expect((await notice.innerText()).replace(/\s+/g, ' ')).toBe('! Can’t start yet: Turn on OpenRouter');
      expect(await turnOn.getAttribute('href')).toBe(`${home}/settings#project-agents`);
      expect(await page.locator('#tf-page .agent-field .mf-face').first().innerText()).toMatch(/OpenCode\s*Gemini 4 Argon/);
      if (process.env.KARMAX_REVIEW_SCREENSHOT_OPENROUTER) await page.waitForTimeout(400).then(() => page.screenshot({ path: process.env.KARMAX_REVIEW_SCREENSHOT_OPENROUTER }));

      await turnOn.click();
      const toggle = page.locator(`#cred-editor-project .cred-row[data-key="${key}"] input.cred-toggle`);
      await step('project settings show the key, off', () => toggle.waitFor());
      expect(await toggle.isChecked()).toBe(false);
      expect(await page.locator('#cred-editor-project select').count()).toBe(0); // no Explainer-only menu
      await toggle.click();
      await expect.poll(() => toggle.isChecked()).toBe(true);
      expect(JSON.parse((await g.store.kvGet(`credpolicy:project:${project.id}`))!)).toEqual({ on: [key], off: [] });

      await step('back to the project', () => page.goto(`${g.url}${home}`));
      await page.locator('#expand-task').click();
      await page.locator('#tf-queue').waitFor();
      await pick('opencode:openrouter/google/gemini-4-argon');
      await step('nothing is missing', () => expect.poll(async () => await notice.isHidden() ? '' : notice.innerText(), { timeout: 8_000 }).toBe(''));
      // Google's own id needs Google's key, which this organization has none of.
      await pick('opencode:google/gemini-4-argon');
      await step('a vendor without a key is named', () => notice.getByRole('link', { name: 'Add a Google account' }).waitFor());
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  }, 90_000);

  it('tells a Free organization, before it writes a task, that tavya’s computers come with a plan or its own account', async () => {
    const { user, organization } = await g.owner({ name: 'Fern Free', email: 'fern@example.test', password: PASSWORD, organization: 'Fern Lab' });
    // The installation runs E2B computers for organizations; a Free plan has no compute on them.
    await providers.save({ organizationId: MANAGED_COMPUTE, provider: 'e2b', apiKey: 'e2b_managed', config: {} });
    const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.52' });
    try {
      await signIn(context, g.url, user.email, PASSWORD);
      await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/accounts`,
        { provider: 'anthropic', account: 'lab', apiKey: 'sk-ant-ready' });
      const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Lab', config: {} });
      await step('open the project', () => page.goto(`${g.url}/${organization.slug}/${project.slug ?? 'lab'}`));
      await page.locator('#expand-task').waitFor();
      await page.locator('#expand-task').click();
      const notice = page.locator('.tf-main > #tf-ready');
      await step('the form says what would let it run', () => notice.getByRole('link', { name: 'Choose a plan' }).waitFor());
      expect((await notice.innerText()).replace(/\s+/g, ' ')).toMatch(/^! Can’t start yet: Choose a plan ·? ?Connect your own computer$/);
      expect(await notice.getByRole('link', { name: 'Choose a plan' }).getAttribute('href')).toBe(`/${organization.slug}/settings#settings-plan`);
      expect(await notice.getByRole('link', { name: 'Choose a plan' }).getAttribute('title')).toMatch(/’s computers come with Individual or Team\.$/);
      expect(await notice.getByRole('link', { name: 'Connect your own computer' }).getAttribute('href')).toBe(`/${organization.slug}/settings#settings-computers`);
      if (process.env.KARMAX_REVIEW_SCREENSHOT_NOTICE) await page.waitForTimeout(600).then(() => page.screenshot({ path: process.env.KARMAX_REVIEW_SCREENSHOT_NOTICE }));
      // Its plan's link opens Plan & billing, with the plans to choose from.
      await notice.getByRole('link', { name: 'Choose a plan' }).click();
      await step('Plan & billing opens', () => page.locator('#org-plan .plan-choices').waitFor());
      expect(await page.locator('.toast.err').count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
      await providers.delete(MANAGED_COMPUTE, 'e2b');
    }
  }, 90_000);

  it('invites a teammate who signs up from the emailed link and joins the organization (CI-38u)', async () => {
    const { user: owner, organization } = await g.owner({ name: 'Olive Owner', email: 'olive@example.test', password: PASSWORD, organization: 'Olive Team' });
    await g.store.setOrganizationPlan(organization.id, 'team');
    const ownerConsole = await openConsole(browser, { ip: '192.0.2.21' });
    const invitee = await openConsole(browser, { ip: '192.0.2.22' });
    try {
      await signIn(ownerConsole.context, g.url, owner.email, PASSWORD);
      await ownerConsole.step('open People & authorization', () => ownerConsole.page.goto(`${g.url}/${organization.slug}/settings#settings-people`));
      await ownerConsole.page.locator('#invite-email').fill('ivan@example.test');
      await ownerConsole.page.locator('#invite-member').click();
      await ownerConsole.step('the invitation is sent', () => ownerConsole.page.locator('#invite-result').getByText('Invitation emailed to').waitFor());
      await ownerConsole.page.locator('#pending-invitations [data-invitation]').filter({ hasText: 'ivan@example.test' }).waitFor();
      const link = g.mailer.linkTo('ivan@example.test', '/invite?token=');
      expect(link).toBeTruthy();

      const { page, step } = invitee;
      await step('open the emailed link', () => page.goto(link!));
      await page.getByText('Sign in or create an account with the address your invitation went to.').waitFor();
      await signUp(page, 'Ivan Invitee', 'ivan@example.test');
      // A newcomer lands where the team works, welcomed, not in its settings.
      await step('the invitation is accepted', () => page.getByText('Welcome to Olive Team').waitFor());
      expect(new URL(page.url()).pathname).toBe(`/${organization.slug}`);
      const [ivan] = (await g.identity.listUsers()).filter((candidate) => candidate.email === 'ivan@example.test');
      expect(await g.store.organizationMembership(organization.id, ivan!.id)).toBeTruthy();

      await ownerConsole.page.reload();
      await ownerConsole.step('the owner sees the new member', () => ownerConsole.page.locator(`#org-members [data-org-member="${ivan!.id}"]`).waitFor());
      expect(await ownerConsole.page.locator('#pending-invitations [data-invitation]').filter({ hasText: 'ivan@example.test' }).count()).toBe(0);
      expect([...ownerConsole.errors, ...invitee.errors]).toEqual([]);
    } finally {
      await ownerConsole.context.close();
      await invitee.context.close();
    }
  }, 90_000);

  it('buys the Individual plan through Paddle checkout and sees it active once Paddle confirms (CI-38v)', async () => {
    const { user: owner, organization } = await g.owner({ name: 'Paula Payer', email: 'paula@example.test', password: PASSWORD, organization: 'Paula Studio' });
    const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.31' });
    // Paddle.js opens the transaction, and the buyer pays.
    await context.route('https://cdn.paddle.com/**', (route) => route.fulfill({ contentType: 'application/javascript', body: `
      window.Paddle = { Environment: { set() {} }, Checkout: { open() {} },
        Initialize(options) { setTimeout(() => options.eventCallback({ name: 'checkout.completed' }), 50); } };` }));
    try {
      await signIn(context, g.url, owner.email, PASSWORD);
      await step('open Plan & billing', () => page.goto(`${g.url}/${organization.slug}/settings#settings-plan`));
      await page.locator('#org-plan .plan-name').filter({ hasText: 'Free' }).waitFor();
      await page.locator('#checkout-policy-acceptance').check();
      await page.locator('button.billing-checkout[data-plan="individual"]').click();
      await step('Paddle checkout returns to settings', () => page.waitForURL(/billing=success/));
      await page.getByText('Payment received.', { exact: false }).waitFor();
      const [transaction] = [...paddle.transactions.values()];
      expect(transaction.items).toEqual([{ price: { id: PADDLE.individualPriceId }, quantity: 1 }]);
      expect((await g.store.getOrganization(organization.id))?.plan ?? 'free').toBe('free');

      const notification = paddle.subscriptionCreated(transaction.id);
      const delivered = await fetch(`${g.url}/api/subscriptions/paddle/webhook`, { method: 'POST', body: notification.raw,
        headers: { 'paddle-signature': notification.signature } });
      expect(delivered.status).toBe(200);
      await page.reload();
      await step('the plan is active', () => page.locator('#org-plan .plan-name').filter({ hasText: 'Individual' }).waitFor());
      expect(await page.locator('#org-plan .plan-head').innerText()).toMatch(/Individual\s+\$9\/month \+ tax · renews/);
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  }, 90_000);

  it('adds seats to a gifted Team: the first at checkout, the next on the same subscription', async () => {
    const { user: owner, organization } = await g.owner({ name: 'Nisa Gifted', email: 'nisa@example.test', password: PASSWORD, organization: 'Nisa Lab' });
    await subscriptions.gift(organization.id, 'team', 'user:operator', 'journey-gift-seats');
    const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.43' });
    await context.route('https://cdn.paddle.com/**', (route) => route.fulfill({ contentType: 'application/javascript', body: `
      window.Paddle = { Environment: { set() {} }, Checkout: { open() {} },
        Initialize(options) { setTimeout(() => options.eventCallback({ name: 'checkout.completed' }), 50); } };` }));
    try {
      await signIn(context, g.url, owner.email, PASSWORD);
      await step('open Plan & billing', () => page.goto(`${g.url}/${organization.slug}/settings#settings-plan`));
      const plan = page.locator('#org-plan');
      const people = plan.locator('[data-limit="people"]');
      await step('the gifted seat is taken', () => people.getByText('1 of 1 seat').waitFor());
      // Nobody can join until there is a free seat.
      await expect(consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/invitations`,
        { email: 'early@example.test' })).rejects.toThrow(/HTTP 409 .*All 1 seat is taken/);
      await people.getByRole('button', { name: 'Add a seat' }).click();
      const dialog = page.getByRole('dialog', { name: 'Add a seat' });
      await step('the checkout dialog opens', () => dialog.waitFor());
      expect(await dialog.innerText()).toContain('One more person on Team for $5/month');
      await dialog.locator('#checkout-policy-acceptance').check();
      await dialog.getByRole('button', { name: 'Checkout' }).click();
      await step('Paddle checkout returns to settings', () => page.waitForURL(/billing=success/));
      const transaction = [...paddle.transactions.values()].at(-1);
      expect(transaction.items).toEqual([{ price: { id: PADDLE.teamSeatPriceId }, quantity: 1 }]);

      const notification = paddle.subscriptionCreated(transaction.id, 'sub_gifted_seats');
      expect((await fetch(`${g.url}/api/subscriptions/paddle/webhook`, { method: 'POST', body: notification.raw,
        headers: { 'paddle-signature': notification.signature } })).status).toBe(200);
      await page.reload();
      await step('the seat is billed beside the gift', () => people.getByText('1 of 2 seats').waitFor());
      expect(await plan.locator('.plan-head').innerText()).toMatch(/Team\s+Gifted\s+Seats \$5\/month \+ tax · renews/);
      if (process.env.KARMAX_REVIEW_SCREENSHOT_SEATS) await page.locator('#settings-billing').screenshot({ path: process.env.KARMAX_REVIEW_SCREENSHOT_SEATS });
      // Now someone can be invited into the free seat.
      await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/invitations`, { email: 'second@example.test' });

      const patches = paddle.patches.length;
      await people.getByRole('button', { name: 'Add a seat' }).click();
      await step('the subscription is changed', () => expect.poll(() => paddle.patches.length).toBe(patches + 1));
      expect(paddle.patches.at(-1)).toEqual({ items: [{ price_id: PADDLE.teamSeatPriceId, quantity: 2 }], proration_billing_mode: 'prorated_immediately', on_payment_failure: 'prevent_change' });
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  }, 90_000);

  it('buys storage packs beside a gifted plan: checkout first, then the same subscription', async () => {
    const { user: owner, organization } = await g.owner({ name: 'Gita Gifted', email: 'gita@example.test', password: PASSWORD, organization: 'Gita Studio' });
    await subscriptions.gift(organization.id, 'team', 'user:operator', 'journey-gift-team');
    const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.41' });
    await context.route('https://cdn.paddle.com/**', (route) => route.fulfill({ contentType: 'application/javascript', body: `
      window.Paddle = { Environment: { set() {} }, Checkout: { open() {} },
        Initialize(options) { setTimeout(() => options.eventCallback({ name: 'checkout.completed' }), 50); } };` }));
    try {
      await signIn(context, g.url, owner.email, PASSWORD);
      await step('open Plan & billing', () => page.goto(`${g.url}/${organization.slug}/settings#settings-plan`));
      const plan = page.locator('#org-plan');
      await plan.locator('.plan-head').getByText('Gifted').waitFor();
      // Nothing to remove yet; the first pack is bought at checkout, with the policies accepted.
      expect(await plan.getByRole('button', { name: 'Remove a 100 GB pack' }).isDisabled()).toBe(true);
      await plan.getByRole('button', { name: 'Add a 100 GB pack' }).click();
      const dialog = page.getByRole('dialog', { name: 'Add a 100 GB pack' });
      await step('the checkout dialog opens', () => dialog.waitFor());
      expect(await dialog.innerText()).toContain('100 GB of storage credits for $4/month');
      if (process.env.KARMAX_REVIEW_SCREENSHOT_DIALOG) await page.screenshot({ path: process.env.KARMAX_REVIEW_SCREENSHOT_DIALOG });
      await dialog.getByRole('button', { name: 'Checkout' }).click();
      await step('checkout needs the policies', () => page.getByText('Accept the current policies to continue.').waitFor());
      await dialog.locator('#checkout-policy-acceptance').check();
      await dialog.getByRole('button', { name: 'Checkout' }).click();
      await step('Paddle checkout returns to settings', () => page.waitForURL(/billing=success/));
      const transaction = [...paddle.transactions.values()].at(-1);
      expect(transaction.items).toEqual([{ price: { id: PADDLE.storagePackPriceId }, quantity: 1 }]);
      const acceptances = await g.store.policyAcceptances(owner.id);
      expect(acceptances.find((acceptance: any) => acceptance.checkoutSessionReference === transaction.id)?.commercialTerms)
        .toMatchObject({ planId: null, storagePacks: 1, monthlyTotalPriceCents: 400 });

      const notification = paddle.subscriptionCreated(transaction.id, 'sub_gifted_packs');
      expect((await fetch(`${g.url}/api/subscriptions/paddle/webhook`, { method: 'POST', body: notification.raw,
        headers: { 'paddle-signature': notification.signature } })).status).toBe(200);
      await page.reload();
      await step('the pack is billed beside the gift', () => plan.locator('.plan-head').getByText('Packs $4/month', { exact: false }).waitFor());
      expect(await plan.locator('.plan-head').innerText()).toMatch(/Team\s+Gifted\s+Packs \$4\/month \+ tax · renews/);
      expect(await plan.locator('[data-limit="storage"]').innerText()).toMatch(/of 200 GB\s+−\s+1\s+\+\s+100 GB pack/);
      if (process.env.KARMAX_REVIEW_SCREENSHOT) await page.locator('#settings-billing').screenshot({ path: process.env.KARMAX_REVIEW_SCREENSHOT });

      // The next pack changes that subscription: no second checkout.
      const checkouts = paddle.transactions.size, patches = paddle.patches.length;
      await plan.getByRole('button', { name: 'Add a 100 GB pack' }).click();
      await step('the subscription is changed', () => expect.poll(() => paddle.patches.length).toBe(patches + 1));
      expect(paddle.patches.at(-1)).toEqual({ items: [{ price_id: PADDLE.storagePackPriceId, quantity: 2 }], proration_billing_mode: 'prorated_immediately', on_payment_failure: 'prevent_change' });
      expect(paddle.transactions.size).toBe(checkouts);
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  }, 90_000);
});
