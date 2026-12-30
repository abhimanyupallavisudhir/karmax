// Copy across and between messages (web/selection-share.js): a selection in a
// task's conversation may hold anything there, not only messages. Each kind of
// item that sits between messages copies as the text a reader sees of it:
// a tool group as its line (and its steps' lines once opened), a card as its
// title and text, a note as itself; never a button, an icon, a "Details"
// toggle, hidden text, or what a closed or unloaded group holds. Messages keep
// their Markdown, cut to what is selected. Nothing is opened or loaded to copy.
// Run: node web/selection-items.browser.test.cjs
const assert = require('node:assert/strict');
const { fakeConsole, launch, taskView } = require('../tests/helpers/fake-console.cjs');

const T0 = Date.parse('2026-12-21T10:00:00Z');
const at = (minutes) => T0 + minutes * 60_000;
let seq = 0;
const step = (minutes, payload) => ({ seq: ++seq, type: 'agent.activity', taskId: 't', projectId: 'p', ts: at(minutes), payload: { role: 'do', attempt: 1, ...payload } });

const messages = [
  { id: 'm0', role: 'user', author: 'user:u', text: 'Please fix the **login** bug.', ts: at(0) },
  { id: 'a1', role: 'agent', text: 'Looking into it.', ts: at(1) },
  { id: 'a2', role: 'agent', text: 'Fixed: the `session` cookie was *missing*.', ts: at(9) },
  { id: 'wait-3', role: 'user', text: '(Resumed: your 3-minute pause is over.)', ts: at(12) },
  { id: 'a4', role: 'agent', text: 'Waiting for CI.', ts: at(13) },
  { id: 'merge-revise-5', role: 'user', text: 'Pull request #12 conflicts with the latest target.', ts: at(20) },
  { id: 'a6', role: 'agent', text: 'Merged master; tests still running.', ts: at(21) },
  { id: 'a7', role: 'agent', text: '**All green** now.', ts: at(23) },
  { id: 's8', role: 'system', text: 'Tester stopped the agent.', ts: at(24) },
];
const events = [
  // Its computer, set up before anything else (a group of its own).
  step(0.1, { role: 'setup', turnId: 'setup-1', id: 'setup', kind: 'setup', phase: 'started', title: 'Setting up computer' }),
  step(0.2, { role: 'setup', turnId: 'setup-1', id: '1-p', kind: 'status', phase: 'started', title: 'Installing dependencies' }),
  step(0.4, { role: 'setup', turnId: 'setup-1', id: '1-p', kind: 'status', phase: 'completed', title: 'Installing dependencies' }),
  step(0.5, { role: 'setup', turnId: 'setup-1', id: 'setup', kind: 'setup', phase: 'completed', title: 'Setting up computer' }),
  // The work between a1 and a2: a command with output, an edit, a thought, a one-line notice.
  step(2, { turnId: 'turn-1', id: 'c1', kind: 'command', phase: 'completed', title: 'npm test -- login', detail: 'ok 12 tests' }),
  step(3, { turnId: 'turn-1', id: 'f1', kind: 'file', phase: 'completed', title: 'Edited src/login_page.ts' }),
  step(4, { turnId: 'turn-1', id: 'r1', kind: 'reasoning', phase: 'completed', title: 'Thinking about *cookies*' }),
  step(5, { turnId: 'turn-1', id: 'n1', kind: 'status', phase: 'completed', title: 'Session not backed up', compact: true, detail: 'Its session is kept only on its computer.' }),
];
// A turn whose 40 steps this page has not read: its group says so and nothing loads them.
const unread = { turn: 'turn-0', role: 'do', steps: 40, last: 999, startedAt: at(0.6), endedAt: at(0.9) };
// What a forked task's agent remembers from before the fork, closed by a line naming that task.
const inherited = [{ taskId: 's', num: 7, title: 'Pick a codeword', role: 'do', until: at(-5),
  messages: [{ id: 'f0', role: 'user', text: 'Pick a codeword.', ts: at(-10) }, { id: 'f1', role: 'agent', text: 'The codeword is **heron**.', ts: at(-9) }],
  // What it did after saying so: a tool group between that message and the line where the fork began.
  events: [{ seq: 901, type: 'agent.activity', taskId: 's', ts: at(-8), payload: { role: 'do', turnId: 'turn-s', attempt: 1, id: 'w1', kind: 'command', phase: 'completed', title: 'echo heron >> notes.md' } },
    { seq: 902, type: 'agent.activity', taskId: 's', ts: at(-7), payload: { role: 'do', turnId: 'turn-s', attempt: 1, id: 'w2', kind: 'command', phase: 'completed', title: 'git commit -am codeword' } }] }];
