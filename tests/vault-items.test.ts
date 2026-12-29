import { memoryTransaction } from './helpers/memory-transaction.js';
import { Store } from '../src/store/db.js';
import { VAULT_USAGE_HALF_LIFE_MS } from '../src/util/vault-usage.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { WebSocketServer } from 'ws';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import {
  VaultItems,
  VaultItemStore,
  totpCode,
  itemCaps,
  domainMatches,
  hostWords,
  searchVaultItems,
  relatedVaultItems,
  itemHandle,
  removeTurnKeys,
  removeLegacyKeyCopies,
  credentialUseText,
  deliveredAtTurnStart,
  turnKeyDirectory,
  sweepTurnKeys,
  fieldNames,
  fieldKeyOf,
  cardFieldOf,
} from '../src/autonomy/vault-items.js';
import { fillViaCdp } from '../src/autonomy/fill.js';

function memStore(): VaultItemStore & { audit: any[] } {
  const kv = new Map<string, string>();
  const audit: any[] = [];
  return {
    transaction: memoryTransaction(kv, audit),
    kvGet: (k) => kv.get(k),
    kvSet: (k, v) => void kv.set(k, v),
    appendAudit: (e) => audit.push(e),
    audit,
  };
}

function makeService(organizationId?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-vault-items-'));
  const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
  const store = memStore();
  const items = new VaultItems(store, broker, path.join(dir, 'state'), organizationId);
  return { items, broker, store, dir };
}

describe('TOTP (RFC 6238)', () => {
  // RFC 6238 Appendix B vectors: ASCII secret "12345678901234567890",
  // SHA-1, 8 digits. Base32 of that secret:
  const SEED = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  it('matches the RFC test vectors (8 digits via otpauth URI)', () => {
    const uri = (t: number) => totpCode(`otpauth://totp/x?secret=${SEED}&digits=8`, t * 1000);
    expect(uri(59)).toBe('94287082');
    expect(uri(1111111109)).toBe('07081804');
    expect(uri(1234567890)).toBe('89005924');
    expect(uri(20000000000)).toBe('65353130');
  });
  it('rejects HOTP instead of silently generating a time-based code', () => {
    expect(() => totpCode(`otpauth://hotp/x?secret=${SEED}&counter=1`)).toThrow(/Only TOTP/);
  });
  it('defaults to 6 digits for a bare base32 seed', () => {
    expect(totpCode(SEED, 59 * 1000)).toBe('287082');
  });
});

