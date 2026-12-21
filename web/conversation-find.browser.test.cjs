// Find in a long conversation (wiki features/conversation-find): ⌘F finds in
// what was said, as data: opening it reads the messages the page lacks and
// draws none of them, a messages-only search and Enter read no agent's steps,
// and a hit far back is drawn with the messages around it. Tool calls and
// Reasoning (off by default, remembered per person) widen it to the steps,
// found on the server, one request for the typing; going to a step hit reads
// its own turn's steps and opens its group only. New messages are found as
// they come. On a phone the bar keeps every control on screen.
// Full console shell, Chromium, deterministic local API fakes.
// Run: node web/conversation-find.browser.test.cjs   (FIND_SHOTS=<dir> keeps its screenshots)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { conversationWindowApi, fakeConsole, launch, taskView } = require('../tests/helpers/fake-console.cjs');

const MESSAGES = 1200;
const T0 = Date.now() - 40 * 86400_000;
const at = (i) => T0 + i * 60_000;
// Said: the walrus is mentioned early (4, 5) and near the end (1101).
const text = (i) => ({ 4: 'Where did the walrus go?', 5: 'The **walrus** is in the pool, and the WALRUS is happy.', 1101: 'No walrus in the logs.' })[i]
  ?? (i % 2 ? `Answer ${i}: done with step ${i}.` : `Question ${i}: please do step ${i + 1}.`);
const messages = Array.from({ length: MESSAGES }, (_, i) => i % 2
  ? { id: `a${i}`, role: 'agent', text: text(i), ts: at(i) }
  : { id: `m${i}`, role: 'user', text: text(i), author: 'u', ts: at(i) });
// Each answer ends a turn of three steps, between the question and it; turn 5's command and reasoning name the walrus.
let seq = 0;
const events = [];
const turns = [];
for (let i = 1; i < MESSAGES; i += 2) {
  const turnId = `turn-${i}`, first = seq + 1;
  const step = (k, id, kind, title, detail) => events.push({ seq: ++seq, type: 'agent.activity', taskId: 't', ts: at(i - 1) + 10_000 + k * 1_000,
    payload: { role: 'do', turnId, attempt: 1, id, kind, phase: 'completed', title, ...(detail ? { detail } : {}) } });
  step(0, 'cmd', 'command', `ls step-${i}`, i === 5 ? 'walrus.txt\nnotes.md' : `step-${i}.txt`);
  step(1, 'think', 'reasoning', i === 5 ? 'The walrus file is the one to read.' : `Step ${i} is next.`);
  step(2, 'tool', 'tool', `Read step-${i}.txt`);
  turns.push({ turn: `${turnId}/1`, role: 'do', participant: 'do', first, last: seq, startedAt: at(i - 1) + 10_000, endedAt: at(i - 1) + 12_000, steps: 3 });
}
const WINDOW = 300;
const windowEvents = events.slice(-WINDOW);
const windowFrom = windowEvents[0].seq;
const turnsFrom = turns.find((turn) => turn.first >= windowFrom).startedAt;
const STEP_WORDS = ['reasoning', 'message', 'interrupted'];

function eventsApi(url) {
  const q = url.searchParams;
  if (q.has('turn')) {
    const before = Number(q.get('before'));
    const own = events.filter((event) => `${event.payload.turnId}/1` === q.get('turn') && event.seq < before);
    return { events: own, from: 0, seq: own.at(-1)?.seq ?? 0, turns: [] };
  }
  if (q.has('turns')) {
    const after = Number(q.get('after') || 0), before = Number(q.get('before') || Infinity);
    return { turns: turns.filter((turn) => turn.startedAt >= after && turn.startedAt < before && turn.first < windowFrom), turnsFrom: 0 };
  }
  return { events: windowEvents, from: windowFrom, seq, turns: [], turnsFrom };
}
// The server's step find (src/store/task-history.ts findTaskSteps), over the fixture's steps.
function findApi(url) {
  const needle = url.searchParams.get('q').toLowerCase();
  const scopes = url.searchParams.get('in').split(',');
  const hits = events.filter((event) => {
    const words = STEP_WORDS.includes(event.payload.kind);
    return (words ? scopes.includes('reasoning') : scopes.includes('tools'))
      && `${event.payload.title}\n${event.payload.detail ?? ''}`.toLowerCase().includes(needle);
  }).map((event) => ({ seq: event.seq, ts: event.ts, kind: event.payload.kind,
    count: `${event.payload.title}\n${event.payload.detail ?? ''}`.toLowerCase().split(needle).length - 1,
    turn: `${event.payload.turnId}/1`, step: event.payload.id, role: 'do', participant: 'do' }));
  return { hits, more: false };
}

