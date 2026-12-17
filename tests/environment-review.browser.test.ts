import fs from 'node:fs';
import { chromium, type Page } from 'playwright';
import { expect, it } from 'vitest';

const evaluate = (page: Page, source: string) => page.evaluate(source => (globalThis as any).eval(source), source);

/**
 * The Review of a task that proposed an environment change (wiki
 * features/project-environment): an Environment row above Data, its diff and
 * its checks (Checking… while tavya re-runs its new commands, then ✓ or ✗),
 * and Exclude, which the Confirm then leaves it out of.
 */
it('shows the environment change in Review, with its diff, and Exclude saves the choice', async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 760, height: 620 } });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const choices: any[] = [];
    let excluded = false;
    let checked = false;
    const change = () => ({ id: 'env_1', taskId: 't', via: 'review', status: 'pending', excluded, checkState: checked ? 'passed' : 'checking',
      change: { setup: ['apt-get install -y texlive-luatex', 'curl -sSf https://elan.lean-lang.org/elan-init.sh | sh -s -- -y'],
        install: { 'property-rights': ['lake exe cache get'] } },
      before: { setup: ['apt-get install -y texlive-luatex'], install: { 'property-rights': [] } },
      checks: [{ field: 'install', repository: 'property-rights', command: 'lake exe cache get', ...(checked ? { exitCode: 0, durationMs: 95_000 } : {}) }],
      why: 'The paper needs Lean and its Mathlib cache.',
      diff: '**Setup**\n\n```diff\n  apt-get install -y texlive-luatex\n+ curl -sSf https://elan.lean-lang.org/elan-init.sh | sh -s -- -y\n```\n\n'
        + '**Install in property-rights**\n\n```diff\n+ lake exe cache get\n```\n\nChecked in the task\'s computer:\n'
        + (checked ? '- ✓ `lake exe cache get` · 2 min' : '- … `lake exe cache get`') });
    await page.route('http://review.test/**', route => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      if (pathname.startsWith('/fonts/')) return route.fulfill({ body: fs.readFileSync(`web${pathname}`) });
      if (pathname === '/api/tasks/t/resources') return route.fulfill({ json: [] });
      if (pathname === '/api/tasks/t/environment-changes') return route.fulfill({ json: [change()] });
      if (pathname === '/api/tasks/t/environment-changes/env_1/selection' && request.method() === 'PUT') {
        choices.push(request.postDataJSON());
        excluded = request.postDataJSON().excluded;
        return route.fulfill({ json: change() });
      }
      return route.fulfill({ contentType: 'text/html', body: '<main class="card" style="max-width:700px;padding:12px"><div id="review-resources"></div></main>' });
    });
    await page.goto('http://review.test/');
    await page.addStyleTag({ content: fs.readFileSync('web/styles.css', 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync('web/totp-qr.js', 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync('web/markdown.js', 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync('web/recipients.js', 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync('web/app.js', 'utf8').replace(/^boot\(\)\.catch\(.*$/m, '') });
    await evaluate(page, `toast = () => {}; window.v = { taskId: 't', stage: 'review', status: 'waiting', updatedAt: 1, state: {} }; wireResourceReview(window.v)`);

    const row = page.locator('.environment-review .resource-review-row');
    await expect.poll(() => row.count()).toBe(1);
    expect(await row.locator('b').textContent()).toBe('Setup and Install in property-rights');
    // While tavya re-runs its new command: Checking…, why in its tooltip.
    expect(await row.locator('.environment-check').textContent()).toBe('Checking…');
    expect(await row.locator('.environment-check').getAttribute('title')).toBe('Re-running 1 new command in the task’s computer');
    if (process.env.KARMAX_SCREENSHOT) await page.screenshot({ path: process.env.KARMAX_SCREENSHOT.replace(/\.png$/, '-checking.png'), fullPage: true });
    // The check passes: the page re-reads it on the change's event.
    checked = true;
    await evaluate(page, `environmentReviewCache.delete('t'); wireResourceReview(window.v, true)`);
    await expect.poll(() => row.locator('.environment-check').textContent()).toBe('✓ 1 new command checked');
    expect(await page.locator('.environment-diff').getAttribute('open')).not.toBeNull();
    const diff = await page.locator('.environment-diff').textContent();
    expect(diff).toContain('+ curl -sSf https://elan.lean-lang.org/elan-init.sh | sh -s -- -y');
    expect(diff).toContain('The paper needs Lean and its Mathlib cache.');
    if (process.env.KARMAX_SCREENSHOT) await page.screenshot({ path: process.env.KARMAX_SCREENSHOT, fullPage: true });

    await page.click('.environment-exclude');
    await expect.poll(() => choices).toEqual([{ excluded: true }]);
    await expect.poll(() => page.locator('.environment-review .resource-selection-state').textContent()).toBe('Excluded');
    expect(await page.locator('.environment-exclude').textContent()).toBe('Include');
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
});
