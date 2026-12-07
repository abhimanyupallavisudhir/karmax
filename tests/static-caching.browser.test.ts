import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { chromium } from 'playwright';
import { stubGateway } from './helpers/stub-gateway.js';

// Every page load once asked the server again for each of the console's files
// (`no-cache`), all out of the budget the API shares at the edge (#1104).

it('serves a file for good only at the address naming its content, and never serves old code after a release', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-static-caching-'));
  fs.cpSync(path.join(process.cwd(), 'web'), dir, { recursive: true, filter: (file) => !file.endsWith('.mp4') });
  const h = await stubGateway({ hosted: true, staticDir: dir });
  try {
    const cache = async (p: string) => (await fetch(h.base + p)).headers.get('cache-control');
    const shell = async () => (await fetch(h.base + '/')).text();
    const address = (html: string) => html.match(/src="(\/app\.js\?v=[0-9a-f]{16})"/)?.[1];

    const before = address(await shell())!;
    expect(before).toBeTruthy();
    // The page itself is never kept: Back and restored tabs ask for it again (task #1312).
    expect(await cache('/')).toBe('no-store');
    expect(await cache(before)).toBe('public, max-age=31536000, immutable');
    for (const p of ['/app.js', '/app.js?v=', '/service-worker.js?v=0000000000000000', '/brand/icon-192.png'])
      expect(await cache(p), p).toBe('no-cache');
    expect(await cache('/no-such-page?v=1')).toBe('no-store');
    // An address naming other content is not answered with this release's
    // (a page would run a mix of releases, task #1275), except the guard that
    // reloads such a page (web/release-check.js).
    const gone = await fetch(h.base + '/styles.css?v=0000000000000000');
    expect([gone.status, gone.headers.get('cache-control')]).toEqual([404, 'no-store']);
    const guard = await fetch(h.base + '/release-check.js?v=0000000000000000');
    expect([guard.status, guard.headers.get('cache-control')]).toEqual([200, 'no-cache']);
    expect(await cache('/fonts/inter/InterVariable.woff2')).toBe('public, max-age=86400, stale-while-revalidate=604800');

    // A release: a new address, and the old one no longer promises anything.
    fs.appendFileSync(path.join(dir, 'app.js'), '\n// released\n');
    const after = address(await shell())!;
    expect(after).not.toBe(before);
    expect(await cache(after)).toBe('public, max-age=31536000, immutable');
    expect((await fetch(h.base + before)).status).toBe(404);
    expect(await (await fetch(h.base + after)).text()).toContain('// released');
  } finally { await h.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

it('stamps the console\'s script and stylesheet with one build, which addresses both (task #1312)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-console-build-'));
  for (const file of ['index.html', 'app.js', 'styles.css', 'release-check.js']) fs.copyFileSync(path.join(process.cwd(), 'web', file), path.join(dir, file));
  const h = await stubGateway({ hosted: true, staticDir: dir });
  try {
    const addresses = async () => {
      const html = await (await fetch(h.base + '/')).text();
      return { script: html.match(/src="\/app\.js\?v=([0-9a-f]{16})"/)?.[1], stylesheet: html.match(/href="\/styles\.css\?v=([0-9a-f]{16})"/)?.[1] };
    };
    const { script: build, stylesheet } = await addresses();
    expect(build).toMatch(/^[0-9a-f]{16}$/);
    expect(stylesheet).toBe(build);
    // Each file says which build it is, at its address and at the bare one.
    for (const p of [`/app.js?v=${build}`, '/app.js']) expect(await (await fetch(h.base + p)).text(), p).toContain(`const CONSOLE_BUILD = '${build}';`);
    for (const p of [`/styles.css?v=${build}`, '/styles.css']) expect(await (await fetch(h.base + p)).text(), p).toContain(`--tavya-build: "${build}";`);
    const stamped = await fetch(h.base + `/styles.css?v=${build}`);
    expect(stamped.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(stamped.headers.get('etag')).toBeTruthy();
    // A change to either file is a new build for both.
    fs.appendFileSync(path.join(dir, 'styles.css'), '\n.released { color: red; }\n');
    const after = await addresses();
    expect(after.script).not.toBe(build);
    expect(after.stylesheet).toBe(after.script);
    expect((await fetch(h.base + `/app.js?v=${build}`)).status).toBe(404);
    expect(await (await fetch(h.base + `/app.js?v=${after.script}`)).text()).toContain(`const CONSOLE_BUILD = '${after.script}';`);
  } finally { await h.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

it('loads the console again without asking the server for its scripts, styles and font', async () => {
  const h = await stubGateway({ hosted: true, staticDir: path.join(process.cwd(), 'web') });
  const asked: string[] = [];
  const server = (h.gateway as any).server;
  server.prependListener('request', (req: { url: string }) => { asked.push(req.url); });
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const load = async () => {
      asked.length = 0;
      const page = await context.newPage();
      await page.goto(h.base + '/', { waitUntil: 'load' });
      await page.waitForTimeout(500);
      await page.close();
      return asked.filter((url) => /\.(?:js|css|woff2)(?:\?|$)/.test(url));
    };
    const first = await load(), second = await load();
    console.log(`static requests: first load ${first.length}, second load ${second.length}`);
    expect(first.length).toBeGreaterThanOrEqual(8);
    expect(second).toEqual([]);
  } finally { await browser.close(); await h.close(); }
});
