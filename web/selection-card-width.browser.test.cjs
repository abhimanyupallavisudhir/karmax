// How wide a Screenshot card is (web/selection-share.js buildCard, styles.css
// .shot-card), and that it always holds all of what it shows: an image cannot
// scroll, so whatever sticks out of the card is cut off. Prose reads best at
// most 640 CSS px wide; a table may widen the card up to 960 px rather than
// wrap its headers, and only when it needs to; past that its cells wrap; what
// cannot wrap at all (a row of short values, a long formula) widens the card.
// Owner's report of 29 Dec 2026: a table selected on its own came out in a
// 380 px card, a word per line, its right-hand columns cut off.
// Run: node web/selection-card-width.browser.test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { launch } = require('../tests/helpers/fake-console.cjs');

const WEB = __dirname;
const ORIGIN = 'http://card.test';

// A table like the one reported: a label column of prose, four of numbers.
const TABLE = `| | Search impressions/day | Search clicks/day | Mail impressions/day | Mail clicks/day |
|---|--:|--:|--:|--:|
| 2 Oct – 16 Oct (before the redesign) | ≈ 3,800 | ≈ 55 | ≈ 70 | ≈ 3 |
| 1–14 Nov | 42 | 5.1 | ≈ 210 | ≈ 9 |
| **15–21 Nov** | **58** | **6.2** | **243** | **≈ 12** |`;
const PROSE = "Search still hasn't recovered, and the newsletter now brings more visitors than search does. I pulled these numbers from both dashboards just now; the latest full day is 21 Nov.";
// Wider than 960 px at its natural width: long headers and a prose column.
const WIDE = [
  `| Region | ${['Impressions per day before the update', 'Clicks per day before the update', 'Impressions per day after the update', 'Clicks per day after the update', 'Share of traffic from search'].join(' | ')} | What changed |`,
  '|---|--:|--:|--:|--:|--:|---|',
  '| Europe and the Middle East | 4,500 | 40 | 30 | 4 | 12% | The redesign changed every address, and most of the old pages left the index within a day. |',
  '| North America | 3,900 | 35 | 52 | 6 | 9% | Same as Europe; mail gained a little. |',
].join('\n');
// Fourteen columns of short values (each kept on one line): wider than 960 px even when every header wraps.
const SHORT = [`| ${Array.from({ length: 14 }, (_, i) => `Col ${i + 1}`).join(' | ')} |`, `|${'---:|'.repeat(14)}`,
  `| ${Array.from({ length: 14 }, (_, i) => `≈ ${(i + 1) * 1234567}`).join(' | ')} |`].join('\n');

/** A solid PNG of `w`×`h`. */
function png(w, h) {
  const crc = (buf) => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type), data]); const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body)); return Buffer.concat([len, body, sum]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, 0x88)]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(Buffer.concat(Array(h).fill(row)))), chunk('IEND', Buffer.alloc(0))]);
}

