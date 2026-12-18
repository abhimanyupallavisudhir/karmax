import fs from 'node:fs';
import { chromium, type Page } from 'playwright';
import { expect, it } from 'vitest';

const evaluate = (page: Page, source: string) => page.evaluate(source => (globalThis as any).eval(source), source);

it('discovers and saves install commands per repository in Project Settings → Environment', async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const saved: any[] = [];
    await page.route('http://environment.test/**', route => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      if (pathname.startsWith('/fonts/')) return route.fulfill({ body: fs.readFileSync(`web${pathname}`) });
      if (pathname === '/api/projects/project/environment/proposal') return route.fulfill({ json: {
        spec: { install: { web: ['npm ci', 'npx playwright install --with-deps chromium'] } },
        evidence: ['web: "npm ci" (package-lock.json)'], composeFiles: [] } });
      if (pathname === '/api/projects/project/environment' && request.method() === 'PATCH') {
        saved.push(request.postDataJSON());
        return route.fulfill({ json: { spec: {}, digest: 'd' } });
      }
      if (pathname === '/api/projects/project/environment') return route.fulfill({ json: {
        spec: { setup: ['sudo apt-get install -y jq'], install: { api: ['uv sync'] } }, digest: 'd', builds: [],
        repositories: ['web', 'api'] } });
      return route.fulfill({ contentType: 'text/html', body: '<main class="card" style="max-width:720px"><div id="project-environment-box"></div></main>' });
    });
    await page.goto('http://environment.test/');
    await page.addStyleTag({ content: fs.readFileSync('web/styles.css', 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync('web/totp-qr.js', 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync('web/markdown.js', 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync('web/recipients.js', 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync('web/app.js', 'utf8').replace(/^boot\(\)\.catch\(.*$/m, '') });
    // The panel renders only for the project that is open, so a late answer
    // for another project cannot fill in this one's form.
    await evaluate(page, `toast = () => {}; S.projectId = 'project'; hydrateProjectEnvironment({ id: 'project', organizationId: 'org' })`);

    const install = (name: string) => page.locator(`[data-environment-install="${name}"]`);
    await expect.poll(() => install('api').inputValue()).toBe('uv sync');
    expect(await install('web').inputValue()).toBe('');
    // Each Install field says on its ⓘ that tavya does not run it: its agents do (wiki features/project-environment).
    expect(await page.locator('#project-environment-box .info-dot[title^="Your agents run these before building or testing"]').count()).toBe(2);
    await page.click('#environment-propose');
    await expect.poll(() => install('web').inputValue()).toBe('npm ci\nnpx playwright install --with-deps chromium');
    expect(await install('api').inputValue()).toBe('uv sync');
    if (process.env.KARMAX_SCREENSHOT) await page.screenshot({ path: process.env.KARMAX_SCREENSHOT, fullPage: true });

    await page.click('#environment-save');
    await expect.poll(() => saved.length).toBe(1);
    // Only what changed: the discovered install for web (api's and the setup are kept as they are).
    expect(saved[0]).toEqual({ install: { web: ['npm ci', 'npx playwright install --with-deps chromium'] } });
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
});

it('shows each provider\'s ready image in one row, with Rebuild through its API route', async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const rebuilt: any[] = [];
    const hour = 60 * 60_000;
    let images: any[] = [{ provider: 'e2b', fit: 'exact', enabled: true,
      ready: { id: 'rimg_1', state: 'ready', reason: 'nightly', shape: { cpu: 2, memoryMb: 4096 }, createdAt: Date.now() - 3.2 * hour,
        readyAt: Date.now() - 3 * hour, bytes: 2.4 * 1024 ** 3, seconds: 107, repos: 2, data: 1 } },
    // Agent37's image starts any machine with at least its disk: the row names the disk, not a CPU and memory.
    { provider: 'agent37', fit: 'disk-floor', enabled: true,
      ready: { id: 'rimg_2', state: 'ready', reason: 'first image', shape: { cpu: 2, memoryMb: 4096, diskGb: 60 }, createdAt: Date.now() - 1.2 * hour,
        readyAt: Date.now() - hour, bytes: 46 * 1024 ** 3, seconds: 420, repos: 1, data: 1 } }];
    await page.route('http://environment.test/**', route => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      if (pathname.startsWith('/fonts/')) return route.fulfill({ body: fs.readFileSync(`web${pathname}`) });
      if (pathname === '/api/projects/project/environment/ready-image/rebuild') {
        rebuilt.push(request.postDataJSON());
        images = [{ ...images[0], due: 'rebuild requested' }, images[1]];
        return route.fulfill({ json: { providers: ['e2b'] } });
      }
      if (pathname === '/api/projects/project/environment/ready-image') return route.fulfill({ json: { images } });
      if (pathname === '/api/projects/project/environment') return route.fulfill({ json: {
        spec: { install: { web: ['npm ci'] } }, digest: 'd', builds: [], repositories: ['web'] } });
      return route.fulfill({ contentType: 'text/html', body: '<main class="card" style="max-width:720px"><div id="project-environment-box"></div></main>' });
    });
    await page.goto('http://environment.test/');
    await page.addStyleTag({ content: fs.readFileSync('web/styles.css', 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync('web/totp-qr.js', 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync('web/markdown.js', 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync('web/recipients.js', 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync('web/app.js', 'utf8').replace(/^boot\(\)\.catch\(.*$/m, '') });
    await evaluate(page, `toast = () => {}; S.projectId = 'project'; hydrateProjectEnvironment({ id: 'project', organizationId: 'org' })`);

    await expect.poll(() => page.locator('.ready-image-facts').allTextContents())
      .toEqual(['built 3 h ago · 2 CPU · 4 GB · E2B', 'built 1 h ago · ≥ 60 GB disk · Agent37']);
    const facts = page.locator('.ready-image-facts').first();
    // Why it was built, and what comes next, only on hover.
    expect(await facts.getAttribute('title')).toBe('Built for: nightly (107 s)\nHolds 2.4 GB');
    const row = page.locator('.setting-row', { has: facts });
    if (process.env.KARMAX_SCREENSHOT) await row.screenshot({ path: process.env.KARMAX_SCREENSHOT });
    await page.getByRole('button', { name: 'Rebuild' }).first().click();
    await expect.poll(() => rebuilt).toEqual([{ provider: 'e2b' }]);
    await expect.poll(() => facts.getAttribute('title')).toBe('Built for: nightly (107 s)\nHolds 2.4 GB\nRebuilds soon: rebuild requested');
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
});
