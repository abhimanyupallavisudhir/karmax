// A page a deploy left behind draws a live ask with the old console's buttons:
// admin-docs#16 (29 Dec 2026), the owner's sign-in code form had no "Resend code"
// though the server offered it, because his page predated the deploy that added
// it and a page in sight (or holding a draft) never reloads by itself (#1691).
// Now (wiki features/live-updates § A page left behind by a deploy):
//  - every live ask on an outdated page carries the "Outdated · Reload" chip in
//    its own row of buttons;
//  - going to another page (a link, a row, a notification's tap) loads the new
//    console at that address, unless this page alone holds something typed;
//  - a notification's tap asks first which console is current, so a page woken
//    by it (a phone's app, a tab asleep through a deploy) opens the ask with the
//    new console, even when the ask is the page already on screen.
// Run: node web/outdated-ask.browser.test.cjs [screenshot-dir]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fakeConsole, launch } = require('../tests/helpers/fake-console.cjs');

const stamped = (file, build) => fs.readFileSync(path.join(__dirname, file), 'utf8').replaceAll('__CONSOLE_BUILD__', build);
const ASK = "Your bank just texted a 6-digit code to your phone ending 0000. Please send it here now.\n\n```form\n"
  + '{"fields": [{"name": "code", "label": "Sign-in code", "type": "code", "optional": true}]}\n```';

