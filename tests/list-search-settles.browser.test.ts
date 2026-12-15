// Task #1091 (2026-11-29): opening the thesis project from the organization home
// showed "Searching…" for ever; only a reload brought its tasks. The project
// route started the list's search while the page was still the home, so it
// searched the organization (S.tab still 'home'), and when that answer came the
// list was the project's: the answer was dropped as stale, and the route awaited
// that same dropped search instead of running its own. Nothing ever cleared the
// spinner.
// Now the search belongs to the list it was started for, and every list read
// ends in rows, an empty state or a compact error with Try again: a stale answer
// starts the list's own read, and a read that never answers times out.
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';

let browser: Browser, g: HostedGateway;
const PASSWORD = 'correct horse battery staple 42';

beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway();
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

const searching = (page: Page) => page.locator('#main .search-pending');
const shots = process.env.KARMAX_SCREENSHOT_DIR;
// The console as served, with some of its constants changed (a shorter list-read
// timeout, a smaller page) so a test can outwait or outgrow them.
async function patchConsole(page: Page, constants: Record<string, number>) {
  await page.route(/\/app\.js(\?|$)/, async (route) => {
    const response = await route.fetch();
    let body = await response.text();
    for (const [name, value] of Object.entries(constants)) {
      body = body.replace(new RegExp(`const ${name} = [\\d_]+;`), `const ${name} = ${value};`);
      expect(body).toContain(`const ${name} = ${value};`);
    }
    await route.fulfill({ response, body });
  });
}

