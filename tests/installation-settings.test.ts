import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Gateway, routeCapability } from '../src/gateway/server.js';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { findFreePortFrom } from '../src/util/ports.js';

/**
 * Installation-wide settings are the operator's, not the tenant's.
 *
 * Outbound email is the one sender every
 * organization's confirmations and invites go through — on a managed cell those
 * belong to whoever runs it, and the reader of an organization settings page is
 * generally not that person. The console does no capability gating of its own
 * (every card renders for everyone and the server rejects on write), so the
 * server has to say who may manage what: the same server-derived `canManage`
 * the Stripe Connect card already takes.
 *
 * Deployment mode is deliberately NOT the lever. Outbound email has no env
 * path — it is configured through this UI and nowhere else — so hiding it on
 * `hosted` would leave a SaaS operator unable to configure email at all.
 */
describe('installation-wide settings report who may manage them', () => {
  let home: string;
  let store: Store;
  let base: string;
  let tokens: TokenAuthority;
  let operator: string;
  let tenant: string;
  let close: () => Promise<void>;

  const as = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-instsettings-'));
    fs.copyFileSync(new URL('../web/index.html', import.meta.url), path.join(home, 'index.html'));
    store = (await Store.create(':memory:'));
    tokens = new TokenAuthority();
    const gateway = (await Gateway.create({
      store,
      bus: new KarmaxBus(),
      tokens,
      contributions: new ContributionRegistry(),
      overlays: new Overlays(),
      client: {} as any,
      api: {} as any,
      taskQueue: 'test',
      staticDir: home,
      agentInfo: { provider: 'mock', reason: 'installation settings test' },
      worlds: new WorldRegistry(),
    } as any));
    const running = await gateway.listen(await findFreePortFrom(48_400));
    base = running.url;
    close = running.close;
    operator = (await tokens.mintPrincipal('user:op', ['settings:write', 'settings:read'])).token;
    // An organization member with ordinary project authority and nothing installation-wide.
    tenant = (await tokens.mintPrincipal('user:tenant', ['project:read', 'project:settings:write', 'task:*'])).token;
  }, 30_000);

  afterAll(async () => {
    await close?.();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('does not bind or expose the removed safe-mode control', async () => {
    expect(routeCapability('GET', '/api/safe-mode')).toBeUndefined();
    expect(routeCapability('POST', '/api/safe-mode')).toBeUndefined();
    const root = (await tokens.mintPrincipal('user:root', ['*'])).token;
    for (const method of ['GET', 'POST']) {
      const response = await fetch(`${base}/api/safe-mode`, { method, headers: as(root) });
      expect(response.status).toBe(404);
    }
  });

  it('refuses installation writes by tenants', async () => {
    const refused = await fetch(`${base}/api/settings/installation`, {
      method: 'PUT', headers: as(tenant), body: JSON.stringify({ siteName: 'Changed' }),
    });
    expect(refused.status).toBe(403);
    expect((await store.getSettings('global', 'appearance'))?.siteName).toBeUndefined();
  });

  it('reports the same for outbound email, which has no env path to fall back on', async () => {
    const forOperator = await (await fetch(`${base}/api/email`, { headers: as(operator) })).json() as any;
    expect(forOperator.canManage).toBe(true);

    const forTenant = await fetch(`${base}/api/email`, { headers: as(tenant) });
    // settings:read is installation-scoped too, so a tenant may simply be refused
    // the read — either way the console must not offer them the form.
    if (forTenant.ok) expect((await forTenant.json() as any).canManage).toBe(false);
    else expect(forTenant.status).toBe(403);
  });

  it('exposes the Installation page probe only to the operator', async () => {
    const allowed = await fetch(`${base}/api/settings/installation`, { headers: as(operator) });
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toMatchObject({ canManage: true });

    // Anyone else learns only that they don't manage it: a flag, never a refusal on every console load (#1701).
    const tenantView = await fetch(`${base}/api/settings/installation`, { headers: as(tenant) });
    expect(tenantView.status).toBe(200);
    expect(await tenantView.json()).toEqual({ canManage: false });
  });

  it('changes the public installation name without clobbering its icon', async () => {
    (await store.setSettings('global', 'appearance', { icon: 'knot' }));
    const changed = await fetch(`${base}/api/settings/installation`, {
      method: 'PUT', headers: as(operator), body: JSON.stringify({ siteName: '  tavya  ' }),
    });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({ ok: true, siteName: 'tavya' });
    expect((await store.getSettings('global', 'appearance'))).toEqual({ icon: 'knot', siteName: 'tavya' });

    const meta = await (await fetch(`${base}/api/meta`)).json() as any;
    expect(meta.siteName).toBe('tavya');
    const manifest = await (await fetch(`${base}/app.webmanifest`)).json() as any;
    expect(manifest).toMatchObject({ name: 'tavya', short_name: 'tavya' });
    // A console URL; the landing at / has its own title.
    const shell = await (await fetch(`${base}/settings`)).text();
    expect(shell).toContain('<title>tavya</title>');
    expect(shell).toContain('apple-mobile-web-app-title" content="tavya"');
    expect(shell).not.toContain('<title>krmax</title>');
    fs.copyFileSync(new URL('../web/llms.txt', import.meta.url), path.join(home, 'llms.txt'));
    const llms = await (await fetch(`${base}/llms.txt`)).text();
    expect(llms).toContain('# tavya');
    expect(llms).toContain(`${base}/pricing`);
    expect(llms).not.toContain('https://krmax.io');
  });

  it('validates the name and enforces installation write authority', async () => {
    for (const siteName of ['', 'bad\nname', 'x'.repeat(49)]) {
      const invalid = await fetch(`${base}/api/settings/installation`, {
        method: 'PUT', headers: as(operator), body: JSON.stringify({ siteName }),
      });
      expect(invalid.status).toBe(400);
    }
    const refused = await fetch(`${base}/api/settings/installation`, {
      method: 'PUT', headers: as(tenant), body: JSON.stringify({ siteName: 'not-allowed' }),
    });
    expect(refused.status).toBe(403);
    expect((await store.getSettings('global', 'appearance'))?.siteName).toBe('tavya');
  });
});