async function consoleFor(browser, { viewport, phone = false, preferences = { dismissed: [] } }) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport, ...(phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) });
  const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
  const task = { id: 't', projectId: 'p', num: 1, title: 'A long conversation', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'waiting' } };
  const view = () => taskView(task, { status: 'waiting', messages, transcripts: [{ role: 'do', label: 'Do agent', messages }],
    waitingFor: { kind: 'human' }, actions: [{ name: 'followUp', enabled: true }], updatedAt: messages.length });
  const windowed = conversationWindowApi('t', view);
  const reads = [], saved = [];
  const { sockets } = await fakeConsole(context, { project, tasks: [task], async api(p, request, url) {
    if (p.startsWith('/api/tasks/t') || p === '/api/user/preferences') reads.push(`${request.method()} ${p}${url.search}`);
    if (p === '/api/session') return { authenticated: true, user: { id: 'u', name: 'Tester' }, preferences };
    if (p === '/api/user/preferences') {
      if (request.method() === 'PATCH') {
        const body = request.postDataJSON();
        saved.push(body);
        preferences = { dismissed: [...new Set([...preferences.dismissed, ...(body.dismiss || [])])].filter((key) => !(body.undismiss || []).includes(key)) };
      }
      return preferences;
    }
    if (p === '/api/tasks/t/events') return eventsApi(url);
    if (p === '/api/tasks/t/history/find') return findApi(url);
    return windowed(p, url);
  } });
  context.setDefaultTimeout(10000);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => { errors.push(error.message); console.error('page:', error.message); });
  await page.goto('http://console.test/org/workspace/tasks/1/checkin');
  await page.locator('#ck-thread [data-conversation-key="message:a1199"]').waitFor();
  return { context, page, reads, saved, sockets, errors };
}