(async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route(`${ORIGIN}/**`, (route) => {
      const p = new URL(route.request().url()).pathname;
      if (p === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><head><link rel="stylesheet" href="/styles.css"></head><body></body></html>' });
      if (p === '/wide.png') return route.fulfill({ contentType: 'image/png', body: png(1200, 300) });
      const file = path.join(WEB, p);
      return fs.existsSync(file) ? route.fulfill({ path: file }) : route.fulfill({ status: 404, body: '' });
    });
    await page.goto(`${ORIGIN}/`);
    for (const file of ['markdown.js', 'file-view.js', 'selection-share.js']) await page.addScriptTag({ url: `/${file}` });

    /**
     * Build the card for `md` and measure it: its width, each table's cells, and
     * whatever lies outside its content box (or is clipped by a box inside it).
     * `formula`: typeset math as a box of that width (MathJax is not loaded here).
     */
    const card = (md, { formula = 0, parts = null } = {}) => page.evaluate(async ({ md, formula, parts }) => {
      const typeset = async (frame) => frame.querySelectorAll('.md-math').forEach((span) => {
        span.innerHTML = `<mjx-container class="MathJax" display="true" style="display:block"><svg width="${formula}" height="40"></svg></mjx-container>`;
      });
      const frame = await TavyaSelection.buildCard(parts || [{ md, kind: 'markdown', who: 'Agent' }],
        { foot: { who: 'Agent', when: 'Dec 29, 2026, 03:04 PM', where: 'Growth · #4 Weekly traffic report' }, brand: { name: 'tavya.io' }, math: formula > 0, typeset, images: new Map([['/wide.png', '/wide.png']]) });
      try {
        const cardEl = frame.querySelector('.shot-card');
        const box = cardEl.getBoundingClientRect();
        const content = frame.querySelector('.shot-content').getBoundingClientRect();
        const outside = [], clipped = [];
        for (const el of frame.querySelectorAll('.shot-content *')) {
          const r = el.getBoundingClientRect();
          if (!r.width && !r.height) continue;
          if (r.left < content.left - 0.5 || r.right > content.right + 0.5) outside.push(`${el.tagName.toLowerCase()} "${el.textContent.trim().slice(0, 30)}" ${Math.round(r.left - content.left)}…${Math.round(r.right - content.left)} of ${Math.round(content.width)}`);
          if (getComputedStyle(el).overflowX !== 'visible' && el.scrollWidth > el.clientWidth + 1) clipped.push(el.tagName.toLowerCase());
        }
        const lines = (el) => { const range = document.createRange(); range.selectNodeContents(el); return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size; };
        // The drawn frame holds the card with its margin on both sides.
        if (Math.abs(frame.getBoundingClientRect().right - box.right - 28) > 0.5) outside.push('the card past its frame');
        return { width: box.width, outside, clipped,
          headerLines: [...frame.querySelectorAll('.shot-content th')].map((th) => lines(th)),
          cells: frame.querySelectorAll('.shot-content :is(th, td)').length };
      } finally { frame.remove(); }
    }, { md, formula, parts });
    const holds = (shot, what) => {
      assert.deepEqual(shot.outside, [], `${what}: everything inside the card`);
      assert.deepEqual(shot.clipped, [], `${what}: nothing clipped inside it`);
    };

    // ── A table on its own sizes the card as a paragraph does: it fits at its natural width, a header per line.
    const alone = await card(TABLE);
    assert.equal(alone.cells, 20);
    holds(alone, 'the table alone');
    assert.ok(alone.width > 640 && alone.width <= 960, `the table alone widens the card for itself (${alone.width})`);
    assert.ok(alone.headerLines.every((n) => n <= 1), `…so no header wraps (${alone.headerLines}; ${alone.width})`);

    // ── With a paragraph above and below: the same width, decided by the table; the prose wraps in it.
    const withText = await card(`${PROSE}\n\n${TABLE}\n\n${PROSE}`);
    holds(withText, 'the table with text');
    assert.ok(Math.abs(withText.width - alone.width) < 1, `the table with text: as wide as the table needs, not wider (${withText.width}, alone ${alone.width})`);

    // ── A table wider than 960 px: the card stops there and its cells wrap; nothing is cut.
    const wide = await card(WIDE);
    holds(wide, 'a wide table');
    assert.equal(wide.width, 960, 'a wide table: the card is at its widest');
    const wideWithText = await card(`${PROSE}\n\n${WIDE}`);
    holds(wideWithText, 'a wide table with text');
    assert.equal(wideWithText.width, 960);

    // ── What cannot wrap widens the card past 960 px to hold it.
    const short = await card(SHORT);
    holds(short, 'a table of short values');
    assert.ok(short.width > 960, `a row too long to wrap widens the card (${short.width})`);
    const formula = await card(`Where\n\n$$\\sum_i x_i$$\n\nholds.`, { formula: 900 });
    holds(formula, 'a formula wider than the card');
    assert.ok(formula.width >= 948, `a long formula widens the card (${formula.width})`);

    // ── Prose stays at 640 (380 for a few words), a small table beside it does not widen it, and an image scales down.
    assert.equal((await card(`${PROSE} ${PROSE}`)).width, 640, 'prose: 640');
    assert.equal((await card('Two words.')).width, 380, 'a few words: 380');
    const small = await card(`${PROSE}\n\n| Day | Clicks |\n|---|--:|\n| 27 Dec | 4.3 |`);
    holds(small, 'a small table with text');
    assert.equal(small.width, 640, 'a small table with text: 640, as prose');
    const smallAlone = await card('| Day | Clicks |\n|---|--:|\n| 27 Dec | 4.3 |');
    holds(smallAlone, 'a small table alone');
    assert.equal(smallAlone.width, 380, 'a small table alone: 380');
    const image = await card(`${PROSE}\n\n![chart](/wide.png)`);
    holds(image, 'a wide image');
    assert.equal(image.width, 640, 'a wide image scales down to the card');
    const code = await card(`\`\`\`ts\nconst x = ${'"a long line of code", '.repeat(12)};\n\`\`\``);
    holds(code, 'a long line of code');
    assert.ok(code.width <= 640, `a long line of code wraps (${code.width})`);

    // ── In a person's own message (a padded bubble), under who said it, and in Files' code view.
    const mine = await card('', { parts: [{ md: 'Can you check these?', kind: 'markdown', who: 'Tester', user: true }, { md: TABLE, kind: 'markdown', who: 'Tester', user: true }] });
    holds(mine, "the table in a person's message");
    assert.ok(mine.width > 640 && mine.width <= 960, `…widens the card as for an agent's (${mine.width})`);
    const file = await card('', { parts: [{ kind: 'code', text: `const x = ${'"a long line of code", '.repeat(12)};\nreturn x;`, lines: [10, 11], path: 'src/x.ts', lang: 'ts' }] });
    holds(file, 'a long line in the code view');
    assert.ok(file.width <= 640, `a long line in the code view wraps (${file.width})`);

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
  console.log('selection card width: ok');
})().catch((error) => { console.error(error); process.exit(1); });
