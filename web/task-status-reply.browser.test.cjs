// Real browser: Reply on a task's Status items (wiki features/task-status § Reply).
// Every item of every section has a Reply: on the card a small icon (shown on
// hover or focus); in the Status tab a full button in the open item's foot, beside
// Mark as seen / Mark as new, on a phone too (R opens a folded row's). It opens a compact box right under the item — one line,
// a send icon and ✕ — without leaving the card; one at a time; Esc or ✕ closes
// it and its draft stays. Send posts an ordinary follow-up headed by a quote
// naming the item for the agent ("> Re: Status · answers · <id> — <title>");
// the item then says "Sent · Show" for a moment, and the conversation draws
// the quote as a link back to the item. Reply follows the message box:
// disabled with it, gone without it.
// SCREENSHOT_DIR=<dir> also writes screenshots.
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = __dirname;

const item = (over) => ({ section: 'work', owner: over.section === 'you' ? 'you' : 'agent', done: false, createdBy: 'agent', createdByLabel: 'Agent', createdAt: 1, updatedAt: 1, changedAt: 1, ...over });
const DAY = 24 * 3600 * 1000;
const LONG = 'Postgres, because the hosted install already runs it and every query we need is a join. SQLite stays for self-hosting, where one file is simpler to back up and nobody runs two hosts. The migration is one script.';

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const errors = [];
    const signals = [];
    const record = { id: 't1', projectId: 'p1', num: 1300, title: 'Reply on Status items', workflow: 'software-dev', attemptNumber: 1, tags: [],
      params: { prompt: 'x' }, lastView: { taskId: 't1', stage: 'do', status: 'waiting' } };
    const messages = [{ id: 'm0', role: 'user', text: 'Which database should we use?', ts: Date.now() - 3600000 },
      { id: 'm1', role: 'agent', text: 'Answered on the card.', ts: Date.now() - 1800000 }];
    const followUp = { name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true, args: [{ name: 'text' }] };
    let actions = [followUp, { name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true, danger: true }];
    const todos = { items: [
      item({ id: 'dns', title: 'Add the staging DNS record', section: 'you', body: 'At your registrar: `TXT _verify abc`.' }),
      item({ id: 'form:m1:0', kind: 'question', title: 'Which region?', section: 'you', owner: 'you', mayDecide: true }),
      item({ id: 'q-db', title: 'Which database should we use?', section: 'answers', body: `## Short answer\n\n**${LONG}**\n\n| a | b |\n|---|---|`, unseen: true, from: { messageId: 'm1', at: Date.now() - 1800000 } }),
      item({ id: 'design', title: 'Status card design', section: 'info', body: '```js\nconst x = 1;\n```\n- Now line, four sections.', seenAt: Date.now() - DAY }),
      item({ id: 'card', title: 'Reply on Status items', status: 'working' }),
    ], reviewsForYou: [], now: { text: 'Writing the reply', at: Date.now(), state: 'do/waiting/human' } };
    const view = () => ({ taskId: 't1', num: 1300, title: record.title, workflow: 'software-dev', state: {}, branch: 'tavya/t1', targetBranch: 'master',
      editableParams: [], agents: {}, worldAvailable: true, stage: 'do', status: 'waiting', waitingFor: { kind: 'human', summary: 'Needs input' },
      actions, messages, todos });
    const serve = async (target) => {
      target.on('pageerror', (e) => { errors.push(e.message); console.error('pageerror:', e.message); });
      await target.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        const p = url.pathname;
        if (p.startsWith('/api/')) {
          let data = [];
          if (p === '/api/tasks/t1') data = view();
          else if (p.endsWith('/signal')) {
            const body = JSON.parse(route.request().postData());
            signals.push(body);
            // As the gateway answers a follow-up: the message it recorded.
            const message = { id: `m${messages.length}`, role: 'user', text: body.text, ts: Date.now() };
            messages.push(message);
            data = { ok: true, message, role: 'do' };
          } else if (p.includes('/status')) data = {};
          else if (p.endsWith('/attempts')) data = { intentId: 'i1', principalAttemptId: 't1', attempts: [record] };
          else if (p.endsWith('/merge-eligibility')) data = { eligible: true };
          else if (p.endsWith('/sessions')) data = {};
          else if (p.endsWith('/widgets')) data = [];
          else if (p.includes('/defaults/')) data = { task: { inherited: {} } };
          else if (p.includes('explanation-settings')) data = { effective: { enabled: false } };
          else if (p.endsWith('/credentials')) data = { credentials: [], task: { own: {}, enabled: [] } };
          else if (p.endsWith('/accounts')) data = { logins: [] };
          return route.fulfill({ json: data });
        }
        const file = path.join(root, p === '/' ? 'index.html' : p);
        if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return route.abort();
        let body = fs.readFileSync(file, 'utf8');
        if (p === '/app.js') body = body.replace(/^boot\(\)\.catch\(.*$/m,
          'window.replyTest = { S, openTask, refreshTask, setTaskTab }; installLinkRouter(); bindKeys();');
        return route.fulfill({ body, contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
      });
      await target.goto('http://reply.test/');
      await target.waitForFunction(() => window.replyTest);
      await target.evaluate(async (record) => {
        const { S, openTask } = window.replyTest;
        document.querySelector('#app').innerHTML = '<main id="main" style="height:100vh;display:flex;flex-direction:column"></main>';
        S.user = { id: 'u1' };
        S.tasks = [record]; S.projects = [{ id: 'p1', slug: 'tavya', name: 'tavya', organizationId: 'o1', config: {} }];
        S.projectId = 'p1'; S.organizationId = 'o1'; S.organizations = [{ id: 'o1', slug: 'personal' }]; S.tags = [];
        S.meta = { workflows: [], hosted: true }; S.schema = [{ name: 'software-dev', params: [] }];
        await openTask('t1');
      }, record);
    };
    const shot = async (name, target) => {
      if (!process.env.SCREENSHOT_DIR) return;
      fs.mkdirSync(process.env.SCREENSHOT_DIR, { recursive: true });
      await target.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, name) });
    };

    const page = await browser.newPage({ viewport: { width: 1400, height: 860 } });
    await serve(page);
    const refresh = () => page.evaluate(() => window.replyTest.refreshTask());
    const card = page.locator('#task-status');
    await card.waitFor();
    const activeIs = (selector) => page.evaluate((selector) => !!document.activeElement?.matches(selector), selector);

    // Every item on the card has one, faint until its row is pointed at.
    assert.deepEqual(await card.locator('.status-reply').evaluateAll((els) => els.map((el) => el.dataset.statusReply)), ['form:m1:0', 'dns', 'q-db', 'card']);
    const reply = card.locator('[data-status-reply="q-db"]');
    assert.equal(await reply.getAttribute('title'), 'Reply (r)');
    assert.equal(await reply.getAttribute('aria-label'), 'Reply: Which database should we use?');
    assert.equal(await reply.evaluate((el) => getComputedStyle(el).opacity), '0', 'not cluttering the card');
    await card.locator('[data-todo-id="q-db"]').hover();
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#task-status [data-status-reply="q-db"]')).opacity === '0.8');

    // Reply: a one-line box right under the item, in the card, focused; nothing else moves.
    const railTop = await page.locator('#tp-rail').evaluate((el) => el.scrollTop);
    await reply.click();
    const box = card.locator('[data-todo-id="q-db"] .status-reply-box');
    await box.waitFor();
    const field = box.locator('textarea');
    assert.ok(await activeIs('#task-status .status-reply-input'), 'the box has the keyboard');
    assert.equal(await field.getAttribute('placeholder'), 'Reply');
    assert.equal(await box.locator('button').count(), 2, 'a send icon and ✕, nothing else');
    assert.equal(await box.locator('.status-quote').count(), 0, 'the quote is not repeated: the box sits under its item');
    const empty = await field.evaluate((el) => el.offsetHeight);
    assert.ok(empty <= 26, `about one line tall (${empty}px)`);
    const width = async (selector) => page.locator(selector).evaluate((el) => el.getBoundingClientRect());
    const [boxRect, itemRect] = [await width('#task-status .status-reply-box'), await width('#task-status [data-todo-id="q-db"]')];
    assert.ok(boxRect.left >= itemRect.left && boxRect.right <= itemRect.right + 0.5, 'inside the item\'s width');
    assert.equal(await page.locator('#tp-rail').evaluate((el) => el.scrollTop), railTop, 'the card stays where it was');
    assert.equal(await reply.getAttribute('aria-expanded'), 'true');
    await shot('reply-1-desktop-box.png', card);
    // It grows as the person types.
    await field.fill('Go with Postgres.\nWrite the migration first.\nThen tell me.');
    assert.ok(await field.evaluate((el) => el.offsetHeight) > empty + 20, 'grows with its text');
    // Esc closes it; its draft stays and comes back.
    await field.press('Escape');
    await box.waitFor({ state: 'detached' });
    assert.ok(await activeIs('#task-status [data-status-reply="q-db"]'), 'the keyboard goes back to Reply');
    assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem('tavya.draft.u1:t1/status:q-db'))).text, 'Go with Postgres.\nWrite the migration first.\nThen tell me.');
    await reply.click();
    await box.waitFor();
    assert.equal(await field.inputValue(), 'Go with Postgres.\nWrite the migration first.\nThen tell me.');
    // One at a time: another item's Reply moves the box there.
    await card.locator('[data-todo-id="card"]').hover();
    await card.locator('[data-status-reply="card"]').click();
    await card.locator('[data-todo-id="card"] .status-reply-box').waitFor();
    assert.equal(await card.locator('.status-reply-box').count(), 1);
    await card.locator('[data-status-reply-close="card"]').click();
    await card.locator('.status-reply-box').waitFor({ state: 'detached' });

    // The card redrawn while the person types (the agent changed the item): the same box, text and caret.
    await reply.click();
    await field.fill('Go with Postgres, and write the migration first.');
    await field.evaluate((el) => el.setSelectionRange(3, 3));
    const before = await box.elementHandle();
    todos.items.find((entry) => entry.id === 'q-db').updated = true;
    await refresh();
    await page.waitForFunction(() => document.querySelector('#task-status [data-todo-id="q-db"] .status-tag.updated'));
    assert.ok(await before.evaluate((el) => el.isConnected), 'kept, not rebuilt');
    assert.ok(await activeIs('#task-status .status-reply-input'));
    assert.equal(await field.evaluate((el) => el.selectionStart), 3);

    // Send (⌘/Ctrl+Enter): an ordinary follow-up, headed by the quote naming the item.
    await field.press('Control+Enter');
    const sentLine = card.locator('[data-todo-id="q-db"] .status-reply-sent');
    await sentLine.waitFor();
    assert.equal(signals.length, 1);
    const sent = signals[0];
    assert.equal(sent.signal, 'followUp');
    assert.equal(sent.role, 'do');
    assert.match(sent.text, /^> Re: Status · answers · q-db — Which database should we use\?\n> Short answer Postgres, because[^\n]*…\n\nGo with Postgres, and write the migration first\.$/);
    assert.ok(sent.text.split('\n')[1].length <= 2 + 161, 'a line or two of the body, never all of it');
    assert.equal(await card.locator('.status-reply-box').count(), 0, 'the box closes');
    assert.match(await sentLine.innerText(), /Sent\s*Show/);
    // Replying follows the item, so the server now reads it as seen, which
    // folds an item under "1 seen": while Sent shows, it keeps its place,
    // crossed out as seen.
    const qdb = todos.items.find((entry) => entry.id === 'q-db');
    Object.assign(qdb, { unseen: false, updated: false, seenAt: Date.now() });
    await refresh();
    await page.waitForFunction(() => document.querySelector('#task-status [data-todo-id="q-db"]')?.classList.contains('done'));
    assert.equal(await card.locator('[data-status-fold="seen:answers"]').count(), 0, 'not folded while Sent shows');
    assert.ok(await sentLine.isVisible(), 'Sent stays in sight');
    await shot('reply-2b-desktop-sent-seen.png', card);
    // Once it ends, the item folds like any seen item.
    const sentState = await page.evaluate(() => window.replyTest.S.statusReplySent);
    await page.evaluate(() => { window.replyTest.S.statusReplySent = null; });
    await refresh();
    await card.locator('[data-status-fold="seen:answers"]').waitFor();
    assert.equal(await card.locator('.status-reply-sent').count(), 0);
    // Back as it was, for what follows.
    Object.assign(qdb, { unseen: true, seenAt: undefined });
    await page.evaluate((sent) => { window.replyTest.S.statusReplySent = sent; }, sentState);
    await refresh();
    await sentLine.waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('tavya.draft.u1:t1/status:q-db')), null, 'its draft is gone');
    assert.equal(await page.locator('.followup-input').inputValue(), '', 'the main box is untouched');
    await shot('reply-2-desktop-sent.png', card);

    // The conversation: the quote, a link to the item, then the words — and Show jumps to it.
    const said = page.locator('.msg.user', { hasText: 'Go with Postgres' });
    await said.waitFor();
    const link = said.locator('button.status-quote[data-status-item="q-db"]');
    await link.waitFor();
    assert.equal(await link.locator('.status-quote-ref').innerText(), 'Answers');
    assert.equal(await link.locator('.status-quote-title').innerText(), 'Which database should we use?');
    assert.doesNotMatch(await said.innerText(), /Re: Status|q-db/, 'the reference is for the agent; people see the item');
    await sentLine.locator('.status-reply-show').click();
    await page.locator('.msg.user.msg-target', { hasText: 'Go with Postgres' }).waitFor();
    await shot('reply-3-desktop-message.png', said);
    await link.click();
    const pane = page.locator('#status-tab');
    await pane.locator('.todo-ov-item.open[data-todo-id="q-db"]').waitFor();

    // In the Status tab: no icon on the rows; an open item's foot has a full Reply beside Mark as seen.
    assert.equal(await pane.locator('.todo-ov-row [data-status-reply]').count(), 0, 'one Reply per item, not two');
    const foot = pane.locator('[data-todo-id="q-db"] .todo-detail-foot');
    const big = foot.locator('[data-status-reply="q-db"]');
    assert.equal(await big.innerText(), 'Reply');
    assert.equal(await big.getAttribute('title'), 'Reply (r)');
    assert.equal(await big.getAttribute('aria-label'), 'Reply: Which database should we use?');
    const seenBtn = foot.locator('[data-status-seen="q-db"]');
    assert.equal(await seenBtn.innerText(), 'Mark as seen');
    const sideBySide = async (a, b) => {
      const [ra, rb] = [await a.boundingBox(), await b.boundingBox()];
      assert.equal(Math.round(ra.y), Math.round(rb.y), 'on one line');
      assert.equal(Math.round(ra.height), Math.round(rb.height), 'the same size');
      assert.ok(ra.x + ra.width <= rb.x, 'Reply first, then Mark as seen');
      assert.ok(rb.x - (ra.x + ra.width) <= 8, 'next to each other');
      assert.deepEqual(await a.evaluate((el) => [...el.classList].filter((c) => c === 'btn' || c === 'sm')), ['btn', 'sm']);
      assert.deepEqual(await b.evaluate((el) => [...el.classList].filter((c) => c === 'btn' || c === 'sm')), ['btn', 'sm']);
      assert.equal(await a.evaluate((el) => getComputedStyle(el).fontSize), await b.evaluate((el) => getComputedStyle(el).fontSize));
    };
    await sideBySide(big, seenBtn);
    if (process.env.SCREENSHOT_DIR) {
      // The screen without the earlier reply's "Sent" line.
      await page.evaluate(() => { window.replyTest.S.statusReplySent = null; });
      await refresh();
      await pane.locator('[data-todo-id="q-db"] .status-reply-sent').waitFor({ state: 'detached' });
    }
    await shot('reply-4-tab-buttons.png', pane);
    await big.click();
    const ovBox = pane.locator('[data-todo-id="q-db"] > .status-reply-box');
    await ovBox.waitFor();
    assert.ok(await activeIs('#status-tab .status-reply-input'));
    assert.equal(await big.getAttribute('aria-expanded'), 'true');
    await ovBox.locator('textarea').fill('Postgres it is.');
    await shot('reply-5-tab-box.png', pane);
    // Esc closes the box, and only it (the task stays open on its Status tab); the keyboard goes back to Reply; Reply again toggles it.
    await page.keyboard.press('Escape');
    await ovBox.waitFor({ state: 'detached' });
    assert.equal(await pane.count(), 1, 'the tab stays');
    assert.ok(await activeIs('#status-tab [data-status-reply="q-db"]'));
    await big.click();
    await ovBox.waitFor();
    await big.click();
    await ovBox.waitFor({ state: 'detached' });
    // An item already seen has it too, beside Mark as new.
    await pane.locator('[data-status-fold="seen:info"]').click();
    await pane.locator('[data-todo-toggle="design"]').click();
    const designFoot = pane.locator('[data-todo-id="design"] .todo-detail-foot');
    await sideBySide(designFoot.locator('[data-status-reply="design"]'), designFoot.locator('[data-status-unseen="design"]'));
    // R on a folded row opens its box; Esc gives the keyboard back to the row.
    await pane.locator('[data-todo-id="dns"] .todo-ov-title').focus();
    await page.keyboard.press('r');
    const dnsBox = pane.locator('[data-todo-id="dns"] > .status-reply-box');
    await dnsBox.waitFor();
    assert.ok(await activeIs('#status-tab .status-reply-input'));
    await page.keyboard.press('Escape');
    await dnsBox.waitFor({ state: 'detached' });
    assert.ok(await activeIs('#status-tab .todo-ov-item[data-todo-id="dns"] .todo-ov-title'));
    // A question the agent asked: its one Reply is the same box, naming the ask.
    await pane.locator('[data-todo-toggle="form:m1:0"]').click();
    assert.equal(await pane.locator('[data-todo-id="form:m1:0"] [data-status-reply]').count(), 1);
    await pane.locator('.todo-detail [data-status-reply="form:m1:0"]', { hasText: 'Reply' }).click();
    const askBox = pane.locator('[data-todo-id="form:m1:0"] > .status-reply-box');
    await askBox.locator('textarea').fill('eu-west');
    await askBox.locator('.status-reply-send').click();
    await pane.locator('[data-todo-id="form:m1:0"] .status-reply-sent').waitFor();
    assert.equal(signals.at(-1).text, '> Re: Status · you · form:m1:0 — Which region?\n\neu-west');
    assert.ok(await activeIs('#status-tab [data-status-reply="form:m1:0"]'), 'sent: the keyboard goes back to Reply');
    // The reply answered it: done, which folds a question under "1 done" — not while Sent shows.
    const region = todos.items.find((entry) => entry.id === 'form:m1:0');
    region.done = true;
    await refresh();
    await pane.locator('[data-todo-id="form:m1:0"] .todo-kind', { hasText: '✓' }).waitFor();
    assert.equal(await pane.locator('[data-status-fold="seen:you"]').count(), 0, 'not folded while Sent shows');
    assert.ok(await pane.locator('[data-todo-id="form:m1:0"] .status-reply-sent').isVisible());
    region.done = false;
    await refresh();
    await page.locator('[data-tasktab="checkin"]').click();
    await pane.waitFor({ state: 'detached' });

    // As the message box goes, so does Reply: disabled with it, none without it.
    actions = [{ ...followUp, enabled: false }];
    await refresh();
    await page.waitForFunction(() => document.querySelector('.followup-input')?.disabled);
    assert.equal(await card.locator('.status-reply:not([disabled])').count(), 0);
    assert.equal(await card.locator('.status-reply[disabled]').count(), 4);
    await card.locator('[data-status-reply="q-db"]').click({ force: true });
    assert.equal(await card.locator('.status-reply-box').count(), 0, 'a disabled Reply does nothing');
    await card.locator('[data-todo-open="q-db"]').click();
    await page.locator('#status-tab [data-todo-id="q-db"] .todo-detail-foot [data-status-reply="q-db"][disabled]').waitFor();
    await page.locator('[data-tasktab="checkin"]').click();
    await page.locator('#status-tab').waitFor({ state: 'detached' });
    actions = [{ ...followUp, roles: ['merge'] }];
    await refresh();
    await page.waitForFunction(() => !document.querySelector('#task-status .status-reply'));
    actions = [];
    await refresh();
    await page.waitForFunction(() => !document.querySelector('.followup-box') && !document.querySelector('#task-status .status-reply'));
    actions = [followUp];
    await refresh();
    await card.locator('.status-reply').first().waitFor({ state: 'attached' });
    await page.close();

    // On a phone: the bar opens the Status tab; a tap opens an item, whose Reply sits beside Mark as seen.
    // Finished work, new to the reader: the fullest foot — its status, Reply and Mark as seen.
    todos.items.push(item({ id: 'shipped', title: 'Big Reply beside Mark as seen', status: 'done', unseen: true, body: 'Both buttons, one line.' }));
    const phone = await browser.newContext({ viewport: { width: 360, height: 760 }, hasTouch: true, isMobile: true });
    const mobile = await phone.newPage();
    await serve(mobile);
    await mobile.locator('#status-peek').tap();
    const sheet = mobile.locator('#status-tab');
    await sheet.waitFor();
    const row = sheet.locator('[data-todo-id="shipped"]');
    assert.equal(await sheet.locator('.todo-ov-row [data-status-reply]').count(), 0, 'folded rows stay clean');
    await row.locator('.todo-ov-title').tap();
    await sheet.locator('.todo-ov-item.open[data-todo-id="shipped"]').waitFor();
    const phoneFoot = row.locator('.todo-detail-foot');
    const phoneReply = phoneFoot.locator('[data-status-reply="shipped"]');
    await shot('reply-6-phone-buttons.png', mobile);
    await sideBySide(phoneReply, phoneFoot.locator('[data-status-seen="shipped"]'));
    const selectBox = await phoneFoot.locator('.status-select').boundingBox();
    assert.ok(selectBox.y + selectBox.height <= (await phoneReply.boundingBox()).y, 'too narrow for all three: the status above, the pair kept together');
    const oneLine = (el) => { const range = document.createRange(); range.selectNodeContents(el); return range.getClientRects().length === 1; };
    assert.ok(await phoneReply.evaluate(oneLine), 'Reply on one line');
    assert.ok(await phoneFoot.locator('[data-status-seen="shipped"]').evaluate(oneLine), 'Mark as seen on one line');
    const seenRect = await phoneFoot.locator('[data-status-seen="shipped"]').boundingBox();
    assert.ok(seenRect.x + seenRect.width <= 360, 'inside the screen');
    await phoneReply.tap();
    const phoneBox = row.locator('> .status-reply-box');
    await phoneBox.waitFor();
    assert.ok(await mobile.evaluate(() => document.activeElement?.classList.contains('status-reply-input')));
    await phoneBox.locator('textarea').fill('Looks good — ship it.');
    await shot('reply-7-phone-box.png', mobile);
    await phoneBox.locator('.status-reply-send').tap();
    await row.locator('.status-reply-sent').waitFor();
    assert.equal(await sheet.count(), 1, 'still on the Status tab');
    assert.equal(signals.at(-1).text, "> Re: Status · work · shipped — Big Reply beside Mark as seen\n> Both buttons, one line.\n\nLooks good — ship it.");
    await shot('reply-8-phone-sent.png', mobile);
    await phone.close();

    // The desktop app at its narrowest window (380 px, a mouse): the same tab, the pair side by side.
    const narrow = await browser.newPage({ viewport: { width: 380, height: 760 } });
    await serve(narrow);
    await narrow.locator('#status-peek').click();
    const narrowSheet = narrow.locator('#status-tab');
    await narrowSheet.locator('[data-todo-toggle="shipped"]').click();
    const narrowFoot = narrowSheet.locator('[data-todo-id="shipped"] .todo-detail-foot');
    await sideBySide(narrowFoot.locator('[data-status-reply="shipped"]'), narrowFoot.locator('[data-status-seen="shipped"]'));
    await shot('reply-9-desktop-app-narrow.png', narrow);
    await narrow.close();

    assert.deepEqual(errors, []);
    console.log('task Status reply browser test: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
