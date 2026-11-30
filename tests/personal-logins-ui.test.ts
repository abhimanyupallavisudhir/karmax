import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { closeConsoleBrowser, consolePage } from './helpers/console-page.js';

afterAll(closeConsoleBrowser);

const login = (account: string, use: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ key: `login:o:claude:${account}`,
  label: `claude:${account}`, provider: 'claude', kind: 'login', account, use: { signIn: true, manage: true, switchable: false, ...use }, ...extra });

async function accounts(credentials: any[], options: { width?: number } = {}) {
  const ui = await consolePage({ path: '/org/settings', viewport: { width: options.width ?? 1280, height: 900 }, api: ({ method, path: route, body }) => {
    if (route.startsWith('/api/organizations/o/credentials')) return { credentials, global: { own: {}, enabled: credentials.filter((c) => !c.signedOut).map((c) => c.key) } };
    if (route === '/api/organizations/o/accounts') return { handles: [], logins: credentials.filter((c) => c.kind === 'login') };
    if (route === '/api/organizations/o/accounts/status') return { accounts: credentials.map((c) => ({ id: c.key, status: 'available', inUse: 0, maxConcurrent: 10 })) };
    if (route === '/api/organizations/o/accounts/usage') return { usage: {}, pollable: [] };
    if (method === 'POST' && route === '/api/organizations/o/accounts/use') {
      const found = credentials.find((credential) => credential.key === body.accountId);
      found.use.kind = body.use;
      return { use: found.use };
    }
    return undefined;
  } });
  await ui.page.addStyleTag({ content: fs.readFileSync(path.resolve('web/styles.css'), 'utf8') });
  await ui.run(`S.organizations = [{ id: 'o', name: 'Org', slug: 'org' }]; S.organizationId = 'o';
    document.getElementById('main').innerHTML = '<div class="card" id="accounts-card" style="max-width:900px;margin:24px"><div id="cred-editor-global"></div></div>';
    renderCredentialEditor(document.getElementById('cred-editor-global'), 'global', { accounts: true, organizationId: 'o' })`);
  await ui.page.locator('.cred-row').first().waitFor();
  return ui;
}

