import { afterAll, describe, expect, it } from 'vitest';
import { closeConsoleBrowser, consolePage } from './helpers/console-page.js';

// Bodies passed to page.evaluate run in the page; this file has no DOM lib.
declare const document: any, getComputedStyle: any, innerWidth: number;

afterAll(closeConsoleBrowser);

/** The public landing page, rendered by the console in a real browser. */
async function landing(options: { viewport?: { width: number; height: number } } = {}) {
  const ui = await consolePage(options);
  await ui.run(`S.meta = { siteName: 'tavya' }; renderLanding()`);
  return ui;
}

/** Screenshots each look shows: one per capability that has one (the team's picture is drawn). */
const LANDING_SHOTS = 4;

const signedOut = ({ path }: { path: string }) => path === '/api/meta' ? { siteName: 'tavya' }
  : path === '/api/launch' ? {} : path === '/api/session' ? { authRequired: true, authenticated: false } : undefined;

describe('public landing page', () => {
  it('names the installation in its title, header, film and footer', async () => {
    const ui = await landing();
    const { page } = ui;
    expect(await page.title()).toBe('tavya — the best agent workspace for all your work');
    expect(await page.locator('.landing-nav .landing-brand > span').textContent()).toBe('tavya.io');
    expect(await page.locator('#lp-film').getAttribute('aria-label')).toBe('tavya’s launch film, 1:33');
    expect(await page.locator('.lp-end .landing-start').innerText()).toBe('Start free');
    expect(await page.locator('.landing-footer .landing-brand > span').textContent()).toBe('tavya.io');
    // The issue-tracker URL is a repository identifier, not branding.
    expect(await page.locator('.landing-page').innerText()).not.toMatch(/krmax/i);
    expect(ui.errors).toEqual([]);
    await ui.close();
  });

  it('is the signed-out root while direct auth and invitation routes stay direct', async () => {
    const screen = async (path: string) => {
      const ui = await consolePage({ path, api: signedOut });
      await ui.run('boot()');
      await ui.page.locator('#app > *').first().waitFor();
      // Sign in and create account are one page; its title names what was asked for.
      const shown = await ui.run<string>(`document.querySelector('#landing-main') ? 'landing'
        : document.querySelector('#auth-signin #login-btn') && document.querySelector('#auth-signup #signup-btn') ? document.title.split(' · ')[0]
          : document.getElementById('app').innerText.slice(0, 80)`);
      await ui.close();
      return shown;
    };
    expect(await screen('/')).toBe('landing');
    expect(await screen('/login')).toBe('Sign in');
    expect(await screen('/signup')).toBe('Create account');
    expect(await screen('/invite?token=invitation')).toBe('Sign in');
    expect(await screen('/?error=access_denied')).toBe('Sign in');
  });

  it('signs in and creates accounts on one page, with the social buttons for both', async () => {
    const api = ({ method, path }: { method: string; path: string }) => path === '/api/session'
      ? { authRequired: true, authenticated: false, google: true, github: true }
      : method === 'POST' && path === '/api/signup' ? { status: 422, json: { message: 'User already exists. Use another email.' } }
        : method === 'POST' && path === '/api/legal/preaccept' ? { ok: true }
          : method === 'POST' && path === '/api/auth/sign-in/social' ? { status: 500, json: { error: 'stop here' } }
            : signedOut({ path });
    const ui = await consolePage({ path: '/signup', api, viewport: { width: 390, height: 844 } });
    const { page } = ui;
    await ui.run('boot()');
    const signIn = page.getByRole('form', { name: 'Sign in' });
    const signUp = page.getByRole('form', { name: 'Create account' });
    await signUp.waitFor();
    // A phone stacks them, the short sign-in first, under the social buttons.
    const tops = await page.evaluate(() => ['.auth-social', '#auth-signin', '#auth-signup']
      .map((selector) => document.querySelector(selector).getBoundingClientRect().top));
    expect(tops).toEqual([...tops].sort((a, b) => a - b));
    expect(await page.locator('#signup-open, #signup-back').count()).toBe(0);

    // A social button records the policies only when the sign-up box is ticked.
    await page.locator('#google-btn').click();
    await page.locator('#social-err').getByText('stop here').waitFor();
    expect(ui.calls.some((call) => call.path === '/api/legal/preaccept')).toBe(false);
    await page.locator('#signup-policy-acceptance').check();
    await page.locator('#github-btn').click();
    await expect.poll(() => ui.calls.filter((call) => call.path === '/api/legal/preaccept').length).toBe(1);

    // An address that already has an account is handed to the sign-in form.
    await signUp.getByLabel('Name').fill('Ann');
    await signUp.getByLabel('Email').fill('ann@example.test');
    await signUp.getByLabel('Password (10+ characters)').fill('long-enough-password');
    await signUp.getByLabel('Password (10+ characters)').press('Enter');
    await signUp.getByText('An account with that email already exists. Sign in instead.').waitFor();
    expect(await signIn.getByLabel('Email').inputValue()).toBe('ann@example.test');
    expect(await page.evaluate(() => document.activeElement.id)).toBe('pw');
    expect(ui.errors).toEqual([]);
    await ui.close();
  });

  it('opens on its line, then the launch film, playing silently on the first screen', async () => {
    const ui = await landing({ viewport: { width: 1440, height: 900 } });
    const { page } = ui;
    expect(await page.locator('#landing-title').innerText()).toBe('The best agent workspace for all your work.');
    expect(await page.locator('#landing-title em').innerText()).toBe('best');
    expect(await page.locator('.lp-lede').innerText()).toBe('Run Claude Code, Codex, and open models together. Give them your files, logins, and a budget — not your keys.');
    expect(await page.locator('.lp-hero .landing-start').innerText()).toBe('Start free');
    expect(await page.locator('.lp-hero .landing-start').getAttribute('href')).toBe('/signup');
    const film = page.locator('#lp-film');
    expect(await film.getAttribute('src')).toBe('/media/tavya-launch.mp4');
    expect(await film.getAttribute('poster')).toBe('/media/tavya-launch-poster.jpg');
    expect(await film.evaluate((video: any) => ({ muted: video.muted, loop: video.loop, inline: video.playsInline, controls: video.controls })))
      .toEqual({ muted: true, loop: true, inline: true, controls: false });
    // It is the hero's picture: right under the line and its button, starting on the first screen.
    const order = await page.evaluate(() => [...document.querySelectorAll('#landing-title, .lp-hero .landing-start, #lp-film, .lp-built')].map((el) => el.id || el.className.split(' ')[0]));
    expect(order).toEqual(['landing-title', 'landing-hero-start', 'lp-film', 'built-with-tavya']);
    expect((await film.boundingBox())!.y).toBeLessThan(900 * 0.75);
    expect(await page.locator('.lp-list, dialog').count()).toBe(0);
    // Watch with sound: from the top, with sound and the player's controls.
    await page.locator('#lp-sound').click();
    expect(await film.evaluate((video: any) => ({ muted: video.muted, loop: video.loop, controls: video.controls, early: video.currentTime < 1 })))
      .toEqual({ muted: false, loop: false, controls: true, early: true });
    expect(await page.locator('#lp-sound').isVisible()).toBe(false);
    expect(ui.errors).toEqual([]);
    await ui.close();
  });

  it('plays the portrait cut on a phone held upright, and the landscape one once it is turned', async () => {
    const ui = await landing({ viewport: { width: 390, height: 844 } });
    const { page } = ui;
    const film = page.locator('#lp-film');
    const cut = () => film.evaluate((video: any) => [video.getAttribute('src'), video.getAttribute('poster'), video.width, video.height]);
    const shape = async () => { const box = (await film.boundingBox())!; return box.width / box.height; };
    expect(await cut()).toEqual(['/media/tavya-launch-portrait.mp4', '/media/tavya-launch-portrait-poster.jpg', 1080, 1350]);
    // The frame has the cut's shape before a byte of it arrives, and fills the column.
    expect(await shape()).toBeCloseTo(1080 / 1350, 2);
    expect((await film.boundingBox())!.width).toBeGreaterThan(390 - 40);
    // Watching with sound, then turning the phone: the other cut of the same timeline, still with sound and controls.
    await page.locator('#lp-sound').click();
    await film.evaluate((video: any) => Object.defineProperty(video, 'currentTime', { get: () => 23, set: (to) => { video.dataset.sought = String(to); } }));
    await page.setViewportSize({ width: 844, height: 390 });
    await expect.poll(cut).toEqual(['/media/tavya-launch.mp4', '/media/tavya-launch-poster.jpg', 1920, 1080]);
    // It goes on from where it was, once the new cut can seek (a browser that reads the file says so itself).
    await film.dispatchEvent('loadedmetadata');
    expect(await film.getAttribute('data-sought')).toBe('23');
    expect(await shape()).toBeCloseTo(16 / 9, 2);
    expect(await film.evaluate((video: any) => ({ muted: video.muted, loop: video.loop, controls: video.controls }))).toEqual({ muted: false, loop: false, controls: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(cut).toEqual(['/media/tavya-launch-portrait.mp4', '/media/tavya-launch-portrait-poster.jpg', 1080, 1350]);
    expect(ui.errors).toEqual([]);
    await ui.close();
  });

  it('shows what has been built with it, then where other agents stop, each pictured in the visitor\'s look', async () => {
    const ui = await landing();
    const { page } = ui;
    expect(await page.locator('main h2').allInnerTexts()).toEqual(['Built with tavya.io', 'How it compares', 'Where other agents stop', 'Safe to hand over', 'Questions', 'Hand off the whole project.']);
    // The hero's second button and the closing one open the live, public showcase project (web/site.js landing.explore).
    for (const id of ['#landing-explore', '#landing-final-explore']) {
      const explore = page.locator(id);
      expect([await explore.innerText(), await explore.getAttribute('href')]).toEqual(['Explore a live project', '/tavya-demo/showcase']);
    }
    expect(await page.locator('#built-with-tavya h2').innerText()).toBe('Built with tavya.io');
    // Four real things, each with its picture; those that live elsewhere link there.
    const built = page.locator('.lp-built-card');
    expect(await built.locator('h3').evaluateAll((titles) => titles.map((title: any) => title.textContent.replace(/\s+/g, ' ').trim()))).toEqual(['tavya.io itself ↗', 'Pramāṇa ↗', 'This video', 'Drive & Photos']);
    expect(await built.locator('> a').evaluateAll((links) => links.map((link: any) => link.getAttribute('href')))).toEqual([
      'https://github.com/abhimanyupallavisudhir/karmax', 'https://indike.org/pramana', '/use-cases/launch-film']);
    // How each was made: the use-case pages.
    expect(await page.locator('.lp-built-foot a').getAttribute('href')).toBe('/use-cases');
    // The same four, in the same order, as the launch film's closing gallery.
    expect(await built.locator('img').evaluateAll((images) => images.map((img: any) => img.getAttribute('src')))).toEqual(
      ['tavya', 'pramana', 'video', 'photos'].map((name) => `/media/landing/built-${name}.webp`));
    expect(await built.locator('p').first().innerText()).toMatch(/commits and 1,400\+ tasks/);
    for (const image of await built.locator('img').all()) {
      await image.scrollIntoViewIfNeeded();
      await expect.poll(() => image.evaluate((img: any) => img.complete && img.naturalWidth)).toBeGreaterThan(0);
      expect((await image.getAttribute('alt'))!.length).toBeGreaterThan(20);
    }
    // Five capabilities in alternating rows, none of them the old task steps or the bare autonomy switch.
    expect(await page.locator('.lp-cap .lp-kicker').allInnerTexts()).toEqual(['Real-world agency', 'Beyond Git', 'Shared memory & autonomy', 'Cross-model teams', 'Teams']);
    expect(await page.locator('.lp-cap h3').allInnerTexts()).toEqual(['Real logins, a mailbox, your browser, and a budgeted card.',
      'Like Google Drive — except agents run straight on it.', 'Agents that coordinate, remember, and run on autopilot.',
      'Every model in one thread — checking each other’s work.', 'Built for teams. One permission model for people and agents.']);
    const sides = await page.locator('.lp-cap').evaluateAll((rows) => rows.map((row: any) => row.querySelector('.lp-cap-text').getBoundingClientRect().left < row.querySelector('.lp-figure').getBoundingClientRect().left));
    expect(sides).toEqual([true, false, true, false, true]);
    // Each automation says when it runs: an event, another task, a schedule.
    expect(await page.locator('.lp-automations span').allInnerTexts()).toEqual(['when the server reports an error', 'when a dependency releases',
      'after the release task lands', 'every Monday']);
    expect(await page.locator('.lp-thread b').allInnerTexts()).toEqual(['Claude Code', 'Codex']);
    // The Drive row shows a project's Files (repositories beside data folders), not some other screen.
    const drive = page.locator('.lp-cap[data-name="files"] .lp-shot img.lp-light');
    expect(await drive.getAttribute('src')).toBe('/media/landing/files-light.webp');
    expect(await drive.getAttribute('alt')).toMatch(/^A project’s Files: repositories beside .*datasets, docs and photos/);
    // Each screenshot comes in the light and the dark look; the page shows the one it wears, fitted cleanly inside its frame.
    for (const [scheme, shown] of [['light', 'lp-light'], ['dark', 'lp-dark']] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      const visible = page.locator(`.lp-shot img.${shown}`);
      expect(await visible.count()).toBe(LANDING_SHOTS);
      for (const image of await visible.all()) {
        await image.scrollIntoViewIfNeeded();
        expect(await image.isVisible(), scheme).toBe(true);
        await expect.poll(() => image.evaluate((img: any) => img.complete && img.naturalWidth)).toBeGreaterThan(0);
        const fit = await image.evaluate((img: any) => {
          const r = img.getBoundingClientRect();
          const f = img.closest('.lp-shot').getBoundingClientRect();
          return { overflowX: r.right - f.right, leftClip: f.left - r.left };
        });
        expect(fit.overflowX, scheme).toBeLessThanOrEqual(2);
        expect(fit.leftClip, scheme).toBeLessThanOrEqual(2);
      }
      expect(await page.locator(`.lp-shot img:not(.${shown})`).evaluateAll((images) => images.filter((img: any) => img.checkVisibility()).length)).toBe(0);
    }
    // Pictures are described once (the dark copy is hidden from assistive technology).
    expect(await page.locator('.lp-shot img.lp-light').evaluateAll((images) => images.every((img: any) => img.alt.length > 10))).toBe(true);
    expect(await page.locator('.lp-shot img.lp-dark').evaluateAll((images) => images.every((img: any) => img.getAttribute('aria-hidden') === 'true'))).toBe(true);
    const text = await page.locator('.landing-page').innerText();
    for (const retired of ['How a task goes', 'Write it down', 'Everything a task needs', 'Build the autonomous company', 'Just do things.', 'Leave the permanent underclass today.'])
      expect(text).not.toContain(retired);
    expect(await page.locator('img[src*="autonomous-"], img[src*="write-"], img[src*="review-"]').count()).toBe(0);
    await ui.close();
  });

  it('says why it is safe to hand over, and links to the details', async () => {
    const ui = await landing();
    const trust = ui.page.locator('.lp-trust');
    expect(await trust.locator('h3').allInnerTexts()).toEqual(['Zero-exposure fill', 'Live-bound permissions', 'Open source & auditable']);
    expect(await trust.locator('.lp-trust-foot a').getAttribute('href')).toBe('/docs/security-architecture');
    await ui.close();
  });

  it('surfaces open-source and trial facts in the hero and drops initial-only anonymous quotes', async () => {
    const ui = await consolePage();
    await ui.run(`S.meta = { siteName: 'tavya' }; S.launch = { trial: { creditMicros: 5000000, days: 14 }, managedCompute: ['e2b'] }; renderLanding()`);
    const { page } = ui;
    expect(await page.locator('.lp-meta').innerText()).toBe('Open source (AGPL-3.0) · $5 free trial for 14 days, no card needed · Self-host or managed cloud');
    expect(await page.locator('.lp-quote').count()).toBe(0);
    expect(await page.locator('.landing-page').innerText()).not.toContain('no one has a moat');
    expect(await page.locator('.landing-page').innerText()).not.toContain('addictive toy');
    const order = await page.evaluate(() => [...document.querySelectorAll('.lp-built, .lp-compare, .lp-caps, .lp-trust, .lp-answers, .lp-end')].map((el) => el.className.split(' ')[0]));
    expect(order).toEqual(['lp-built', 'lp-compare', 'lp-caps', 'lp-trust', 'lp-answers', 'lp-end']);
    // Without a free trial, the hero promises none.
    const plain = await landing();
    expect(await plain.page.locator('.lp-meta').innerText()).toBe('Open source (AGPL-3.0) · Self-host or managed cloud');
    await plain.close();
    await ui.close();
  });

  it('sets itself beside the alternatives in grouped rows: green ✓, amber ◐ for a weaker form, red ✕', async () => {
    const ui = await landing();
    const { page } = ui;
    const table = page.locator('.lp-compare table');
    expect(await table.locator('thead th').allInnerTexts()).toEqual(['tavya', 'Claude Code', 'Codex', 'Devin', 'Cursor', 'Paperclip']);
    expect(await table.locator('thead th a').evaluateAll((links) => links.map((link) => link.getAttribute('href')))).toEqual(
      ['/compare/claude-code', '/compare/codex', '/compare/devin', '/compare/cursor', '/compare/paperclip']);
    expect(await table.locator('tbody tr.lp-compare-group th').allInnerTexts()).toEqual([
      'Models & teams', 'Beyond Git', 'Real-world agency', 'Autonomy & infrastructure',
    ]);
    const row = (label: string) => table.locator('tbody tr:not(.lp-compare-group)', { has: page.locator('th', { hasText: label }) }).locator('td');
    // What a cell shows: its mark and label, without what only a screen reader hears.
    const shown = (label: string) => row(label).evaluateAll((cells) => cells.map((cell: any) => {
      const copy = cell.cloneNode(true);
      copy.querySelectorAll('.sr-only').forEach((node: any) => node.remove());
      return copy.textContent.replace(/\s+/g, ' ').trim();
    }));
    const tones = (label: string) => row(label).evaluateAll((cells) => cells.map((cell: any) => cell.className.replace(' note', '')));
    // A label is read with its tone; the mark is for the eye.
    const read = (label: string) => row(label).evaluateAll((cells) => cells.map((cell: any) => (cell.querySelector('[aria-label]')?.getAttribute('aria-label') ?? cell.querySelector('.cmp-badge').textContent.replace(/^[✓◐✕]/, '').replace(/\s+/g, ' ')).trim()));
    expect(await shown('Open source')).toEqual(['✓', '✕', '✕ CLI only', '✕', '✕', '✓']);
    expect(await tones('Open source')).toEqual(['yes', 'no', 'no', 'no', 'no', 'yes']);
    expect(await read('Open source')).toEqual(['Yes', 'No', 'No: CLI only', 'No', 'No', 'Yes']);
    expect(await shown('Shared team workspaces & roles')).toEqual(['✓', '✕ personal only', '✕ personal only', '✓', '✓', '✓']);
    expect(await read('Shared team workspaces & roles')).toEqual(['Yes', 'No: personal only', 'No: personal only', 'Yes', 'Yes', 'Yes']);
    expect(await shown('Choose any model & harness')).toEqual(['✓', '✕ Claude only', '✕ OpenAI only', '◐ fixed harness', '◐ fixed harness', '✓']);
    expect(await tones('Choose any model & harness')).toEqual(['yes', 'no', 'no', 'partial', 'partial', 'yes']);
    expect(await shown('Built-in image, video & speech generation')).toEqual(['✓', '✕', '✕ images only', '✕', '✕', '✕']);
    expect(await shown('.env & key files put back in place')).toEqual(['✓', '◐ env vars only', '◐ env vars only', '◐ env vars only', '◐ env vars only', '✕ local only']);
    expect(await shown('Versioned large files, datasets & databases')).toEqual(['✓', '◐ no versions', '✕', '✕', '✕', '✕']);
    expect(await shown('Shared project & org Memory for agents')).toEqual(['✓', '◐ personal only', '✕', '◐ personal only', '✕', '◐ alpha plugin']);
    expect(await tones('Shared project & org Memory for agents')).toEqual(['yes', 'partial', 'no', 'partial', 'no', 'partial']);
    expect(await read('Shared project & org Memory for agents')).toEqual(['Yes', 'Partly: personal only', 'No', 'Partly: personal only', 'No', 'Partly: alpha plugin']);
    expect(await shown('Blind-use vault + 1Password / Bitwarden / pass')).toEqual(['✓', '✕', '◐ no blind-use', '◐ no 1Password', '✕', '✕ BYO service']);
    expect(await shown('Agent mailbox (create & verify accounts)')).toEqual(['✓', '✕', '✕', '✕', '✕', '✕ BYO service']);
    expect(await shown('Payment cards with task budgets & approval')).toEqual(['✓', '✕', '✕ asks each time', '✕', '✕', '✕']);
    expect(await shown('Your own browser & residential IP relay')).toEqual(['✓', '◐ extension only', '✕', '✕', '✕', '✕']);
    expect(await shown('Cross-model review & inter-agent collaboration')).toEqual(['✓', '✕ Claude only', '✕ OpenAI only', '✕ Devin only', '✕ Bugbot only', '✓']);
    expect(await shown('End-to-end autonomy (deps, approvals & merge)')).toEqual(['✓', '✕ you merge', '✕ you review', '✕ no auto-merge', '✕ no task deps', '✕ no PR landing']);
    expect(await shown('Hosted, crash-proof cloud runs')).toEqual(['✓', '✓', '✓', '✓', '✓', '✕ waitlist; local']);
    const labels = await table.locator('tbody th[scope="row"]').allInnerTexts();
    expect(labels).not.toContain('Bring your own cloud account');
    expect(labels.join(' ')).not.toMatch(/Temporal|Full autonomy/);
    // The legend names the three tones, and each tone's pill is legible (WCAG AA, 4.5:1) in every look.
    expect((await page.locator('.lp-compare-foot').innerText()).replace(/\s+/g, ' ')).toBe('✓ Yes ◐ Partly ✕ No December 2026 · The comparison in full');
    expect(await page.locator('.lp-compare-foot a').getAttribute('href')).toBe('/compare');
    expect(await page.locator('.lp-compare-foot a').evaluate((link: any) => 'public' in link.dataset)).toBe(true);
    for (const [scheme, theme, skin] of [['light', '', ''], ['dark', '', ''], ['light', 'light', 'classic'], ['dark', 'dark', 'classic']] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await ui.run(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; applySkin(${JSON.stringify(skin)})`);
      await page.waitForTimeout(400);
      const ratios = await page.evaluate(() => {
        const rgb = (value: string) => value.match(/[\d.]+/g)!.slice(0, 3).map(Number);
        const lum = (value: string) => { const [r, g, b] = rgb(value).map((c) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
        const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x! + 0.05) / (y! + 0.05); };
        return ['td.yes.note', 'td.partial', 'td.no.note'].flatMap((selector) => [...document.querySelectorAll(`.lp-compare ${selector} .cmp-badge`)].slice(0, 1)
          .map((badge: any) => [selector, ratio(getComputedStyle(badge).color, getComputedStyle(badge).backgroundColor)]));
      });
      for (const [selector, contrast] of ratios) expect(contrast, `${scheme} ${skin} ${selector}`).toBeGreaterThanOrEqual(4.5);
    }
    // On a phone the table scrolls sideways inside its frame; the page does not, and mobile nav exposes Docs & Pricing.
    const phone = await landing({ viewport: { width: 390, height: 844 } });
    const widths = await phone.page.evaluate(() => { const frame = document.querySelector('.lp-compare-scroll'); return [document.documentElement.scrollWidth <= innerWidth, frame.scrollWidth > frame.clientWidth]; });
    expect(widths).toEqual([true, true]);
    const menu = phone.page.locator('.landing-menu');
    expect(await menu.isVisible()).toBe(true);
    await menu.locator('summary').click();
    expect(await menu.locator('a').allInnerTexts()).toEqual(expect.arrayContaining(['Docs', 'Pricing', 'Download', 'Compare', 'GitHub ↗']));
    await phone.close();
    await ui.close();
  });

  it('answers what a visitor asks before signing up, each question opening in place', async () => {
    const ui = await landing();
    const { page } = ui;
    const questions = await page.locator('.lp-answer summary').allInnerTexts();
    expect(questions).toEqual(expect.arrayContaining(['How is this different from Claude Code on the web or Codex cloud?', 'What about files Git ignores?',
      'How are my logins, keys and card protected?', 'Is it open source?']));
    // No free trial is known here (no launch information), so none is promised.
    expect(questions).not.toContain('What does it cost to try?');
    const ignored = page.locator('.lp-answer', { hasText: 'What about files Git ignores?' });
    expect(await ignored.locator('p').isVisible()).toBe(false);
    await ignored.locator('summary').click();
    expect(await ignored.locator('p').innerText()).toMatch(/^They come along\. \.env values are kept as project secrets and written back for every task/);
    // Its link opens a public page in place.
    expect(await ignored.locator('a').evaluate((link: any) => [link.getAttribute('href'), 'public' in link.dataset, link.target])).toEqual(['/docs/ignored-files', true, '']);
    expect(await page.locator('.landing-page').innerText()).not.toMatch(/\{\{\w+\}\}/);
    // Against the vendors' own cloud agents, the answer is a list of what tavya adds.
    const different = page.locator('.lp-answer', { hasText: 'How is this different from Claude Code on the web or Codex cloud?' });
    await different.locator('summary').click();
    expect(await different.locator('li strong').allInnerTexts()).toEqual(['Any model.', 'More than code.', 'Your whole project.', 'Real accounts.', 'Teams.', 'End-to-end autonomy.', 'Yours to run.']);
    expect(await different.locator('ul').evaluate((list: any) => getComputedStyle(list).listStyleType)).toBe('disc');
    expect(await different.locator('a').getAttribute('href')).toBe('/compare');
    await ui.close();
    // Where the installation offers a free trial of compute, the first answer says how much.
    const hosted = await consolePage();
    await hosted.run(`S.meta = { siteName: 'tavya' }; S.launch = { trial: { creditMicros: 5000000, days: 14 }, managedCompute: ['e2b'] }; renderLanding()`);
    const cost = hosted.page.locator('.lp-answer', { hasText: 'What does it cost to try?' });
    await cost.locator('summary').click();
    expect(await cost.locator('p').innerText()).toMatch(/^Nothing\. A new account gets \$5 of compute for 14 days and a built-in model/);
    await hosted.close();
  });

  it('wears the console\'s look, light or dark, default or classic', async () => {
    for (const [scheme, theme, skin] of [['light', '', ''], ['dark', '', ''], ['dark', 'light', 'classic']] as const) {
      const ui = await landing();
      await ui.page.emulateMedia({ colorScheme: scheme });
      await ui.run(`${theme ? `document.documentElement.dataset.theme = ${JSON.stringify(theme)};` : ''} applySkin(${JSON.stringify(skin)})`);
      // The console eases colours between looks: read them once they have settled.
      const read = () => ui.page.evaluate(() => {
        const token = (name: string) => { const probe = document.createElement('i'); probe.style.color = `var(${name})`; document.body.appendChild(probe); const value = getComputedStyle(probe).color; probe.remove(); return value; };
        return {
          page: getComputedStyle(document.querySelector('.landing-page')).backgroundColor, paper: token('--paper'),
          start: getComputedStyle(document.querySelector('#landing-start')).backgroundColor, primary: token('--primary'),
          ink: getComputedStyle(document.querySelector('.landing-page')).color, consoleInk: token('--ink'),
        };
      });
      const label = `${scheme} ${theme} ${skin}`;
      await expect.poll(async () => { const look = await read(); return [look.page, look.start, look.ink]; }, { message: label })
        .toEqual(await read().then((look) => [look.paper, look.primary, look.consoleInk]));
      await ui.close();
    }
  });

  it('sets its type in the console\'s Inter, with its default glyphs', async () => {
    const ui = await landing();
    const type = await ui.page.evaluate(() => [...document.querySelectorAll('.landing-page, .landing-page h1, .landing-page h2, .lp-lede')]
      .map((element) => {
        const style = getComputedStyle(element);
        const tracking = style.letterSpacing === 'normal' ? 0 : parseFloat(style.letterSpacing) / parseFloat(style.fontSize);
        return { family: style.fontFamily, features: style.fontFeatureSettings, tracking };
      }));
    const consoleFamily = await ui.page.evaluate(() => getComputedStyle(document.body).fontFamily);
    for (const { family, features, tracking } of type) {
      expect(family).toBe(consoleFamily);
      expect(features).toBe('normal');
      expect(tracking).toBeGreaterThanOrEqual(-.036);
    }
    await ui.close();
  });

  it('paints its first screen in Inter, never the fallback face swapped a moment later', async () => {
    const ui = await consolePage({ path: '/', api: signedOut });
    // A slow font: the page waits for it (a little) instead of showing another face first.
    await ui.page.route('**/fonts/**', async (route) => { await new Promise((resolve) => setTimeout(resolve, 600)); await route.fallback(); });
    await ui.run(`window.__firstFace = new Promise((resolve) => new MutationObserver((_, observer) => {
      if (!document.querySelector('#landing-title')) return;
      observer.disconnect();
      resolve([...document.fonts].some((face) => face.family.replace(/"/g, '') === 'Inter' && face.status === 'loaded'));
    }).observe(document.getElementById('app'), { childList: true, subtree: true })); boot()`);
    expect(await ui.run('window.__firstFace')).toBe(true);
    await ui.close();
  });

  it('closes on the brand mark, "Hand off the whole project." and what the name means', async () => {
    const ui = await landing();
    const mark = ui.page.locator('.lp-end-mark .mark');
    expect(await mark.count()).toBe(1);
    expect((await mark.boundingBox())!.width).toBeGreaterThanOrEqual(60);
    expect(await ui.page.locator('#lp-end-title').innerText()).toBe('Hand off the whole project.');
    expect(await ui.page.locator('.lp-end .lp-actions a').evaluateAll((links) => links.map((link: any) => [link.textContent, link.getAttribute('href')])))
      .toEqual([['Start free', '/signup'], ['Explore a live project', '/tavya-demo/showcase'], ['GitHub ↗', 'https://github.com/abhimanyupallavisudhir/karmax']]);
    expect(await ui.page.locator('.landing-footer p').innerText()).toBe('-tavya (Sanskrit): that which is to be done.');
    await ui.close();
  });

  it('is keyboard-visible, responsive, and respects reduced motion', async () => {
    const ui = await landing({ viewport: { width: 1280, height: 900 } });
    const { page } = ui;
    const skip = page.getByRole('link', { name: 'Skip to content' });
    const top = () => skip.evaluate((element) => element.getBoundingClientRect().bottom);
    expect(await top()).toBeLessThanOrEqual(0); // hidden above the page until focused
    await page.keyboard.press('Tab');
    expect(await skip.evaluate((element) => element === (globalThis as any).document.activeElement)).toBe(true);
    await expect.poll(top).toBeGreaterThan(0);
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle)).toBe('solid');
    const navHeight = () => page.locator('.landing-nav-inner').evaluate((element) => element.getBoundingClientRect().height);
    expect(await navHeight()).toBe(64);
    for (const width of [1100, 800, 600, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${width}px`).toBe(true);
    }
    expect(await navHeight()).toBe(58);
    await ui.close();
    // With reduced motion the film waits to be played.
    const still = await consolePage({ viewport: { width: 1280, height: 900 } });
    await still.page.emulateMedia({ reducedMotion: 'reduce' });
    await still.run(`S.meta = { siteName: 'tavya' }; renderLanding()`);
    await still.page.waitForTimeout(600);
    expect(await still.page.locator('#lp-film').evaluate((video: any) => video.paused)).toBe(true);
    await still.close();
  });

  it('sends its GitHub links to the source, which is open', async () => {
    const ui = await landing();
    const github = (await ui.page.locator('.landing-nav .landing-text-link[href*="github.com/abhimanyupallavisudhir/karmax"], .landing-footer a[href*="github.com/abhimanyupallavisudhir/karmax"]').evaluateAll((links) => links.map((link) => link.getAttribute('href'))));
    expect(github).toEqual(['https://github.com/abhimanyupallavisudhir/karmax', 'https://github.com/abhimanyupallavisudhir/karmax']);
    expect(await ui.page.locator('.landing-footer a').allInnerTexts()).toEqual(expect.arrayContaining(['Compare', 'About', 'Changelog']));
    await ui.close();
  });
});
