/** Files in a very big folder (wiki features/project-files § Big folders,
 * planned/files-drive C6): a real gateway serving a project whose data (a real
 * restic repository, written by tavya's importer) holds a folder of N files,
 * opened in the shipped console in Chromium, in List, Grid and Photos.
 *
 * Measured per folder size, warm unless it says cold:
 *  - server: GET …/files for the folder, cold (its first listing in this
 *    process) and warm (median of 5), and the answer's bytes, raw and gzip
 *    (production's Caddy compresses JSON: `encode zstd gzip`);
 *  - the browser's JSON.parse of that answer;
 *  - first rows: a click on the folder's row in its parent → the first frame
 *    showing its rows (the app's own cache emptied first, so it is fetched);
 *  - scrolling: 120 frames of a fast fling (400 px a frame), each frame's
 *    length: median, p95, worst and the share over 20 ms;
 *  - memory: the page's JS heap and DOM nodes after a GC, with the folder shown;
 *  - keys: ↓, PageDown, End, Home, a typed name (to the folder's last name)
 *    and Shift+↓, each the script its keydown runs and the time to the frame after;
 *  - select all (⌘A) and a sort change (a header click; Grid's strip), to the frame after.
 *
 * Usage: npx tsx benchmarks/files-big-folder.ts [--rows 100000,20000] [--layouts list,grid,photos] [--out file.json] */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { performance } from 'node:perf_hooks';
import type { Page } from 'playwright';
import { launchChromium, openConsole } from '../tests/helpers/browser.js';
import { projectFilesFixture } from '../tests/helpers/project-files-fixture.js';

declare const document: any, window: any, sessionStorage: any, localStorage: any, requestAnimationFrame: any, getComputedStyle: any, MutationObserver: any;

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const SIZES = (arg('--rows') ?? '100000,20000').split(',').map(Number);
const LAYOUTS = (arg('--layouts') ?? 'list,grid,photos').split(',');
const out = arg('--out');
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const ms = (value: number) => Math.round(value * 10) / 10;
const DAY = 86_400_000;

/** A camera-like folder: mostly photos, some videos, some documents, over a year. */
function folderOf(dir: string, rows: number) {
  fs.mkdirSync(dir, { recursive: true });
  const now = Date.now();
  for (let i = 0; i < rows; i++) {
    const kind = i % 20 === 7 ? 'mp4' : i % 20 === 13 ? 'pdf' : 'jpg';
    const name = `${kind === 'jpg' ? 'IMG' : kind === 'mp4' ? 'VID' : 'DOC'}_${String(i).padStart(6, '0')}.${kind}`;
    const file = path.join(dir, name);
    fs.writeFileSync(file, `${kind} ${i}\n`);
    const when = new Date(now - Math.floor((i / rows) * 365) * DAY - (i % 1000) * 60_000);
    fs.utimesSync(file, when, when);
  }
}

/** The scroll container of the Files page, and the frames of a fast fling. */
async function fling(page: Page) {
  return page.evaluate(() => new Promise<number[]>((done) => {
    let el = document.querySelector('#files-body');
    while (el && el !== document.body) {
      const style = getComputedStyle(el);
      if (/(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight) break;
      el = el.parentElement;
    }
    const scroller = el && el !== document.body ? el : document.scrollingElement;
    scroller.scrollTop = 0;
    const frames: number[] = [];
    let last = 0, n = 0;
    const tick = (t: number) => {
      if (last) frames.push(t - last);
      last = t;
      if (++n > 120) { scroller.scrollTop = 0; return done(frames); }
      scroller.scrollTop += 400;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }));
}

/** One key: the script its keydown runs (capture to bubble) and the time to the frame after. */
async function timedKey(page: Page, key: string) {
  await page.evaluate(() => {
    const w = window as any;
    w.keyCost = null;
    let script = 0, began = 0, started = 0;
    const open = () => { began = performance.now(); started ||= began; };
    const close = () => { script += performance.now() - began; };
    document.addEventListener('keydown', open, { capture: true });
    window.addEventListener('keydown', close);
    document.addEventListener('keyup', () => requestAnimationFrame(() => setTimeout(() => {
      w.keyCost = { script, frame: performance.now() - started };
      document.removeEventListener('keydown', open, { capture: true }); window.removeEventListener('keydown', close);
    })), { capture: true, once: true });
  });
  await page.keyboard.press(key);
  await page.waitForFunction(() => (window as any).keyCost !== null, null, { timeout: 120_000 });
  const cost = await page.evaluate(() => (window as any).keyCost as { script: number; frame: number });
  return { script: ms(cost.script), frame: ms(cost.frame) };
}

/** A click (or anything `act` does) → the frame after it. */
async function timedFrame(page: Page, act: () => Promise<void>) {
  await page.evaluate(() => { (window as any).actAt = performance.now(); (window as any).actDone = null; });
  await act();
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => setTimeout(() => {
    (window as any).actDone = performance.now() - (window as any).actAt; done();
  }))));
  return ms(await page.evaluate(() => (window as any).actDone));
}

