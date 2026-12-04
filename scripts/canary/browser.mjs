// The canary's browser (scripts/canary/canary.mjs): opens a task's Chat the
// way a person does, signed in as the canary user (CANARY_EMAIL and
// CANARY_PASSWORD; the console has no token sign-in for pages). Optional:
// without playwright-core, a browser or the user's password the Chat check is
// API-only and the report says so.
//
// playwright-core comes from CANARY_PLAYWRIGHT (a path to its index.mjs, as
// Deploy installs it) or the repository's node_modules; the browser from
// CANARY_CHROME, else playwright's own.
import { fail } from './lib.mjs';
import { slug } from './lib.mjs';

export async function openBrowser(url, _token, env = process.env) {
  if (!env.CANARY_EMAIL || !env.CANARY_PASSWORD) throw new Error('CANARY_EMAIL and CANARY_PASSWORD are not set');
  const playwright = await import(env.CANARY_PLAYWRIGHT || 'playwright-core');
  const chromium = playwright.chromium ?? playwright.default?.chromium;
  const browser = await chromium.launch({ ...(env.CANARY_CHROME ? { executablePath: env.CANARY_CHROME } : {}), headless: true });
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const base = url.replace(/\/+$/, '');
  // Sign in as the console does: the session cookie lands in this context.
  const signedIn = await context.request.post(`${base}/api/login`, { data: { email: env.CANARY_EMAIL, password: env.CANARY_PASSWORD },
    headers: { origin: base } });
  if (!signedIn.ok()) { await browser.close(); throw new Error(`signing in the canary user answered ${signedIn.status()}`); }
  let org;
  return {
    async openTask(task, project) {
      org ??= (await (await context.request.get(`${base}/api/organizations`)).json()).find((candidate) => candidate.slug === 'canary');
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(String(error?.message ?? error)));
      page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
      const failed = [];
      const refused = [];
      page.on('response', (response) => {
        if (!response.url().includes('/api/')) return;
        const where = `${response.status()} ${new URL(response.url()).pathname}`;
        if (response.status() >= 500) failed.push(where);
        else if (response.status() >= 400) refused.push(where);
      });
      const started = Date.now();
      try {
        await page.goto(`${base}/${org?.slug ?? 'canary'}/${slug(project.name)}/tasks/${task.num ?? task.id}`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
        // The conversation's messages, as the console draws them.
        await page.locator('[data-message-id]').first().waitFor({ timeout: 45_000 })
          .catch(async () => fail(`Chat drew no message in 45 s (page says: ${JSON.stringify((await page.locator('body').innerText()).slice(0, 300))})`));
        await page.waitForTimeout(3_000);
        const drawn = await page.locator('[data-message-id]').count();
        if (failed.length) fail(`Chat's requests failed: ${failed.slice(0, 5).join(', ')}`);
        // A console's own refused reads (a 4xx) log "Failed to load resource" too: those are named, not counted.
        const real = errors.filter((text) => !/favicon|ResizeObserver loop|Failed to load resource: the server responded with a status of 4\d\d/i.test(text));
        if (real.length) fail(`Chat logged errors: ${real.slice(0, 3).join(' | ').slice(0, 600)}`);
        return `${drawn} messages drawn in ${Date.now() - started} ms${refused.length ? `; refused: ${[...new Set(refused)].slice(0, 4).join(', ')}` : ''}`;
      } finally {
        await page.close().catch(() => undefined);
      }
    },
    close: () => browser.close(),
  };
}
