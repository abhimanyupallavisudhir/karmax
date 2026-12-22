// A Free organization buys $10 credit packs in the real console (owner's
// decision, 2026-12-21/22; SPEC §16.2): Plan & billing offers Buy $10 packs
// where it shows the credits, the dialog opens a checkout of its own (no
// subscription), and once Paddle has the payment the credits show and count.
// Storage packs stay with a plan. Screens: node design/billing/shoot-free-credit.cjs.
import { expect, it, vi } from 'vitest';
import { chromium } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService } from '../src/platform/authorization.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { WorldRegistry } from '../src/world/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { SubscriptionBillingService } from '../src/billing/subscriptions.js';
import { PaddleSubscriptionProvider, type PaddleRuntimeConfig } from '../src/billing/paddle.js';
import { ComputeTopUps } from '../src/billing/compute-topups.js';
import { IdentityService } from '../src/auth/identity.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { MANAGED_COMPUTE, WorldProviderConnectionService } from '../src/world/connections.js';
import { computeCredit } from '../src/world/managed-compute.js';

const config: PaddleRuntimeConfig = { environment: 'sandbox', apiKey: 'pdl_sdbx_apikey_test', webhookSecret: 'pdl_ntfset_test',
  clientToken: 'test_token', individualPriceId: 'pri_individual', teamBasePriceId: 'pri_team', teamSeatPriceId: 'pri_seat',
  storagePackPriceId: 'pri_storage', computePackPriceId: 'pri_compute', computePackProductId: 'pro_compute' };