const stepReads = (reads) => reads.filter((read) => /\/events\?.*\bsteps=/.test(read) && /[?&]turn=/.test(read));
const stepFinds = (reads) => reads.filter((read) => read.includes('/history/find'));
// Until the console has asked `want` (a request it makes once the typing pauses).
const askedFor = async (reads, want) => {
  for (let i = 0; i < 400 && !reads.includes(want); i++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(reads.includes(want), `asked ${want}`);
};

(async () => {
  const browser = await launch();
  const shots = process.env.FIND_SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  try {
    const { page, reads, saved, sockets, errors } = await consoleFor(browser, { viewport: { width: 1280, height: 800 } });
    const rows = () => page.locator('#ck-thread [data-conversation-key^="message:"]').count();
    const elements = () => page.evaluate(() => document.getElementsByTagName('*').length);
    const count = page.locator('.ck-find-count');
    const counted = (want) => page.waitForFunction((w) => document.querySelector('.ck-find-count')?.textContent === w, want)
      .catch(async (error) => { throw new Error(`count reads ${JSON.stringify(await count.innerText())}, not ${JSON.stringify(want)}: ${error.message}`); });
    const openFolds = () => page.locator('#ck-thread details.conv-fold[open]').count();
    const current = () => page.evaluate(() => {
      const range = [...(CSS.highlights.get('conversation-search-current') || [])][0];
      const el = range?.startContainer.parentElement;
      return range ? { text: range.toString(), row: el.closest('[data-conversation-key]')?.dataset.conversationKey, step: !!el.closest('.agent-activity'),
        fold: el.closest('details.conv-fold')?.dataset.fold ?? null } : null;
    });
    await page.waitForLoadState('networkidle');
    assert.equal(await rows(), 100, 'the page reads the newest 100 messages');
    const drawn = await elements();
    const foldsBefore = await openFolds();

    // ── Opening find reads what the page lacks, and draws none of it ──
    reads.length = 0;
    const lastTranscriptPage = page.waitForResponse((res) => res.url().includes('/transcript?role=do&after=0&limit=100'));
    await page.locator('#ck-thread').click({ position: { x: 5, y: 5 } });
    await page.keyboard.press('Control+f');
    const input = page.locator('#ck-find-input');
    await input.waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'ck-find-input');
    assert.deepEqual(await page.locator('[data-find-scope]').evaluateAll((boxes) => boxes.map((box) => [box.dataset.findScope, box.checked, box.parentElement.textContent.trim()])),
      [['tools', false, 'Tool calls'], ['reasoning', false, 'Reasoning']], 'Tool calls and Reasoning start unticked');
    await lastTranscriptPage;
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(reads.filter((read) => read.includes('/transcript')), ['GET /api/tasks/t/transcript?role=do&after=100&limit=1000', 'GET /api/tasks/t/transcript?role=do&after=0&limit=100'],
      'the messages the page lacked, read once, a page at a time');
    assert.equal(await rows(), 100, 'none of them drawn');
    assert.ok(await elements() <= drawn + 40, `the page grew by the bar only (${drawn} → ${await elements()})`);

    // ── A messages-only search: what was said, no step read ──
    await page.keyboard.type('walrus', { delay: 20 });
    await counted('4 of 4');
    assert.deepEqual(await current(), { text: 'walrus', row: 'message:a1101', step: false, fold: null }, 'typing goes to the first hit from where the reader is (the last, from the end)');
    await input.press('Enter');
    await counted('1 of 4');
    await page.locator('#ck-thread [data-conversation-key="message:m4"]').waitFor();
    assert.deepEqual(await current(), { text: 'walrus', row: 'message:m4', step: false, fold: null }, 'Enter wraps to the first, far back, drawn for it');
    assert.equal(await rows(), 100 + 55, 'drawn with up to 50 messages after it (and the 4 before)');
    await input.press('Enter');
    await counted('2 of 4');
    assert.deepEqual(await current(), { text: 'walrus', row: 'message:a5', step: false, fold: null }, 'a match across bold text is found');
    await input.press('Enter');
    await counted('3 of 4');
    assert.equal((await current()).text, 'WALRUS', 'any case');
    await input.press('Shift+Enter');
    await counted('2 of 4');
    assert.equal(await openFolds(), foldsBefore, 'no step group opens');
    const marks = await page.evaluate(() => [...CSS.highlights.get('conversation-search')].map((range) => !!range.startContainer.parentElement.closest('.agent-activity')));
    assert.ok(marks.length >= 3 && marks.every((step) => !step), 'no step is marked');
    assert.deepEqual(stepReads(reads), [], 'a messages-only search and Enter read no step group');
    assert.deepEqual(stepFinds(reads), [], 'and do not ask the server');
    if (shots) await page.screenshot({ path: path.join(shots, 'find-desktop-messages.png') });

    // ── New messages are found as they come ──
    sockets.at(-1).send(JSON.stringify({ seq: 9000, type: 'conversation.message', taskId: 't', projectId: 'p', ts: Date.now(),
      payload: { role: 'do', message: { id: 'u-new', role: 'user', author: 'u', text: 'One more walrus.', ts: Date.now() } } }));
    await counted('2 of 5');

    // ── Tool calls: the steps too, found on the server; one request for the typing ──
    await page.locator('[data-find-scope="tools"]').check();
    await askedFor(reads, 'GET /api/tasks/t/history/find?q=walrus&in=tools');
    await page.waitForFunction(() => /^\d+ of 6$/.test(document.querySelector('.ck-find-count')?.textContent || ''));
    assert.deepEqual(saved, [{ dismiss: ['find:tool-calls'] }], 'the choice is saved for the person');
    assert.deepEqual(stepFinds(reads), ['GET /api/tasks/t/history/find?q=walrus&in=tools']);
    reads.length = 0;
    await input.fill('');
    await page.keyboard.type('walru', { delay: 30 });
    await askedFor(reads, 'GET /api/tasks/t/history/find?q=walru&in=tools');
    await page.waitForFunction(() => /^\d+ of 6$/.test(document.querySelector('.ck-find-count')?.textContent || ''));
    await page.waitForTimeout(400);
    assert.deepEqual(stepFinds(reads), ['GET /api/tasks/t/history/find?q=walru&in=tools'], 'typing asks once, when it pauses: no request per key');
    // To the step hit: its message drawn, its one turn read, its group alone opened.
    reads.length = 0;
    // In time order: m4, the command (2 of 6), a5 twice, a1101, the new message.
    for (let i = 0; i < 6 && await count.innerText() !== '2 of 6'; i++) await input.press('Enter');
    await page.waitForFunction(() => document.querySelector('#ck-thread [data-conversation-key="activity:turn-5/cmd/1"]'));
    await page.waitForFunction(() => [...(CSS.highlights.get('conversation-search-current') || [])][0]?.startContainer.parentElement.closest('.agent-activity'));
    const hit = await current();
    assert.equal(hit.row, 'activity:turn-5/cmd/1', 'the command whose output names it');
    assert.ok(hit.step && hit.fold, 'in its fold');
    assert.deepEqual([...new Set(stepReads(reads).map((read) => new URL(`http://x${read.slice(4)}`).searchParams.get('turn')))], ['turn-5/1'], 'only its own turn\'s steps are read');
    assert.equal(await openFolds(), foldsBefore + 1, 'exactly one group opens');
    assert.equal(await page.locator(`#ck-thread details.conv-fold[data-fold="${hit.fold}"][open] .activity-detail[open]`).count(), 1, 'and the step\'s details, where the match is');
    if (shots) await page.screenshot({ path: path.join(shots, 'find-desktop-tool-call.png') });

    // Reasoning alone: the agent's words, not its commands.
    await page.locator('[data-find-scope="tools"]').uncheck();
    await page.locator('[data-find-scope="reasoning"]').check();
    await input.fill('walrus');
    await askedFor(reads, 'GET /api/tasks/t/history/find?q=walrus&in=reasoning');
    await page.waitForFunction(() => /^\d+ of 6$/.test(document.querySelector('.ck-find-count')?.textContent || ''));
    assert.deepEqual(saved.slice(1), [{ undismiss: ['find:tool-calls'] }, { dismiss: ['find:reasoning'] }]);
    assert.equal(stepFinds(reads).at(-1), 'GET /api/tasks/t/history/find?q=walrus&in=reasoning');

    // Esc closes it and wipes the marks.
    await input.press('Escape');
    await page.locator('#ck-find').waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => CSS.highlights.has('conversation-search')), false);
    assert.deepEqual(errors, []);

    // ── Remembered: a person who ticked Reasoning finds it ticked on another device ──
    const again = await consoleFor(browser, { viewport: { width: 1280, height: 800 }, preferences: { dismissed: ['find:reasoning'] } });
    await again.page.keyboard.press('Control+f');
    await again.page.locator('#ck-find-input').waitFor();
    assert.deepEqual(await again.page.locator('[data-find-scope]').evaluateAll((boxes) => boxes.map((box) => box.checked)), [false, true]);
    assert.deepEqual(again.errors, []);

    // ── A phone: every control of the bar on screen ──
    const phone = await consoleFor(browser, { viewport: { width: 390, height: 844 }, phone: true });
    await phone.page.locator('#find-in-conversation').click();
    await phone.page.locator('#ck-find-input').fill('walrus');
    await phone.page.waitForFunction(() => (document.querySelector('.ck-find-count')?.textContent || '').endsWith('of 4'));
    const boxes = await phone.page.evaluate(() => ['#ck-find-input', '.ck-find-count', '.ck-find-prev', '.ck-find-next', '.ck-find-close', '[data-find-scope="tools"]', '[data-find-scope="reasoning"]']
      .map((sel) => { const r = document.querySelector(sel).getBoundingClientRect(); return { sel, left: r.left, right: r.right, width: r.width }; }));
    for (const box of boxes) assert.ok(box.left >= 0 && box.right <= 390 && box.width > 0, `${box.sel} is on screen at 390 px (${box.left}–${box.right})`);
    const scope = await phone.page.locator('.ck-find-scope').first().boundingBox();
    assert.ok(scope.height >= 32, 'a box is a finger\'s height');
    if (shots) await phone.page.screenshot({ path: path.join(shots, 'find-phone.png') });
    assert.deepEqual(phone.errors, []);
    console.log('conversation-find: ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
