// The desktop app (Electron, desktop/) and its offline-shell service worker
// against a page kept from before versioned addresses (task #1312): Back
// reuses the kept page and its kept stylesheet and fetches only today's
// script; the script finds the page stale and reloads it into one build. The
// same case in Chromium, with the reports: tests/stylesheet-heal.browser.test.ts.
// Runs where desktop/ is installed and there is a display (desktop.yml, under
// xvfb-run); skips elsewhere.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { _electron } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hostedGateway, type HostedGateway } from './helpers/browser.js';

const DESKTOP = path.resolve('desktop');
const electronPath = (() => {
  try { return createRequire(path.join(DESKTOP, 'package.json'))('electron') as string; } catch { return null; }
})();
const runnable = !!electronPath && fs.existsSync(electronPath) && (process.platform !== 'linux' || !!process.env.DISPLAY);
declare const document: any, getComputedStyle: any, navigator: any;

describe.skipIf(!runnable)('the desktop app runs its script with its own stylesheet', () => {
  let h: HostedGateway;
  beforeAll(async () => { h = await hostedGateway(); }, 60_000);
  afterAll(async () => { await h?.close(); });

  it('a page kept from before versioned addresses, reopened by Back, reloads into one build', async () => {
    const web = path.resolve('web');
    let phase: 'old' | 'new' = 'old';
    const shell = fs.readFileSync(path.join(web, 'index.html'), 'utf8').replace(/\s*<!--[^>]*-->\s*<script src="\/release-check\.js"><\/script>/, '');
    const unmarked = fs.readFileSync(path.join(web, 'styles.css'), 'utf8').replace(/:root \{ --tavya-build: "[^"]*"; \}/, '');
    const old: Record<string, [string, string, string]> = {
      '/inbox': ['text/html', 'no-cache', shell],
      '/styles.css': ['text/css', 'no-cache', unmarked],
      '/app.js': ['text/javascript', 'no-store', 'globalThis.OLD_CONSOLE = true;'],
    };
    const gateway = new URL(h.url);
    const asked: string[] = [];
    const proxy = http.createServer((req, res) => {
      const url = new URL(req.url!, 'http://proxy');
      asked.push(`${req.method} ${req.url}`);
      const kept = phase === 'old' ? old[url.pathname] : undefined;
      if (kept) {
        const etag = `"${crypto.createHash('sha256').update(kept[2]).digest('hex').slice(0, 16)}"`;
        if (req.headers['if-none-match'] === etag) return void res.writeHead(304, { etag, 'cache-control': kept[1] }).end();
        return void res.writeHead(200, { 'content-type': kept[0], 'cache-control': kept[1], etag }).end(kept[2]);
      }
      const forward = http.request({ host: gateway.hostname, port: gateway.port, method: req.method, path: req.url, headers: req.headers },
        (answer) => { res.writeHead(answer.statusCode!, answer.headers); answer.pipe(res); });
      req.pipe(forward);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-desktop-stylesheet-'));
    const app = await _electron.launch({ executablePath: electronPath!, args: [DESKTOP],
      env: { ...process.env, TAVYA_URL: `${origin}/inbox`, TAVYA_DESKTOP_USER_DATA: userData, ELECTRON_ENABLE_LOGGING: '0' } as Record<string, string> });
    try {
      const page = await app.firstWindow();
      page.setDefaultTimeout(15_000);
      await page.waitForFunction(() => (globalThis as any).OLD_CONSOLE === true);
      await page.goto(`${origin}/no-such-page`);
      await page.waitForLoadState('load');
      expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.active?.scriptURL ?? null)).toMatch(/service-worker\.js\?shell=1$/);

      phase = 'new';
      asked.length = 0;
      const current = (await (await fetch(`${h.url}/`)).text()).match(/src="\/app\.js\?v=([0-9a-f]{16})"/)![1]!;
      await page.evaluate(() => (globalThis as any).history.go(-1));
      await expect.poll(() => asked.find((line) => line.startsWith('GET /app.js'))).toBe('GET /app.js');
      await page.waitForFunction((v: string) => getComputedStyle(document.documentElement).getPropertyValue('--tavya-build').includes(v), current);
      expect(asked).toContain('GET /inbox');
      expect(await page.evaluate(() => [...document.querySelectorAll('link[rel="stylesheet"]')].map((link: any) => link.getAttribute('href'))
        .filter((href: string) => href.startsWith('/styles.css')))).toEqual([`/styles.css?v=${current}`]);
    } finally {
      await app.close().catch(() => {});
      await new Promise((resolve) => proxy.close(resolve));
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });
});