(async () => {
  const shots = process.argv[2];
  const browser = await launch();
  try {
    const open = async (name, { route = '/tasks/7', viewport = { width: 1280, height: 800 }, colorScheme = 'light' } = {}) => {
      const context = await browser.newContext({ serviceWorkers: 'block', viewport, colorScheme });
      // The page's service worker container, which hands it a tapped notification (http://console.test has none).
      await context.addInitScript(() => {
        const container = Object.assign(new EventTarget(), { register: () => new Promise(() => {}), getRegistration: async () => undefined, ready: new Promise(() => {}) });
        Object.defineProperty(Navigator.prototype, 'serviceWorker', { configurable: true, get: () => container });
      });
      const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
      const task = { id: 't7', projectId: 'p', num: 7, title: 'Bank sign-in', workflow: 'software-dev', tags: [],
        params: { prompt: 'Check the bank account' }, lastView: { stage: 'do', status: 'waiting' } };
      const other = { id: 't8', projectId: 'p', num: 8, title: 'Receipts', workflow: 'software-dev', tags: [],
        params: { prompt: 'File receipts' }, lastView: { stage: 'do', status: 'waiting' } };
      const schema = [{ name: 'software-dev', params: [], stages: [{ key: 'do', label: 'Working' }] }];
      const now = Date.now();
      // The ask as the server's Status has it (src/platform/task-todos.ts): its form and its Resend code.
      const ask = { id: 'form:ask-aff:0', kind: 'question', title: 'Sign-in code', form: '{"fields": [{"name": "code", "label": "Sign-in code", "type": "code", "optional": true}]}',
        messageId: 'ask-aff', done: false, wait: true, resend: 'code', mayDecide: true, open: true, section: 'you', owner: 'you', createdBy: 'system:asks',
        createdAt: now - 30_000, updatedAt: now - 30_000, changedAt: now - 30_000,
        actions: [{ label: 'Resend code', route: { method: 'POST', path: '/api/tasks/t7/asks/form%3Aask-aff%3A0/resend', body: {} } }] };
      const view = (t, messages, todos = []) => ({ todos: { items: todos }, taskId: t.id, projectId: 'p', title: t.title, workflow: 'software-dev', stage: 'do', status: 'waiting', state: {},
        waitingFor: { kind: 'human', audience: ['user:u'], detail: ASK, urgency: 'critical' },
        actions: [{ name: 'followUp', label: 'Send', enabled: true, args: ['text'] }], messages });
      const views = {
        '/api/tasks/t7': view(task, [{ id: 'm0', role: 'user', ts: now - 60_000, text: 'Check the bank account' },
          { id: 'ask-aff', role: 'agent', author: 'do', ts: now - 30_000, asks: true, expiresInMinutes: 10, text: ASK }], [ask]),
        '/api/tasks/t8': view(other, [{ id: 'm0', role: 'user', ts: now - 60_000, text: 'File receipts' }]),
      };
      // The server's console: `revision` (what /api/meta and hello name) and the build it serves.
      const state = { revision: 'one', build: '0123456789abcdef' };
      // Taps the page recorded on the push log (POST /api/push/events).
      const taps = [];
      const fake = await fakeConsole(context, { project, tasks: [task, other], schema, hello: () => ({ consoleRevision: state.revision }), async api(p, request) {
        if (p === '/api/push/events' && request.method() === 'POST') { taps.push(request.postDataJSON()); return { recorded: true }; }
        // The page's own question whether to show a tip, never answered: it is not the person's write, and never holds a reload back.
        if (p === '/api/user/tips') return new Promise(() => {});
        if (p === '/api/meta') return { siteName: 'tavya', hostLocal: true, consoleRevision: state.revision, agent: { provider: 'mock' }, worldProviders: [], messageForms: [] };
        if (views[p]) return views[p];
      } });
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
      await page.locator('#ck-thread [data-conversation-key]').first().waitFor();
      const form = page.locator('form.ask-form.live.time-limited');
      return { context, page, state, fake, errors, name, form, taps, loads: () => loads,
        // A release, heard as a deploy is: the socket drops and the next hello names the new console.
        async deploy({ build = 'fedcba9876543210' } = {}) {
          state.revision = 'two';
          state.build = build;
          const sockets = fake.sockets.length;
          await fake.sockets.at(-1).close();
          for (let i = 0; i < 40 && fake.sockets.length === sockets; i++) await page.clock.runFor(500);
          assert.ok(fake.sockets.length > sockets, 'the page reconnected');
          await page.clock.runFor(500);
        },
        // A release the page has not heard of yet (frozen while it happened: a phone's app, a sleeping tab).
        released({ build = 'fedcba9876543210' } = {}) { state.revision = 'two'; state.build = build; },
        // A notification's tap, as the service worker (and the phone app's listener) hand it to the page.
        tap(url) {
          return page.evaluate((u) => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'push-open', url: u } })), url);
        } };
    };
    const shoot = async (t, target, suffix) => { if (shots) await target.screenshot({ path: `${shots}/outdated-ask-${t.name}${suffix ? `-${suffix}` : ''}.png` }); };

    // ── In sight with a draft elsewhere (it never reloads by itself): the ask says the page is outdated ──
    for (const [name, viewport, colorScheme] of [['laptop-light', { width: 1280, height: 800 }, 'light'], ['laptop-dark', { width: 1280, height: 800 }, 'dark'],
      ['phone-light', { width: 390, height: 844 }, 'light'], ['phone-dark', { width: 390, height: 844 }, 'dark']]) {
      const t = await open(name, { viewport, colorScheme });
      await t.form.waitFor();
      assert.deepEqual(await t.form.locator('.ask-actions button').allInnerTexts(), ['Resend code', 'Send'], 'current: Resend code beside Send, no chip');
      const box = t.page.locator('.followup-box[data-role="do"] .followup-input');
      await box.fill('Also the receipts');
      await t.deploy();
      const chip = t.form.locator('.ask-actions .outdated-chip');
      await chip.waitFor();
      assert.equal(await chip.innerText(), 'Outdated · Reload');
      assert.match(await chip.getAttribute('title'), /updated since this page opened\. Reload for this question's current buttons/);
      assert.deepEqual(await t.form.locator('.ask-actions button').allInnerTexts(), ['Outdated · Reload', 'Resend code', 'Send'], 'the chip first, the answers kept right');
      assert.equal(t.loads(), 1, 'never reloaded under someone\'s eyes');
      await shoot(t, t.form);
      // Pressed: the page reloads with the new console, where it was.
      await Promise.all([t.page.waitForEvent('load'), chip.click()]);
      await t.form.waitFor();
      assert.equal(t.loads(), 2);
      assert.equal(await t.form.locator('.outdated-chip').count(), 0, 'current again: no chip');
      assert.equal(await box.inputValue(), 'Also the receipts', 'the message box\'s draft came back');
      assert.deepEqual(t.errors, []);
      await t.context.close();
    }

    // ── A notification's tap on a page that has not heard of the deploy: the ask opens with the new console ──
    {
      const t = await open('tap', { route: '/tasks/8' });
      await t.page.locator('.followup-box[data-role="do"] .followup-input').fill('Draft kept in this browser');
      t.released();
      await Promise.all([t.page.waitForEvent('load'), t.tap('/org/workspace/tasks/7/status?item=form%3Aask-aff%3A0&push=pushsend_tap')]);
      await t.page.clock.runFor(2000);
      await t.page.locator('form.ask-form.live').first().waitFor();
      assert.equal(t.loads(), 2, 'loaded with the new console');
      assert.equal(new URL(t.page.url()).pathname, '/org/workspace/tasks/7/status', 'at the ask');
      // The tap is on the push log once, and the address keeps the ask, not the push (tavya-error b362bb0c3ec80770).
      assert.equal(new URL(t.page.url()).searchParams.has('push'), false);
      assert.deepEqual(t.taps, [{ id: 'pushsend_tap', event: 'opened', via: 'page' }]);
      assert.equal(await t.page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--tavya-build').trim().replace(/"/g, '')), 'fedcba9876543210', 'the new build');
      assert.equal(await t.page.locator('form.ask-form.live [data-ask-resend]').innerText(), 'Resend code');
      assert.deepEqual(t.errors, []);
      await t.context.close();
    }

    // ── Tapped while the ask is the page on screen: the same page, with the new console ──
    {
      const t = await open('tap-same');
      t.released();
      await Promise.all([t.page.waitForEvent('load'), t.tap('/org/workspace/tasks/7?push=pushsend_same')]);
      await t.form.waitFor();
      assert.equal(t.loads(), 2);
      // Reloaded at its own address: that page records the tap, then drops the push from it.
      await t.page.clock.runFor(500);
      assert.equal(new URL(t.page.url()).search, '');
      assert.deepEqual(t.taps, [{ id: 'pushsend_same', event: 'opened', via: 'page' }]);
      assert.equal(await t.page.locator('.outdated-chip').count(), 0);
      await t.context.close();
    }

    // ── Going to another page from an outdated one (here the sidebar's project): loaded, not drawn by the old code ──
    {
      const t = await open('navigate');
      await t.deploy();
      await t.page.locator('.outdated-chip:visible').first().waitFor();
      await Promise.all([t.page.waitForEvent('load'), t.page.locator('#rail a[data-spa]', { hasText: 'Workspace' }).first().click()]);
      await t.page.locator('.task-row').first().waitFor();
      assert.equal(t.loads(), 2);
      assert.equal(new URL(t.page.url()).pathname, '/org/workspace');
      assert.equal(await t.page.locator('.outdated-chip').count(), 0, 'current');
      assert.deepEqual(t.errors, []);
      await t.context.close();
    }

    // ── Something only this page holds (a code typed into the ask): it stays, in place, with the chip ──
    {
      const t = await open('typed');
      await t.form.locator('input.ask-code').fill('8712');
      await t.deploy();
      await t.form.locator('.outdated-chip').waitFor();
      await t.tap('/org/workspace/tasks/8');
      await t.page.waitForURL('**/tasks/8');
      await t.page.clock.runFor(2000);
      assert.equal(t.loads(), 1, 'not reloaded: the typed code would be lost');
      assert.equal(await t.page.locator('.outdated-chip:visible').count() >= 1, true, 'the chip still says so');
      // A cache that brings back the old console never loops.
      assert.deepEqual(t.errors, []);
      await t.context.close();
    }

    // ── A cache brings the same console back: the chip, never a second load for that console ──
    {
      const t = await open('cached');
      await t.deploy({ build: '0123456789abcdef' });
      await t.page.locator('.outdated-chip:visible').first().waitFor();
      await Promise.all([t.page.waitForEvent('load'), t.tap('/org/workspace/tasks/8')]);
      await t.page.locator('#ck-thread [data-conversation-key]').first().waitFor();
      assert.equal(t.loads(), 2, 'it tried once');
      await t.page.locator('.outdated-chip:visible').first().waitFor();
      await t.tap('/org/workspace/tasks/7');
      await t.form.waitFor();
      await t.page.clock.runFor(2000);
      assert.equal(t.loads(), 2, 'no loop: drawn in place');
      assert.equal(await t.form.locator('.outdated-chip').count(), 1, 'its ask says so');
      assert.deepEqual(t.errors, []);
      await t.context.close();
    }
    console.log('outdated ask: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