it('lets a Free organization buy $10 packs at a checkout of their own and spend them, and keeps storage packs with a plan', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'free-credit-browser-'));
  const port = await findFreePortFrom(48880);
  const identity = await IdentityService.open(':memory:', { baseURL: `http://127.0.0.1:${port}` });
  const user = await identity.createUser({ name: 'Free owner', email: 'free-owner@example.test', password: 'long-fixture-password' });
  const store = await Store.create(':memory:', { hosted: true });
  const org = await store.createOrganization({ name: 'Free workspace', ownerUserId: user.id });
  // Paddle: credit-pack checkouts (POST /transactions) and reading them back.
  const transactions: any[] = [];
  const fetcher = vi.fn(async (url: any, init: any) => {
    const parsed = new URL(String(url));
    if (init.method === 'POST' && parsed.pathname === '/transactions') {
      const body = JSON.parse(init.body);
      const subtotal = body.items.reduce((sum: number, i: any) => sum + Number(i.price.unit_price.amount) * i.quantity, 0);
      const transaction = { id: `txn_free${transactions.length + 1}`, status: 'ready', origin: 'api', custom_data: body.custom_data, items: body.items, body,
        details: { totals: { subtotal: String(subtotal), tax: String(subtotal * 0.18), total: String(subtotal * 1.18), grand_total: String(subtotal * 1.18), currency_code: 'USD' } } };
      transactions.push(transaction);
      return Response.json({ data: transaction }, { status: 201 });
    }
    const found = transactions.find((transaction) => parsed.pathname === `/transactions/${transaction.id}`);
    if (found && init.method === 'GET') return Response.json({ data: found });
    return Response.json({ error: { code: 'not_found' } }, { status: 404 });
  });
  const billing = new SubscriptionBillingService(store, new PaddleSubscriptionProvider(() => config, fetcher as any), true);
  const computeTopUps = new ComputeTopUps(store, billing, { offered: async () => true });
  const providerConnections = new WorldProviderConnectionService(store, new CredentialBroker(new Vault(path.join(directory, 'vault'))),
    { check: async () => {}, limits: async () => ({}) });
  await providerConnections.save({ organizationId: MANAGED_COMPUTE, provider: 'e2b', apiKey: 'operator-key', config: {} });
  const worlds = new WorldRegistry(), tokens = new TokenAuthority();
  const client = { workflow: { getHandle: () => ({ query: async () => [] }) } } as any;
  const api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: directory });
  const authorization = await AuthorizationService.create(store);
  await authorization.bootstrapOrganizationOwner('system:test', user.id, org.id);
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, hosted: true, identity,
    authorization, subscriptions: billing, computeTopUps, providerConnections,
    taskQueue: 'test', staticDir: path.resolve('web'), bus: new KarmaxBus(), contributions: new ContributionRegistry(),
    overlays: new Overlays(), agentInfo: { provider: 'mock', reason: 'free credit browser test' } });
  const server = await gateway.listen(port);
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    expect((await page.request.post(`${server.url}/api/auth/sign-in/email`, {
      headers: { origin: server.url, 'x-forwarded-for': '192.0.2.182' }, data: { email: user.email, password: 'long-fixture-password' },
    })).status()).toBe(200);
    await page.goto(`${server.url}/${org.slug}/settings#settings-billing`);
    const plan = page.locator('#org-plan');
    const buy = plan.getByRole('button', { name: 'Buy $10 packs' });
    await buy.waitFor({ timeout: 10_000 });
    await page.getByRole('button', { name: 'Close setup guide' }).click();
    expect(await plan.locator('.plan-head').innerText()).toMatch(/^Free/);
    expect(await plan.locator('[data-limit="compute"]').innerText()).toMatch(/None\s+Buy \$10 packs/);
    // Storage packs stay with a plan: no stepper on Free.
    expect(await plan.locator('[data-limit="storage"] .pack-stepper').count()).toBe(0);

    // The dialog: a checkout of its own (tax shown there), its policies accepted.
    await buy.click();
    const dialog = page.locator('.credit-dialog');
    await dialog.getByText('$10.00 + tax, shown at checkout').waitFor();
    await dialog.getByRole('button', { name: 'One more' }).click();
    await dialog.getByText('$20.00 + tax, shown at checkout').waitFor();
    await dialog.locator('#credit-policy-acceptance').check();
    await page.route('**/billing/checkout**', (route) => route.fulfill({ contentType: 'text/html', body: '<title>Paddle checkout</title>' }));
    await dialog.getByRole('button', { name: 'Checkout' }).click();
    await page.waitForURL(/\/billing\/checkout\?.*_ptxn=txn_free1/);
    expect(transactions).toHaveLength(1);
    expect(transactions[0].body).toMatchObject({ collection_mode: 'automatic',
      items: [{ quantity: 2, price: { product_id: 'pro_compute', unit_price: { amount: '1000', currency_code: 'USD' }, tax_mode: 'external' } }] });
    const [row] = await store.computeTopUps(org.id);
    expect(row).toMatchObject({ state: 'pending', method: 'checkout', packs: 2, amountCents: 2_000, transactionId: 'txn_free1' });
    expect(row!.subscriptionId).toBeUndefined();
    // The policies were accepted for this purchase, as at any checkout.
    expect(await store.db.prepare("SELECT checkoutSessionReference FROM policy_acceptances WHERE organizationId=? AND context='checkout'").get(org.id))
      .toMatchObject({ checkoutSessionReference: row!.id });

    // Paddle has the payment: the minute's settle credits it once; no subscription was made.
    transactions[0].status = 'completed';
    await computeTopUps.run();
    expect((await computeCredit(store, org.id)).topUpMicros).toBe(20_000_000);
    expect(await billing.current(org.id)).toMatchObject({ plan: 'free', status: 'none' });
    await store.recordUsage({ id: 'usage:e2b:free-browser', organizationId: org.id, provider: 'e2b', kind: 'world.active', quantity: 600,
      unit: 'second', costMicros: 1_600_000, startedAt: Date.now() - 700_000, endedAt: Date.now() - 100_000, fundingSource: 'managed' });
    await page.goto(`${server.url}/${org.slug}/settings?billing=credit#settings-billing`);
    await plan.locator('[data-limit="compute"]').getByText('of $20.00').waitFor({ timeout: 10_000 });
    expect(await plan.locator('[data-limit="compute"]').innerText()).toMatch(/\$3\.20\s+of \$20\.00 this month\s+Buy \$10 packs/);
    await plan.getByRole('button', { name: /^tavya credits/ }).click();
    const info = await plan.locator('#plan-info-compute').innerText();
    expect(info).toMatch(/Packs\s+\$16\.80\s+expires/);
    expect(info).not.toMatch(/with Free|Renews|This month/);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    await server.close();
    await identity.close();
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 90_000);
