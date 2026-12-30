// Turning a phone (portrait → landscape → portrait) on a long conversation
// keeps the reader's place — the same message where it was, or the bottom —
// and re-flows only the messages that show, not the whole conversation: that
// re-flow froze a phone for seconds and the browser's pixel offset then showed
// a part far above (wiki features/task-page § Turning a phone).
// Run: node web/conversation-rotate.browser.test.cjs   (SCREENSHOT_DIR=<dir> also saves the frames)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fakeConsole, launch, taskView } = require('../tests/helpers/fake-console.cjs');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PORTRAIT = { width: 412, height: 839 }, LANDSCAPE = { width: 839, height: 412 };

(async () => {
  const shots = process.env.SCREENSHOT_DIR;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const browser = await launch();
  try {
    const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
    const task = { id: 't', projectId: 'p', num: 1, title: 'A long conversation', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'waiting' } };
    // Answers whose height depends on the width: wrapping prose, a table, code, a list.
    const answer = (i) => `## Step ${i}\n\n${'This paragraph wraps across several lines on a phone, so its height depends on the width of the screen. '.repeat(3)}\n\n`
      + `| file | change | why |\n|---|---|---|\n| a.js | ${i} | a row long enough to wrap on a phone held upright |\n| b.css | ${i + 1} | another row |\n\n`
      + `\`\`\`js\nfunction step${i}() {\n  return ${i} * 2; // a line longer than a phone is wide, scrolled sideways in its block\n}\n\`\`\`\n\n- one point\n- another point, which wraps when the screen is narrow enough\n`;
    const messages = Array.from({ length: 300 }, (_, i) => i % 2
      ? { id: `a${i}`, role: 'agent', text: answer(i), ts: i * 60_000 }
      : { id: `m${i}`, role: 'user', text: `Question ${i}: please do step ${i + 1}. ${'And a few more words. '.repeat(i % 5)}`, author: 'u', ts: i * 60_000 });
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: PORTRAIT, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    await fakeConsole(context, { project, tasks: [task], api(p) {
      if (p === '/api/tasks/t') return taskView(task, { status: 'waiting', messages, transcripts: [{ role: 'do', label: 'Do agent', messages }],
        waitingFor: { kind: 'human' }, actions: [{ name: 'followUp', enabled: true, args: ['text'] }] });
      if (p === '/api/tasks/t/events') return [];
    } });
    context.setDefaultTimeout(10_000);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => { errors.push(error.message); console.error('page:', error.message); });
    await page.goto('http://console.test/org/workspace/tasks/1/checkin');
    await page.locator('#ck-thread [data-conversation-key="message:a299"]').waitFor();
    assert.equal(await page.locator('#ck-thread .thread > [data-conversation-key^="message:"]').count(), 300, 'the whole conversation is on the page');
    await wait(500);

    // A phone turning: on a mobile context Playwright sets the screen's orientation with its size.
    const turn = async (size, type, angle) => {
      await page.setViewportSize(size);
      assert.deepEqual(await page.evaluate(() => [screen.orientation.type, screen.orientation.angle]), [type, angle]);
    };
    let shot = 0;
    const settle = async (label) => {
      // Two frames: the new size laid out, then whatever reacts to it.
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      if (shots) await page.screenshot({ path: path.join(shots, `${String(++shot).padStart(2, '0')}-${label}.png`) });
    };
    // Where the reader is: the first message showing at the thread's top, and how far the thread is from its end.
    const place = () => page.evaluate(() => {
      const thread = document.getElementById('ck-thread');
      const top = thread.getBoundingClientRect().top;
      const row = [...thread.querySelectorAll(':scope > .thread > [data-conversation-key^="message:"]')].find((r) => r.getBoundingClientRect().bottom > top);
      return { key: row.dataset.conversationKey, offset: row.getBoundingClientRect().top - top,
        fromBottom: thread.scrollHeight - thread.scrollTop - thread.clientHeight, width: thread.clientWidth };
    });
    const longestFrame = async (rotate) => {
      await page.evaluate(() => {
        window.rotationFrames = [];
        window.rotationObserver = new PerformanceObserver((list) => window.rotationFrames.push(...list.getEntries().map((entry) => entry.duration)));
        window.rotationObserver.observe({ type: 'long-animation-frame' });
      });
      await rotate();
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
      return page.evaluate(() => { window.rotationObserver.disconnect(); return Math.max(0, ...window.rotationFrames); });
    };
    const roundTrip = async (label, check) => {
      const before = await place();
      await turn(LANDSCAPE, 'landscape-primary', 90);
      await settle(`${label}-landscape`);
      const across = await place();
      assert.ok(across.width > before.width, `${label}: the thread is wider in landscape`);
      await turn(PORTRAIT, 'portrait-primary', 0);
      await settle(`${label}-portrait`);
      const after = await place();
      check(before, across, after);
    };
    const sameMessage = (label) => (before, across, after) => {
      for (const [where, now] of [['in landscape', across], ['back in portrait', after]]) {
        assert.equal(now.key, before.key, `${label}: ${where} the message being read stays at the top (${JSON.stringify({ before, now })})`);
        assert.ok(Math.abs(now.offset - before.offset) <= 2, `${label}: ${where} it stays where it was (${before.offset} → ${now.offset})`);
      }
    };

    // As the task opened: on its latest answer.
    await settle('opened');
    await roundTrip('opened', sameMessage('opened'));

    // At the very end: pinned there in landscape and back.
    await page.evaluate(() => { const thread = document.getElementById('ck-thread'); thread.scrollTop = thread.scrollHeight; });
    await settle('bottom');
    await roundTrip('bottom', (before, across, after) => {
      assert.ok(before.fromBottom <= 2, 'the reader is at the bottom');
      assert.ok(across.fromBottom <= 2, `at the bottom in landscape (${across.fromBottom}px above it)`);
      assert.ok(after.fromBottom <= 2, `at the bottom back in portrait (${after.fromBottom}px above it)`);
    });

    // Reading well up the conversation, a message part-way out of view: the same message, the same line.
    await page.evaluate(() => {
      const thread = document.getElementById('ck-thread');
      const row = thread.querySelector('[data-conversation-key="message:a151"]');
      thread.scrollTop += row.getBoundingClientRect().top - thread.getBoundingClientRect().top + 40;
    });
    await settle('reading');
    await roundTrip('reading', sameMessage('reading'));
    // The browser's own scroll right after a turn is not the reader's: a second round trip still keeps it.
    await roundTrip('reading again', sameMessage('reading again'));

    // Only what shows re-flows: messages far off screen are not laid out again at the new width.
    await turn(LANDSCAPE, 'landscape-primary', 90);
    await settle('skipped');
    const skipped = await page.evaluate(() => [...document.querySelectorAll('#ck-thread .thread > [data-conversation-key^="message:"]')]
      .filter((row) => !row.firstElementChild.checkVisibility({ contentVisibilityAuto: true })).length);
    assert.ok(skipped >= 280, `messages off screen are skipped (${skipped} of 300)`);
    await turn(PORTRAIT, 'portrait-primary', 0);
    await settle('skipped-back');

    // No long stall: the frame that re-flows the page after a turn is a fraction of
    // re-flowing every message (what froze a phone for seconds), measured on this
    // same machine so a slower one does not change the verdict; and never long.
    const turnFrames = async () => {
      const frames = [];
      for (let i = 0; i < 3; i++) {
        frames.push(await longestFrame(() => turn(LANDSCAPE, 'landscape-primary', 90)));
        frames.push(await longestFrame(() => turn(PORTRAIT, 'portrait-primary', 0)));
      }
      return frames.sort((a, b) => a - b)[Math.floor(frames.length / 2)];
    };
    const shown = await turnFrames();
    const everything = await page.addStyleTag({ content: '#ck-thread .thread > * { content-visibility: visible !important }' });
    const whole = await turnFrames();
    await everything.evaluate((style) => style.remove());
    console.log(`median longest frame of a turn: ${Math.round(shown)}ms (every message re-flowed: ${Math.round(whole)}ms)`);
    assert.ok(shown < whole * 0.6, `a turn re-flows what shows, not the whole conversation (${Math.round(shown)}ms vs ${Math.round(whole)}ms)`);
    assert.ok(shown < 400, `no long stall when the phone turns (${Math.round(shown)}ms)`);

    assert.deepEqual(errors, []);
    console.log('conversation rotate browser test passed');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
