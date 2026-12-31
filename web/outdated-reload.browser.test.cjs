// An outdated console reloads itself where nobody would notice (#1691): a page
// out of sight holding nothing the person typed or started reloads once the
// server serves a newer console — at once, or on its next hide — at the same
// address, its conversation scrolled where it was. One that is looked at, or
// holds a draft, keeps the "Outdated · Reload" chip. Once per new console: a
// reload that brings back the same console (a cache) shows the chip and never
// reloads again. A deploy is a dropped socket whose `hello` names the new
// console (src/gateway/server.ts), heard even out of sight.
// Run: node web/outdated-reload.browser.test.cjs [screenshot-dir]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fakeConsole, launch } = require('../tests/helpers/fake-console.cjs');

const stamped = (file, build) => fs.readFileSync(path.join(__dirname, file), 'utf8').replaceAll('__CONSOLE_BUILD__', build);

(async () => {
  const shots = process.argv[2];
  const browser = await launch();
  try {
    const open = async (name, { route = '/tasks/7', viewport = { width: 1280, height: 800 } } = {}) => {
      const context = await browser.newContext({ serviceWorkers: 'block', viewport });
      // Out of sight is the test's to say: another tab, a minimised window, a phone's screen off.
      await context.addInitScript(() => {
        Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get() { return !!window.__hidden; } });
        Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get() { return window.__hidden ? 'hidden' : 'visible'; } });
      });
      const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
      const task = { id: 't7', projectId: 'p', num: 7, title: 'Pricing page', workflow: 'software-dev', tags: [],
        params: { prompt: 'Rebuild the pricing page' }, lastView: { stage: 'do', status: 'waiting' } };
      const schema = [{ name: 'software-dev', params: [], stages: [{ key: 'do', label: 'Working' }] }];
      // A conversation long enough to be read from its middle.
      const messages = Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? 'agent' : 'user', ts: i + 1,
        text: `${i % 2 ? 'Answer' : 'Question'} ${i}. ${'The pricing page shows three plans side by side. '.repeat(6)}` }));
      const view = { taskId: 't7', projectId: 'p', title: task.title, workflow: 'software-dev', stage: 'do', status: 'waiting', state: {},
        actions: [{ name: 'followUp', label: 'Send', enabled: true, args: ['text'] }], messages };
      const state = { revision: 'one', build: '0123456789abcdef' };
      const fake = await fakeConsole(context, { project, tasks: [task], schema, hello: () => ({ consoleRevision: state.revision }), async api(p) {
        if (p === '/api/meta') return { siteName: 'tavya', hostLocal: true, consoleRevision: state.revision, agent: { provider: 'mock' }, worldProviders: [], messageForms: [] };
        if (p === '/api/tasks/t7') return view;
      } });
      // The console as the gateway serves it: script and stylesheet stamped with their build.
      await context.route(/\/app\.js(\?.*)?$/, (r) => r.fulfill({ contentType: 'text/javascript', body: stamped('app.js', state.build) }));
      await context.route(/\/styles\.css(\?.*)?$/, (r) => r.fulfill({ contentType: 'text/css', body: stamped('styles.css', state.build) }));
      context.setDefaultTimeout(8000);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      let loads = 0;
      page.on('load', () => { loads++; });
      await page.clock.install();
      await page.goto(`http://console.test/org/workspace${route}`);
      const ready = () => page.locator(route ? '#ck-thread [data-conversation-key]' : '.task-row').first().waitFor();
      await ready();
      return { context, page, state, fake, errors, name, ready, loads: () => loads,
        async hide(hidden = true) {
          await page.evaluate((h) => { window.__hidden = h; document.dispatchEvent(new Event('visibilitychange')); }, hidden);
        },
        // A release: the server serves a newer console (`build`: what the browser then gets) and
        // drops every socket; the page reconnects and its hello names the new console.
        async deploy({ build = 'fedcba9876543210' } = {}) {
          state.revision = state.revision === 'one' ? 'two' : `${state.revision}+`;
          state.build = build;
          const sockets = fake.sockets.length;
          await fake.sockets.at(-1).close();
          for (let i = 0; i < 40 && fake.sockets.length === sockets; i++) await page.clock.runFor(500);
          assert.ok(fake.sockets.length > sockets, 'the page reconnected');
          await page.clock.runFor(500);
        },
        // A release heard out of sight: the page reloads at its own moment within the spread (#1895), not at once.
        async reloadAfterDeploy(options) {
          let loaded = false;
          const load = page.waitForEvent('load', { timeout: 0 }).then(() => { loaded = true; });
          await this.deploy(options);
          for (let waited = 0; !loaded && waited <= 125_000; waited += 5_000) {
            await page.clock.runFor(5_000).catch(() => { /* the page is reloading */ });
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          await load;
        },
        async settle(ms = 65_000) { await page.clock.runFor(ms); } };
    };
    const chips = (page) => page.locator('.outdated-chip:visible');
    const shoot = async (t, suffix) => { if (shots) await t.page.screenshot({ path: `${shots}/outdated-reload-${t.name}${suffix ? `-${suffix}` : ''}.png` }); };

    // ── Out of sight, nothing typed: it reloads by itself, once, where it was ──
    {
      const t = await open('hidden-clean');
      const thread = t.page.locator('#ck-thread');
      // Read from the middle: the row at the top of the thread, and how far it stands from the top.
      const where = () => thread.evaluate((el) => {
        const top = el.getBoundingClientRect().top;
        const row = [...el.querySelectorAll('[data-conversation-key]')].find((r) => r.getBoundingClientRect().bottom > top);
        return { key: row?.dataset.conversationKey, offset: Math.round(row.getBoundingClientRect().top - top), top: el.scrollTop };
      });
      await thread.evaluate((el) => { el.scrollTop = el.scrollHeight / 3; el.dispatchEvent(new Event('scroll')); });
      const before = await where();
      assert.ok(before.top > 0, 'scrolled up from the end');
      await t.hide();
      await t.reloadAfterDeploy();
      await t.ready();
      await t.page.clock.runFor(500);
      assert.equal(t.loads(), 2, 'reloaded once');
      assert.equal(new URL(t.page.url()).pathname, '/org/workspace/tasks/7', 'at the same address');
      assert.equal(await t.page.locator('.outdated-chip').count(), 0, 'now current: no chip');
      const after = await where();
      assert.equal(after.key, before.key, 'the conversation shows the row it showed');
      assert.ok(Math.abs(after.offset - before.offset) <= 2, `where it showed it (${after.offset} vs ${before.offset})`);
      await shoot(t);
      // Still out of sight a long while: nothing more happens.
      await t.hide();
      await t.settle();
      assert.equal(t.loads(), 2, 'once per new console');
      assert.deepEqual(t.errors, []);
      await t.context.close();
    }

    // ── Looked at: the chip, never a reload; once out of sight, it reloads ──
    {
      const t = await open('visible', { route: '' });
      await t.deploy();
      await chips(t.page).first().waitFor();
      await t.settle(125_000);
      assert.equal(t.loads(), 1, 'no reload under someone\'s eyes');
      assert.equal(await chips(t.page).count(), 1, 'the chip');
      await shoot(t);
      await Promise.all([t.page.waitForEvent('load'), t.hide()]);
      await t.ready();
      assert.equal(t.loads(), 2, 'reloaded on its next hide');
      assert.equal(new URL(t.page.url()).pathname, '/org/workspace', 'at the same address');
      assert.equal(await t.page.locator('.outdated-chip').count(), 0, 'current');
      assert.deepEqual(t.errors, []);
      await t.context.close();
    }

    // ── A draft: the chip, out of sight or not; sent, the page may go ──
    {
      const t = await open('draft');
      const box = t.page.locator('.followup-box[data-role="do"] .followup-input');
      await box.click();
      await t.page.keyboard.type('Also the FAQ');
      await t.page.locator('#ck-thread').click({ position: { x: 5, y: 5 } }); // focus elsewhere: kept in this browser all the same
      await t.hide();
      await t.deploy();
      await t.settle(3 * 65_000);
      assert.equal(t.loads(), 1, 'a draft is never reloaded away');
      await t.hide(false);
      assert.equal(await chips(t.page).count(), 1, 'the chip says it is outdated');
      assert.equal(await box.inputValue(), 'Also the FAQ', 'the draft is there');
      await shoot(t);
      // Emptied (sent, or cleared): the next hide reloads.
      await box.fill('');
      await Promise.all([t.page.waitForEvent('load'), t.hide()]);
      await t.ready();
      assert.equal(t.loads(), 2);
      assert.deepEqual(t.errors, []);
      await t.context.close();
    }

    // ── Any other field edited (here a message form's answer, a settings-like field): the chip ──
    {
      const t = await open('edited');
      await t.page.evaluate(() => {
        // A field the page drew with a value, then changed by the person (a setting, a form answer).
        const field = Object.assign(document.createElement('input'), { className: 'test-field' });
        field.setAttribute('value', 'Saved name');
        document.querySelector('.tp-topline').append(field);
      });
      await t.page.locator('.test-field').fill('Renamed');
      await t.hide();
      await t.deploy();
      await t.settle(2 * 65_000);
      assert.equal(t.loads(), 1, 'an edited field is never reloaded away');
      // The same field, as drawn: nothing to lose.
      await t.page.locator('.test-field').fill('Saved name');
      await Promise.all([t.page.waitForEvent('load'), t.settle(35_000)]);
      assert.equal(t.loads(), 2, 'reloaded by itself while still out of sight, once nothing is unsent');
      await t.context.close();
    }

    // ── A cache brings back the same console: the chip, never a second reload ──
    {
      const t = await open('cached');
      await t.hide();
      await t.reloadAfterDeploy({ build: '0123456789abcdef' });
      await t.ready();
      await t.page.clock.runFor(500);
      assert.equal(t.loads(), 2, 'it tried once');
      assert.equal(await chips(t.page).count(), 1, 'still the old console: the chip');
      await t.hide();
      await t.settle(3 * 65_000);
      assert.equal(t.loads(), 2, 'no loop');
      // A newer console still: one reload for it.
      await t.reloadAfterDeploy({ build: '00000000000000ff' });
      await t.ready();
      assert.equal(t.loads(), 3, 'a newer console gets its own reload');
      assert.equal(await t.page.locator('.outdated-chip').count(), 0);
      assert.deepEqual(t.errors, []);
      await t.context.close();
    }
    console.log('outdated reload: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
