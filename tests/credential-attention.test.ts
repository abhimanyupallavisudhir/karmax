import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { ConfigHomeManager } from '../src/autonomy/config-homes.js';
import { credentialNotices, notifyCredentialAttention, refusalNotices } from '../src/agent/credential-health.js';
import type { AccountView } from '../src/coordinators/account.js';

// A Claude sign-in lapses about four weeks after it was made, whatever the
// refreshes, and only a person can sign in again (2026-09-26: claude:personal
// lapsed silently and a day of tasks stalled). Owners get a critical inbox item
// three days ahead, and again if it is signed out, cleared once it is renewed.
describe('credential attention notifications', () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
  const DAY = 86_400_000;
  const NOW = Date.UTC(2026, 8, 27, 12);

  const setup = async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'credential-attention-'));
    roots.push(root);
    const homes = new ConfigHomeManager(root);
    const store = await Store.create(':memory:');
    await store.claimPersonalOrganization('owner');
    const login = (account: string, oauth: Record<string, unknown>) => fs.writeFileSync(
      path.join(homes.ensure('claude', account), '.credentials.json'), JSON.stringify({ claudeAiOauth: oauth }));
    return { homes, store, login };
  };
  const signedIn = (refreshTokenExpiresAt: number) => ({
    accessToken: 'a', refreshToken: 'r', expiresAt: NOW + 3_600_000, refreshTokenExpiresAt,
  });

  it('flags a sign-in in its last three days and a signed-out login, and nothing else', async () => {
    const { homes, login } = await setup();
    login('lapsing', signedIn(NOW + 2 * DAY));
    login('healthy', signedIn(NOW + 20 * DAY));
    login('gone', { accessToken: '', refreshToken: '', expiresAt: 0, refreshTokenExpiresAt: NOW - DAY });
    homes.ensure('claude', 'never-signed-in');
    expect(credentialNotices(homes, 'org_personal', NOW)).toEqual(expect.arrayContaining([
      { kind: 'credential', credentialKey: 'login:claude:lapsing', provider: 'claude', account: 'lapsing',
        reason: 'expiring', expiresAt: NOW + 2 * DAY, handle: 'model-login:org_personal:claude:lapsing' },
      { kind: 'credential', credentialKey: 'login:claude:gone', provider: 'claude', account: 'gone',
        reason: 'signed-out', expiresAt: NOW - DAY, handle: 'model-login:org_personal:claude:gone' },
    ]));
    expect(credentialNotices(homes, 'org_personal', NOW)).toHaveLength(2);
  });

  it('notifies owners once, critically, and clears the notice when the login is renewed', async () => {
    const { homes, store, login } = await setup();
    login('lapsing', signedIn(NOW + 2 * DAY));
    const inbox = () => store.listInbox('owner', 'org_personal', { limit: 50 });

    await notifyCredentialAttention({ store, configHomes: homes }, NOW);
    await notifyCredentialAttention({ store, configHomes: homes }, NOW + 3_600_000); // hourly sweep: no duplicate
    const items = await inbox();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ urgency: 'critical', unread: true, actionable: true,
      subject: { kind: 'credential', credentialKey: 'login:claude:lapsing', reason: 'expiring' } });

    // Signing in again moves the deadline four weeks out: the notice is resolved.
    login('lapsing', signedIn(NOW + 28 * DAY));
    await notifyCredentialAttention({ store, configHomes: homes }, NOW + 7_200_000);
    expect(await inbox()).toEqual([]);
  });

  it('replaces the expiring notice when the login then signs out', async () => {
    const { homes, store, login } = await setup();
    login('lapsing', signedIn(NOW + 2 * DAY));
    await notifyCredentialAttention({ store, configHomes: homes }, NOW);
    login('lapsing', { accessToken: '', refreshToken: '', expiresAt: 0, refreshTokenExpiresAt: NOW + 2 * DAY });
    await notifyCredentialAttention({ store, configHomes: homes }, NOW + 3 * DAY);
    expect(await store.listInbox('owner', 'org_personal', { limit: 50 })).toEqual([
      expect.objectContaining({ subject: expect.objectContaining({ credentialKey: 'login:claude:lapsing', reason: 'signed-out' }) }),
    ]);
  });

  // #1803: a login its provider refused (a lapsed plan) is the login's problem,
  // told to the people who can fix it once, never on every task that used it.
  describe('logins a provider refused', () => {
    const PLAN_ENDED = "Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly)";
    const refused = (id: string, at = NOW): AccountView => ({ id, provider: 'claude', status: 'needs-attention', inUse: 0, maxConcurrent: 1,
      lastTransition: { source: 'provider-failure', sourceTaskId: 'task_a', kind: 'credential', provider: 'claude', at,
        diagnostic: { code: 'oauth_org_not_allowed', message: PLAN_ENDED } } });
    const available = (id: string): AccountView => ({ id, provider: 'claude', status: 'available', inUse: 0, maxConcurrent: 1 });

    it('names the login, what the provider said and the page that fixes it', () => {
      expect(refusalNotices([refused('login:claude:old-2'), available('login:claude:redwood'),
        { ...refused('login:claude:manual'), lastTransition: { source: 'manual', at: NOW } },
        refused('login:org_other:claude:theirs')], 'org_personal')).toEqual([
        { kind: 'credential', credentialKey: 'login:claude:old-2', provider: 'claude', account: 'old-2', reason: 'refused',
          expiresAt: NOW, handle: 'model-login:org_personal:claude:old-2', detail: PLAN_ENDED, link: 'https://claude.ai/settings/billing' },
      ]);
      expect(refusalNotices([refused('login:org_other:claude:theirs')], 'org_other')).toEqual([
        expect.objectContaining({ credentialKey: 'login:org_other:claude:theirs', account: 'theirs', handle: 'model-login:org_other:claude:theirs' }),
      ]);
    });

    it('tells owners once, keeps it through an outage of the coordinator, and withdraws it once the login works', async () => {
      const { homes, store, login } = await setup();
      login('old-2', signedIn(NOW + 20 * DAY));
      const inbox = () => store.listInbox('owner', 'org_personal', { limit: 50 });
      let accounts: AccountView[] = [refused('login:claude:old-2'), available('login:claude:redwood')];
      const deps = { store, configHomes: homes, accounts: async () => accounts };

      await notifyCredentialAttention(deps, NOW);
      await notifyCredentialAttention(deps, NOW + 3_600_000);
      const items = await inbox();
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ urgency: 'critical', unread: true, actionable: true, subject: {
        kind: 'credential', credentialKey: 'login:claude:old-2', reason: 'refused', detail: PLAN_ENDED, link: 'https://claude.ai/settings/billing' } });

      // The coordinator does not answer: what was told stands.
      await notifyCredentialAttention({ ...deps, accounts: async () => { throw new Error('unavailable'); } }, NOW + 7_200_000);
      expect(await inbox()).toHaveLength(1);

      // A person renewed the plan and retried: the login is available again.
      accounts = [available('login:claude:old-2'), available('login:claude:redwood')];
      await notifyCredentialAttention(deps, NOW + 10_800_000);
      expect(await inbox()).toEqual([]);
    });

    it('leaves a signed-out login to its signed-out notice', async () => {
      const { homes, store, login } = await setup();
      login('old-2', { accessToken: '', refreshToken: '', expiresAt: 0, refreshTokenExpiresAt: NOW - DAY });
      await notifyCredentialAttention({ store, configHomes: homes, accounts: async () => [refused('login:claude:old-2')] }, NOW);
      expect(await store.listInbox('owner', 'org_personal', { limit: 50 })).toEqual([
        expect.objectContaining({ subject: expect.objectContaining({ credentialKey: 'login:claude:old-2', reason: 'signed-out' }) }),
      ]);
    });
  });
});
