import { afterAll, afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { organizationScope } from '../src/platform/authorization.js';
import { peopleFilesFixture, PASSWORD } from './helpers/people-files-fixture.js';
import { FILE_SHARE_REACH } from '../src/platform/authz/rules/file-shares.js';

// Sharing in the shipped console (wiki planned/files-drive D11; features/project-files
// § Sharing), with real sign-ins: the Share dialog with people and link kinds; the
// person it is shared with — outside the organization, in their own — finding it
// in Shared with me on their Files page, opening it from the share down and adding
// to it; the upload-only drop page; and the organization's setting. Screens land
// in design/files/share-*.png when SHOTS=1.

declare const document: any;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser | undefined;
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'files') : '';

async function open(url: string, email?: string, viewport = { width: 1280, height: 860 }) {
  browser ??= await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  const context = await browser.newContext({ serviceWorkers: 'block', viewport });
  cleanups.push(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('dialog', (dialog) => void dialog.accept());
  if (email) expect((await page.request.post(`${url}/api/auth/sign-in/email`, {
    headers: { origin: url, 'x-forwarded-for': `203.0.113.${Math.floor(Math.random() * 250)}` }, data: { email, password: PASSWORD },
  })).status()).toBe(200);
  const shoot = async (name: string, fullPage = false) => {
    if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `share-${name}.png`), fullPage }); }
  };
  return { page, errors, shoot };
}

const step = async (page: Page, errors: string[], name: string, run: () => Promise<void>) => {
  try { await run(); } catch (error: any) {
    const body = await page.locator('body').innerText({ timeout: 1000 }).catch(() => '(unreadable)');
    throw new Error(`${name}: ${error?.message ?? error}\nURL: ${page.url()}\nPage: ${body.slice(0, 2000)}\nErrors: ${errors.join('; ')}`);
  }
};

