// fill_payment_card into a person's own browser (wiki features/payments § Paying in a person's browser):
// the real gateway route (POST /api/payments/requests/:id/fill), the real PersonBrowser, BudgetService and the
// vault-card rail, and a stand-in for the browser (the extension, or tavya's browser on the person's computer: one
// command layer) on the other end of the hub. What it pins:
// - the reservation's checks are the agent's own browser's (this task's, granted, at most three fills);
// - whose browser: only a person who may see the card (its owner, or who manages the organization's payments);
//   refused before anything is read from the rail or sent;
// - the checkout tab's page must be on the spend's merchant; a field in another site's card frame is checked
//   against that frame's own origin as it is written;
// - nobody is asked about the card fields (an older browser's own ask is answered at once);
// - the number and CVC reach the browser only once a field was found fillable, and never an answer, the browser
//   log, an audit row, kv or stdout;
// - an extension too old to type values is told so;
// - a dropdown (Tello's Month 01…12 and Year 2026…2046, tavya-error 94a3a037240a7e17) gets the option showing the
//   card's detail, from the options the browser's check read; an older browser that refuses one is told to update.
// The real thing (relay + Chromium, a cross-site card frame): tests/computer-browser.browser.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway/server.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { BudgetService, PaymentRegistry, VaultCardProvider } from '../src/autonomy/payments.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService, organizationScope } from '../src/platform/authorization.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { setRolloutStage } from '../src/platform/early-access.js';
import { storeBackends } from './helpers/store-backends.js';
import type { Store } from '../src/store/db.js';

const CARD = { number: '4000056655665556', cvc: '9143', expMonth: 3, expYear: 2032 };
type Command = { name: string; args: Record<string, unknown>; approved?: unknown };

const printed: string[] = [];
beforeEach(() => {
  printed.length = 0;
  for (const method of ['log', 'warn', 'error', 'info'] as const)
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { printed.push(args.map(String).join(' ')); });
});
afterEach(() => { vi.restoreAllMocks(); });