describe('whose tasks a login runs, on its row', () => {
  it('says "Personal · Jane" or "Team plan", and one control switches it for whoever may', async () => {
    const ui = await accounts([
      login('mine', { kind: 'personal', name: 'Olivia', mine: true, switchable: true }),
      login('jane', { kind: 'personal', name: 'Jane', plan: 'max', locked: 'This is a max plan, which is for one person', signIn: false }),
      login('company', { kind: 'team', name: 'Olivia', mine: true, plan: 'team', switchable: true }),
      { key: 'key:handle:anthropic:o:work', label: 'API key: work', provider: 'anthropic', kind: 'key', account: 'work' },
    ]);
    const row = (account: string) => ui.page.locator(`[data-key="login:o:claude:${account}"]`);
    expect(await row('jane').locator('span.login-use').innerText()).toBe('Personal · Jane');
    expect(await row('jane').locator('span.login-use').getAttribute('title')).toBe('This is a max plan, which is for one person. Runs only Jane’s own tasks.');
    expect(await row('jane').locator('select.login-use').count()).toBe(0);
    expect(await row('mine').locator('select.login-use option').allInnerTexts()).toEqual(['Personal · Olivia', 'Team plan']);
    expect(await row('company').locator('select.login-use').inputValue()).toBe('team');
    expect(await ui.page.locator('[data-key^="key:"] .login-use').count()).toBe(0);
    if (process.env.KARMAX_UI_SHOT) await ui.page.locator('#accounts-card').screenshot({ path: process.env.KARMAX_UI_SHOT });

    await row('mine').locator('select.login-use').selectOption('team');
    await expect.poll(() => ui.calls.filter((call) => call.path.endsWith('/accounts/use'))).toEqual([
      expect.objectContaining({ method: 'POST', body: { accountId: 'login:o:claude:mine', use: 'team' } })]);
    await expect.poll(() => row('mine').locator('select.login-use').inputValue()).toBe('team');
    // Someone else's: removed by whoever manages accounts, signed in to again only by them.
    await row('jane').locator('.acct-expand').click();
    expect(await row('jane').locator('.cred-signin-again').count()).toBe(0);
    expect(await row('jane').locator('.cred-del').isVisible()).toBe(true);
    expect(ui.errors).toEqual([]);
    await ui.close();
  });

  it('fits a phone, and offers nobody else a sign-in to a signed-out one', async () => {
    const ui = await accounts([login('jane', { kind: 'personal', name: 'Jane Elizabeth Worthington-Smythe', signIn: false, manage: false }, { signedOut: true }),
      login('a-rather-long-account-name', { kind: 'personal', name: 'Olivia', mine: true, switchable: true })], { width: 390 });
    expect(await ui.page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
    expect(await ui.page.locator('.cred-signin').count()).toBe(0);
    expect(await ui.page.locator('.acct-state.bad').getAttribute('title')).toBe('Only Jane Elizabeth Worthington-Smythe can sign in again');
    const janes = ui.page.locator('[data-key="login:o:claude:jane"]');
    await janes.locator('.acct-expand').click();
    expect(await janes.locator('.cred-del').count()).toBe(0);
    if (process.env.KARMAX_UI_SHOT) await ui.page.screenshot({ path: process.env.KARMAX_UI_SHOT.replace('.png', '-phone.png') });
    await ui.close();
  });
});

describe('what a teammate is told', () => {
  const message = 'Add your own Claude account (Jane\'s is personal)';

  it('before the task is made, with where to add it; an Avatār’s fork is asked about as such', async () => {
    const ui = await consolePage({ path: '/org/workspace' });
    await ui.run(`S.organizations = [{ id: 'o', name: 'Org', slug: 'org' }]; S.organizationId = 'o'; S.projects = [{ id: 'p', name: 'Web', slug: 'web', organizationId: 'o' }]`);
    const gaps = await ui.run<any[]>(`readinessGaps({ agents: [{ provider: 'claude', ready: false, need: { provider: 'claude', personal: { message: ${JSON.stringify(message)} } } },
      { provider: 'claude', ready: false, need: { provider: 'claude', computerless: 'x', computerlessFix: 'key', personal: { nobody: true, message: 'Add an API key or a team plan: Jane\\'s is personal' } } }],
      compute: { ready: true } }, 'p')`);
    expect(gaps.map((gap) => [gap.label, gap.href])).toEqual([[message, '/org/settings?add=claude#account-add'],
      ['Add an API key or a team plan: Jane\'s is personal', '/org/settings#settings-agents']]);
    await ui.close();
  });

  it('while it waits: the same sentence once, never "Waiting for quota"', async () => {
    const ui = await consolePage({ path: '/org/workspace' });
    await ui.run(`S.organizations = [{ id: 'o', name: 'Org', slug: 'org' }]; S.organizationId = 'o'`);
    const wait = { kind: 'account', provider: 'claude', reason: 'login', detail: message };
    expect(await ui.run(`waitingText(${JSON.stringify(wait)})`)).toBe(message);
    const notice = await ui.run<string>(`conversationWaitNotice({ status: 'waiting', waitingFor: ${JSON.stringify(wait)}, projectId: 'p', taskId: 't' })`);
    expect(notice.replace(/<[^>]+>/g, ' ').match(/Add your own Claude account/g)).toHaveLength(1);
    expect(notice).toContain('/org/settings?add=claude#account-add');
    expect(await ui.run(`presenceDetail({ waitingFor: ${JSON.stringify(wait)} })`)).toBe('');
    expect(await ui.run(`waitingText(${JSON.stringify({ ...wait, detail: 'No claude credential — add one, or stop this agent' })})`)).toBe('Needs a Claude account');
    await ui.close();
  });
});