const focusedName = (page: Page) => page.evaluate(() => document.activeElement?.closest?.('#files-body .files-row')?.dataset.name ?? null);

async function measureFolder(rows: number) {
  const cleanups: Array<() => Promise<void> | void> = [];
  const browser = await launchChromium();
  cleanups.push(() => browser.close());
  try {
    const f = await projectFilesFixture(cleanups);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'files-big-'));
    cleanups.push(() => fs.rmSync(scratch, { recursive: true, force: true }));
    folderOf(path.join(scratch, 'big'), rows);
    const imported = performance.now();
    await f.resources.importDirectory(f.data.id, scratch);
    const importMs = performance.now() - imported;
    const folder = 'site/data/raw/big';
    // The server: its first listing of the folder (cold), then warm.
    const listing = async () => {
      const start = performance.now();
      const res = await f.get(folder, f.viewer);
      const text = await res.text();
      return { ms: performance.now() - start, text, status: res.status };
    };
    const cold = await listing();
    if (cold.status !== 200) throw new Error(`listing: HTTP ${cold.status} ${cold.text.slice(0, 200)}`);
    const warm: number[] = [];
    let text = cold.text;
    for (let i = 0; i < 5; i++) { const one = await listing(); warm.push(one.ms); text = one.text; }
    const server = { coldMs: ms(cold.ms), warmMs: ms(median(warm)), entries: JSON.parse(text).entries.length,
      bytes: Buffer.byteLength(text), gzipBytes: zlib.gzipSync(text, { level: 5 }).length };
    process.stderr.write(`${rows}: server ${JSON.stringify(server)}\n`);

    const result: Record<string, unknown> = { rows, importMs: ms(importMs), server };
    for (const layout of LAYOUTS) {
      const { page, context, errors } = await openConsole(browser, { viewport: { width: 1280, height: 820 } });
      context.setDefaultTimeout(180_000);
      // tsx keeps function names with a helper the page lacks.
      await context.addInitScript('globalThis.__name = (f) => f');
      const cdp = await context.newCDPSession(page);
      await cdp.send('Performance.enable');
      // The layout is kept per folder on this device.
      await page.goto(`${f.server.url}/personal/site-builder/files/site/data/raw`);
      await page.evaluate(({ pid, layout }) => {
        localStorage.setItem('tavya-files-layout', JSON.stringify(layout === 'list' ? {} : { [`${pid}:site/data/raw/big`]: layout }));
        localStorage.removeItem('tavya-files-sort');
      }, { pid: f.project.id, layout });
      await page.reload();
      await page.locator('.files-row[data-name="big"] .files-link').waitFor();
      const parse = await page.evaluate(async (url: string) => {
        const session = await (await fetch('/api/session')).json() as { token?: string };
        const text = await (await fetch(url, { headers: session.token ? { authorization: `Bearer ${session.token}` } : {} })).text();
        const runs: number[] = [];
        for (let i = 0; i < 5; i++) { const t = performance.now(); JSON.parse(text); runs.push(performance.now() - t); }
        return runs.sort((a, b) => a - b)[2];
      }, `/api/projects/${f.project.id}/files?path=${encodeURIComponent(folder)}`);
      // First rows: click the folder (the app's cache emptied, the server's warm) → the frame showing its rows.
      const firstRows: number[] = [];
      for (let run = 0; run < 3; run++) {
        // A reload empties the app's own 30 s cache of listings: the click fetches it.
        if (run) { await page.goBack(); await page.reload(); await page.locator('.files-row[data-name="big"] .files-link').waitFor(); }
        await page.evaluate(() => {
          const w = window as any;
          w.rowsAt = null;
          const watch = new MutationObserver(() => {
            if (w.rowsAt || !document.querySelector('#files-body .files-row[data-name^="IMG_"], #files-body .files-row[data-name^="VID_"], #files-body .files-row[data-name^="DOC_"]')) return;
            watch.disconnect();
            requestAnimationFrame(() => setTimeout(() => { w.rowsAt = performance.now() - w.clickAt; }));
          });
          watch.observe(document.body, { childList: true, subtree: true });
          w.clickAt = performance.now();
          document.querySelector('.files-row[data-name="big"] .files-link').click();
        });
        await page.waitForFunction(() => (window as any).rowsAt !== null, null, { timeout: 180_000 }).catch(async (error) => {
          throw new Error(`first rows, run ${run}: ${error.message}; at ${page.url()}: ${await page.locator('#files-body').innerText().catch(() => '?')}`.slice(0, 2000));
        });
        firstRows.push(await page.evaluate(() => (window as any).rowsAt));
      }
      await page.waitForTimeout(500);
      const frames = await fling(page);
      const sorted = [...frames].sort((a, b) => a - b);
      const scroll = { frames: frames.length, medianMs: ms(median(frames)), p95Ms: ms(sorted[Math.floor(sorted.length * 0.95)]!),
        worstMs: ms(sorted.at(-1)!), over20ms: Math.round((frames.filter((t) => t > 20).length / frames.length) * 100) / 100 };
      await cdp.send('HeapProfiler.collectGarbage');
      const metrics = Object.fromEntries(((await cdp.send('Performance.getMetrics')).metrics as Array<{ name: string; value: number }>).map((m) => [m.name, m.value]));
      const memory = { jsHeapMb: Math.round((metrics.JSHeapUsedSize ?? 0) / 2 ** 20), domNodes: metrics.Nodes,
        rowsInPage: await page.locator('#files-body .files-row').count() };
      // Keys, from the first row.
      await page.evaluate(() => document.querySelector('#files-body .files-row .files-link')?.focus());
      const keys: Record<string, unknown> = {};
      keys.down = await timedKey(page, 'ArrowDown');
      keys.pageDown = await timedKey(page, 'PageDown');
      keys.end = await timedKey(page, 'End');
      const last = await focusedName(page);
      keys.home = await timedKey(page, 'Home');
      keys.shiftDown = await timedKey(page, 'Shift+ArrowDown');
      await page.keyboard.press('Escape');
      // A typed name: the last name's first letters (a jump across the folder).
      const target = layout === 'photos' ? null : `${String(last).slice(0, 8).toLowerCase()}`;
      if (target) {
        await page.keyboard.press('Home');
        const typed: Array<{ script: number; frame: number }> = [];
        for (const ch of target) typed.push(await timedKey(page, ch));
        keys.typeAhead = { script: ms(Math.max(...typed.map((t) => t.script))), frame: ms(Math.max(...typed.map((t) => t.frame))), to: await focusedName(page) };
        await page.keyboard.press('Escape');
      }
      const selectAll = await timedFrame(page, () => page.keyboard.press('ControlOrMeta+a'));
      // What is selected, as ⌘C copies it (the in-app clipboard lists the paths).
      await page.keyboard.press('ControlOrMeta+c');
      const selected = await page.evaluate(() => JSON.parse(sessionStorage.getItem('tavya-files-clip') || 'null')?.paths?.length ?? 0);
      await page.keyboard.press('Escape');
      const sort = layout === 'photos' ? null : await timedFrame(page, () => page.locator('#files-body [data-sort="modified"]').click());
      result[layout] = { parseMs: ms(parse ?? 0), firstRowsMs: ms(median(firstRows)), firstRowsRunsMs: firstRows.map(ms), scroll, memory, keys,
        endsAt: last, selectAll: { ms: selectAll, selected }, ...(sort !== null ? { sortMs: sort } : {}), errors };
      process.stderr.write(`${rows} ${layout}: ${JSON.stringify(result[layout])}\n`);
      await context.close();
    }
    return result;
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
}

const report: Record<string, unknown> = { at: new Date().toISOString(), host: { cpus: os.cpus().length, memoryGb: Math.round(os.totalmem() / 2 ** 30) },
  viewport: '1280×820, headless Chromium', folders: [] as unknown[] };
for (const rows of SIZES) (report.folders as unknown[]).push(await measureFolder(rows));
console.log(JSON.stringify(report, null, 2));
if (out) fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
process.exit(0);
