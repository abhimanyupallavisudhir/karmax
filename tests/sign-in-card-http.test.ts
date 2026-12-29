// A bank that signs you in with a card number (wiki features/blind-use § Bank sign-ins): the login names the vault
// card it signs in with, so nobody types the card twice. Only a person links it; an agent fills "card number" or
// "card expiry" (whole, or the characters the bank asks for) on the LOGIN's sites, never fill_payment_card's
// merchants; nobody reveals them, and no answer carries a digit of them.
import { expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway/server.js';
import { Store } from '../src/store/db.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { findFreePortFrom } from '../src/util/ports.js';

it('a login signs in with a linked card: a person links it, an agent types its digits on the login’s sites only, nobody reads them', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-sign-in-card-'));
  const store = await Store.create(':memory:');
  let close: (() => Promise<void>) | undefined;
  try {
    const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
    const vault = new VaultItems(store, broker, home);
    const project = await store.createProject('Bank');
    const task = await store.createTask({ projectId: project.id, title: 'Sign in', workflow: 'just-do', workflowVersion: '1', params: { prompt: '' } });
    const details = { number: '4111111111111234', cvc: '987', expMonth: 7, expYear: 2031 };
    await store.createCard({ id: 'card_debit', provider: 'vault', scope: 'organization', scopeId: 'org_personal', label: 'Debit card',
      cap: 10_000, available: 10_000, createdAt: Date.now(), last4: '1234' });
    const login = await vault.save({ type: 'login', label: 'Northwind Bank', domains: ['northwind.example'], username: '20481357',
      policy: { use: 'auto', reveal: 'auto' }, secrets: { password: 'pw' }, named: [{ name: 'PIN', value: '394817' }] });
    const tokens = new TokenAuthority();
    const gateway = await Gateway.create({ store, broker, bus: new KarmaxBus(), tokens,
      contributions: new ContributionRegistry(), overlays: new Overlays(), client: {} as any, api: { viaParent: async () => undefined, tellParentOf: async () => undefined } as any,
      taskQueue: 'test', staticDir: home, agentInfo: { provider: 'mock', reason: 'sign-in card' }, worlds: new WorldRegistry(),
      paymentRegistry: { forCard: () => ({ retrieveCardDetails: async () => details }) },
    } as any);
    const running = await gateway.listen(await findFreePortFrom(48_700));
    close = running.close;
    const agent = await tokens.mint({ taskId: task.id, projectId: project.id, organizationId: 'org_personal', principal: `task:${task.id}`, profileId: 'test', ceiling: ['*'], grantorCaps: ['*'] });
    const { token: person } = await (await fetch(`${running.url}/api/session`)).json() as any;
    const post = async (route: string, body: unknown, bearer = agent.token) => {
      const response = await fetch(`${running.url}${route}`, { method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as any };
    };
    const items = '/api/vault/items?organizationId=org_personal';

    // Only a person links a card (its number is then typed on the login's sites); an agent may not, even with every capability.
    expect(await post(items, { id: login.id, card: 'card_debit' })).toMatchObject({ status: 403, body: { error: expect.stringMatching(/only a person links/) } });
    expect(await post(items, { id: login.id, card: 'card_nope' }, person)).toMatchObject({ status: 403, body: { error: expect.stringMatching(/no active card/) } });
    expect(await post(items, { id: login.id, card: 'card_debit' }, person)).toMatchObject({ status: 200 });
    expect((await vault.get(login.id))!.card).toBe('card_debit');

    // The tool tells agents the field names, never a value.
    const listed = await (await fetch(`${running.url}/api/vault/items?organizationId=org_personal`, { headers: { authorization: `Bearer ${agent.token}` } })).json() as any[];
    const shown = listed.find((item) => item.id === login.id);
    expect(JSON.stringify(shown)).not.toMatch(/4111|1234|394817/);
    const unknown = await post('/api/vault/fill', { itemId: login.id, field: 'sort code', selector: '#x' });
    expect(unknown).toMatchObject({ status: 200, body: { status: 'not_in_vault', fields: expect.arrayContaining(['password', 'PIN', 'card number', 'card expiry']) } });

    // Filled on the login's sites: the whole number, its last four (one box), the expiry, through the page's own check.
    const typed: Array<{ text: string; expectDomains: string[]; secret: boolean; only: boolean }> = [];
    (gateway as any).fillCredential = async (_taskId: string, args: any) => {
      typed.push({ text: await args.resolveText({}), expectDomains: args.expectDomains, secret: args.secret, only: args.only });
      return 'https://northwind.example';
    };
    const whole = await post('/api/vault/fill', { itemId: login.id, field: 'card number', selector: '#card' });
    const last4 = await post('/api/vault/fill', { itemId: login.id, field: 'Card Number', positions: ['last-3', 'last-2', 'last-1', 'last'], selector: '#card4' });
    const expiry = await post('/api/vault/fill', { itemId: login.id, field: 'card expiry', selector: '#exp' });
    for (const answer of [whole, last4, expiry]) {
      expect(answer).toMatchObject({ status: 200, body: { filled: true, origin: 'https://northwind.example' } });
      expect(JSON.stringify(answer.body)).not.toMatch(/4111|1234|07\/31/);
    }
    expect(typed).toEqual([
      { text: '4111111111111234', expectDomains: ['northwind.example'], secret: true, only: false },
      { text: '1234', expectDomains: ['northwind.example'], secret: true, only: true },
      { text: '07/31', expectDomains: ['northwind.example'], secret: true, only: false },
    ]);

    // Nobody reads it back, not even a person with reveal: the card itself shows its last four.
    for (const bearer of [agent.token, person]) {
      expect(await post('/api/vault/resolve', { itemId: login.id, field: 'card number' }, bearer))
        .toMatchObject({ status: 400, body: { error: expect.stringMatching(/never shown/) } });
    }

    // A card that left the vault stops signing in; the agent hears why, and nothing is typed.
    await store.updateCard('card_debit', { status: 'canceled' });
    const before = typed.length;
    expect(await post('/api/vault/fill', { itemId: login.id, field: 'card number', selector: '#card' }))
      .toMatchObject({ status: 400, body: { error: expect.stringMatching(/no longer in tavya/) } });
    expect(typed).toHaveLength(before);
  } finally {
    await close?.();
    await store.close?.();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
