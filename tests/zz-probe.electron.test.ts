// DIAGNOSTIC ONLY (throwaway branch): when does the main window load, paint and show on this runner?
import { execSync } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { createRequire } from 'node:module';
import { _electron } from 'playwright'; import { it } from 'vitest';
import { DesktopPushSockets } from '../src/collaboration/desktop-push.js';
import { vaultVapidKeys } from '../src/collaboration/push-delivery.js';
import { DesktopReleases } from '../src/gateway/desktop-downloads.js';
import { hostedGateway } from './helpers/browser.js';
const DESKTOP = path.resolve('desktop');
const electronPath = createRequire(path.join(DESKTOP, 'package.json'))('electron') as string;
const out = (line: string) => fs.appendFileSync('/tmp/probe/out.txt', `${line}\n`);
it('probe', async () => {
  fs.mkdirSync('/tmp/probe', { recursive: true });
  try { out(execSync('nproc; fc-list | wc -l; time fc-match sans; ls /var/cache/fontconfig | wc -l; free -m | head -2; lscpu | grep -E "Model name|^CPU\\(s\\)"; cat /proc/loadavg', { encoding: 'utf8' })); } catch {}
  const g = await hostedGateway(({ broker }) => ({ desktopReleases: new DesktopReleases({ fetch: (async () => Response.json([])) as any }),
    hostLocal: true, pushKeys: vaultVapidKeys(broker), desktopPush: new DesktopPushSockets(), deliveryChannels: ['browser', 'push'] }));
  for (let i = 0; i < 4; i++) {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-'));
    fs.appendFileSync('/tmp/probe/main.txt', `--- launch ${i}\n`);
    const t0 = Date.now();
    const app = await _electron.launch({ executablePath: electronPath, args: [DESKTOP], env: { ...process.env, TAVYA_URL: g.url, TAVYA_DESKTOP_USER_DATA: userData, ELECTRON_ENABLE_LOGGING: '0' } as any });
    const t1 = Date.now(); const reqs: string[] = []; const st = new Map<any, number>();
    app.context().on('request', (r) => st.set(r, Date.now()));
    app.context().on('requestfinished', (r) => reqs.push(`  ${(st.get(r) ?? NaN) - t0}+${Date.now() - (st.get(r) ?? NaN)} ${r.url().replace(g.url, '')}`));
    app.context().on('requestfailed', (r) => reqs.push(`  FAILED ${r.url()}`));
    const page = await app.firstWindow(); await page.waitForLoadState('domcontentloaded'); const t2 = Date.now();
    let t3 = 0; for (let k = 0; k < 400; k++) { if (await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible())) { t3 = Date.now(); break; } await new Promise(r => setTimeout(r, 25)); }
    await page.waitForLoadState('load').catch(() => {}); const perf = await page.evaluate(() => { const n: any = (globalThis as any).performance.getEntriesByType('navigation')[0]; const r = (globalThis as any).performance.getEntriesByType('resource').map((e: any) => `   ${Math.round(e.startTime)}..${Math.round(e.responseEnd)} ${e.name.replace(/^https?:\/\/[^/]+/, '')}`); const p = (globalThis as any).performance.getEntriesByType('paint').map((e: any) => `${e.name}=${Math.round(e.startTime)}`); return `  nav: dcl=${Math.round(n.domContentLoadedEventEnd)} load=${Math.round(n.loadEventEnd)} ${p.join(' ')}\n${r.join('\n')}`; }).catch((e) => String(e));
    out(`PROBE ${i} launch=${t1 - t0} dcl=${t2 - t0} visible=${t3 ? t3 - t0 : 'never'}\n${reqs.join('\n')}\n${perf}`);
    await app.close(); fs.rmSync(userData, { recursive: true, force: true });
  }
  await g.close();
  throw new Error(`\n${fs.readFileSync('/tmp/probe/out.txt', 'utf8')}\nMAIN (ms since the window was made):\n${fs.readFileSync('/tmp/probe/main.txt', 'utf8')}`);
}, 180_000);
