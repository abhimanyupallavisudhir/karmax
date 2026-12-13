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

/** Screenshots each look shows: three steps, the autonomous project form and four features (the automations are drawn). */
const LANDING_SHOTS = 3 + 1 + 4;

const signedOut = ({ path }: { path: string }) => path === '/api/meta' ? { siteName: 'tavya' }
  : path === '/api/launch' ? {} : path === '/api/session' ? { authRequired: true, authenticated: false } : undefined;

describe('public landing page', () => {
  it('names the installation in its title, header, film and footer', async () => {
    const ui = await landing();
    const { page } = ui;
    expect(await page.title()).toBe('tavya — your AI agents, working together');
    expect(await page.locator('.landing-nav .landing-brand span').textContent()).toBe('tavya');
    expect(await page.locator('#lp-film').getAttribute('aria-label')).toBe('tavya’s launch film, 1:33');
    expect((await page.locator('.lp-end .landing-start').innerText()).replace(/\s+/g, ' ')).toBe('Get started with tavya');
    expect(await page.locator('.landing-footer .landing-brand span').textContent()).toBe('tavya');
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

  it('lets visitors explore project examples and inspect the handoff between agents', async () => {
    for (const width of [1280, 360]) {
      const ui = await landing({ viewport: { width, height: 840 } });
      const demo = ui.page.getByRole('region', { name: 'Example projects' });
      expect(await demo.locator('summary:visible').count()).toBe(4);
      await demo.locator('summary:visible').first().click();
      expect(await demo.locator('details[open] p').innerText()).toContain('wiki');
      await demo.getByRole('button', { name: 'Travel' }).click();
      expect(await demo.getByRole('button', { pressed: true }).innerText()).toBe('Travel');
      expect(await demo.locator('summary:visible').allInnerTexts()).toEqual(expect.arrayContaining([expect.stringMatching(/flight/)]));
      await demo.getByRole('button', { name: 'Research' }).press('Enter');
      expect(await demo.innerText()).toContain('dataset');
      expect(ui.calls).toEqual([]);
      expect(ui.errors).toEqual([]);
      await ui.close();
    }
  });

  it('opens the launch film with sound on demand and pauses it on dismissal', async () => {
    const ui = await landing({ viewport: { width: 1440, height: 900 } });
    const { page } = ui;
    expect(await page.locator('#landing-title').innerText()).toBe('Your AI agents, working together.');
    expect(await page.locator('#landing-title em').innerText()).toBe('together.');
    expect(await page.locator('.lp-lede').innerText()).toMatch(/Claude Code, Codex.*review/);
    expect(await page.locator('.lp-hero .landing-start').innerText()).toBe('Get started');
    expect(await page.getByRole('dialog').count()).toBe(0);
    expect(await page.locator('#lp-film').getAttribute('src')).toBeNull();
    await page.locator('#lp-sound').click();
    expect(await page.getByRole('dialog').isVisible()).toBe(true);
    const film = page.locator('#lp-film');
    expect(await film.getAttribute('src')).toBe('/media/tavya-launch.mp4');
    expect(await film.getAttribute('poster')).toBe('/media/tavya-launch-poster.jpg');
    expect(await film.evaluate((video: any) => [video.muted, video.controls, video.playsInline])).toEqual([false, true, true]);
    await page.keyboard.press('Escape');
    await expect.poll(() => film.evaluate((video: any) => video.paused)).toBe(true);
    expect(await film.isVisible()).toBe(false);
    expect(await page.evaluate(() => document.activeElement.id)).toBe('lp-sound');
    await page.locator('#lp-sound').click();
    await page.getByRole('button', { name: 'Close video' }).click();
    expect(await film.isVisible()).toBe(false);
    expect(ui.errors).toEqual([]);
    await ui.close();
  });

  it('plays the portrait cut on a phone held upright, and the landscape one once it is turned', async () => {
    const ui = await landing({ viewport: { width: 390, height: 844 } });
    const { page } = ui;
    const film = page.locator('#lp-film');
    await page.locator('#lp-sound').click();
    const cut = () => film.evaluate((video: any) => [video.getAttribute('src'), video.getAttribute('poster'), video.width, video.height]);
    const shape = async () => { const box = (await film.boundingBox())!; return box.width / box.height; };
    expect(await cut()).toEqual(['/media/tavya-launch-portrait.mp4', '/media/tavya-launch-portrait-poster.jpg', 1080, 1350]);
    // The frame has the cut's shape before a byte of it arrives, and fills the column.
    expect(await shape()).toBeCloseTo(1080 / 1350, 2);
    expect((await film.boundingBox())!.width).toBeGreaterThan(390 - 40);
    // Watching with sound, then turning the phone: the other cut of the same timeline, still with sound and controls.
    await film.evaluate((video: any) => Object.defineProperty(video, 'currentTime', { get: () => 23, set: (to) => { video.dataset.sought = String(to); } }));
    await page.setViewportSize({ width: 844, height: 390 });
    await expect.poll(cut).toEqual(['/media/tavya-launch.mp4', '/media/tavya-launch-poster.jpg', 1920, 1080]);
    // It goes on from where it was, once the new cut can seek (a browser that reads the file says so itself).
    await film.dispatchEvent('loadedmetadata');
    expect(await film.getAttribute('data-sought')).toBe('23');
    expect(await shape()).toBeCloseTo(16 / 9, 2);
    const close = (await page.getByRole('button', { name: 'Close video' }).boundingBox())!;
    expect(close.y + close.height).toBeLessThanOrEqual((await film.boundingBox())!.y);
    expect(await film.evaluate((video: any) => ({ muted: video.muted, loop: video.loop, controls: video.controls }))).toEqual({ muted: false, loop: false, controls: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(cut).toEqual(['/media/tavya-launch-portrait.mp4', '/media/tavya-launch-portrait-poster.jpg', 1080, 1350]);
    expect(ui.errors).toEqual([]);
    await ui.close();
  });

  it('tells how a task goes, then what surrounds it, each pictured in the visitor\'s look', async () => {
    const ui = await landing();
    const { page } = ui;
    expect(await page.locator('main h2').allInnerTexts()).toEqual(['How a task works', 'Choose what runs on its own', 'What your agents share', 'How it compares', 'Questions', 'Just do things.']);
    expect(await page.locator('.lp-step h3').allInnerTexts()).toEqual(['Describe the outcome', 'Follow the work', 'Review and approve']);
    // The autonomous company has a band, between how a task goes and the rest.
    expect(await page.locator('.lp-auto-card h3').allInnerTexts()).toEqual(['Delegate the review', 'Set work to repeat']);
    // Each automation says when it runs: an event, another task, a schedule.
    expect(await page.locator('.lp-automations span').allInnerTexts()).toEqual(['when the server reports an error', 'when a dependency releases',
      'after the release task lands', 'every Monday', 'every night at 3:00']);
    expect(await page.locator('.lp-feature h3').allInnerTexts()).toEqual(['A team of agents', 'Accounts and a budget',
      'Your choice of models', 'Files beyond Git']);
    // The Drive card shows a project's Files (repositories beside data folders), not some other screen.
    const drive = page.locator('.lp-feature', { hasText: 'Files beyond Git' }).locator('.lp-shot img.lp-light');
    expect(await drive.getAttribute('src')).toBe('/media/landing/files-light.webp');
    expect(await drive.getAttribute('alt')).toMatch(/^A project’s Files: .*repositories.*datasets, docs and photos/);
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
    expect(await page.locator('.lp-step img.lp-light').evaluateAll((images) => images.every((img: any) => img.alt.length > 10))).toBe(true);
    expect(await page.locator('.lp-shot img.lp-dark').evaluateAll((images) => images.every((img: any) => img.getAttribute('aria-hidden') === 'true'))).toBe(true);
    for (const retired of ['vscode was a fancy text editor.', 'Leave the permanent underclass today.'])
      expect(await page.locator('.landing-page').innerText()).not.toContain(retired);
    await ui.close();
  });

  it('enlarges the actual product shots and plays the finished demo from the walkthrough', async () => {
    const ui = await landing({ viewport: { width: 390, height: 844 } });
    const { page } = ui;
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.getByRole('button', { name: /Enlarge.*model picker/ }).click();
    const zoom = page.getByRole('dialog');
    expect(await zoom.locator('img').evaluate((image: any) => new URL(image.src).pathname)).toBe('/media/landing/models-dark.webp');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Watch the finished video' }).click();
    expect(await page.locator('#lp-film').isVisible()).toBe(true);
    await ui.close();
  });

  it('surfaces open-source and trial facts in the hero and drops initial-only anonymous quotes', async () => {
    const ui = await consolePage();
    await ui.run(`S.meta = { siteName: 'tavya' }; S.launch = { trial: { creditMicros: 5000000, days: 14 }, managedCompute: ['e2b'] }; renderLanding()`);
    const { page } = ui;
    expect(await page.locator('.lp-meta').innerText()).toMatch(/Open source.*\$5 free credits.*no card/i);
    expect(await page.locator('.lp-quote').count()).toBe(0);
    expect(await page.locator('.landing-page').innerText()).not.toContain('no one has a moat');
    expect(await page.locator('.landing-page').innerText()).not.toContain('addictive toy');
    const order = await page.evaluate(() => [...document.querySelectorAll('.lp-features, .lp-compare, .lp-answers, .lp-end')].map((el) => el.className.split(' ')[0]));
    expect(order).toEqual(['lp-features', 'lp-compare', 'lp-answers', 'lp-end']);
    await ui.close();
  });

  it('sets itself beside the alternatives in grouped rows with crisp green ✓, red ✕ and colour-coded shortfalls', async () => {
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
    expect(await row('Open source').allInnerTexts()).toEqual(['✓', '✕', 'CLI only', '✕', '✕', '✓']);
    expect(await row('Open source').evaluateAll((cells) => cells.map((cell: any) => cell.className))).toEqual(['yes', 'no', 'limit', 'no', 'no', 'yes']);
    expect(await row('Open source').first().locator('span').getAttribute('aria-label')).toBe('Yes');
    expect(await row('Open source').nth(1).locator('span').getAttribute('aria-label')).toBe('No');
    expect(await row('Shared team workspaces & roles').allInnerTexts()).toEqual(['✓', 'private projects', 'personal tasks', '✓', '✓', '✓']);
    expect(await row('Choose any model & harness').allInnerTexts()).toEqual(['✓', 'Claude only', 'OpenAI only', 'fixed harness', 'fixed harness', '✓']);
    expect(await row('Built-in image, video & speech generation').allInnerTexts()).toEqual(['✓', '✕', 'images only', '✕', '✕', '✕']);
    expect(await row('Payment cards with task budgets & approval').allInnerTexts()).toEqual(['✓', '✕', 'asks each time', '✕', '✕', '✕']);
    expect(await row('Agent mailbox (create & verify accounts)').allInnerTexts()).toEqual(['✓', '✕', '✕', '✕', '✕', 'BYO service']);
    expect(await row('Hosted, durable cloud runs (Temporal)').allInnerTexts()).toEqual(['✓', '✓', '✓', '✓', '✓', 'waitlist; local']);
    expect((await page.locator('.lp-compare-foot').innerText()).replace(/\s+/g, ' ')).toBe('December 2026 · The comparison in full');
    expect(await page.locator('.lp-compare-foot a').getAttribute('href')).toBe('/compare');
    expect(await page.locator('.lp-compare-foot a').evaluate((link: any) => 'public' in link.dataset)).toBe(true);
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
    expect(await different.locator('li strong').allInnerTexts()).toEqual(['Any model.', 'More than code.', 'Your whole project.', 'Real accounts.', 'Workflows you set.', 'The autonomous company.', 'Yours to run.']);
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

  it('closes on the brand mark and "Just do things."', async () => {
    const ui = await landing();
    const mark = ui.page.locator('.lp-end-mark .mark');
    expect(await mark.count()).toBe(1);
    expect((await mark.boundingBox())!.width).toBeGreaterThanOrEqual(60);
    expect(await ui.page.locator('#lp-end-title').innerText()).toBe('Just do things.');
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
    const github = (await ui.page.locator('.landing-nav .landing-text-link[href*="github.com"], .landing-footer a[href*="github.com"]').evaluateAll((links) => links.map((link) => link.getAttribute('href'))));
    expect(github).toEqual(['https://github.com/abhimanyupallavisudhir/karmax', 'https://github.com/abhimanyupallavisudhir/karmax']);
    expect(await ui.page.locator('.landing-footer a').allInnerTexts()).toEqual(expect.arrayContaining(['Compare', 'About', 'Changelog']));
    await ui.close();
  });
});
