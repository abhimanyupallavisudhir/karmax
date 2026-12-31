// Show tab says what is true (task #1893, wiki features/browser-extension § Show tab, Every click answers): after #1884
// the owner still "can't press the tab buttons". Every tab link and button now asks tavya, which knows why: never the
// page's own guess "That tab isn't open in your browser any more", never a silent nothing. Kept apart from
// show-tab.browser.test.cjs so each stays inside the web regression suite's 20 s per file.
// Run: node web/show-tab-answers.browser.test.cjs   (SHOW_TAB_SCREENSHOTS=<dir>, SHOW_TAB_SCHEME=dark)
const assert = require('node:assert/strict');
const shots = process.env.SHOW_TAB_SCREENSHOTS;
if (shots) require('node:fs').mkdirSync(shots, { recursive: true });
const { launch } = require('../tests/helpers/fake-console.cjs');
const { showTabFixture, LINKED, TRELLO, ANDROID } = require('../tests/helpers/show-tab-fixture.cjs');

(async () => {
  const browser = await launch();
  try {
    const { open, liveView } = await showTabFixture(browser, shots);
    const shot = async (page, name) => { if (shots) { await page.waitForTimeout(250); await page.screenshot({ path: `${shots}/${name}.png` }); } };
    {
      // A tab was dropped from what tavya holds (its old extension let go of it). The link asks, and says what is true.
      const { context, page, errors, sent } = await open({ text: LINKED, pages: [],
        shown: () => ({ shown: false, code: 'closed', reason: 'That tab is closed, or no longer tavya’s.', fix: { title: 'Ask the agent to open it again.' }, page: 2 }) });
      const link = page.locator('#ck-thread .msg.agent a[href*="#tab-2"]');
      await link.click();
      await page.locator('.toast', { hasText: 'That tab is closed, or no longer tavya’s. Ask the agent to open it again.' }).waitFor();
      assert.deepEqual(sent, [{ task: 't', page: 2 }], 'tavya was asked');
      assert.equal(new URL(page.url()).hash, '', 'nothing navigated');
      assert.deepEqual(errors, []);
      await context.close();
    }
    {
      // From another account (looking at a task that acts for Ada): whose browser the tab is in, and which account to use.
      const elsewhere = { shown: false, code: 'elsewhere', reason: 'This task’s tabs are in Ada’s browser.', fix: { title: 'Sign in to tavya as Ada to see them.' } };
      const { context, page, errors, sent } = await open({ text: LINKED, pages: [], shown: () => elsewhere });
      await page.locator('#ck-thread .msg.agent a[href*="#tab-2"]').click();
      await page.locator('.toast', { hasText: 'This task’s tabs are in Ada’s browser. Sign in to tavya as Ada to see them.' }).waitFor();
      assert.deepEqual(sent, [{ task: 't', page: 2 }]);
      await shot(page, 'elsewhere-desktop');
      assert.deepEqual(errors, []);
      await context.close();
      // On a phone: the viewer says the same (its socket answers, and closes).
      const phone = await open({ text: LINKED, pages: [], phone: true, userAgent: ANDROID, viewOf: () => elsewhere });
      await phone.page.locator('#ck-thread .msg.agent a[href*="#tab-2"]').click();
      const dialog = phone.page.locator('dialog.tab-view');
      await dialog.locator('.tab-view-message', { hasText: 'This task’s tabs are in Ada’s browser. Sign in to tavya as Ada to see them.' }).waitFor();
      // Titled as its link says, and never "your browser": it is not in this person's browser.
      assert.equal((await dialog.locator('.tab-view-title').innerText()).trim(), 'the Trello tab');
      assert.equal((await dialog.locator('.tab-view-where').innerText()).trim(), '');
      await shot(phone.page, 'elsewhere-phone');
      assert.deepEqual(phone.sent, [], 'a phone brings nothing forward');
      assert.deepEqual(phone.errors, []);
      await phone.context.close();
    }
    {
      // The person's own tasks: their tabs were in a 1.0.0 extension they replaced with 1.10.0 (both "Chromium on Linux").
      // Never "Chromium on Linux is offline" while it is online: the viewer says that copy was replaced, and where the tab is.
      const OLD = { ...TRELLO, browser: 'Chromium on Linux', online: false, gone: 'replaced', seenAt: Date.now() - 40 * 60_000 };
      const gone = { shown: false, code: 'gone', reason: 'The tavya extension that opened it was replaced.',
        fix: { title: 'Find it in its “#1” tab group, or ask the agent to open it again.' }, page: 2, browser: 'Chromium on Linux' };
      const viewOf = () => ({ ...gone, kind: 'extension', online: false, seenAt: OLD.seenAt, title: OLD.title, site: OLD.site });
      const { context, page, errors, sent } = await open({ pages: [OLD], shown: () => gone, viewOf });
      const chip = page.locator('#ck-thread .msg-show-tab .show-tab');
      await chip.waitFor();
      assert.match(await chip.getAttribute('title'), /in Chromium on Linux \(no longer connected\)$/);
      await chip.click();
      const dialog = page.locator('dialog.tab-view');
      await dialog.locator('.tab-view-message', { hasText: 'The tavya extension that opened it was replaced. Find it in its “#1” tab group, or ask the agent to open it again.' }).waitFor();
      assert.equal((await dialog.locator('.tab-view-title').innerText()).trim(), 'Create your Trello account');
      assert.doesNotMatch(await dialog.innerText(), /offline/i);
      assert.deepEqual(sent, [{ task: 't', page: 2 }]);
      await shot(page, 'gone-desktop');
      assert.deepEqual(errors, []);
      await context.close();
      const phone = await open({ pages: [OLD], phone: true, userAgent: ANDROID, viewOf });
      await phone.page.locator('#ck-thread .msg-show-tab .show-tab').click();
      await phone.page.locator('dialog.tab-view .tab-view-message', { hasText: 'The tavya extension that opened it was replaced.' }).waitFor();
      await shot(phone.page, 'gone-phone');
      assert.deepEqual(phone.errors, []);
      await phone.context.close();
    }
    {
      // A tab's address opened from outside the page (an email, a notification, a pasted link): the task opens and shows
      // the tab; the address loses its #tab-, so a reload does not show it again.
      const { context, page, errors, sent, viewed } = await open({ path: '/org/workspace/tasks/1#tab-2' });
      await liveView(page, viewed, 2);
      assert.deepEqual(sent, [{ task: 't', page: 2 }]);
      assert.equal(new URL(page.url()).pathname, '/org/workspace/tasks/1');
      assert.equal(new URL(page.url()).hash, '');
      assert.deepEqual(errors, []);
      await context.close();
      // On a phone too (a notification's link): the viewer opens.
      const phone = await open({ path: '/org/workspace/tasks/1#tab-2', phone: true, userAgent: ANDROID });
      await liveView(phone.page, phone.viewed, 2);
      assert.deepEqual(phone.errors, []);
      await phone.context.close();
    }
    {
      // A link to another task's tab, drawn where that task's tabs are not read (none in your browser): it opens that task,
      // which shows the tab or says why, never "isn't open any more" from a guess.
      const { context, page, errors, sent } = await open({ pages: [], shown: () => ({ shown: false, code: 'elsewhere', reason: 'This task’s tabs are in Ada’s browser.',
        fix: { title: 'Sign in to tavya as Ada to see them.' } }) });
      await page.locator('#ck-thread .msg.agent[data-message-id="m1"]').waitFor();
      await page.evaluate(() => {
        history.replaceState(history.state, '', '/org/other/tasks/7');
        const a = document.createElement('a');
        a.href = '/org/workspace/tasks/1#tab-2';
        a.textContent = 'the Wikipedia tab';
        document.body.appendChild(a);
        a.click();
      });
      await page.locator('.toast', { hasText: 'Sign in to tavya as Ada to see them.' }).waitFor();
      assert.deepEqual(sent, [{ task: 't', page: 2 }]);
      assert.equal(new URL(page.url()).pathname, '/org/workspace/tasks/1');
      assert.deepEqual(errors, []);
      await context.close();
    }

    console.log('show-tab-answers: ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
