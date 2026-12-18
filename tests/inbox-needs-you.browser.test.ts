// Task #1495 (2026-12-15): "the Inbox page is a mess, it lists all the project
// CEO drafts." The owner holds a global grant, so the Inbox (`for:me` over every
// organization) listed all 35 organizations' CEOs at its top — 30 of them
// never-started drafts — and his own 3 drafts, above his 4 real asks: 42 rows.
// Its four critical notices (sign-ins, Cloudflare R2 at 95%) were counted by
// the bell but shown nowhere. The Inbox now lists only what waits on the
// person, notices included, most urgent first, then newest. #1520 put his own
// drafts back, after all of that (the owner missed them); never a CEO's.
import { afterAll, beforeAll, expect, it } from 'vitest';
import path from 'node:path';
import type { Browser } from 'playwright';
import { hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';
import { seedOwnerInbox } from './helpers/owner-inbox.js';

let browser: Browser, g: HostedGateway;
beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway();
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

it('lists what needs the owner, loudest first, notices among the tasks, then his own drafts: no CEO', async () => {
  const seed = await seedOwnerInbox(g);
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.95', viewport: { width: 1280, height: 900 } });
  const shots = process.env.KARMAX_SCREENSHOT_DIR;
  try {
    await signIn(context, g.url, seed.owner.email, seed.password);
    const rows = page.locator('#main .task-list .task-row');
    const listed = async () => await rows.evaluateAll((els) => els.map((el) => {
      const inbox = el.getAttribute('data-inbox');
      return { kind: inbox ? 'notice' : el.getAttribute('data-draft') ? 'draft' : 'task', id: inbox || el.getAttribute('data-id') || el.getAttribute('data-draft') || '',
        label: el.querySelector('.task-state .status-label')?.textContent?.trim() || '',
        urgency: el.querySelector('.urgency-chip')?.className.replace('urgency-chip', '').trim() || 'normal' };
    }));

    await step('the bell opens the Inbox: every ask and notice, most urgent first, then newest', async () => {
      await page.goto(g.url);
      await page.locator('#bell').click();
      await page.waitForURL(/\/inbox$/);
      await expect.poll(async () => (await listed()).length, { timeout: 15_000 }).toBe(seed.expected.length);
    });
    expect(await listed()).toEqual(seed.expected);
    // No CEO the owner can merely reach, nor one the platform made for him.
    const ids = (await listed()).map((row) => row.id);
    for (const id of seed.ceos) expect(ids).not.toContain(id);
    // The bell counts exactly the unread rows the page draws: never a draft.
    const asks = seed.expected.filter((row) => row.kind !== 'draft').length;
    const unread = await page.locator('#main .task-list .task-row.unread').count();
    await expect.poll(async () => Number(await page.locator('#bell-badge').innerText())).toBe(unread);
    expect(unread).toBe(asks);
    // The search box counts both kinds of row it lists.
    const notices = seed.expected.filter((row) => row.kind === 'notice').length;
    expect(await page.locator('#main .search-count').innerText()).toBe(`${seed.expected.length - notices} tasks · ${notices} notices`);
    // Loud rows say how loud, with the meaning on hover; normal ones say nothing.
    const critical = page.locator(`#main [data-id="${seed.expected[0]!.id}"] .urgency-chip.critical`);
    expect(await critical.getAttribute('title')).toMatch(/alerts you/);
    expect(await page.locator(`#main [data-id="${seed.expected[4]!.id}"] .urgency-chip`).count()).toBe(0);
    if (shots) await page.screenshot({ path: path.join(shots, 'inbox-after.png') });

    // No Drafts chip: they are in For me. `is:my-draft` still lists only them.
    const chips = await page.locator('.views-bar .view-chip').evaluateAll((els) => els.map((el) => el.getAttribute('data-view')));
    expect(chips.slice(0, 2)).toEqual(['__for_me__', '__active__']);
    expect(chips).not.toContain('builtin:drafts');

    await step('an organization\'s own list still leads with its CEO', async () => {
      await page.goto(`${g.url}/${seed.organization.slug}`);
      await page.locator('#main .task-row').first().waitFor();
      expect(await page.locator('#main .task-row').first().innerText()).toContain('CEO');
      // …and lists his drafts in it, after what asks him.
      for (const id of seed.drafts) await page.locator(`#main .task-row[data-draft="${id}"]`).waitFor();
      if (shots) await page.screenshot({ path: path.join(shots, 'org-home-for-me.png') });
    });
    expect(errors).toEqual([]);
  } finally { await context.close(); }
}, 180_000);