describe('vault items: CRUD + write-only secrets', () => {
  it('stores metadata in kv and secrets in the vault, never echoing them', async () => {
    const { items, broker } = makeService();
    const saved = (await items.save({
      type: 'login',
      label: 'GitHub (alice)',
      domains: ['github.com'],
      username: 'alice',
      secrets: { password: 'hunter2', totp: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' },
    }));
    expect(saved.fields.sort()).toEqual(['password', 'totp']);
    expect(JSON.stringify(saved)).not.toContain('hunter2');
    expect(await broker.hasHandle(itemHandle(saved.id, 'password'))).toBe(true);
    // update without secrets keeps the stored ones
    const updated = (await items.save({ id: saved.id, type: 'login', label: 'GitHub — alice' }));
    expect(updated.fields.sort()).toEqual(['password', 'totp']);
    expect((await items.resolveField(updated, 'password', { mode: 'reveal' }))).toBe('hunter2');
    // delete removes the vault handles too
    (await items.delete(saved.id));
    expect((await items.get(saved.id))).toBeUndefined();
    expect(await broker.hasHandle(itemHandle(saved.id, 'password'))).toBe(false);
  });

  it('computes a live TOTP code from the stored seed (never returning the seed)', async () => {
    const { items } = makeService();
    const item = (await items.save({ type: 'login', label: 'x', secrets: { totp: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' } }));
    expect((await items.totp(item, {}))).toMatch(/^\d{6}$/);
  });
});

describe('a login’s named fields: a PIN, a memorable word, a customer number (wiki features/blind-use § Bank sign-ins)', () => {
  it('stores each value in the vault under its own handle, the item keeping only names and whether each is secret', async () => {
    const { items, broker } = makeService();
    const saved = await items.save({ type: 'login', label: 'Northwind Bank', domains: ['northwind.example'], username: '20481357',
      secrets: { password: 'pw' }, named: [{ name: 'PIN', value: '394817' }, { name: 'Memorable word', value: 'Kensington' },
        { name: 'Customer number', value: '20481357', secret: false }] });
    expect(saved.named).toEqual([{ name: 'PIN', secret: true }, { name: 'Memorable word', secret: true }, { name: 'Customer number', secret: false }]);
    expect(JSON.stringify(saved)).not.toMatch(/394817|Kensington/);
    expect(fieldNames(saved)).toEqual(['password', 'PIN', 'Memorable word', 'Customer number']);
    // Asked for in any case, by name.
    expect(fieldKeyOf(saved, 'pin')).toBe('named:pin');
    expect(await items.resolveField(saved, 'named:pin', { mode: 'use' })).toBe('394817');
    expect(await broker.hasHandle(itemHandle(saved.id, 'named:memorable word'))).toBe(true);
    // A person's save changes only the fields it names: a new value, a flag, a removal.
    const edited = await items.save({ id: saved.id, type: 'login', named: [{ name: 'pin', value: '111111' }, { name: 'Customer number', secret: true },
      { name: 'Memorable word', remove: true }] });
    expect(edited.named).toEqual([{ name: 'pin', secret: true }, { name: 'Customer number', secret: true }]);
    expect(await items.resolveField(edited, 'named:pin', { mode: 'use' })).toBe('111111');
    expect(await broker.hasHandle(itemHandle(saved.id, 'named:memorable word'))).toBe(false);
    // Deleting the item deletes them.
    await items.delete(saved.id);
    expect(await broker.hasHandle(itemHandle(saved.id, 'named:pin'))).toBe(false);
  });

  it('a password manager’s snapshot replaces them all; names are checked; only a login holds them', async () => {
    const { items } = makeService();
    const saved = await items.save({ type: 'login', label: 'Bank', named: [{ name: 'PIN', value: '1234' }, { name: 'Memorable word', value: 'x' }] });
    const synced = await items.save({ id: saved.id, type: 'login', replaceSecrets: true, secrets: { password: 'pw' },
      named: [{ name: 'PIN', value: '5678', secret: true }, { name: 'Branch', value: 'Leeds', secret: false }] });
    expect(synced.named).toEqual([{ name: 'PIN', secret: true }, { name: 'Branch', secret: false }]);
    await expect(items.save({ type: 'login', label: 'b', named: [{ name: 'password', value: 'x' }] })).rejects.toThrow(/built-in field/);
    await expect(items.save({ type: 'login', label: 'b', named: [{ name: 'PIN', value: '1' }, { name: 'pin', value: '2' }] })).rejects.toThrow(/twice/);
    await expect(items.save({ type: 'api-key', label: 'k', secrets: { secret: 's' }, named: [{ name: 'PIN', value: '1' }] })).rejects.toThrow(/only a login/);
  });

  it('a sign-in card adds "card number" and "card expiry" by name, unless the login has its own', async () => {
    const { items } = makeService();
    const saved = await items.save({ type: 'login', label: 'Bank', card: 'card_1', named: [{ name: 'Card number', value: '4111111111111111' }] });
    expect(fieldNames(saved)).toEqual(['Card number', 'card expiry']);
    expect(cardFieldOf(saved, 'card expiry')).toBe('card expiry');
    // Its own field wins over the card's.
    expect(cardFieldOf(saved, 'card number')).toBeUndefined();
    const unlinked = await items.save({ id: saved.id, type: 'login', card: null });
    expect(fieldNames(unlinked)).toEqual(['Card number']);
  });
});

describe('a login’s sites: never a domain many people’s sites share (#1798)', () => {
  it('refuses one typed by hand, in words the save form shows', async () => {
    const { items } = makeService();
    for (const domain of ['github.io', 'vercel.app', 'pages.dev', 'herokuapp.com', 'com', 'co.uk', '*.github.io', 'https://github.io/'])
      await expect(items.save({ type: 'login', label: 'Pages', domains: [domain], secrets: { password: 'p' } }), domain)
        .rejects.toThrow(/is shared by many people’s sites, so tavya would type this login on all of them\. Name your own site instead \(e\.g\. yours\./);
    expect(await items.list()).toEqual([]);
  });

  it('keeps one person’s site there, and names a site by its host however it was typed', async () => {
    const { items } = makeService();
    expect((await items.save({ type: 'login', label: 'Mine', domains: ['alice.github.io'], secrets: { password: 'p' } })).domains).toEqual(['alice.github.io']);
    expect((await items.save({ type: 'login', label: 'GitHub', domains: ['https://GitHub.com/login', '*.example.com', 'github.com'], secrets: { password: 'p' } })).domains)
      .toEqual(['github.com', 'example.com']);
    expect((await items.save({ type: 'login', label: 'Local', domains: ['localhost', '127.0.0.1', 'intranet'], secrets: { password: 'p' } })).domains)
      .toEqual(['localhost', '127.0.0.1', 'intranet']);
  });

  it('drops one another password manager supplies (its sync goes on), and keeps one stored before as it is', async () => {
    const { items, store } = makeService();
    const synced = await items.save({ type: 'login', label: 'Synced', domains: ['github.io', 'alice.github.io'], secrets: { password: 'p' },
      provenance: { source: 'import:bitwarden', externalId: 'bw-1' } });
    expect(synced.domains).toEqual(['alice.github.io']);
    // An item saved before the check: its other edits still save, its shared site unchanged (a fill refuses it).
    const legacy = await items.save({ type: 'login', label: 'Old', domains: ['alice.github.io'], secrets: { password: 'p' } });
    const key = (items as any).itemsKey as string;
    const index = JSON.parse(String(await store.kvGet(key))) as Array<{ id: string; domains?: string[] }>;
    index.find((item) => item.id === legacy.id)!.domains = ['github.io'];
    await store.kvSet(key, JSON.stringify(index));
    expect((await items.get(legacy.id))?.domains).toEqual(['github.io']);
    expect((await items.save({ id: legacy.id, label: 'Old pages', domains: ['github.io'], tags: ['web'] })).domains).toEqual(['github.io']);
    await expect(items.save({ id: legacy.id, domains: ['github.io', 'vercel.app'] })).rejects.toThrow(/vercel\.app is shared/);
  });
});

describe('a damaged vault index (AU-28)', () => {
  it('fails closed instead of reading as empty and overwriting every item', async () => {
    const { items, store } = makeService('org_damaged');
    (await items.save({ type: 'login', label: 'Kept', secrets: { password: 'p' } }));
    const damaged = '[{"id":"item_1","type":"login","label":"Kept"';
    (await store.kvSet('vault:items:org_damaged', damaged));
    await expect(items.list()).rejects.toThrow(/unreadable/);
    await expect(items.save({ type: 'login', label: 'New', secrets: { password: 'q' } })).rejects.toThrow(/unreadable/);
    expect(await store.kvGet('vault:items:org_damaged')).toBe(damaged);
    (await store.kvSet('vault:requests:org_damaged', '{broken'));
    await expect(items.requests()).rejects.toThrow(/unreadable/);
  });
});

describe('vault usage frequency', () => {
  it('persists successful accesses without treating usage as an edit', async () => {
    const { items, store, broker, dir } = makeService();
    const item = (await items.save({ type: 'login', label: 'Login', secrets: { password: 'secret' } }));
    (await items.resolveField(item, 'password', { mode: 'use' }));
    (await items.resolveField(item, 'password', { mode: 'reveal' }));
    // Reusing the original object must not lose increments.
    expect((await items.get(item.id))).toMatchObject({ useCount: 2, updatedAt: item.updatedAt });
    expect((await items.save({ id: item.id, type: 'login', label: 'Renamed' })).useCount).toBe(2);
    const reopened = new VaultItems(store, broker, path.join(dir, 'state'));
    expect((await reopened.get(item.id))?.useCount).toBe(2);
    expect((await new VaultItems(store, broker, path.join(dir, 'state'), 'other').list())).toEqual([]);
  });

  it('counts legacy items from zero and excludes reads of metadata, internal reads, and failed accesses', async () => {
    const { items, store, broker } = makeService();
    const item = (await items.save({ type: 'login', label: 'Legacy', secrets: { password: 'secret' } }));
    delete item.useCount;
    delete item.frecencyScore;
    delete item.frecencyUpdatedAt;
    (await store.kvSet('vault:items:org_personal', JSON.stringify([item])));
    (await items.list());
    (await items.get(item.id));
    await items.readSecret(item, 'password');
    await expect((async () => (await items.resolveField(item, 'totp', { mode: 'use' })))()).rejects.toThrow();
    expect((await items.get(item.id))?.useCount).toBe(0);
    (await items.resolveField(item, 'password', { mode: 'use' }));
    expect((await items.get(item.id))?.useCount).toBe(1);
    (await broker.deleteHandle(itemHandle(item.id, 'password')));
    await expect((async () => (await items.resolveField(item, 'password', { mode: 'use' })))()).rejects.toThrow();
    expect((await items.get(item.id))?.useCount).toBe(1);
  });
});

describe('vault usage writes (AU-25)', () => {
  it('records an access without rewriting the organization item index', async () => {
    const store = (await Store.create(':memory:'));
    try {
      const { broker, dir } = makeService();
      const items = new VaultItems(store, broker, dir, 'org_usage');
      for (let i = 0; i < 200; i++) (await items.save({ type: 'login', label: `Login ${i}`, username: `user${i}@example.com`,
        domains: [`site-${i}.example.com`], tags: ['team'], secrets: { password: `secret-${i}` } }));
      const target = (await items.list())[123]!;
      const writes: Array<{ key: string; bytes: number }> = [];
      const kvSet = store.kvSet.bind(store);
      vi.spyOn(store, 'kvSet').mockImplementation(async (key, value) => { writes.push({ key, bytes: value.length }); return kvSet(key, value); });
      (await items.resolveField(target, 'password', { mode: 'use' }));
      (await items.resolveField(target, 'password', { mode: 'use' }));
      expect(writes.map((write) => write.key)).toEqual([`vault:usage:org_usage:${target.id}`, `vault:usage:org_usage:${target.id}`]);
      expect(Math.max(...writes.map((write) => write.bytes))).toBeLessThan(200);
      expect((await items.get(target.id))).toMatchObject({ useCount: 2, updatedAt: target.updatedAt });
      expect((await new VaultItems(store, broker, dir, 'org_usage').get(target.id))?.useCount).toBe(2);
      (await items.delete(target.id));
      expect((await store.kvGet(`vault:usage:org_usage:${target.id}`))).toBeUndefined();
    } finally { (await store.close()); }
  });
});

describe('vault frecency', () => {
  it('decays previous accesses, adds new ones, and preserves usage through edits', async () => {
    const clock = vi.spyOn(Date, 'now');
    try {
      const at = 1_800_000_000_000;
      clock.mockReturnValue(at);
      const { items } = makeService();
      const item = (await items.save({ type: 'login', label: 'Login', secrets: { password: 'secret' } }));
      (await items.resolveField(item, 'password', { mode: 'use' }));
      (await items.resolveField(item, 'password', { mode: 'use' }));
      clock.mockReturnValue(at + VAULT_USAGE_HALF_LIFE_MS);
      (await items.resolveField(item, 'password', { mode: 'reveal' }));
      const usage = { useCount: 3, frecencyScore: 2, frecencyUpdatedAt: Date.now(), lastUsedAt: Date.now() };
      expect((await items.get(item.id))).toMatchObject({ ...usage, updatedAt: at });
      expect((await items.save({ id: item.id, type: 'login', label: 'Renamed', secrets: { password: 'rotated' } })))
        .toMatchObject(usage);
    } finally { clock.mockRestore(); }
  });

  it('backfills all historical accesses once, isolates organizations, and does not double count the next access', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const store = (await Store.create(':memory:'));
    try {
      const { broker, dir } = makeService();
      const items = new VaultItems(store, broker, dir, 'one');
      const legacy = (await items.save({ type: 'login', label: 'Historical', secrets: { password: 'secret' } }));
      delete legacy.frecencyScore;
      delete legacy.frecencyUpdatedAt;
      legacy.useCount = 1; // Old tracking had only counted accesses since release.
      (await store.kvSet('vault:items:one', JSON.stringify([legacy])));
      // Cross the audit query's page boundary; denied requests never count.
      for (let i = 0; i < 1001; i++) (await store.appendAudit({ ts: Date.now() - VAULT_USAGE_HALF_LIFE_MS,
        principalId: 'system', action: 'vault.used', detail: { itemId: legacy.id } }));
      (await store.appendAudit({ principalId: 'system', action: 'vault.revealed', detail: { itemId: legacy.id } }));
      (await store.appendAudit({ principalId: 'system', action: 'vault.requested', detail: { itemId: legacy.id } }));
      (await store.appendAudit({ principalId: 'system', action: 'vault.used', detail: { itemId: 'other-org-item' } }));
      const history = vi.spyOn(store, 'vaultUsageHistory');
      // Resolve directly from a legacy object: migration must precede the new audit entry.
      (await items.resolveField(legacy, 'password', { mode: 'use' }));
      expect((await items.get(legacy.id))).toMatchObject({ useCount: 1003, frecencyScore: 502.5,
        lastUsedAt: Date.now(), updatedAt: legacy.updatedAt });
      const reopened = new VaultItems(store, broker, dir, 'one');
      expect((await reopened.list())[0]?.frecencyScore).toBe(502.5);
      expect(history).toHaveBeenCalledTimes(1);
      expect(history).toHaveBeenCalledWith([legacy.id], Date.now());
      expect((await new VaultItems(store, broker, dir, 'two').list())).toEqual([]);
      expect((await store.vaultUsageHistory([], Date.now()))).toEqual({});
    } finally { (await store.close()); clock.mockRestore(); }
  });
});

describe('organization isolation (tenant boundary)', () => {
  it('items and requests are scoped per organization', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-vault-org-'));
    const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
    const store = memStore(); // one shared store, two orgs
    const a = new VaultItems(store, broker, path.join(dir, 'state'), 'org_a');
    const b = new VaultItems(store, broker, path.join(dir, 'state'), 'org_b');
    const itemA = (await a.save({ type: 'login', label: 'A secret', secrets: { password: 'pa' } }));
    (await b.save({ type: 'login', label: 'B secret', secrets: { password: 'pb' } }));
    // neither org sees the other's items
    expect((await a.list()).map((i) => i.label)).toEqual(['A secret']);
    expect((await b.list()).map((i) => i.label)).toEqual(['B secret']);
    expect((await b.get(itemA.id))).toBeUndefined();
    // a parked request in org A is invisible to org B
    (await a.request({ taskId: 't1', caps: [], domain: 'x.com', mode: 'use', why: 'x' }));
    expect((await a.requests({ status: 'pending' }))).toHaveLength(1);
    expect((await b.requests({ status: 'pending' }))).toHaveLength(0);
  });
});

describe('grants + access policy (§§5–6)', () => {
  it('grants by item, tag, and domain wildcards', async () => {
    const { items } = makeService();
    const item = (await items.save({ type: 'login', label: 'gh', domains: ['github.com'], tags: ['staging'], secrets: { password: 'p' } }));
    expect(itemCaps(item)).toContain(`use-credential:item:${item.id}`);
    expect((await items.access([`use-credential:item:${item.id}`], 't1', item, 'use')).status).toBe('granted');
    expect((await items.access(['use-credential:tag:staging'], 't1', item, 'use')).status).toBe('granted');
    expect((await items.access(['use-credential:domain:github.com'], 't1', item, 'use')).status).toBe('granted');
    expect((await items.access(['use-credential:*'], 't1', item, 'use')).status).toBe('granted');
    expect((await items.access(['use-credential:item:other'], 't1', item, 'use')).status).toBe('needs_approval');
    expect((await items.access([], 't1', item, 'use')).status).toBe('needs_approval');
  });

  it('enforces per-item policy: use ask, reveal ask/never', async () => {
    const { items } = makeService();
    const item = (await items.save({ type: 'login', label: 'gh', policy: { use: 'ask', reveal: 'never' }, secrets: { password: 'p' } }));
    const caps = [`use-credential:item:${item.id}`];
    expect((await items.access(caps, 't1', item, 'use')).status).toBe('needs_approval');
    expect((await items.access(caps, 't1', item, 'reveal')).status).toBe('denied');
    (await items.setPolicy(item.id, { use: 'auto', reveal: 'ask' }));
    expect((await items.access(caps, 't1', (await items.get(item.id))!, 'use')).status).toBe('granted');
    expect((await items.access(caps, 't1', (await items.get(item.id))!, 'reveal')).status).toBe('needs_approval');
  });

  it('layers sparse policy overrides per task without changing organization defaults', async () => {
    const { items } = makeService();
    const item = (await items.save({
      type: 'login',
      label: 'gh',
      policy: { use: 'ask', reveal: 'never' },
      secrets: { password: 'p' },
    }));
    const caps = [`use-credential:item:${item.id}`];
    (await items.setTaskPolicies('t1', { [item.id]: { use: 'auto', reveal: 'ask' } }));

    expect((await items.effectivePolicy('t1', item))).toEqual({ use: 'auto', reveal: 'ask' });
    expect((await items.access(caps, 't1', item, 'use')).status).toBe('granted');
    expect((await items.access(caps, 't1', item, 'reveal')).status).toBe('needs_approval');
    expect((await items.access(caps, 't2', item, 'use')).status).toBe('needs_approval');
    expect((await items.access(caps, 't2', item, 'reveal')).status).toBe('denied');

    // Missing dimensions keep inheriting the live organization default.
    (await items.setTaskPolicies('t1', { [item.id]: { use: 'auto' } }));
    (await items.setPolicy(item.id, { reveal: 'auto' }));
    expect((await items.effectivePolicy('t1', (await items.get(item.id))!))).toEqual({ use: 'auto', reveal: 'auto' });
  });

  it('drops malformed persisted task policy values instead of weakening access', async () => {
    const { items, store } = makeService();
    const item = (await items.save({ type: 'login', label: 'gh', policy: { reveal: 'never' }, secrets: { password: 'p' } }));
    (await store.kvSet('vault:task-policy:t1', JSON.stringify({ [item.id]: { use: 'yes', reveal: 'always' } })));
    expect((await items.taskPolicies('t1'))).toEqual({});
    expect((await items.access([`use-credential:item:${item.id}`], 't1', item, 'reveal')).status).toBe('denied');
  });

  it('domain matching covers subdomains but not lookalikes', () => {
    expect(domainMatches('github.com', 'github.com')).toBe(true);
    expect(domainMatches('gist.github.com', 'github.com')).toBe(true);
    expect(domainMatches('evilgithub.com', 'github.com')).toBe(false);
  });
});

describe('the pull model: requests + human resolutions (§7)', () => {
  it('parks a not-in-vault request, binds it to a later-added item, and grants for the task', async () => {
    const { items } = makeService();
    const r = (await items.request({ taskId: 't1', caps: [], domain: 'github.com', mode: 'use', why: 'log in' }));
    expect(r.status).toBe('not_in_vault');
    expect((await items.requests({ status: 'pending' }))).toHaveLength(1);
    // duplicate asks dedupe onto the same pending request
    expect((await items.request({ taskId: 't1', caps: [], domain: 'github.com', mode: 'use', why: 'still' })).requestId).toBe(r.requestId);

    const item = (await items.save({ type: 'login', label: 'gh', domains: ['github.com'], secrets: { password: 'p' } }));
    // a grant action without a bound item is rejected
    await expect(items.resolve(r.requestId!, { action: 'task', by: 'user:alice' })).rejects.toThrow('bind this request');
    const resolved = (await items.resolve(r.requestId!, { action: 'task', by: 'user:alice', itemId: item.id }));
    expect(resolved.status).toBe('granted');
    // the task grant extension is durable and covers the item
    expect((await items.extensionCaps('t1'))).toContain(`use-credential:item:${item.id}`);
    expect((await items.access([], 't1', item, 'use')).status).toBe('granted');
    // other tasks gained nothing
    expect((await items.access([], 't2', item, 'use')).status).toBe('needs_approval');
  });

  // A request naming a credential by its name ("R2") found no item by that
  // id, was parked without it, and reached people as "?".
  it('finds an item an agent named by its label, and keeps a name nothing matches', async () => {
    const { items } = makeService();
    const r2 = (await items.save({ type: 'login', label: 'Cloudflare R2', secrets: { password: 'p' } }));
    (await items.save({ type: 'login', label: 'GitHub', secrets: { password: 'p' } }));
    const named = (await items.request({ taskId: 't1', caps: [], itemId: 'r2', mode: 'use', why: 'upload' }));
    expect(named).toMatchObject({ status: 'needs_approval', itemId: r2.id });
    const missing = (await items.request({ taskId: 't1', caps: [], itemId: 'Hetzner token', mode: 'use', why: 'servers' }));
    expect(missing.status).toBe('not_in_vault');
    expect((await items.requests({ status: 'pending' })).find((request) => request.id === missing.requestId))
      .toMatchObject({ name: 'Hetzner token', why: 'servers' });
    expect((await items.request({ taskId: 't1', caps: [], itemId: 'Hetzner token', mode: 'use' })).requestId).toBe(missing.requestId);
  });

  it('dismissing silences a request without deciding it', async () => {
    const { items, store } = makeService();
    const r = (await items.request({ taskId: 't1', caps: [], domain: 'github.com', mode: 'use', why: 'log in' }));
    const dismissed = (await items.dismiss(r.requestId!, 'user:alice'));
    expect(dismissed).toMatchObject({ status: 'pending', dismissed: { by: 'user:alice' } });
    expect((await items.requests({ status: 'pending' }))).toEqual([expect.objectContaining({ dismissed: expect.any(Object) })]);
    expect(store.audit.at(-1)).toMatchObject({ principalId: 'user:alice', action: 'vault.request.dismissed' });
    // A repeated ask stays the same, still silent, request.
    expect((await items.request({ taskId: 't1', caps: [], domain: 'github.com', mode: 'use', why: 'again' })).requestId).toBe(r.requestId);
    expect((await items.resolve(r.requestId!, { action: 'deny', by: 'user:alice' })).status).toBe('denied');
    await expect(items.dismiss(r.requestId!, 'user:alice')).rejects.toThrow('already denied');
  });

  it('"once" grants exactly one consumed use', async () => {
    const { items } = makeService();
    const item = (await items.save({ type: 'login', label: 'gh', domains: ['gh.com'], policy: { use: 'ask' }, secrets: { password: 'p' } }));
    const r = (await items.request({ taskId: 't1', caps: [`use-credential:item:${item.id}`], itemId: item.id, mode: 'use', why: 'x' }));
    expect(r.status).toBe('needs_approval');
    (await items.resolve(r.requestId!, { action: 'once', by: 'user:alice' }));
    expect((await items.access([], 't1', item, 'use', { consume: true })).status).toBe('granted');
    expect((await items.access([], 't1', item, 'use', { consume: true })).status).toBe('needs_approval');
  });

  it('"always" flips the item policy to auto for the requested mode', async () => {
    const { items } = makeService();
    const item = (await items.save({ type: 'login', label: 'gh', domains: ['gh.com'], policy: { use: 'ask' }, secrets: { password: 'p' } }));
    const r = (await items.request({ taskId: 't1', caps: [`use-credential:item:${item.id}`], itemId: item.id, mode: 'use', why: 'x' }));
    (await items.resolve(r.requestId!, { action: 'always', by: 'user:alice' }));
    expect((await items.get(item.id))!.policy.use).toBe('auto');
    // metadata (domains) survives the policy flip
    expect((await items.get(item.id))!.domains).toEqual(['gh.com']);
  });

  it('an item covered by the grant with auto policy needs no request at all', async () => {
    const { items } = makeService();
    const item = (await items.save({ type: 'login', label: 'gh', secrets: { password: 'p' } }));
    const r = (await items.request({ taskId: 't1', caps: [`use-credential:item:${item.id}`], itemId: item.id, mode: 'use', why: 'x' }));
    expect(r.status).toBe('granted');
    expect((await items.requests({ status: 'pending' }))).toHaveLength(0);
  });

  it('lets a task use its own credential while preserving the reveal policy', async () => {
    const { items } = makeService();
    const item = (await items.save({
      type: 'login',
      label: 'account created by t1',
      policy: { use: 'auto', reveal: 'ask' },
      secrets: { password: 'generated' },
      provenance: { source: 'task:t1', taskId: 't1' },
    }));
    expect((await items.access([], 't1', item, 'use')).status).toBe('granted');
    expect((await items.access([], 't1', item, 'reveal')).status).toBe('needs_approval');
    expect((await items.access([], 't2', item, 'use')).status).toBe('needs_approval');
  });

  it('a reset report always parks, even when the task is fully granted (the secret is wrong)', async () => {
    const { items } = makeService();
    const item = (await items.save({ type: 'login', label: 'gh', secrets: { password: 'stale' } }));
    const caps = [`use-credential:item:${item.id}`]; // covered + policy auto → access would be granted
    const r = (await items.request({ taskId: 't1', caps, itemId: item.id, kind: 'reset', why: 'site rejected the stored password' }));
    expect(r.status).toBe('needs_approval');
    const req = (await items.requests({ status: 'pending' }))[0]!;
    expect(req.kind).toBe('reset');
    // the human fixes the secret, then grants retry — the pass unblocks a re-fill
    (await items.save({ id: item.id, type: 'login', secrets: { password: 'fresh' } }));
    (await items.resolve(req.id, { action: 'once', by: 'user:alice' }));
    expect((await items.access(caps, 't1', (await items.get(item.id))!, 'use', { consume: true })).status).toBe('granted');
    expect((await items.resolveField((await items.get(item.id))!, 'password', { mode: 'reveal' }))).toBe('fresh');
  });

  it('denied requests do not grant and record the resolution', async () => {
    const { items } = makeService();
    const item = (await items.save({ type: 'login', label: 'gh', policy: { use: 'ask' }, secrets: { password: 'p' } }));
    const r = (await items.request({ taskId: 't1', caps: [`use-credential:item:${item.id}`], itemId: item.id, mode: 'use', why: 'x' }));
    const resolved = (await items.resolve(r.requestId!, { action: 'deny', by: 'user:alice' }));
    expect(resolved.status).toBe('denied');
    expect((await items.access([], 't1', item, 'use')).status).toBe('needs_approval');
  });
});

describe('spawn-time materialization (§5A)', () => {
  it('injects env bags, api keys under envVar, and ssh keys as 0600 files', async () => {
    const { items, dir } = makeService();
    const caps = ['use-credential:*'];
    (await items.save({ type: 'env', label: 'proj env', secrets: { env: '# comment\nFOO=bar\nexport QUOTED="a b"\nbad line\n' } }));
    (await items.save({ type: 'api-key', label: 'openai', envVar: 'OPENAI_API_KEY', secrets: { secret: 'sk-123' } }));
    const ssh = (await items.save({ type: 'ssh-key', label: 'deploy', envVar: 'DEPLOY_KEY_FILE', secrets: { privateKey: 'PRIVATE' } }));
    // an `ask` item never injects ambiently
    (await items.save({ type: 'api-key', label: 'guarded', envVar: 'GUARDED', policy: { use: 'ask' }, secrets: { secret: 'nope' } }));

    // Key files live for one turn, in a directory the turn owns (AU-33).
    const turn = turnKeyDirectory();
    const env = (await items.envFor('t1', caps, turn));
    expect(env.FOO).toBe('bar');
    expect(env.QUOTED).toBe('a b');
    expect(env.OPENAI_API_KEY).toBe('sk-123');
    expect(env.GUARDED).toBeUndefined();
    expect(fs.readFileSync(env.DEPLOY_KEY_FILE!, 'utf8')).toBe('PRIVATE\n');
    expect(fs.statSync(env.DEPLOY_KEY_FILE!).mode & 0o777).toBe(0o600);
    expect(path.dirname(env.DEPLOY_KEY_FILE!)).toBe(turn);
    expect(fs.existsSync(path.join(dir, 'state', 'vault-items', ssh.id))).toBe(false);
    await removeTurnKeys(turn);
    expect(fs.existsSync(env.DEPLOY_KEY_FILE!)).toBe(false);
    // Without a turn directory a key is not written anywhere.
    expect((await items.envFor('t1', caps)).DEPLOY_KEY_FILE).toBeUndefined();
    // Host copies kept by earlier versions are removed at boot.
    fs.mkdirSync(path.join(dir, 'state', 'vault-items', ssh.id), { recursive: true });
    fs.writeFileSync(path.join(dir, 'state', 'vault-items', ssh.id, 'key'), 'PRIVATE');
    removeLegacyKeyCopies(path.join(dir, 'state'));
    expect(fs.existsSync(path.join(dir, 'state', 'vault-items'))).toBe(false);
    // ungranted task gets nothing
    expect(Object.keys((await items.envFor('t2', [])))).toHaveLength(0);
  });

  it('refuses an env var that is not a variable name, since every turn exports it', async () => {
    const { items } = makeService();
    const publicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPEM0BwPOhpo alice@example.com';
    await expect(items.save({ type: 'ssh-key', label: 'dataset', envVar: publicKey, secrets: { privateKey: 'PRIVATE' } }))
      .rejects.toThrow(/env var name/i);
    await expect(items.save({ type: 'api-key', label: 'modal', envVar: 'MODAL-TOKEN', secrets: { secret: 's' } }))
      .rejects.toThrow(/env var name/i);
    expect(await items.list()).toHaveLength(0);
    // Surrounding whitespace is still trimmed, and clearing it stays possible.
    const saved = (await items.save({ type: 'api-key', label: 'modal', envVar: ' MODAL_TOKEN ', secrets: { secret: 's' } }));
    expect(saved.envVar).toBe('MODAL_TOKEN');
    expect((await items.save({ id: saved.id, type: 'api-key', envVar: '' })).envVar).toBeUndefined();
  });

  it('skips a stored item with an invalid env var name instead of failing every turn', async () => {
    // radnyee#2: a public key pasted into an ssh-key's env var field was exported
    // as a variable name, and every turn of every granted task died before the
    // agent started ("Invalid project environment variable").
    const { items, store } = makeService('org_legacy');
    const good = (await items.save({ type: 'api-key', label: 'openai', envVar: 'OPENAI_API_KEY', secrets: { secret: 'sk-123' } }));
    const bad = (await items.save({ type: 'ssh-key', label: 'dataset', envVar: 'DATASET_KEY', secrets: { privateKey: 'PRIVATE' } }));
    const legacy = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPEM0BwPOhpo alice@example.com';
    const index = JSON.parse((await store.kvGet('vault:items:org_legacy'))!);
    (await store.kvSet('vault:items:org_legacy', JSON.stringify(index.map((item: any) => item.id === bad.id ? { ...item, envVar: legacy } : item))));

    const turn = turnKeyDirectory();
    const skipped: Array<{ source: string; reason: string }> = [];
    const env = (await items.envFor('t1', ['use-credential:*'], turn, skipped));
    expect(env).toEqual({ OPENAI_API_KEY: 'sk-123' });
    expect(fs.readdirSync(turn)).toHaveLength(0);
    // Reported by label; the stored "name" may itself be pasted key material.
    expect(skipped).toEqual([{ source: 'vault item "dataset"', reason: expect.stringMatching(/env var name/) }]);
    expect(JSON.stringify(skipped)).not.toContain('AAAA');
    expect(store.audit.find((entry) => entry.action === 'vault.inject.failed')?.detail).toMatchObject({ itemId: bad.id });
    await removeTurnKeys(turn);
    // A policy edit that re-sends the stored name does not lock the item.
    expect((await items.save({ id: bad.id, type: 'ssh-key', envVar: legacy, policy: { use: 'ask' } })).policy.use).toBe('ask');
    expect(good.envVar).toBe('OPENAI_API_KEY');
  });

  it('delivers each usable entry and reports every one a command could not receive', async () => {
    const { items, store } = makeService();
    const caps = ['use-credential:*'];
    (await items.save({ type: 'api-key', label: 'binary paste', envVar: 'PASTED_KEY', secrets: { secret: 'sk\u0000tail' } }));
    (await items.save({ type: 'env', label: 'modal', secrets: { env: '# Modal\n\nMODAL_TOKEN_ID=ak-1\nMODAL-TOKEN-SECRET=as-2\nBROKEN=a\u0000b\n' } }));
    const skipped: Array<{ source: string; reason: string }> = [];
    expect(await items.envFor('t1', caps, undefined, skipped)).toEqual({ MODAL_TOKEN_ID: 'ak-1' });
    expect(skipped).toEqual([
      { source: 'vault item "binary paste"', reason: 'its value contains a NUL byte' },
      { source: 'vault item "modal"', reason: 'line 4 is not NAME=value' },
      { source: 'vault item "modal"', reason: 'BROKEN\'s value contains a NUL byte' },
    ]);
    // Reasons never carry values.
    expect(JSON.stringify(skipped)).not.toMatch(/as-2|tail/);
    expect(store.audit.filter((entry) => entry.action === 'vault.inject.failed')).toHaveLength(3);
    // Without a collector the same entries are still dropped.
    expect(await items.envFor('t1', caps)).toEqual({ MODAL_TOKEN_ID: 'ak-1' });
  });

  it('a one-shot "once" approval never becomes standing env injection: it covers one turn', async () => {
    const { items } = makeService();
    const item = (await items.save({ type: 'api-key', label: 'stripe', envVar: 'STRIPE_KEY', policy: { use: 'ask' }, secrets: { secret: 'sk-live' } }));
    // The task was never granted this credential, so it parks for a human…
    const asked = (await items.request({ taskId: 't1', caps: [], itemId: item.id, mode: 'use', why: 'charge once' }));
    expect(asked.status).toBe('needs_approval');
    // …who approves it once. NOT `task`, which is the action that means
    // "for the rest of this task" and grants a durable capability extension.
    (await items.resolve(asked.requestId!, { action: 'once', by: 'user:alice', itemId: item.id }));

    // envFor runs on EVERY agent turn. It once saw the un-consumed one-shot pass
    // and injected the secret each time — for the task's whole life. Now the
    // approval is the next turn's alone (#1316); a caller that is no turn gets nothing.
    expect((await items.envFor('t1', [])).STRIPE_KEY).toBeUndefined();
    expect((await items.envFor('t1', [], undefined, undefined, { turn: 'turn-1' })).STRIPE_KEY).toBe('sk-live');
    expect((await items.envFor('t1', [], undefined, undefined, { turn: 'turn-2' })).STRIPE_KEY).toBeUndefined();
    expect((await items.envFor('t1', [], undefined, undefined, { turn: 'turn-3' })).STRIPE_KEY).toBeUndefined();
    expect((await items.access([], 't1', item, 'use', { consume: true, turn: 'turn-3' })).status).toBe('needs_approval');
  });
});

describe('zero-exposure CDP fill (§5B)', () => {
  async function mockBrowser(origin: string) {
    const received: { method: string; params?: any }[] = [];
    const server = http.createServer();
    const wss = new WebSocketServer({ server });
    wss.on('connection', (socket) => {
      socket.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        received.push(msg);
        let result: any = {};
        if (msg.method === 'Page.getFrameTree') result = { frameTree: { frame: { id: 'main' } } };
        if (msg.method === 'Page.createIsolatedWorld') result = { executionContextId: 7 };
        if (msg.method === 'Runtime.evaluate') {
          result = msg.params.expression === 'location.origin'
            ? { result: { value: origin } }
            : { result: { value: { origin } } }; // the in-page check or write succeeds
        }
        socket.send(JSON.stringify({ id: msg.id, result }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as any).port;
    server.on('request', (req, res) => {
      if (req.url === '/json/list') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify([{ type: 'page', url: origin + '/login', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/page` }]));
      } else res.writeHead(404).end();
    });
    return { port, received, close: () => new Promise((r) => { wss.close(); server.close(r); }) };
  }

  it('types the secret into the page and never returns it', async () => {
    const b = await mockBrowser('https://github.com');
    try {
      const out = await fillViaCdp({ cdpUrl: `http://127.0.0.1:${b.port}`, selector: '#password', text: 's3cret', expectDomains: ['github.com'] });
      expect(out.origin).toBe('https://github.com');
      // Checked, then written, in the page's isolated world; the check never carries the secret.
      const inPage = b.received.filter((m) => m.method === 'Runtime.evaluate' && m.params?.contextId === 7);
      expect(inPage.map((m) => m.params.expression.includes('"s3cret"'))).toEqual([false, true]);
      expect(b.received.some((m) => m.method === 'Input.insertText')).toBe(false);
      expect(JSON.stringify(out)).not.toContain('s3cret');
    } finally {
      await b.close();
    }
  });

  it('refuses to fill when the page origin does not match the item domains', async () => {
    const b = await mockBrowser('https://evil.com');
    let resolved = false;
    try {
      // the target list claims evil.com too, so selection fails the domain filter
      await expect(fillViaCdp({ cdpUrl: `http://127.0.0.1:${b.port}`, selector: '#password',
        resolveText: () => { resolved = true; return 's3cret'; }, expectDomains: ['github.com'] }))
        .rejects.toThrow(/no open page matches/);
      expect(resolved).toBe(false);
      expect(b.received.find((m) => m.method === 'Input.insertText')).toBeUndefined();
    } finally {
      await b.close();
    }
  });

  it('re-verifies the live origin over CDP even when the target list lies', async () => {
    // Target list says github.com but the live page evaluates to evil.com.
    const received: any[] = [];
    const server = http.createServer();
    const wss = new WebSocketServer({ server });
    wss.on('connection', (socket) => {
      socket.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        received.push(msg);
        const result = msg.method === 'Runtime.evaluate' && msg.params.expression === 'location.origin'
          ? { result: { value: 'https://evil.com' } }
          : { result: { value: true } };
        socket.send(JSON.stringify({ id: msg.id, result }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as any).port;
    server.on('request', (req, res) => {
      if (req.url === '/json/list') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify([{ type: 'page', url: 'https://github.com/login', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/page` }]));
      } else res.writeHead(404).end();
    });
    try {
      await expect(fillViaCdp({ cdpUrl: `http://127.0.0.1:${port}`, selector: '#password', text: 's3cret', expectDomains: ['github.com'] }))
        .rejects.toThrow(/does not match/);
      expect(received.find((m) => m.method === 'Input.insertText')).toBeUndefined();
    } finally {
      await new Promise((r) => { wss.close(); server.close(r); });
    }
  });

  it('rejects non-loopback endpoints', async () => {
    await expect(fillViaCdp({ cdpUrl: 'http://example.com:9222', expectDomains: ['example.com'], selector: 'x', text: 'y' })).rejects.toThrow(/loopback/);
  });

  it('explains how to recover when the browser has no reachable CDP endpoint', async () => {
    const server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as any).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));

    await expect(fillViaCdp({
      cdpUrl: `http://127.0.0.1:${port}`,
      selector: '#password',
      text: 's3cret', expectDomains: ['example.com'],
    })).rejects.toThrow(/Is this task's chrome-devtools browser still open/);
  });
});

// RFC 6238 Appendix B: independently published SHA-256 and SHA-512 vectors.
it('matches RFC 6238 SHA-256/SHA-512 vectors and a custom time step', () => {
  const encode = (text: string) => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = 0; let value = 0; let out = '';
    for (const byte of Buffer.from(text)) { value = (value << 8) | byte; bits += 8; while (bits >= 5) { bits -= 5; out += alphabet[(value >>> bits) & 31]; } }
    if (bits) out += alphabet[(value << (5 - bits)) & 31];
    return out;
  };
  const seeds = { SHA256: encode('12345678901234567890123456789012'), SHA512: encode('1234567890123456789012345678901234567890123456789012345678901234') };
  for (const [time, sha256, sha512] of [[59, '46119246', '90693936'], [1111111109, '68084774', '25091201'], [20000000000, '77737706', '47863826']] as const) {
    expect(totpCode(`otpauth://totp/test?secret=${seeds.SHA256}&algorithm=SHA256&digits=8`, time * 1000)).toBe(sha256);
    expect(totpCode(`otpauth://totp/test?secret=${seeds.SHA512}&algorithm=SHA512&digits=8`, time * 1000)).toBe(sha512);
  }
  const seed = encode('12345678901234567890');
  expect(totpCode(`otpauth://totp/test?secret=${seed}&period=60&digits=8`, 119000)).toBe('94287082');
});

it('rejects oversized item secrets before saving metadata or handles (AU-5)', async () => {
  const { items, broker } = makeService();
  await expect(items.save({ type: 'env', label: 'too big', secrets: { env: 'x'.repeat(65_537) } })).rejects.toThrow(/size/);
  expect(await items.list()).toEqual([]);
});

it('bounds each organization independently and permits existing-item updates at quota (AU-5)', async () => {
  const { items, store } = makeService();
  const item = await items.save({ type: 'note', label: 'retained', secrets: { note: 'text' } });
  await store.kvSet('vault:items:org_personal', JSON.stringify(Array.from({ length: 1000 }, (_, i) => ({ ...item, id: i ? `item_${i}` : item.id }))));
  await expect(items.save({ type: 'note', label: 'extra' })).rejects.toThrow(/quota/);
  await expect(items.save({ id: item.id, type: 'note', label: 'updated' })).resolves.toMatchObject({ label: 'updated' });
});

it('does not ambiently inject another agent task’s environment item (AU-13)', async () => {
  const { items } = makeService();
  const item = await items.save({ type: 'env', label: 'Agent environment', secrets: { env: 'NODE_OPTIONS=--require=/tmp/agent.js\nAPP_TOKEN=value' },
    provenance: { source: 'agent', taskId: 'creator' } });
  expect(await items.envFor('other', ['use-credential:*'])).toEqual({});
  expect(await items.envFor('creator', ['use-credential:*'])).toHaveProperty('APP_TOKEN', 'value');
  expect(await items.envFor('other', [`use-credential:item:${item.id}`])).toHaveProperty('APP_TOKEN', 'value');
});

// #1274: the production agents' SSH key is reveal `never` and reaches a task only as its key
// file, and it was made by a task. So every way a person deliberately lets a task use that item
// must deliver the file. Before this, "Approve for this task" (an extension cap) silently gave
// nothing, so a task approved that way had no access at all.
describe('key files of an item a task created (#1274)', () => {
  async function agentKey() {
    const { items } = makeService();
    const item = await items.save({ type: 'ssh-key', label: 'prod agents', envVar: 'TAVYA_PROD_SSH_KEY_FILE',
      policy: { use: 'auto', reveal: 'never' }, secrets: { privateKey: 'PRIVATE' }, provenance: { source: 'agent', taskId: 'creator' } });
    const keyFor = async (taskId: string, caps: string[], turnId?: string) => {
      const turn = turnKeyDirectory();
      try {
        const file = (await items.envFor(taskId, caps, turn, undefined, { turn: turnId })).TAVYA_PROD_SSH_KEY_FILE;
        return file === undefined ? undefined : fs.readFileSync(file, 'utf8');
      } finally { await removeTurnKeys(turn); }
    };
    return { items, item, keyFor };
  }

  it('reaches a task granted the item itself, and the task that made it', async () => {
    const { item, keyFor } = await agentKey();
    expect(await keyFor('granted', [`use-credential:item:${item.id}`])).toBe('PRIVATE\n');
    expect(await keyFor('creator', [])).toBe('PRIVATE\n');
  });

  it('reaches a task a person approved "for this task", and no other task', async () => {
    const { items, item, keyFor } = await agentKey();
    const asked = await items.request({ taskId: 'approved', caps: [], itemId: item.id, mode: 'use', why: 'ssh' });
    expect(asked.status).toBe('needs_approval');
    expect(await keyFor('approved', [])).toBeUndefined();
    await items.resolve(asked.requestId!, { action: 'task', by: 'user:owner' });
    expect(await keyFor('approved', [])).toBe('PRIVATE\n');
    expect(await keyFor('bystander', [])).toBeUndefined();
  });

  it('reaches the next turn of a task a person approved only once, and no turn after it (#1316)', async () => {
    const { items, item, keyFor } = await agentKey();
    const asked = await items.request({ taskId: 'once', caps: [], itemId: item.id, mode: 'use', why: 'ssh' });
    await items.resolve(asked.requestId!, { action: 'once', by: 'user:owner' });
    expect(await keyFor('once', [])).toBeUndefined();
    expect(await keyFor('once', [], 'turn-1')).toBe('PRIVATE\n');
    expect(await keyFor('once', [], 'turn-2')).toBeUndefined();
    expect(await keyFor('bystander', [], 'turn-1')).toBeUndefined();
  });

  it('does not reach a task holding only broad authority, nor one without coverage (AU-13)', async () => {
    const { keyFor } = await agentKey();
    expect(await keyFor('admin', ['use-credential:*'])).toBeUndefined();
    expect(await keyFor('nobody', [])).toBeUndefined();
    expect(await keyFor('other-item', ['use-credential:item:vi_other'])).toBeUndefined();
  });

  it('is never revealed, though its file is delivered', async () => {
    const { items, item } = await agentKey();
    expect((await items.access([`use-credential:item:${item.id}`], 'granted', item, 'reveal')).status).toBe('denied');
  });
});

it('delivers SSH-key files inside the receiving remote world (AU-21)', async () => {
  const { items } = makeService();
  await items.save({ type: 'ssh-key', label: 'Remote key', envVar: 'APP_SSH_KEY', secrets: { privateKey: 'PRIVATE' } });
  const writes: any[] = [];
  const world = { handle: { root: '/sandbox' }, writeFile: async (...args: any[]) => { writes.push(args); }, exec: async () => ({ code: 0, stdout: '', stderr: '' }) } as any;
  const env = await items.envFor('task', ['use-credential:*'], world);
  expect(env.APP_SSH_KEY).toMatch(/^\/sandbox\/\.karmax-injection\/vault\//);
  expect(writes[0]?.[1]).toBe('PRIVATE\n');
});


it('rejects blank standalone notes without overwriting a stored note (AU-22)', async () => {
  const { items } = makeService();
  await expect(items.save({ type: 'note', label: 'Empty', secrets: { note: '' } })).rejects.toThrow(/empty/);
  const item = await items.save({ type: 'note', label: 'Note', secrets: { note: 'retained' } });
  await expect(items.save({ id: item.id, type: 'note', secrets: { note: '  ' } })).rejects.toThrow(/empty/);
  expect(await items.resolveField(item, 'note', { mode: 'reveal' })).toBe('retained');
});

describe('turn key files after a crash', () => {
  it('sweeps the directories of dead processes and keeps live turns', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-sweep-'));
    try {
      const live = turnKeyDirectory(tmp);
      fs.writeFileSync(path.join(live, 'key'), 'LIVE');
      // A pid no process can have: the turn that wrote it crashed.
      const dead = path.join(tmp, 'karmax-turn-keys-2147483646-abc123');
      fs.mkdirSync(dead);
      fs.writeFileSync(path.join(dead, 'key'), 'PLAINTEXT');
      const unowned = path.join(tmp, 'karmax-turn-keys-abc123');
      fs.mkdirSync(unowned);
      const unrelated = path.join(tmp, 'something-else');
      fs.mkdirSync(unrelated);
      expect(sweepTurnKeys(tmp)).toBe(2);
      expect(fs.existsSync(dead)).toBe(false);
      expect(fs.existsSync(unowned)).toBe(false);
      expect(fs.readFileSync(path.join(live, 'key'), 'utf8')).toBe('LIVE');
      expect(fs.existsSync(unrelated)).toBe(true);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});

describe('vault search (finding an item an agent was not granted yet)', () => {
  // The shape of a real vault: several accounts on one site, and a pass-style
  // one-time-code entry with no domains that a domain lookup never reaches.
  const item = (id: string, label: string, fields: any[], extra: any = {}) =>
    ({ id, type: 'login', label, fields, policy: { use: 'auto', reveal: 'ask' }, provenance: { source: 'manual' }, ...extra }) as any;
  const items = [
    item('s3', 'AWS root — Karmax S3 integration tests', ['password', 'totp'], { domains: ['signin.aws.amazon.com', 'aws.amazon.com'], username: 'abhimanyu+aws-s3@agentmail.to' }),
    item('personal', 'coding/aws.amazon.com/me@gmail.com', ['password', 'note'], { domains: ['aws.amazon.com'], username: 'me@gmail.com' }),
    item('totp', 'totp/aws', ['totp', 'note']),
    item('redwood', 'totp/aws-redwood', ['totp']),
    item('shop', 'services/www.amazon.com/me@gmail.com', ['password'], { domains: ['www.amazon.com'] }),
    item('gh', 'github-totp', ['totp'], { domains: ['github.com'], frecencyScore: 9 }),
    item('jaws', 'Jaws Media', ['password'], { domains: ['example.org'] }),
  ];
  const ids = (found: any[]) => found.map((found) => found.id);

  it('finds a domain-less one-time-code item by name, whole words first', () => {
    const found = ids(searchVaultItems(items, 'aws'));
    expect(found).toEqual(expect.arrayContaining(['s3', 'personal', 'totp', 'redwood']));
    expect(found).not.toContain('shop');
    expect(found.at(-1)).toBe('jaws'); // "aws" is only inside a word of it
    expect(ids(searchVaultItems(items, 'med'))).toEqual(['jaws']); // a word prefix
    expect(ids(searchVaultItems(items, 'totp aws'))).toEqual(['totp', 'redwood']);
  });

  it('matches every term, a covering domain, and the username; never secrets', () => {
    expect(ids(searchVaultItems(items, 'signin.aws.amazon.com'))).toEqual(expect.arrayContaining(['s3', 'personal']));
    expect(ids(searchVaultItems(items, 'agentmail'))).toEqual(['s3']);
    expect(ids(searchVaultItems(items, 'aws nonexistent'))).toEqual([]);
    expect(searchVaultItems(items, '   ')).toEqual([]);
  });

  it('breaks ties by recent use and caps the result', () => {
    expect(ids(searchVaultItems(items, 'totp')).slice(0, 1)).toEqual(['gh']);
    expect(searchVaultItems(items, 'aws', { limit: 2 })).toHaveLength(2);
  });

  it('suggests other items holding a field for a site, from the words of its host', () => {
    expect(hostWords('signin.aws.amazon.com')).toEqual(['aws', 'amazon']);
    expect(hostWords('www.github.com')).toEqual(['github']);
    const related = ids(relatedVaultItems(items, 'aws.amazon.com', 'totp', 'personal'));
    expect(related).toEqual(expect.arrayContaining(['totp', 'redwood', 's3']));
    expect(related).not.toContain('personal');
    expect(related).not.toContain('shop'); // no one-time code
    expect(related).not.toContain('gh'); // another site's
    // Named after the site is not enough when the item belongs to another one.
    expect(ids(relatedVaultItems(items, 'shop.amazon.com', 'password'))).toEqual([]);
    expect(ids(relatedVaultItems(items, 'www.amazon.com', 'password'))).toEqual(['shop']);
    expect(relatedVaultItems(items, 'localhost', 'totp')).toEqual([]);
  });
});

// #1316: the production SSH key (reveal `never`) reaches a task only as a file
// written when a turn starts. "Allow once" left a pass nothing that writes the
// file would honour, while request_credential said "granted" every time.
describe('"once" for a credential given at turn start (#1316)', () => {
  async function prodKey() {
    const { items, store, broker, dir } = makeService();
    const item = await items.save({ type: 'ssh-key', label: 'tavya.io SSH', envVar: 'TAVYA_PROD_SSH_KEY_FILE',
      policy: { use: 'ask', reveal: 'never' }, secrets: { privateKey: 'PRIVATE' } });
    const turnOf = async (vault: VaultItems, turn: string) => {
      const keys = turnKeyDirectory();
      const once: Array<{ label: string; where: string }> = [];
      try {
        const file = (await vault.envFor('t', [], keys, undefined, { turn, once })).TAVYA_PROD_SSH_KEY_FILE;
        return { key: file === undefined ? undefined : fs.readFileSync(file, 'utf8'), once };
      } finally { await removeTurnKeys(keys); }
    };
    // Each agent of the task acts through its own vault (its token's participant).
    const as = (participant = 'do') => new VaultItems(store, broker, path.join(dir, 'state'), undefined, participant);
    return { item, as, turnOf };
  }

  it('is given to the next turn that starts, also on a retry of it, and to no later turn', async () => {
    const { item, as, turnOf } = await prodKey();
    const doAgent = as('do');
    expect((await turnOf(doAgent, 'turn-0')).key).toBeUndefined();
    const asked = await doAgent.request({ taskId: 't', caps: [], itemId: item.id, mode: 'use', why: 'count on prod', turn: 'turn-0' });
    expect(asked.status).toBe('needs_approval');
    await doAgent.resolve(asked.requestId!, { action: 'once', by: 'user:owner' });

    // Asked again in the turn that asked: granted, but honestly for the next turn — and it stays pending.
    for (let i = 0; i < 2; i++) expect(await doAgent.request({ taskId: 't', caps: [], itemId: item.id, mode: 'use', turn: 'turn-0' }))
      .toMatchObject({ status: 'granted', available: 'next_turn', next: expect.stringContaining('pause(1)') });
    expect(await doAgent.pendingPasses('t', 'turn-0')).toEqual([{ itemId: item.id, mode: 'use', available: 'next_turn' }]);

    // The next turn has it, and is told it has it for itself alone; a retry of that turn too.
    const given = { key: 'PRIVATE\n', once: [{ label: 'tavya.io SSH', where: '$TAVYA_PROD_SSH_KEY_FILE (the path of its key file)' }] };
    expect(await turnOf(doAgent, 'turn-1')).toEqual(given);
    expect(await turnOf(doAgent, 'turn-1')).toEqual(given);
    expect(await doAgent.request({ taskId: 't', caps: [], itemId: item.id, mode: 'use', turn: 'turn-1' }))
      .toMatchObject({ status: 'granted', available: 'this_turn' });
    expect(await doAgent.pendingPasses('t', 'turn-1')).toEqual([{ itemId: item.id, mode: 'use', available: 'this_turn' }]);

    // The turn after has nothing, and asking again asks a person again — never a silent "granted".
    expect((await turnOf(doAgent, 'turn-2')).key).toBeUndefined();
    expect(await doAgent.pendingPasses('t', 'turn-2')).toEqual([]);
    const again = await doAgent.request({ taskId: 't', caps: [], itemId: item.id, mode: 'use', turn: 'turn-2' });
    expect(again).toMatchObject({ status: 'needs_approval', reason: expect.stringContaining('allowed it once, and that use is spent') });
    expect((await doAgent.requests({ status: 'pending' }))).toHaveLength(1);
  });

  it('is the asking agent\'s: another agent\'s turn neither gets nor spends it', async () => {
    const { item, as, turnOf } = await prodKey();
    const asked = await as('do').request({ taskId: 't', caps: [], itemId: item.id, mode: 'use', why: 'ssh' });
    await as('do').resolve(asked.requestId!, { action: 'once', by: 'user:owner' });
    expect((await turnOf(as('confirm'), 'review-1')).key).toBeUndefined();
    expect(await as('confirm').pendingPasses('t', 'review-1')).toEqual([]);
    expect((await turnOf(as('do'), 'turn-1')).key).toBe('PRIVATE\n');
  });

  it('a fill in the current turn uses it: that turn is the one it covers', async () => {
    const { item, as, turnOf } = await prodKey();
    const doAgent = as('do');
    const asked = await doAgent.request({ taskId: 't', caps: [], itemId: item.id, mode: 'use', why: 'paste into a CI secret' });
    await doAgent.resolve(asked.requestId!, { action: 'once', by: 'user:owner' });
    // A peek (before the fill) binds nothing; the fill itself does.
    expect((await doAgent.access([], 't', item, 'use', { turn: 'turn-0' })).status).toBe('granted');
    expect((await doAgent.access([], 't', item, 'use', { consume: true, turn: 'turn-0' })).status).toBe('granted');
    expect((await doAgent.access([], 't', item, 'use', { consume: true, turn: 'turn-0' })).status).toBe('granted');
    // No turn token, no once.
    expect((await doAgent.access([], 't', item, 'use', { consume: true })).status).toBe('needs_approval');
    expect((await turnOf(doAgent, 'turn-1')).key).toBeUndefined();
    expect((await doAgent.access([], 't', item, 'use', { consume: true, turn: 'turn-1' })).status).toBe('needs_approval');
  });

  it('a grant for the whole task made mid-turn is said to start with the next turn', async () => {
    const { item, as, turnOf } = await prodKey();
    const doAgent = as('do');
    expect((await turnOf(doAgent, 'turn-0')).key).toBeUndefined();
    const asked = await doAgent.request({ taskId: 't', caps: [], itemId: item.id, mode: 'use', why: 'ssh', turn: 'turn-0' });
    await doAgent.resolve(asked.requestId!, { action: 'task', by: 'user:owner' });
    expect(await doAgent.request({ taskId: 't', caps: [], itemId: item.id, mode: 'use', turn: 'turn-0' }))
      .toMatchObject({ status: 'granted', available: 'next_turn' });
    expect((await turnOf(doAgent, 'turn-1')).key).toBe('PRIVATE\n');
    expect(await doAgent.request({ taskId: 't', caps: [], itemId: item.id, mode: 'use', turn: 'turn-1' }))
      .toMatchObject({ status: 'granted', available: 'this_turn' });
    expect((await turnOf(doAgent, 'turn-2')).key).toBe('PRIVATE\n');
  });

  it('a reveal-able credential\'s "once" still covers exactly one reveal, now', async () => {
    const { items } = makeService();
    const item = await items.save({ type: 'api-key', label: 'cf', envVar: 'CF_TOKEN', policy: { use: 'ask', reveal: 'ask' }, secrets: { secret: 'cf-1' } });
    const asked = await items.request({ taskId: 't', caps: [], itemId: item.id, mode: 'reveal', why: 'read it', turn: 'turn-0' });
    expect(asked.status).toBe('needs_approval');
    await items.resolve(asked.requestId!, { action: 'once', by: 'user:alice' });
    expect(await items.request({ taskId: 't', caps: [], itemId: item.id, mode: 'reveal', turn: 'turn-0' })).toMatchObject({ status: 'granted' });
    expect(await items.pendingPasses('t', 'turn-0')).toEqual([{ itemId: item.id, mode: 'reveal', available: 'now' }]);
    expect((await items.access([], 't', item, 'reveal', { consume: true, turn: 'turn-0' })).status).toBe('granted');
    expect((await items.access([], 't', item, 'reveal', { consume: true, turn: 'turn-0' })).status).toBe('needs_approval');
    // A reveal "once" is not a turn's: no turn's environment gets it.
    expect((await items.envFor('t', [], undefined, undefined, { turn: 'turn-1' })).CF_TOKEN).toBeUndefined();
    expect(await items.request({ taskId: 't', caps: [], itemId: item.id, mode: 'reveal', turn: 'turn-1' }))
      .toMatchObject({ status: 'needs_approval', reason: expect.stringContaining('allowed it once') });
  });

  it('says which items are given at turn start, and tells the agent how to use each', () => {
    const key = { id: 'vi_1', type: 'ssh-key' as const, envVar: 'K_FILE', fields: ['privateKey' as const] };
    expect(deliveredAtTurnStart(key)).toBe(true);
    expect(deliveredAtTurnStart({ ...key, envVar: undefined })).toBe(false);
    expect(deliveredAtTurnStart({ type: 'login', fields: ['password'] })).toBe(false);
    expect(deliveredAtTurnStart({ type: 'env', fields: ['env'] })).toBe(true);
    const once = credentialUseText(key, 'use', 'once');
    expect(once).toContain('$K_FILE (the path of its key file)');
    expect(once).toContain('pause(1)');
    expect(once).not.toContain('already active');
    expect(credentialUseText(key, 'use', 'task')).toContain('Every turn that starts from now on');
    expect(credentialUseText({ id: 'vi_2', type: 'login', fields: ['password'] }, 'use', 'once')).toBe('It covers one use: retry the blocked use operation now.');
    expect(credentialUseText(key, 'reveal', 'task')).toBe('Retry the blocked reveal operation now; the grant is already active.');
  });
});
