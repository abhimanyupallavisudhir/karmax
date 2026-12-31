// A navigation tavya stops in an agents' tab, in a real Chromium, through the command layer the extension and tavya's
// browser on a person's computer share (browser-extension/lib/commands.js): the tab shows tavya's held page
// (lib/held-page.js), never Chrome's "This page has been blocked by Chrome" (ERR_BLOCKED_BY_CLIENT), and goes on by
// itself once the site is lent (indike #96: Wikipedia's sign-in redirected to auth.wikimedia.org, not yet lent).
// HELD_PAGE_SHOTS=<dir> keeps screenshots of it, light and dark.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { commandsPage, type CommandsPage } from './helpers/agent-commands-page.js';

let at: CommandsPage;
let other: string;
const STATUS = 'https://tavya.test/acme/indike-org/tasks/96/status';
const shots = process.env.HELD_PAGE_SHOTS;

beforeAll(async () => {
  at = await commandsPage();
  // Another site of the same server (localhost, not 127.0.0.1): the sign-in a lent site redirects to.
  other = at.origin.replace('127.0.0.1', 'localhost');
  at.serve('/start', (res) => { res.writeHead(302, { location: `${other}/login?returnto=Main_Page` }); res.end(); });
  at.serve('/login?returnto=Main_Page', (res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><title>Log in</title><h1>Log in here</h1>'); });
}, 60_000);
afterAll(async () => { await at?.close(); });
beforeEach(async () => {
  at.policy = { identity: 1, otherSites: 'allow', sites: { [new URL(at.origin).host]: { access: 'allowed' } } };
  at.signedInto = [new URL(other).host];
  at.status = STATUS;
  at.openForPerson = undefined;
  await at.page.goto('about:blank');
});

// Read while it may be navigating (a destroyed context reads as nothing yet).
const heading = () => at.page.evaluate(() => (globalThis as any).document.querySelector('h1')?.textContent ?? '').catch(() => '');
const until = async (check: () => Promise<boolean>, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 50))) if (await check()) return;
  throw new Error('timed out');
};

describe('a held page in a real Chromium', () => {
  it('a redirect to a site not lent shows tavya’s page at that address, saying why; once lent it goes on by itself', async () => {
    const opened: string[] = [];
    at.openForPerson = async (url) => { opened.push(url); };
    const site = new URL(other).host;
    const refused = await at.run('new_page', { url: `${at.origin}/start` }).catch((error) => error);
    // Where it came from (#1887): Chrome names the redirect's request, so the site it came from is the lent one, never its address.
    const from = new URL(at.origin).host;
    expect(refused.extra).toMatchObject({ code: 'needs_site', site, acted: true, method: 'GET', page_id: 1, reason: 'signed-in', from, redirect: true });
    expect(at.page.url()).toBe(`${other}/login?returnto=Main_Page`);
    const text = await at.page.evaluate(() => (globalThis as any).document.body.innerText);
    expect(text).toContain(`${from}’s sign-in goes through ${site}.`);
    expect(text).toContain(`Waiting for your OK to let agents use ${site} as you.`);
    expect(text).not.toMatch(/blocked by Chrome|ERR_BLOCKED_BY_CLIENT/i);
    expect(await at.page.evaluate(() => (globalThis as any).document.querySelectorAll('button, form, input, script').length)).toBe(0);
    if (shots) {
      for (const scheme of ['light', 'dark'] as const) {
        await at.page.emulateMedia({ colorScheme: scheme });
        await at.page.setViewportSize({ width: 900, height: 520 });
        await at.page.screenshot({ path: path.join(shots, `held-page-${scheme}.png`) });
      }
    }
    // The person follows its link: the task's Status opens in a tab of theirs, and this tab stays held.
    await at.page.click('a');
    await until(async () => opened.length > 0);
    expect(opened).toEqual([STATUS]);
    expect(at.page.url()).toBe(`${other}/login?returnto=Main_Page`);
    expect(await heading()).toBe(site);
    // Lent: the policy reaches the browser, and the tab goes on without an agent's command.
    at.policy = { ...at.policy, sites: { ...(at.policy.sites as object), [site]: { access: 'allowed' } } };
    expect(await at.resumeHeld()).toEqual([1]);
    await until(async () => (await heading()) === 'Log in here');
    await at.page.waitForLoadState('load');
    expect(await at.run('take_snapshot')).toMatchObject({ page_id: 1, url: `${other}/login?returnto=Main_Page`, site });
  });

  it('a link from a lent page: the held page says where it came from, no sign-in claimed (#1887)', async () => {
    at.serve('/page', (res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<!doctype html><title>Page</title><a href="${other}/docs/start?secret=1">Docs</a>`); });
    const site = new URL(other).host;
    const from = new URL(at.origin).host;
    await at.run('new_page', { url: `${at.origin}/page` });
    const snapshot = await at.run('take_snapshot');
    const uid = /uid=(\S+) link "Docs"/.exec(String(snapshot.snapshot))?.[1];
    expect(uid).toBeTruthy();
    const refused = await at.run('click', { uid }).catch((error) => error);
    expect(refused.extra).toMatchObject({ code: 'needs_site', site, acted: true, from });
    expect(refused.extra.redirect).toBeUndefined();
    const text = await at.page.evaluate(() => (globalThis as any).document.body.innerText);
    expect(text).toContain(`${from} leads to ${site}.`);
    expect(text).not.toContain('sign-in');
  });

  it('a site the person keeps from agents: held with no link, and agents cannot act on it', async () => {
    const site = new URL(other).host;
    at.policy = { ...at.policy, sites: { ...(at.policy.sites as object), [site]: { access: 'blocked' } } };
    at.openForPerson = async () => {};
    await at.run('new_page', { url: `${at.origin}/start` }).catch((error) => error);
    const text = await at.page.evaluate(() => (globalThis as any).document.body.innerText);
    expect(text).toContain(`${site} is closed to agents.`);
    expect(await at.page.evaluate(() => (globalThis as any).document.querySelectorAll('a').length)).toBe(0);
    expect((await at.run('take_snapshot').catch((error) => error)).extra).toMatchObject({ code: 'blocked', site });
  });
});