it('shares a folder with people and by link, shows it in the person’s Shared with me, opens it from the share down, and takes files through a drop page', { timeout: 240_000 }, async () => {
  const f = await peopleFilesFixture(cleanups);
  // Files at the shared drive's top level (its data), made as Grace makes them in Files.
  expect((await f.change('grace', f.shared.id, [{ op: 'mkdir', path: 'Reports' }, { op: 'mkdir', path: 'Inbox' }])).status).toBe(200);
  expect((await f.change('grace', f.shared.id, [{ op: 'write', path: 'Reports/q3.md', text: '# Q3\n\nRevenue up.\n', expect: null },
    { op: 'write', path: 'Reports/q4.md', text: '# Q4\n', expect: null }, { op: 'write', path: 'Inbox/old.txt', text: 'private\n', expect: null }])).status).toBe(200);
  await f.store.kvSet(`conversation-sharing:organization:${f.organization.id}`, 'enabled');
  // Mark is in the organization; Priya is not: she has her own, as everyone who signs up does.
  const mark = await f.identity.createUser({ name: 'Mark Li', email: 'mark@example.test', password: PASSWORD });
  await (f.identity as any).db.prepare('UPDATE user SET emailVerified = 1 WHERE id = ?').run(mark.id);
  await f.store.setOrganizationMembership(f.organization.id, mark.id, 'member');
  await f.authorization.grant('system:test', { principalId: `user:${mark.id}`, scopeKey: organizationScope(f.organization.id), profileId: 'viewer' });
  const priya = await f.identity.createUser({ name: 'Priya Raman', email: 'priya@example.test', password: PASSWORD });
  // She verified her address (as a Google or GitHub sign-in does): an address names an account only then.
  await (f.identity as any).db.prepare('UPDATE user SET emailVerified = 1 WHERE id = ?').run(priya.id);
  const hers = await f.store.createOrganization({ name: 'Priya', ownerUserId: priya.id });
  await f.authorization.bootstrapOrganizationOwner('system:test', priya.id, hers.id);
  await f.store.createProject('Notes', {}, hers.id, { creator: priya.id });

  const grace = await open(f.server.url, f.people.grace.email);
  const dialog = grace.page.locator('.files-share-dialog');
  await step(grace.page, grace.errors, 'Share adds people by email, Can edit or with an expiry, and makes a Latest link', async () => {
    const { page } = grace;
    await page.goto(`${f.server.url}/${f.organization.slug}/shared-drive/files/Reports`);
    await page.locator('.files-row', { hasText: 'q3.md' }).waitFor();
    await page.getByRole('button', { name: 'Close setup guide' }).click({ timeout: 2_000 }).catch(() => {});
    await page.locator('#files-share:not([hidden])').click();
    await dialog.waitFor();
    await dialog.locator('[data-people]').fill('priya@example.test');
    await dialog.locator('[data-access]').selectOption('write');
    await dialog.locator('[data-share-people]').click();
    const her = dialog.locator('.files-share-person', { hasText: 'Priya Raman' });
    await her.waitFor();
    expect(await her.locator('[data-person]').inputValue()).toBe('write');
    expect(await her.locator('.files-share-sub').innerText()).toContain('outside the organization');
    // Mark (a member, found by name in the organization) can view for a week.
    await page.waitForFunction(() => [...document.querySelectorAll('#files-share-people-options option')].some((option: any) => option.textContent === 'Mark Li'));
    await dialog.locator('[data-people]').fill('mark@example.test');
    await dialog.locator('[data-share-people]').click();
    const him = dialog.locator('.files-share-person', { hasText: 'Mark Li' });
    await him.waitFor();
    await him.locator('[data-person]').selectOption('expire:7');
    await him.locator('.files-share-sub', { hasText: /until / }).waitFor();
    expect(await him.locator('[data-person]').inputValue()).toBe('read');
    // Get link: a Latest link; the other kinds are offered beside it (Upload only: this is a data folder).
    const getLink = dialog.locator('[data-new-link="latest"]');
    expect([await getLink.innerText(), await getLink.getAttribute('class')]).toEqual(['Get link', expect.stringContaining('primary')]);
    expect(await dialog.locator('[data-new-link]').evaluateAll((buttons: any[]) => buttons.map((button) => [button.textContent, !!button.title])))
      .toEqual([['Get link', true], ['Share this version', true], ['Upload only', true]]);
    await page.waitForFunction(() => !document.querySelector('.action-pending, .action-succeeded'));
    await grace.shoot('dialog-get-link');
    await getLink.click();
    expect(await dialog.locator('[data-kind="latest"] .files-share-kind').innerText()).toBe('Latest');
    await dialog.locator('[data-kind="latest"] [data-link]').waitFor();
    // Until a month from now.
    await dialog.locator('[data-kind="latest"] [data-link-menu]').selectOption('expire:30');
    await page.waitForFunction(() => (document.querySelector('.files-share-dialog [data-kind="latest"] [data-link-menu]')?.selectedOptions[0]?.textContent || '').startsWith('Until '));
    expect(await dialog.locator('[data-kind="latest"] [data-link]').inputValue()).toMatch(/\/share\/files\/[A-Za-z0-9_-]{43}$/);
    expect(await dialog.locator('[data-new-link]').evaluateAll((buttons: any[]) => buttons.map((button) => button.dataset.newLink))).toEqual(['snapshot', 'upload']);
    await page.waitForFunction(() => !document.querySelector('.action-pending, .action-succeeded'));
    await grace.shoot('dialog');
    // Removing someone takes effect at once.
    await him.locator('[data-person]').selectOption('remove');
    await him.waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
  });

  await step(grace.page, grace.errors, 'Share this version makes a Snapshot; Share latest instead adds a Latest link and the snapshot keeps the version shared', async () => {
    const { page } = grace;
    await page.goto(`${f.server.url}/${f.organization.slug}/shared-drive/files/Reports/q4.md`);
    await page.locator('#files-share:not([hidden])').click();
    await dialog.waitFor();
    // A file: no Upload only.
    expect(await dialog.locator('[data-new-link]').evaluateAll((buttons: any[]) => buttons.map((button) => button.textContent))).toEqual(['Get link', 'Share this version']);
    await dialog.locator('[data-new-link="snapshot"]').click();
    const row = dialog.locator('[data-kind="snapshot"]');
    await row.locator('[data-link]').waitFor();
    expect(await row.locator('.files-share-kind').innerText()).toBe('Snapshot');
    const old = await row.locator('[data-link]').inputValue();
    // Its menu offers a Latest link beside it, explained in a tooltip.
    expect(await row.locator('[data-link-menu] option[value="latest-instead"]').getAttribute('title'))
      .toBe('Makes a new link that always shows the current version. This link keeps showing the version you shared.');
    await row.locator('[data-link-menu]').selectOption('latest-instead');
    await dialog.locator('[data-kind="latest"] [data-copy]:focus').waitFor();
    expect(await dialog.locator('[data-kind]').evaluateAll((rows: any[]) => rows.map((each) => [each.dataset.kind, each.querySelector('.files-share-kind').textContent])))
      .toEqual([['latest', 'Latest'], ['snapshot', 'Snapshot']]);
    const latest = await dialog.locator('[data-kind="latest"] [data-link]').inputValue();
    expect(latest).not.toBe(old);
    // With a Latest link there, the choice is not offered again.
    expect(await row.locator('[data-link-menu] option[value="latest-instead"]').count()).toBe(0);
    expect(await dialog.locator('[data-new-link]').count()).toBe(0);
    // After an edit: the old URL shows the version shared, the new one what is there now.
    expect((await f.change('grace', f.shared.id, [{ op: 'write', path: 'Reports/q4.md', text: '# Q4, revised\n' }])).status).toBe(200);
    const visitor = await open(f.server.url, undefined, { width: 900, height: 700 });
    await visitor.page.goto(old);
    await visitor.page.locator('.files-rendered h1', { hasText: /^Q4$/ }).waitFor();
    await visitor.page.goto(latest);
    await visitor.page.locator('.files-rendered h1', { hasText: 'Q4, revised' }).waitFor();
    expect(visitor.errors).toEqual([]);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
  });

  const her = await open(f.server.url, priya.email);
  await step(her.page, her.errors, 'Priya finds it in Shared with me on her own Files page, opens it from the share down, and adds to it', async () => {
    const { page } = her;
    await page.goto(`${f.server.url}/${hers.slug}/files`);
    await page.getByRole('button', { name: 'Close setup guide' }).click({ timeout: 2_000 }).catch(() => {});
    const row = page.locator('#files-shared .files-recent-row', { hasText: 'Reports' });
    await row.waitFor();
    expect(await row.locator('.files-recent-where').innerText()).toBe('Acme / Shared drive');
    expect(await row.locator('.files-recent-when').innerText()).toBe('Grace Owner · Can edit');
    // A section between Recent and Artifacts, not a tab.
    expect(await page.evaluate(() => {
      const recent = document.querySelector('#files-recent'), mine = document.querySelector('#files-shared'), artifacts = document.querySelector('#files-artifacts');
      return !!(recent.compareDocumentPosition(mine) & 4) && !!(mine.compareDocumentPosition(artifacts) & 4);
    })).toBe(true);
    await her.shoot('shared-with-me', true);
    await row.click();
    await page.waitForURL(/\/files\/~shared\/fg_[^/]+$/);
    await page.locator('.files-row', { hasText: 'q3.md' }).waitFor();
    expect(await page.locator('.files-crumb').allInnerTexts()).toEqual([hers.slug, 'Shared with me', 'Reports']);
    expect(await page.locator('#files-view').count()).toBe(0);
    // Can edit: she adds a file here.
    const chooser = page.waitForEvent('filechooser');
    await page.keyboard.press('Shift+U');
    await page.locator('.files-menu button', { hasText: /^Files/ }).click();
    await (await chooser).setFiles([{ name: 'notes-from-priya.md', mimeType: 'text/markdown', buffer: Buffer.from('# From Priya\n') }]);
    await page.locator('.files-row', { hasText: 'notes-from-priya.md' }).waitFor();
    expect(await f.raw('grace', f.shared.id, 'Reports/notes-from-priya.md')).toBe('# From Priya\n');
    await her.shoot('opened');
    await page.locator('.files-link', { hasText: 'q3.md' }).click();
    await page.locator('.files-rendered h1', { hasText: 'Q3' }).waitFor();
    expect(page.url()).toMatch(/\/files\/~shared\/fg_[^/]+\/q3\.md$/);
    expect(await page.locator('.files-crumb').allInnerTexts()).toEqual([hers.slug, 'Shared with me', 'Reports', 'q3.md']);
    // Up from the share goes back to her Files page, never into the project.
    await page.goBack();
    await page.locator('.files-row', { hasText: 'q3.md' }).waitFor();
    await page.keyboard.press('Backspace');
    await page.waitForURL(new RegExp(`/${hers.slug}/files$`));
    expect(her.errors).toEqual([]);
  });

  await step(grace.page, grace.errors, 'an Upload only link opens a drop page that shows nothing of what is there', async () => {
    const made = await f.call('grace', 'POST', `/api/projects/${f.shared.id}/file-shares?path=Inbox`, { kind: 'upload' });
    expect(made.status).toBe(200);
    const url = made.body.links.find((link: any) => link.kind === 'upload').url;
    const drop = await open(f.server.url, undefined, { width: 900, height: 700 });
    await drop.page.goto(`${f.server.url}${url}`);
    await drop.page.locator('.shared-drop-title', { hasText: 'Inbox' }).waitFor();
    expect(await drop.page.locator('body').innerText()).not.toContain('old.txt');
    await drop.page.locator('.shared-drop-zone input[type="file"]').setInputFiles([
      { name: 'invoice.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 fake') },
      { name: 'old.txt', mimeType: 'text/plain', buffer: Buffer.from('mine') },
    ]);
    await drop.page.locator('.shared-drop-file.done', { hasText: 'invoice.pdf' }).waitFor();
    // Saved as "old (1).txt" beside the file the guest can't see, and never told so: that name would say old.txt is there.
    await drop.page.locator('.shared-drop-file.done', { hasText: 'old.txt' }).waitFor();
    expect(await drop.page.locator('.shared-drop-file', { hasText: 'old.txt' }).locator('.shared-drop-state').innerText()).toBe('Uploaded');
    expect(await drop.page.locator('body').innerText()).not.toContain('(1)');
    expect(await f.raw('grace', f.shared.id, 'Inbox/old.txt')).toBe('private\n');
    expect(await f.raw('grace', f.shared.id, 'Inbox/old (1).txt')).toBe('mine');
    await drop.shoot('drop');
    expect(drop.errors).toEqual([]);
  });

  await step(grace.page, grace.errors, 'an invite’s link, opened signed in, opens what was shared from the share down', async () => {
    const sent: Array<{ text: string }> = [];
    (f.gateway as any).deps.email = { configured: async () => true, send: async (message: { text: string }) => { sent.push(message); } };
    expect((await f.call('grace', 'POST', `/api/projects/${f.shared.id}/file-shares/people`, { path: 'Reports', people: ['nina.work@corp.test'], access: 'read' })).status).toBe(200);
    const link = /https?:\/\/\S+\/invite\?share=[A-Za-z0-9_-]{43}\S*/.exec(sent[0]?.text ?? '')?.[0];
    expect(link).toBeTruthy();
    // Nina's account has another address of hers; the link is what proves the invite is hers.
    const nina = await f.identity.createUser({ name: 'Nina Park', email: 'nina@home.test', password: PASSWORD });
    const own = await f.store.createOrganization({ name: 'Nina', ownerUserId: nina.id });
    await f.authorization.bootstrapOrganizationOwner('system:test', nina.id, own.id);
    const invited = await open(f.server.url, nina.email);
    await invited.page.goto(link!.replace(/^https?:\/\/[^/]+/, f.server.url));
    await invited.page.waitForURL(/\/files\/~shared\/fg_[^/]+$/);
    await invited.page.locator('.files-row', { hasText: 'q3.md' }).waitFor();
    expect(await invited.page.locator('.files-crumb').allInnerTexts()).toEqual([own.slug, 'Shared with me', 'Reports']);
    expect(invited.errors).toEqual([]);
  });

  await step(grace.page, grace.errors, 'the organization’s settings hold Outside sharing beside Public links', async () => {
    const { page } = grace;
    await page.goto(`${f.server.url}/${f.organization.slug}/settings#organization-conversation-sharing`);
    const toggle = page.locator('#organization-conversation-sharing [data-outside]');
    await toggle.waitFor();
    expect(await toggle.isChecked()).toBe(true);
    await page.locator('#organization-conversation-sharing').scrollIntoViewIfNeeded();
    await grace.shoot('setting');
    await toggle.uncheck();
    await page.waitForFunction(() => !document.querySelector('#organization-conversation-sharing [data-outside]')?.disabled);
    expect(await f.store.kvGet(`file-sharing-outside:organization:${f.organization.id}`)).toBe('disabled');
    // Priya's share stops while it is off.
    expect((await f.call({ bearer: (await f.tokens.mintPrincipal(`user:${priya.id}`, [], undefined, undefined, undefined, undefined, { shares: FILE_SHARE_REACH })).token }, 'GET',
      `/api/projects/${f.shared.id}/files?path=Reports`)).status).toBe(404); // outside the organization: as if missing (features/public-projects § Zero leakage)
  });
  expect(grace.errors).toEqual([]);
});
