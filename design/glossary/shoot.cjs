// Screens of the glossary (wiki reviews/concept-consolidation): /docs/glossary on a
// computer and a phone, and an ⓘ tapped on a phone (the toast says the glossary's words)
// in settings and on a task's page. Run: node design/glossary/shoot.cjs [outDir]
const fs = require('node:fs');
const path = require('node:path');
const { fakeConsole, launch } = require('../../tests/helpers/fake-console.cjs');
const { uxConsole } = require('../../tests/helpers/ux-console.cjs');

const out = path.resolve(process.argv[2] || path.join(__dirname, 'shots'));
fs.mkdirSync(out, { recursive: true });
const META = { siteName: 'tavya', hostLocal: true, consoleRevision: 'one', agent: { provider: 'mock' }, worldProviders: [], skin: '' };

(async () => {
  const browser = await launch();
  try {
    for (const [name, viewport] of [['docs-glossary-desktop', { width: 1280, height: 1400 }], ['docs-glossary-phone', { width: 390, height: 844 }]]) {
      const context = await browser.newContext({ serviceWorkers: 'block', viewport });
      await fakeConsole(context, { project: { id: 'p', organizationId: 'o', name: 'Website', config: {} }, api(p) {
        if (p === '/api/meta') return META;
        if (p === '/api/session') return { authRequired: true, authenticated: false };
      } });
      const page = await context.newPage();
      await page.goto('http://console.test/docs/glossary');
      await page.locator('.docs-page h1', { hasText: 'Glossary' }).waitFor();
      await page.waitForTimeout(500);
      await page.screenshot({ path: path.join(out, `${name}.png`), fullPage: name.endsWith('desktop') });
      await context.close();
    }
    // A click (a tap, on a phone) on an ⓘ shows its words (installInfoDotTips); hover shows them as its title.
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 820 } });
    await uxConsole(context);
    await context.route('**/api/meta', (route) => route.fulfill({ json: META }));
    const page = await context.newPage();
    for (const [name, url, selector] of [
      ['tap-teams', '/org/settings#settings-people', '.section-h:has-text("Teams") .info-dot'],
      ['tap-secrets', '/org/website/settings', '#project-secrets .info-dot'],
      ['tap-ask', '/org/settings#settings-agents', '.setting-label:has-text("Ask") .info-dot'],
    ]) {
      await page.goto(`http://console.test${url}`);
      await page.locator('#main').waitFor();
      await page.waitForTimeout(1200);
      const dot = page.locator(`${selector} >> visible=true`).first();
      if (!(await dot.count())) { console.error(`${name}: no ${selector}`); continue; }
      await dot.scrollIntoViewIfNeeded();
      await dot.click();
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(out, `${name}.png`) });
      console.log(`${name}: ${await dot.getAttribute('title')}`);
    }
    await context.close();
  } finally { await browser.close(); }
  console.log(`Screens in ${out}`);
})().catch((error) => { console.error(error); process.exit(1); });
