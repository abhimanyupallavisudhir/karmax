import { afterAll, describe, expect, it } from 'vitest';
import type { Locator } from 'playwright';
import { closeConsoleBrowser, consolePage } from './helpers/console-page.js';

afterAll(closeConsoleBrowser);

// Toasts (wiki features/settings-design § Toasts): the console's one passing
// message. Each kind stays twice as long as it did, has × to close it, runs a
// bar down to the moment it leaves, and holds while it is pointed at, focused,
// selected in or its tab is hidden (WCAG 2.2.1). The Files tray's finished card
// leaves the same way.

/** The page's #toasts, as index.html has it. */
async function page(options: Parameters<typeof consolePage>[0] = {}) {
  const ui = await consolePage(options);
  await ui.run(`const stack = document.getElementById('toasts'); stack.className = 'toasts';
    stack.setAttribute('role', 'status'); stack.setAttribute('aria-live', 'polite');
    // Ask the page whether a document is hidden, as a background tab would answer.
    window.__hidden = false;
    Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => window.__hidden });
    window.setHidden = (hidden) => { window.__hidden = hidden; document.dispatchEvent(new Event('visibilitychange')); };
    // The clock of the n-th toast (its bar's animation): what is left of it, and whether it runs.
    window.clock = (n = 0) => document.querySelectorAll('#toasts .toast')[n].querySelector('.dwell-bar').getAnimations()[0];
    window.left = (n = 0) => { const a = clock(n); return a.effect.getTiming().duration - a.currentTime; };`);
  return ui;
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Wait until these toasts have risen into place. Their rise is a transform,
 * and a box measured mid-rise goes through float32 maths: at y ≈ 700 a 24 px
 * button measured 23.99993896484375 (CI, 2026-12-27). Geometry is checked
 * where the toast stays, not on its way in. */
const atRest = (toasts: Locator) => toasts.evaluateAll((all) =>
  Promise.all(all.flatMap((toast) => toast.getAnimations().map((rise: { finished: Promise<unknown> }) => rise.finished))));

describe('toasts', () => {
  it('stay twice as long as they did, by kind, and leave when their bar runs out', async () => {
    const ui = await page();
    await ui.run(`toast('Saved'); toast('Task archived', false, { label: 'Undo', fn() {} }); toast('Could not save', true);
      filesTray('Uploading').end('Uploaded 2 files')`);
    const durations = await ui.run<number[]>(`[0, 1, 2].map((n) => clock(n).effect.getTiming().duration)
      .concat(document.querySelector('.files-tray .dwell-bar').getAnimations()[0].effect.getTiming().duration)`);
    // Before: 3.2 s, 6.5 s with an action, 9 s for an error; 3.5 s for a finished Files tray.
    expect(durations).toEqual([3200, 6500, 9000, 3500].map((ms) => ms * 2));
    expect(await ui.run('TOAST_MS')).toEqual({ info: 6400, action: 13000, error: 18000 });
    // An error that comes with its own fix (Reload, Report…) keeps the error's time.
    await ui.run(`S.consoleOutdated = true; toast('Failed to fetch', true)`);
    expect(await ui.page.locator('#toasts .toast').nth(3).locator('.toast-action').textContent()).toBe('Reload');
    expect(await ui.run('clock(3).effect.getTiming().duration')).toBe(18000);
    // The bar shrinks linearly to nothing, and the toast goes with it.
    expect(await ui.run(`clock(0).effect.getTiming().easing`)).toBe('linear');
    expect(await ui.run(`clock(0).effect.getKeyframes().map((k) => k.transform)`)).toEqual(['scaleX(1)', 'scaleX(0)']);
    await ui.run('clock(0).currentTime = 6390');
    await expect.poll(() => ui.page.locator('#toasts .toast').count()).toBe(3);
    expect((await ui.toasts()).slice(0, 2)).toEqual(['Task archived', 'Could not save']);
    expect(ui.errors).toEqual([]);
    await ui.close();
  });

  it('close with × (or Esc on it), not with a click on their text', async () => {
    const ui = await page({ viewport: { width: 390, height: 760 } });
    await ui.run(`toast('Saved'); toast('Could not save: the branch moved', true)`);
    const error = ui.page.locator('#toasts .toast.err');
    const dismiss = error.getByRole('button', { name: 'Dismiss' });
    // Every kind has one, at least 24 px on a phone, at the top right.
    expect(await ui.page.getByRole('button', { name: 'Dismiss' }).count()).toBe(2);
    await atRest(error);
    const [toastBox, closeBox] = [(await error.boundingBox())!, (await dismiss.boundingBox())!];
    expect(closeBox.width).toBeGreaterThanOrEqual(24);
    expect(closeBox.height).toBeGreaterThanOrEqual(24);
    expect(toastBox.x + toastBox.width - (closeBox.x + closeBox.width)).toBeLessThan(12);
    expect(closeBox.y - toastBox.y).toBeLessThan(12);
    // Clicking (or selecting) the text leaves it where it is.
    await error.locator('.toast-text').click();
    await error.locator('.toast-text').dblclick();
    expect(await ui.toasts()).toEqual(['Saved', 'Could not save: the branch moved']);
    expect(await ui.run(`getComputedStyle(document.querySelector('.toast.err .toast-text')).userSelect`)).not.toBe('none');
    await dismiss.click();
    expect(await ui.toasts()).toEqual(['Saved']);
    // Keyboard: Tab reaches ×, Esc closes it.
    await ui.page.locator('#main').evaluate((main) => { main.tabIndex = -1; main.focus(); });
    await ui.page.keyboard.press('Tab');
    expect(await ui.run(`document.activeElement.getAttribute('aria-label')`)).toBe('Dismiss');
    await ui.page.keyboard.press('Escape');
    expect(await ui.toasts()).toEqual([]);
    await ui.close();
  });

  it('hold while pointed at or focused, and go on with the time that was left', async () => {
    const ui = await page();
    await ui.run(`toast('Could not save', true)`);
    const shown = ui.page.locator('#toasts .toast');
    await sleep(150);
    await shown.hover();
    expect(await ui.run('clock().playState')).toBe('paused');
    const held = await ui.run<number>('left()');
    await sleep(400);
    expect(await ui.run('left()')).toBe(held);
    await ui.page.mouse.move(5, 5);
    expect(await ui.run('clock().playState')).toBe('running');
    // Resumed, not restarted: what is left is what was left, less the moment since.
    const resumed = await ui.run<number>('left()');
    expect(resumed).toBeLessThanOrEqual(held);
    expect(held - resumed).toBeLessThan(250);
    // Focus holds it as well (keyboard and screen-reader users), until it leaves the toast.
    await shown.getByRole('button', { name: 'Dismiss' }).focus();
    expect(await ui.run('clock().playState')).toBe('paused');
    await ui.run('document.activeElement.blur()');
    expect(await ui.run('clock().playState')).toBe('running');
    // So does text selected in it (to copy an error), until the selection goes.
    await ui.run(`getSelection().selectAllChildren(document.querySelector('.toast-text'))`);
    await expect.poll(() => ui.run('clock().playState')).toBe('paused');
    await ui.run('getSelection().removeAllRanges()');
    await expect.poll(() => ui.run('clock().playState')).toBe('running');
    // Each toast has its own clock: holding one leaves the others running.
    await ui.run(`toast('Saved')`);
    await shown.first().hover();
    expect(await ui.run('[clock(0).playState, clock(1).playState]')).toEqual(['paused', 'running']);
    await ui.close();
  });

  it('wait while the tab is hidden, also one raised there', async () => {
    const ui = await page();
    await ui.run(`toast('Saved')`);
    await ui.run('setHidden(true)');
    expect(await ui.run('clock().playState')).toBe('paused');
    // Raised in a background tab: still all there when you come back.
    await ui.run(`toast('Task finished')`);
    const left = await ui.run<number>('left(1)');
    await sleep(400);
    expect(await ui.run('[left(1), clock(1).playState]')).toEqual([left, 'paused']);
    expect(left).toBeGreaterThan(6300);
    await ui.run('setHidden(false)');
    expect(await ui.run('[clock(0).playState, clock(1).playState]')).toEqual(['running', 'running']);
    // Hidden while pointed at: back in sight it still waits for the pointer.
    await ui.page.locator('#toasts .toast').first().hover();
    await ui.run('setHidden(true)');
    await ui.run('setHidden(false)');
    expect(await ui.run('clock(0).playState')).toBe('paused');
    await ui.close();
  });

  it('stack without overlapping, errors assertive and the rest polite, five at most', async () => {
    const ui = await page();
    await ui.run(`toast('Saved'); toast('Task archived', false, { label: 'Undo', fn() {} }); toast('Could not save', true)`);
    await atRest(ui.page.locator('#toasts .toast'));
    const boxes = await ui.page.locator('#toasts .toast').evaluateAll((all) => all.map((t) => t.getBoundingClientRect().toJSON()));
    for (let i = 1; i < boxes.length; i++) expect(boxes[i].top).toBeGreaterThanOrEqual(boxes[i - 1].bottom);
    // One column: each as wide as the widest.
    expect(new Set(boxes.map((box) => box.width)).size).toBe(1);
    expect(await ui.page.locator('#toasts').getAttribute('aria-live')).toBe('polite');
    expect(await ui.page.locator('#toasts .toast').evaluateAll((all) => all.map((t) => t.getAttribute('role')))).toEqual([null, null, 'alert']);
    // The bar is decoration for assistive technology: the message is the toast's text.
    expect(await ui.run(`[...document.querySelectorAll('.dwell-bar')].every((bar) => bar.getAttribute('aria-hidden') === 'true')`)).toBe(true);
    await ui.run(`for (const n of [1, 2, 3, 4]) toast('Saved ' + n)`);
    expect(await ui.toasts()).toEqual(['Could not save', 'Saved 1', 'Saved 2', 'Saved 3', 'Saved 4']);
    await ui.close();
  });

  it('do not rise with reduced motion, and their bar still shows the time left', async () => {
    const ui = await page();
    await ui.page.emulateMedia({ reducedMotion: 'reduce' });
    await ui.run(`toast('Saved')`);
    expect(await ui.run(`getComputedStyle(document.querySelector('#toasts .toast')).animationName`)).toBe('none');
    expect(await ui.run('clock().playState')).toBe('running');
    await ui.close();
  });

  it('a finished Files tray: a success leaves by itself the same way, a failure stays', async () => {
    const ui = await page();
    await ui.run(`window.ok = filesTray('Uploading'); ok.end('Uploaded 2 files'); window.bad = filesTray('Uploading'); bad.end('1 file not uploaded', { failed: true })`);
    const [done, failed] = [ui.page.locator('.files-tray.done'), ui.page.locator('.files-tray.failed')];
    // A Files tray with nothing to cancel still gets × once it is done.
    expect(await done.getByRole('button', { name: 'Dismiss' }).isVisible()).toBe(true);
    expect(await failed.locator('.dwell-bar').count()).toBe(0);
    await done.hover();
    expect(await ui.run(`document.querySelector('.files-tray.done .dwell-bar').getAnimations()[0].playState`)).toBe('paused');
    await ui.run(`document.querySelector('.files-tray.done .dwell-bar').getAnimations()[0].finish()`);
    await expect.poll(() => done.count()).toBe(0);
    expect(await failed.count()).toBe(1);
    await ui.close();
  });
});