describe.each(storeBackends)('fill_payment_card in a person’s own browser ($name)', ({ open }) => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  async function setup() {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'person-browser-card-'));
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const store: Store = await open();
    cleanups.push(() => store.close());
    store.connectUserNames(async () => [{ id: 'ada', name: 'Ada' }, { id: 'boss', name: 'Boss' }] as any);
    await setRolloutStage(store, 'person-browser', 'on');
    const org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'boss' })).id;
    await store.setOrganizationMembership(org, 'boss', 'owner');
    await store.setOrganizationMembership(org, 'ada', 'member');
    const project = await store.createProject('Shop', {}, org);
    await store.setSettings(project.id, 'payments', { budget: null });
    const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
    const registry = new PaymentRegistry(store);
    const rail = new VaultCardProvider(store, broker);
    registry.register(rail);
    const retrieved = vi.spyOn(rail, 'retrieveCardDetails');
    const card = await rail.provisionCard({ scope: 'organization', scopeId: org, label: 'Company card', cap: 50_000, details: CARD } as any);
    const tokens = new TokenAuthority();
    const authorization = await AuthorizationService.create(store);
    // Boss manages the organization's payments (payment:write: a Super-administrator); Ada is a member.
    await authorization.grant('system', { principalId: 'user:boss', scopeKey: organizationScope(org), profileId: 'superadmin' } as any);
    const gateway = await Gateway.create({ store, broker, bus: new KarmaxBus(), tokens, authorization, payments: registry, paymentRegistry: registry,
      contributions: new ContributionRegistry(), overlays: new Overlays(), client: {} as any,
      api: { viaParent: async () => undefined, tellParentOf: async () => undefined } as any,
      taskQueue: 'test', staticDir: home, agentInfo: { provider: 'mock', reason: 'person browser card' }, worlds: new WorldRegistry(),
    } as any);
    const running = await gateway.listen(await findFreePortFrom(48_900));
    cleanups.push(() => running.close());

    // The browser, standing in: a checkout on shop.example.com whose card boxes are in pay.vendor.test's frame.
    const sent: Command[] = [];
    const frames: Record<string, string> = { n: 'https://pay.vendor.test', e: 'https://pay.vendor.test', c: 'https://pay.vendor.test', own: 'https://checkout.shop.example.com',
      mm: 'https://checkout.shop.example.com', yy: 'https://checkout.shop.example.com' };
    // Tello's dropdowns: Month 01…12 (values 1…12), Year 2026…2046.
    const dropdowns: Record<string, Array<{ value: string; text: string }>> = {
      mm: [{ value: '', text: 'Month' }, ...Array.from({ length: 12 }, (_, i) => ({ value: String(i + 1), text: String(i + 1).padStart(2, '0') }))],
      yy: [{ value: '', text: 'Year' }, ...Array.from({ length: 21 }, (_, i) => ({ value: String(2026 + i), text: String(2026 + i) }))],
    };
    let top = 'https://checkout.shop.example.com/pay';
    // Tello's checkout as take_snapshot reads it (Chrome's tree): a native <select> is a combobox with a MenuListPopup
    // of options; a text field that suggests as you type is a combobox too, with none.
    const snapshotText = ['uid=1 RootWebArea "Checkout"', '  uid=n combobox "Card number"', '  uid=mm combobox "Month"', '    uid=3 MenuListPopup',
      '      uid=4 option "Month" selected', '      uid=5 option "01"', '  uid=yy combobox "Year"', '    uid=7 MenuListPopup', '      uid=8 option "2026"',
      '  uid=c textbox "CVV"', '  uid=e textbox "MM/YY"'].join('\n');
    const written: Record<string, string> = {};
    const browsers = new Map<string, any>();
    const browser = (userId: string, credentials = true, selects = true) => {
      const connection = { id: `c-${userId}`, userId, grantId: `g-${userId}`, kind: 'computer', app: 'cli', device: { id: `d-${userId}`, browser: 'Chrome', version: credentials ? '1.11.1' : '1.2.0' },
        pages: new Set<string>(), attached: new Map(), learned: new Set<string>(), decides: true, credentials, selects, focused: true, pending: new Map(), alive: true, lastHeard: Date.now(),
        connectedAt: Date.now(), policy: { version: 0, json: '', acked: 0, waiters: [] }, ws: { readyState: 1 } };
      browsers.set(userId, connection);
      return connection;
    };
    const hub = (gateway as any).browserHub;
    Object.assign(hub, {
      pick: (userId: string) => browsers.get(userId),
      online: (userId: string) => browsers.has(userId) ? [browsers.get(userId)] : [],
      holdingKind: () => undefined,
      whenOnline: async () => false,
      pushPolicy: (connection: any, policy: unknown) => { connection.policy.json = JSON.stringify(policy); connection.policy.version++; connection.policy.acked = connection.policy.version; return connection.policy.version; },
      policyHeld: async () => true,
      commandOn: async (connection: any, command: Command) => {
        sent.push({ name: command.name, args: { ...command.args }, ...(command.approved ? { approved: command.approved } : {}) });
        const page = { page_id: 1, url: top, title: 'Checkout', site: new URL(top).hostname };
        // Tello's checkout as take_snapshot reads it: Month and Year are dropdowns (comboboxes).
        if (command.name === 'take_snapshot') return { ok: true, data: { ...page, snapshot: snapshotText } };
        if (command.name !== 'fill_credential') return { ok: true, data: page };
        // A card box asks as a purchase until it is approved (classify.js: a payment card field).
        if (!command.approved) return { ok: false, error: 'asks', code: 'needs_approval', kind: 'purchase', label: 'Card number', site: page.site, error_why: 'a payment card field' };
        const origin = frames[String(command.args.uid)]!;
        const domains = command.args.domains as string[];
        if (!domains.some((d) => new URL(origin).hostname === d || new URL(origin).hostname.endsWith(`.${d}`)))
          return { ok: false, error: `Refused: the field is on ${origin}`, code: 'origin_mismatch', origin };
        const options = dropdowns[String(command.args.uid)];
        // A browser before `selects` writes text fields only (driver.js WRITE_SECRET).
        if (options && !connection.selects) return { ok: false, error: 'That element is not a text field.', code: 'bad_request' };
        if (typeof command.args.value !== 'string') return { ok: true, data: { ...page, checked: true, origin, ...(options ? { options } : {}) } };
        if (options && !options.some((o) => o.value === command.args.value)) return { ok: false, error: 'That dropdown has no option with the value tavya sent.', code: 'bad_request' };
        written[String(command.args.uid)] = command.args.value;
        return { ok: true, data: { ...page, filled: true, origin, ...(command.args.secret ? { masked: true } : {}) } };
      },
    });

    const task = async (userId: string) => store.createTask({ projectId: project.id, title: 'Buy the plan', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: '' }, createdBy: { kind: 'user', userId } });
    const tokenFor = async (taskId: string) => (await tokens.mint({ taskId, projectId: project.id, organizationId: org, principal: `task:${taskId}`,
      profileId: 'test', ceiling: ['*'], grantorCaps: ['*'] })).token;
    const spend = async (taskId: string, merchant = 'shop.example.com') => {
      const granted = await new BudgetService(store, registry).request({ projectId: project.id, taskId, organizationId: org, capabilities: ['use-card:*'] },
        { amount: 685, cardId: card.id, merchant, why: 'the plan' });
      expect(granted).toMatchObject({ status: 'granted' });
      return granted.requestId!;
    };
    const pay = async (taskId: string, requestId: string, body: Record<string, unknown>) => {
      const response = await fetch(`${running.url}/api/payments/requests/${requestId}/fill`, { method: 'POST',
        headers: { authorization: `Bearer ${await tokenFor(taskId)}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const text = await response.text();
      return { status: response.status, text, body: JSON.parse(text) };
    };
    const snapshot = async (taskId: string) => {
      const response = await fetch(`${running.url}/api/person-browser`, { method: 'POST',
        headers: { authorization: `Bearer ${await tokenFor(taskId)}`, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'take_snapshot' }) });
      expect(response.status).toBe(200);
    };
    return { store, gateway, sent, written, browser, task, spend, pay, snapshot, retrieved, setTop: (url: string) => { top = url; },
      setYears: (from: number) => { dropdowns.yy = Array.from({ length: 5 }, (_, i) => ({ value: String(from + i), text: String(from + i) })); } };
  }

  const FIELDS = { fields: { number: 'n', expiry: 'e', cvc: 'c' } };

  async function nowhere(f: Awaited<ReturnType<typeof setup>>, answers: string[]) {
    for (const value of [CARD.number, CARD.cvc]) {
      for (const text of answers) expect(text).not.toContain(value);
      expect(JSON.stringify(await (f.gateway as any).personBrowser.log('boss', 500))).not.toContain(value);
      expect(JSON.stringify(await f.store.auditRecent(2000))).not.toContain(value);
      expect(JSON.stringify(await f.store.kvEntries(''))).not.toContain(value);
      expect(printed.join('\n')).not.toContain(value);
    }
  }

  it('types the card into the card frame of the merchant’s checkout: checked against that frame, nobody asked, nothing leaked', async () => {
    const f = await setup();
    f.browser('boss');
    const own = await f.task('boss');
    const answer = await f.pay(own.id, await f.spend(own.id), FIELDS);
    expect(answer.status, answer.text).toBe(200);
    expect(answer.body).toMatchObject({ status: 'done', filled: true, origin: 'https://checkout.shop.example.com', fields: ['number', 'expiry', 'cvc'], masked: true });
    expect(f.written).toEqual({ n: CARD.number, e: '03/32', c: CARD.cvc });
    // Per field: the merchant first; the frame's own origin next (learned from the browser's refusal); then the value.
    // An older browser asks about each card field itself: tavya answers it at once, never with a card.
    const number = f.sent.filter((s) => s.args.uid === 'n').map((s) => [s.args.domains, s.args.value === undefined ? 'check' : 'write', !!s.approved]);
    expect(number).toEqual([[['shop.example.com'], 'check', false], [['shop.example.com'], 'check', true],
      [['pay.vendor.test'], 'check', false], [['pay.vendor.test'], 'check', true], [['pay.vendor.test'], 'write', true]]);
    expect(f.sent.find((s) => s.args.uid === 'n' && s.args.value !== undefined)!.args.secret).toBe(true);
    expect(f.sent.find((s) => s.args.uid === 'e' && s.args.value !== undefined)!.args.secret).toBe(false);
    // No card for anyone.
    expect(await (f.gateway as any).elicitations().records(own.id)).toEqual([]);
    expect((await (f.gateway as any).personBrowser.log('boss')).filter((e: any) => e.outcome === 'approved').every((e: any) => e.spend)).toBe(true);
    await nowhere(f, [answer.text]);
  });

  it('picks the card’s month and year in Tello’s dropdowns, from the options the browser read', async () => {
    const f = await setup();
    f.browser('boss');
    const own = await f.task('boss');
    const answer = await f.pay(own.id, await f.spend(own.id), { fields: { number: 'n', expMonth: 'mm', expYear: 'yy', cvc: 'c' } });
    expect(answer.body).toMatchObject({ status: 'done', fields: ['number', 'exp_month', 'exp_year', 'cvc'] });
    expect(f.written).toEqual({ n: CARD.number, mm: '3', yy: '2032', c: CARD.cvc });
    await nowhere(f, [answer.text]);
  });

  it('a dropdown with no option for the card, or a browser too old to fill one: said, with what was typed before', async () => {
    const f = await setup();
    f.browser('boss', true, false);
    const own = await f.task('boss');
    const old = await f.pay(own.id, await f.spend(own.id), { fields: { number: 'n', expMonth: 'mm', expYear: 'yy', cvc: 'c' } });
    expect(old.body).toMatchObject({ status: 'refused', code: 'update_browser', field: 'exp_month', filled_fields: ['number'] });
    expect(old.body.reason).toMatch(/too old to fill a dropdown.*1\.15\.0/);
    // The task waits for a browser that writes dropdowns (its hello says `selects`): the person's step is "Update", ticked by that hello only.
    const waits = await f.store.kvEntries(`person-device:wait:boss:computer-browser:${own.id}`);
    expect(waits.map((row) => JSON.parse(row.value))).toEqual([expect.objectContaining({ minVersion: '1.15.0', capabilities: ['selects'], feature: 'fill_payment_card' })]);
    expect(f.written).toEqual({ n: CARD.number });
    f.browser('boss');
    for (const key of Object.keys(f.written)) delete f.written[key];
    f.setYears(2040);
    const none = await f.pay(own.id, await f.spend(own.id), { fields: { number: 'n', expMonth: 'mm', expYear: 'yy', cvc: 'c' } });
    expect(none.body).toMatchObject({ status: 'refused', code: 'bad_request', field: 'exp_year', filled_fields: ['number', 'exp_month'] });
    expect(none.body.reason).toBe('None of that dropdown’s options is the card’s expiry year.');
    expect(f.written).toEqual({ n: CARD.number, mm: '3' });
    await nowhere(f, [old.text, none.text]);
  });

  it('a browser too old for dropdowns, on a checkout whose snapshot shows them: refused before anything is typed', async () => {
    // tavya-error via admin-docs #12: Tello's number was typed, then the Month dropdown refused, and that typed number
    // held the spend until a person checked the statement. The agent's snapshot already said Month and Year are dropdowns.
    const f = await setup();
    f.browser('boss', true, false);
    const own = await f.task('boss');
    await f.snapshot(own.id);
    const old = await f.pay(own.id, await f.spend(own.id), { fields: { number: 'n', expMonth: 'mm', expYear: 'yy', cvc: 'c' } });
    expect(old.body).toMatchObject({ status: 'refused', code: 'update_browser' });
    expect(old.body.filled_fields).toBeUndefined();
    expect(old.body.reason).toMatch(/too old to fill a dropdown.*1\.15\.0/);
    // Nothing typed, nothing even checked: the card was never read.
    expect(f.written).toEqual({});
    expect(f.sent.filter((s) => s.name === 'fill_credential')).toEqual([]);
    expect(f.retrieved).not.toHaveBeenCalled();
    const waits = await f.store.kvEntries(`person-device:wait:boss:computer-browser:${own.id}`);
    expect(waits.map((row) => JSON.parse(row.value))).toEqual([expect.objectContaining({ minVersion: '1.15.0', capabilities: ['selects'], feature: 'fill_payment_card' })]);
    // Updated, the same fill goes through.
    f.browser('boss');
    const paid = await f.pay(own.id, await f.spend(own.id), { fields: { number: 'n', expMonth: 'mm', expYear: 'yy', cvc: 'c' } });
    expect(paid.body).toMatchObject({ status: 'done', fields: ['number', 'exp_month', 'exp_year', 'cvc'] });
    expect(f.written).toEqual({ n: CARD.number, mm: '3', yy: '2032', c: CARD.cvc });
    await nowhere(f, [old.text, paid.text]);
  });

  it('a text field the snapshot calls a combobox (it suggests as you type) is no dropdown: an older browser still types the card', async () => {
    const f = await setup();
    f.browser('boss', true, false);
    const own = await f.task('boss');
    await f.snapshot(own.id);
    const answer = await f.pay(own.id, await f.spend(own.id), FIELDS);
    expect(answer.body).toMatchObject({ status: 'done', fields: ['number', 'expiry', 'cvc'] });
    expect(f.written).toEqual({ n: CARD.number, e: '03/32', c: CARD.cvc });
    await nowhere(f, [answer.text]);
  });

  it('refuses a checkout tab that is not on the spend’s merchant: nothing typed, the card not even read', async () => {
    const f = await setup();
    f.browser('boss');
    const own = await f.task('boss');
    f.setTop('https://shop-example.evil.test/pay');
    const answer = await f.pay(own.id, await f.spend(own.id), FIELDS);
    expect(answer.body).toMatchObject({ status: 'refused', code: 'not_merchant', field: 'number' });
    expect(answer.body.reason).toMatch(/not shop\.example\.com/);
    expect(f.written).toEqual({});
    expect(f.retrieved).not.toHaveBeenCalled();
    await nowhere(f, [answer.text]);
  });

  it('whose browser: a member who cannot see the organization’s card is refused before anything is read or sent', async () => {
    const f = await setup();
    f.browser('ada');
    const adas = await f.task('ada');
    const answer = await f.pay(adas.id, await f.spend(adas.id), FIELDS);
    expect(answer.body).toMatchObject({ status: 'refused', code: 'not_theirs' });
    expect(answer.body.reason).toMatch(/Ada can’t see this card themselves.*fill_payment_card with selectors/);
    expect(f.sent).toEqual([]);
    expect(f.retrieved).not.toHaveBeenCalled();
  });

  it('the reservation decides as for the agent’s own browser: another task’s, or a fourth fill, is refused', async () => {
    const f = await setup();
    f.browser('boss');
    const own = await f.task('boss');
    const other = await f.task('boss');
    const requestId = await f.spend(own.id);
    expect((await f.pay(other.id, requestId, FIELDS)).status).toBe(404);
    for (let i = 0; i < 3; i++) expect((await f.pay(own.id, requestId, FIELDS)).body).toMatchObject({ status: 'done' });
    const fourth = await f.pay(own.id, requestId, FIELDS);
    expect(fourth.status).toBe(409);
    expect(fourth.body.error).toMatch(/attempt limit/);
    // Uids are needed for the number, the CVC and an expiry.
    expect((await f.pay(own.id, await f.spend(own.id), { fields: { number: 'n', cvc: 'c' } })).status).toBe(400);
  });

  it('a browser too old to type values is told to update; nothing is read or sent to be typed', async () => {
    const f = await setup();
    f.browser('boss', false);
    const own = await f.task('boss');
    const answer = await f.pay(own.id, await f.spend(own.id), FIELDS);
    expect(answer.body).toMatchObject({ status: 'refused', code: 'update_extension' });
    expect(f.sent).toEqual([]);
    expect(f.retrieved).not.toHaveBeenCalled();
  });
});