// An ask from the agent's browser, still open: the card stands at the end of the conversation.
const ask = { id: 'el_1', taskId: 't', organizationId: 'o', status: 'open', mayDecide: true, policy: 'ask', createdAt: at(25),
  source: { kind: 'browser', connectionId: 'browser-action:u', label: 'Your browser', server: 'mail.example' }, args: { kind: 'action' },
  message: 'Click **“Send”** on **mail.example** in your browser?', request: { mode: 'form' } };

(async () => {
  const browser = await launch();
  try {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 }, locale: 'en-US', timezoneId: 'UTC' });
    // The page's day is the conversation's (times today show without a date), whatever day the test runs.
    await context.clock.setSystemTime(at(30));
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'https://tavya.io' });
    const project = { id: 'p', organizationId: 'o', name: 'Research', config: {} };
    const task = { id: 't', projectId: 'p', num: 1682, title: 'Login bug', workflow: 'software-dev', tags: [], lastView: { stage: 'review', status: 'waiting' },
      params: { 'agent:do': { resumeFrom: { taskId: 's', role: 'do' } } } };
    const view = taskView(task, { num: 1682, messages, stage: 'review', status: 'waiting', pendingDecisions: 1, approvalRequests: 1,
      waitingFor: { kind: 'github', summary: 'Waiting for CI checks on PR #12' }, error: 'npm ERR! code ELIFECYCLE',
      reviewInfo: { caption: 'Check the login page' }, forkSourceSummaries: [{ id: 's', num: 7, title: 'Pick a codeword', workflow: 'software-dev', forkOf: [] }],
      pendingMessages: [{ role: 'do', mine: true, message: { id: 'q1', role: 'user', author: 'user:u', text: 'Also check _logout_.', ts: at(26) } }],
      actions: [{ name: 'followUp', label: 'Send', enabled: true }, { name: 'confirm', label: 'Confirm', enabled: true }] });
    const requests = [];
    await fakeConsole(context, { origin: 'https://tavya.io', project, tasks: [task], api(p, request, url) {
      requests.push(`${request.method()} ${p}${url.search}`);
      if (p === '/api/meta') return { siteName: 'tavya', hosted: true, consoleRevision: 'one', agent: { provider: 'mock' }, worldProviders: [] };
      if (p === '/api/tasks/t') return view;
      if (p === '/api/tasks/t/events') return { events, turns: [unread], from: 0, seq };
      if (p === '/api/tasks/t/fork-history') return inherited;
      if (p === '/api/tasks/t/elicitations') return [ask];
      return undefined;
    } });
    context.setDefaultTimeout(8000);
    const page = await context.newPage();
    // The day the conversation happened: a step of today shows its time only, whatever day this runs.
    await page.clock.setFixedTime(new Date(at(30)));
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto('https://tavya.io/org/research');
    await page.locator('[data-id="t"] .row-link').click();
    const thread = page.locator('#ck-thread');
    await thread.locator('.fork-point').waitFor();
    await thread.locator('.msg.agent', { hasText: 'Click' }).waitFor();
    await thread.locator('.wait-notice').waitFor();

    // Select from `from` (text, or [selector] for the start of an element) to `to` (text, its end; or [selector] for its end).
    const select = (from, to) => page.evaluate(([from, to]) => {
      const area = document.getElementById('ck-thread');
      const text = (needle, end) => {
        const walker = document.createTreeWalker(area, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const i = node.data.indexOf(needle);
          if (i >= 0) return [node, end ? i + needle.length : i];
        }
        throw new Error(`no text ${needle}`);
      };
      const point = (where, end) => {
        if (typeof where === 'string') return text(where, end);
        const el = area.querySelector(where[0]);
        if (!el) throw new Error(`no ${where[0]}`);
        return [el, end ? el.childNodes.length : 0];
      };
      const range = document.createRange();
      range.setStart(...point(from, false));
      range.setEnd(...point(to, true));
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    }, [from, to]);
    const markdown = () => page.evaluate(() => globalThis.TavyaSelection.markdown());
    const copied = async (label) => {
      // The menu sits beside where the selection ends: bring that into view, as a reader would see it.
      await page.evaluate(() => { const sel = getSelection(); (sel.focusNode.nodeType === 1 ? sel.focusNode : sel.focusNode.parentElement).scrollIntoView({ block: 'center' }); });
      await page.waitForTimeout(100);
      await page.locator('.sel-menu:not([hidden]) [data-sel="copy"]').waitFor({ state: 'visible' });
      await page.locator('.sel-menu [data-sel="copy"]').click();
      await page.locator('.sel-menu [data-sel="copy"].done').waitFor();
      const text = await page.evaluate(() => navigator.clipboard.readText());
      assert.equal(text, await markdown(), `${label}: Copy puts exactly the selection's Markdown on the clipboard`);
      return text;
    };
    const item = async (selector, expected, label) => {
      await select([selector], [selector]);
      assert.equal(await markdown(), expected, label);
    };
    const groupLine = (label) => page.locator('#ck-thread details.conv-fold > summary', { hasText: label });
    const foldOpen = (label) => groupLine(label).evaluate((summary) => summary.parentElement.open);

    // ── 1. Message → tool group → card → message, in order, without chrome: the remembered answer, the work after it
    // (closed), the card where the fork began, this task's first message (cut).
    await select('codeword is', 'fix the');
    const across = await copied('message → tool group → card → message');
    assert.equal(across, [
      '**Agent** · Dec 21, 2026, 09:51 AM', '', 'codeword is **heron**.', '',
      'Worked 1 min · 2 steps', '',
      'Forked from #7 Pick a codeword', '',
      '**Tester** · Dec 21, 2026, 10:00 AM', '', 'Please fix the',
    ].join('\n'), 'message → tool group → card → message: each in page order, the group as its line, the card as its text');
    const acrossFields = across.split('\n').flatMap((line) => line.split(' · ')).map((field) => field.trim());
    for (const chrome of ['Copy message', 'Fork from here', 'Details', 'echo heron >> notes.md', '⋯', '›_']) assert.ok(!acrossFields.includes(chrome) && !across.includes(chrome), `no chrome or folded step (${chrome})`);

    // The step group is closed: its line, not its steps.
    await select('into it', 'cookie was');
    assert.equal(await copied('message → closed group → message'), [
      '**Agent** · Dec 21, 2026, 10:01 AM', '', 'into it.', '',
      'Worked 3 min · 4 steps', '',
      '**Agent** · Dec 21, 2026, 10:09 AM', '', 'Fixed: the `session` cookie was',
    ].join('\n'), 'message → closed group → message: each in page order; the group is its line');
    assert.equal(await foldOpen('Worked 3 min'), false, 'copying it did not open the group');

    // From the last message to the end: the note, the wait, the error card, the review card, the ask card, the queued message.
    await select('Tester stopped', ['.review-info']);
    const tail = await copied('message → cards → queued message');
    assert.equal(tail, [
      'Tester stopped the agent.', '',
      '**Tester** · Dec 21, 2026, 10:26 AM', '', 'Also check _logout_.', '',
      'Waiting for CI checks on PR #12', '',
      'Something went wrong', '', 'npm ERR! code ELIFECYCLE. Press Retry to try again.', '',
      'Requests\nYour browser\nClick “Send” on mail.example in your browser?', '',
      'Review · Check the login page',
    ].join('\n'), 'message → note → queued message → wait → error → requests → review: everything as it reads, no buttons');
    // No control's label (every button and button-like link in the thread) is a line or a field of it.
    const fields = tail.split('\n').flatMap((line) => line.split(' · ')).map((field) => field.trim());
    const labels = await page.evaluate(() => [...document.querySelectorAll('#ck-thread .thread :is(button, .btn, summary:not(.fold-head))')].map((el) => el.textContent.trim()).filter(Boolean));
    for (const label of new Set([...labels, 'Allow once', 'Deny', 'Unsend', 'Retry', 'Details', 'ⓘ'])) assert.ok(!fields.includes(label), `no control in the copy (${label})`);
    // Its Screenshot: the card holds every item whole (web/selection-card-width.browser.test.cjs: blocks of Markdown).
    const card = await page.evaluate(async () => {
      const lib = await globalThis.TavyaSelection.loadScreenshot();
      const draw = lib.domToBlob;
      return new Promise((resolve) => {
        lib.domToBlob = (frame, options) => {
          lib.domToBlob = draw;
          const content = frame.querySelector('.shot-content').getBoundingClientRect();
          const outside = [...frame.querySelectorAll('.shot-content *')].filter((el) => {
            const r = el.getBoundingClientRect();
            return (r.width || r.height) && (r.left < content.left - 0.5 || r.right > content.right + 0.5);
          }).map((el) => el.className || el.tagName);
          const clipped = [...frame.querySelectorAll('.shot-content *')].filter((el) => getComputedStyle(el).overflowX !== 'visible' && el.scrollWidth > el.clientWidth + 1).map((el) => el.className || el.tagName);
          resolve({ width: frame.querySelector('.shot-card').offsetWidth, outside, clipped });
          return draw(frame, options);
        };
        document.querySelector('.sel-menu [data-sel="shot"]').click();
      });
    });
    await page.locator('.shot-overlay').waitFor();
    await page.keyboard.press('Escape');
    assert.deepEqual([card.outside, card.clipped], [[], []], `a card of items holds them all (${JSON.stringify(card)})`);
    assert.ok(card.width >= 380 && card.width <= 640, `a card of items is as wide as prose (${card.width})`);

    // ── 2. Only a tool group: its line.
    await select(['details[data-conversation-key="fold:message:a1"] > summary'], ['details[data-conversation-key="fold:message:a1"] > summary']);
    assert.equal(await copied('only a group'), 'Worked 3 min · 4 steps', 'a closed group alone copies as its line');

    // Opened (by the reader), its steps come along, each as its line; a step's output stays folded, its toggle is not text.
    await groupLine('Worked 3 min').click();
    await page.locator('#ck-thread .agent-activity', { hasText: 'npm test' }).waitFor({ state: 'visible' });
    await item('details[data-conversation-key="fold:message:a1"]', [
      'Worked 3 min · 4 steps',
      'npm test -- login · completed · 10:02:00 AM',
      'Edited src/login_page.ts · completed · 10:03:00 AM',
      'Thinking about \\*cookies\\* · completed · 10:04:00 AM',
      'Session not backed up · 10:05:00 AM',
    ].join('\n'), 'an open group: its line, then each step as its fields (escaped only where Markdown would change them)');
    // Pasted into a rich editor, its lines stay lines.
    await copied('an open group');
    const html = await page.evaluate(async () => (await (await navigator.clipboard.read())[0].getType('text/html')).text());
    assert.match(html, /<p>Worked 3 min · 4 steps<br>npm test -- login · completed · 10:02:00 AM<br>Edited src\/login_page\.ts/, `the HTML copy keeps each line (${html})`);
    // A step's output opened too: fenced.
    await page.locator('#ck-thread .agent-activity', { hasText: 'npm test' }).locator('summary').click();
    await item('[data-conversation-key^="activity:turn-1/c1/"]', 'npm test -- login · completed · 10:02:00 AM\n```\nok 12 tests\n```', "a step with its output open: the output, fenced");
    // Partly selected: only what is selected.
    await select('test -- login', 'Edited src');
    assert.equal(await markdown(), 'test -- login · completed · 10:02:00 AM\n```\nok 12 tests\n```\nEdited src', 'part of a group: only the selected part');
    await groupLine('Worked 3 min').click();

    // ── 3. Every other kind of item, alone.
    await item('details.setup-fold', 'Computer set up · 24 s', 'the computer setup group: its line');
    await item('details.conv-fold:has(.fold-earlier)', 'Worked 18 s · 40 steps', 'an unread group: its line; the steps it does not have are not loaded');
    assert.equal(await page.locator('#ck-thread .fold-earlier').evaluate((el) => el.checkVisibility()), false, 'the unread group stayed closed');
    await item('details.conv-fold.automatic', '1 automatic follow-up · All green now. · 3 steps · 3 min', 'automatic follow-ups: the line saying how many and where things stand');
    await item('details.conv-fold:not(.automatic):not(.setup-fold):has(.msg.user)', 'Resumed: your 3-minute pause is over.', "tavya's note to the agent: the note");
    await item('.fork-point', 'Forked from #7 Pick a codeword', 'where a fork began: the line naming the task');
    await item('.msg.system.note-line', 'Tester stopped the agent.', 'a system note');
    await item('.wait-notice', 'Waiting for CI checks on PR #12', 'what the task waits on');
    await item('.msg.system.error', 'Something went wrong\n\nnpm ERR! code ELIFECYCLE. Press Retry to try again.', 'the error card: its title and what it says, not its buttons');
    await item('#task-approval-requests', 'Requests\nYour browser\nClick “Send” on mail.example in your browser?', 'an ask card: its title and question, not its buttons');
    await item('.review-info', 'Review · Check the login page', 'the review card: its title and caption');
    await item('.msg.pending', 'Also check _logout_.', 'a queued message: its Markdown, not its clock or Unsend');
    await item('[data-conversation-key="fork:s:message:f1"]', 'The codeword is **heron**.', 'a message remembered from before the fork');

    // Messages cut to the selection either side of a closed setup group and an unread one: their lines, nothing loaded.
    await select('fix the', 'Looking');
    assert.equal(await copied('message → setup → unread group → message'), [
      '**Tester** · Dec 21, 2026, 10:00 AM', '', 'fix the **login** bug.', '',
      'Computer set up · 24 s', '', 'Worked 18 s · 40 steps', '',
      '**Agent** · Dec 21, 2026, 10:01 AM', '', 'Looking',
    ].join('\n'), 'messages around closed and unread groups: each cut message and each group line, in order');

    // Nothing above was opened or loaded by copying, and no step page was read for it.
    assert.equal(await foldOpen('Worked 18 s'), false, 'the unread group is still closed');
    assert.ok(requests.some((r) => r.startsWith('GET /api/tasks/t/events')), 'the page read its steps (sanity)');
    assert.ok(!requests.some((r) => /\/events\?.*\bturn=/.test(r)), `no earlier steps were loaded (${requests.filter((r) => r.includes('/events')).join(', ')})`);
    // A selection taller than a card holds (4 000 CSS px of content) is cut with a fade; the footer stays.
    // On a 3× screen it is drawn less densely, so its canvas stays under Safari's 16 777 216 pixels (a blank image past it).
    assert.equal(await page.evaluate(() => globalThis.TavyaSelection.cardScale(600, 400, 1)), 2, 'a short card: 2×');
    assert.equal(await page.evaluate(() => globalThis.TavyaSelection.cardScale(600, 400, 3)), 3, 'on a 3× screen: 3×');
    const clamped = await page.evaluate(() => globalThis.TavyaSelection.cardScale(696, 4200, 3));
    assert.ok(clamped < 3 && 696 * 4200 * clamped ** 2 <= 16_000_000, `a cut card on a 3× screen is clamped (${clamped})`);
    const long = await page.evaluate(async () => {
      Object.defineProperty(window, 'devicePixelRatio', { configurable: true, get: () => 3 });
      const S = globalThis.TavyaSelection;
      const md = Array.from({ length: 400 }, (_, i) => `Line ${i + 1} of a long answer.`).join('\n\n');
      const frame = await S.buildCard([{ md, kind: 'markdown', who: 'Agent' }], { foot: { who: 'Agent', where: 'Research' }, brand: { name: 'tavya.io' }, math: false });
      try {
        const blob = await S.drawCard(frame);
        const bitmap = await createImageBitmap(blob);
        return { cut: frame.classList.contains('shot-cut'), scale: blob.scale, css: [frame.offsetWidth, frame.offsetHeight], px: [bitmap.width, bitmap.height], foot: !!frame.querySelector('.shot-foot') };
      } finally { frame.remove(); delete window.devicePixelRatio; }
    });
    const pixels = long.px[0] * long.px[1];
    assert.ok(long.cut && long.foot && long.css[1] > 4000 && long.css[1] < 4300, `a long card is cut at 4 000 px with its footer (${JSON.stringify(long)})`);
    assert.ok(long.scale < 3 && pixels <= 16_777_216 && pixels > 12_000_000, `drawn at ${long.scale.toFixed(2)}×: ${pixels} pixels, under Safari's canvas limit`);
    assert.ok(Math.abs(long.px[1] / long.px[0] - long.css[1] / long.css[0]) < 0.01, 'and not distorted');

    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
  console.log('selection items: ok');
})().catch((error) => { console.error(error); process.exit(1); });
