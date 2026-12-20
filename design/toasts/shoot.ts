// Screens of the console's toasts (wiki features/settings-design § Toasts):
// info, error and a stack, at a computer's and a phone's width, drawn by the
// console's own code and styles over its signed-in home.
//   npx tsx design/toasts/shoot.ts [before|after]
// "after" also saves the countdown bar running down (a GIF and a frame strip; needs ImageMagick).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closeConsoleBrowser, consolePage, signedIn } from '../../tests/helpers/console-page.js';

const OUT = path.resolve('design/toasts');
const STAGE = process.argv[2] === 'before' ? 'before' : 'after';
const ERROR = 'Couldn’t save the project settings: the branch “main” was changed by someone else since you opened this page. Reload to see their change, then try again.';

const SCENES: Record<string, string> = {
  info: `toast('Project renamed')`,
  error: `toast(${JSON.stringify(ERROR)}, true)`,
  stacked: `toast('Task archived', false, { label: 'Undo', fn() {} }); toast('Project renamed'); toast(${JSON.stringify(ERROR)}, true)`,
};
const TITLES = ['Toasts: stay twice as long, × to close, countdown bar', 'Files: resumable uploads on phones', 'Dark mode for the console', 'Fix flaky merge-queue test', 'Weekly usage report'];
const TASKS = TITLES.map((title, i) => ({ id: `t${i}`, projectId: 'p', num: 1660 - i * 7, title, workflow: 'software-dev', params: {}, tags: [],
  lastView: { stage: i === 0 ? 'do' : 'review', status: i === 0 ? 'running' : 'waiting' } }));
const api = signedIn(({ path: route }) => /\/search\?/.test(route) ? { tasks: TASKS, items: TASKS, total: TASKS.length, counts: {} } : undefined);
const SIZES = { desktop: { width: 1280, height: 720 }, phone: { width: 390, height: 760 } };

async function shoot() {
  for (const [size, viewport] of Object.entries(SIZES)) {
    const ui = await consolePage({ viewport, api });
    await ui.run('boot()');
    await ui.page.waitForSelector('#main *');
    // The page index.html serves: the toasts' live region.
    await ui.run(`Object.assign(document.getElementById('toasts'), { className: 'toasts' }); document.getElementById('toasts').setAttribute('role', 'status'); document.getElementById('toasts').setAttribute('aria-live', 'polite')`);
    await ui.page.waitForTimeout(500);
    for (const [scene, script] of Object.entries(SCENES)) {
      await ui.run(`document.querySelectorAll('#toasts > *').forEach((t) => t.remove()); ${script}`);
      await ui.page.mouse.move(0, 0);
      await ui.page.waitForTimeout(400);
      // Every toast frozen with 60% of its time left, so the bars read alike.
      await ui.run(`document.querySelectorAll('#toasts .toast').forEach((t) => t.getAnimations({ subtree: true }).forEach((a) => {
        a.pause(); const d = a.effect.getTiming().duration; if (typeof d === 'number' && d > 1000) a.currentTime = d * 0.4; }))`);
      await ui.page.screenshot({ path: path.join(OUT, `${STAGE}-${size}-${scene}.png`) });
    }
    if (STAGE === 'after' && size === 'desktop') {
      // The bar running down: one toast at 21 moments of its time (a GIF), five of them stacked (a strip).
      await ui.run(`document.querySelectorAll('#toasts > *').forEach((t) => t.remove()); toast('Project renamed')`);
      await ui.page.waitForTimeout(400);
      const box = (await ui.page.locator('#toasts .toast').boundingBox())!;
      const clip = { x: box.x - 16, y: box.y - 12, width: box.width + 32, height: box.height + 24 };
      const frames = fs.mkdtempSync(path.join(os.tmpdir(), 'toast-frames-'));
      for (let i = 0; i <= 20; i++) {
        await ui.run(`document.querySelector('#toasts .toast').getAnimations({ subtree: true }).forEach((a) => {
          a.pause(); const d = a.effect.getTiming().duration; if (typeof d === 'number' && d > 1000) a.currentTime = Math.min(d * ${i / 20}, d - 1); })`);
        await ui.page.screenshot({ path: path.join(frames, `${String(i).padStart(2, '0')}.png`), clip });
      }
      const at = (i: number) => path.join(frames, `${String(i).padStart(2, '0')}.png`);
      // 6.4 s in 21 frames, as it runs; then a pause on the empty bar.
      execFileSync('convert', ['-delay', '32', ...Array.from({ length: 20 }, (_, i) => at(i)), '-delay', '120', at(20), '-loop', '0', path.join(OUT, 'after-countdown.gif')]);
      execFileSync('convert', [0, 5, 10, 15, 20].map(at).concat(['-append', path.join(OUT, 'after-countdown-strip.png')]));
      fs.rmSync(frames, { recursive: true, force: true });
    }
    await ui.close();
  }
  await closeConsoleBrowser();
}
await shoot();