it('a project opened from the organization home lists its tasks, however slow the home\'s search', async () => {
  const { organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.91', viewport: { width: 1280, height: 860 } });
  try {
    await signIn(context, g.url, 'ada@example.test', PASSWORD);
    const website = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Website' });
    const thesis = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Thesis' });
    const draft = (projectId: string, prompt: string) => consoleRequest(context, g.url, 'POST', `/api/projects/${projectId}/tasks`,
      { workflow: 'software-dev', params: { prompt }, draft: true });
    const footer = await draft(website.id, 'Fix the footer');
    const chapter = await draft(thesis.id, 'Write chapter three');
    // The home lists both drafts; Thesis's For me lists neither (drafts ask
    // nothing) and its Drafts chip counts its own one, so a late home answer
    // painted over it would show.
    const rows = page.locator(`#main .task-row[data-draft="${footer.id}"], #main .task-row[data-draft="${chapter.id}"]`);
    const drafts = page.locator('.view-chip[data-view="builtin:drafts"] .view-count');

    await step('the home loads', async () => {
      await page.goto(`${g.url}/acme?q=${encodeURIComponent('is:my-draft -is:archived')}`);
      await expect.poll(() => rows.count()).toBe(2);
      await expect.poll(() => searching(page).count()).toBe(0);
    });

    // The organization's search answers late, as a large organization's does.
    let organizationSearches = 0;
    await page.route(/\/api\/organizations\/[^/]+\/search\?/, async (route) => {
      organizationSearches++;
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.continue().catch(() => {});
    });
    await step('the sidebar opens Thesis: its list settles with its task', async () => {
      await page.locator(`.project-link[data-project="${thesis.id}"]`).click();
      await expect.poll(() => page.url()).toBe(`${g.url}/acme/thesis`);
      await expect.poll(() => drafts.textContent({ timeout: 500 }).catch(() => ''), { timeout: 6000 }).toBe('1');
      await expect.poll(() => searching(page).count(), { timeout: 6000 }).toBe(0);
      expect(await rows.count()).toBe(0);
    });
    // The project's list never asks the organization.
    expect(organizationSearches).toBe(0);
    // And a late answer from the home cannot repaint it later.
    await page.waitForTimeout(2000);
    expect(await rows.count()).toBe(0);
    expect(await drafts.textContent()).toBe('1');
    expect(await searching(page).count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);

it('a list read that never answers ends in Try again, which lists the tasks', async () => {
  const { organization } = await g.owner({ name: 'Bea', email: 'bea@example.test', password: PASSWORD, organization: 'Bonn' });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.92', viewport: { width: 1280, height: 860 } });
  try {
    await signIn(context, g.url, 'bea@example.test', PASSWORD);
    const thesis = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Thesis' });
    const chapter = await consoleRequest(context, g.url, 'POST', `/api/projects/${thesis.id}/tasks`,
      { workflow: 'software-dev', params: { prompt: 'Write chapter three' }, draft: true });
    await patchConsole(page, { LIST_READ_TIMEOUT_MS: 1500 });
    // The project's first reads never answer (a connection lost on the way):
    // its search, and the task index the route waits for before painting.
    let hang = true;
    await page.route(/\/api\/projects\/[^/]+\/(search|tasks)\?/, async (route) => {
      if (hang) return; // never fulfilled
      await route.continue();
    });
    await step('a direct load whose search never answers says so, with Try again', async () => {
      await page.goto(`${g.url}/bonn/thesis?q=${encodeURIComponent('is:my-draft')}`);
      await page.locator('#retry-search').waitFor({ timeout: 8000 });
      expect(await page.locator('#main').innerText()).toContain('The server took too long');
      if (shots) await page.screenshot({ path: `${shots}/list-search-timed-out.png` });
      expect(await searching(page).count()).toBe(0);
    });
    await step('Try again lists the tasks', async () => {
      hang = false;
      await page.locator('#retry-search').click();
      await page.locator(`#main .task-row[data-draft="${chapter.id}"]`).waitFor();
      expect(await searching(page).count()).toBe(0);
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);

// A search carries its own AbortSignal (timeout, superseding), which takes it out
// of api()'s sharing of identical reads. Each live event then started a search
// that superseded the one in flight, and a busy project's list stayed at
// "Searching…" while events came faster than answers (caught here, before release).
it('a busy project\'s list answers a typed search while live events keep re-running it', async () => {
  const { organization } = await g.owner({ name: 'Cyd', email: 'cyd@example.test', password: PASSWORD, organization: 'Cork' });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.93', viewport: { width: 1280, height: 860 } });
  let busy: ReturnType<typeof setInterval> | undefined;
  try {
    await signIn(context, g.url, 'cyd@example.test', PASSWORD);
    const lab = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Lab' });
    const draft = (prompt: string) => consoleRequest(context, g.url, 'POST', `/api/projects/${lab.id}/tasks`,
      { workflow: 'software-dev', params: { prompt }, draft: true });
    const chapter = await draft('Write chapter three');
    const footer = await draft('Fix the footer');
    await step('the list loads', async () => {
      await page.goto(`${g.url}/cork/lab?q=${encodeURIComponent('is:my-draft')}`);
      await page.locator(`#main .task-row[data-draft="${footer.id}"]`).waitFor();
    });
    // Every search answers in 700 ms, and a task changes every 300 ms: each change
    // re-runs the list's search before the last one has answered.
    await page.route(/\/api\/projects\/[^/]+\/search\?/, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 700));
      await route.continue().catch(() => {});
    });
    let status = 'active';
    busy = setInterval(() => {
      status = status === 'active' ? 'waiting' : 'active';
      void g.store.appendEvent({ taskId: chapter.id, type: 'view.updated', ts: Date.now(), payload: { stage: 'do', status } });
    }, 300);
    await step('a typed search settles while the events go on', async () => {
      await page.locator('#task-search').fill('footer');
      await expect.poll(async () => await page.locator(`#main .task-row[data-draft="${chapter.id}"]`).count(), { timeout: 5000 }).toBe(0);
      await expect.poll(() => searching(page).count(), { timeout: 5000 }).toBe(0);
      expect(await page.locator(`#main .task-row[data-draft="${footer.id}"]`).count()).toBe(1);
    });
    // The events' own refreshes stay quiet: the answer on screen is never replaced by "Searching…".
    for (let i = 0; i < 6; i++) {
      await page.waitForTimeout(250);
      expect(await searching(page).count()).toBe(0);
    }
    expect(errors).toEqual([]);
  } finally {
    if (busy) clearInterval(busy);
    await context.close();
  }
}, 120_000);

// The list reads a page of rows (an archive was megabytes), says how many there
// are, and Show more reads the next page into the same list.
it('a long list shows its first rows, how many there are, and the rest on Show more', async () => {
  const { organization } = await g.owner({ name: 'Dee', email: 'dee@example.test', password: PASSWORD, organization: 'Delft' });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.94', viewport: { width: 1280, height: 860 } });
  try {
    await signIn(context, g.url, 'dee@example.test', PASSWORD);
    const lab = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Lab' });
    for (let i = 0; i < 5; i++) await consoleRequest(context, g.url, 'POST', `/api/projects/${lab.id}/tasks`,
      { workflow: 'software-dev', params: { prompt: `Experiment ${i}` }, draft: true });
    await patchConsole(page, { LIST_PAGE: 2 });
    const limits: string[] = [];
    page.on('request', (request) => { const url = new URL(request.url()); if (/^\/api\/projects\/[^/]+\/search$/.test(url.pathname)) limits.push(url.searchParams.get('limit') ?? ''); });
    const rows = page.locator('#main .task-row[data-draft]');
    await step('the list shows its first page and how many there are', async () => {
      await page.goto(`${g.url}/delft/lab?q=experiment`);
      await expect.poll(() => rows.count(), { timeout: 15_000 }).toBe(2);
      expect(await page.locator('#main .search-count').innerText()).toBe('2 of 5 tasks');
      expect(await page.locator('#list-more').innerText()).toBe('Show 2 more');
      if (shots) await page.screenshot({ path: `${shots}/list-show-more.png` });
    });
    await step('Show more reads the next page', async () => {
      await page.locator('#list-more').click();
      await expect.poll(() => rows.count()).toBe(4);
      await page.locator('#list-more').click();
      await expect.poll(() => rows.count()).toBe(5);
      expect(await page.locator('#list-more').count()).toBe(0);
      expect(await page.locator('#main .search-count').innerText()).toBe('5 tasks');
    });
    expect(limits).toEqual(['2', '4', '6']);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);

// Boot reads a deep link's list alongside its other reads (one round trip less).
// Those reads went out before the live socket opened, so a write landing while
// they were in flight reached neither (tests/live-updates.browser.test.ts caught
// it): the socket now opens first, and holds its events until the shell is drawn.
it('a write landing while a deep link\'s first reads are in flight still shows', async () => {
  const { organization } = await g.owner({ name: 'Eli', email: 'eli@example.test', password: PASSWORD, organization: 'Essen' });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.95', viewport: { width: 1280, height: 860 } });
  try {
    await signIn(context, g.url, 'eli@example.test', PASSWORD);
    const lab = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Lab' });
    const calibrate = await consoleRequest(context, g.url, 'POST', `/api/projects/${lab.id}/tasks`,
      { workflow: 'software-dev', params: { prompt: 'Calibrate the sensor' }, draft: true });
    // The list's first search is answered as the server had it before an archive,
    // a write that records no event: only its change notice tells the page.
    // Boot's other reads wait for it too, so the write lands while they are in flight.
    let archived = false, archive!: () => void;
    const done = new Promise<void>((resolve) => { archive = resolve; });
    await page.route(/\/api\/projects\/[^/]+\/search\?/, async (route) => {
      if (archived) return route.continue();
      const before = await route.fetch();
      await consoleRequest(context, g.url, 'POST', `/api/tasks/${calibrate.id}/archive`, { archived: true });
      archived = true;
      archive();
      await route.fulfill({ response: before });
    });
    await page.route(/\/api\/user\/onboarding/, async (route) => { await done; await route.continue(); });
    await step('the deep link drops the task archived meanwhile', async () => {
      await page.goto(`${g.url}/essen/lab`);
      // The list's search goes out once the console has booted, which a busy
      // runner takes longer than expect.poll's default second for (CI #3726).
      await expect.poll(() => archived, { timeout: 15_000 }).toBe(true);
      await page.locator('#main .search-count').waitFor();
      await expect.poll(() => page.locator(`#main .task-row[data-draft="${calibrate.id}"], #main .task-row[data-id="${calibrate.id}"]`).count(), { timeout: 8000 }).toBe(0);
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);
