// A card for social media, made by the shipped code: a passage of a report
// (README.md, opened in the Artifacts reader) is selected in the real console,
// Copy's Markdown of it is what the Screenshot button draws, and
// TavyaSelection.buildCard/drawCard make the PNG, at the density the button
// uses (2×), light and dark, with tavya.io's brand mark. The footer is the one
// the reader gives a file: its name, then project · #num title.
// Run: node design/selection-share/social-card.cjs [outDir] (PASSAGE=section, the default; e,g; or split: item 2 in 4:5 cards)
const fs = require('node:fs');
const path = require('node:path');
const { fakeConsole, launch, taskView } = require('../../tests/helpers/fake-console.cjs');

const OUT = path.resolve(process.argv[2] || path.join(__dirname, 'social'));
const WEB = path.join(__dirname, '..', '..', 'web');
// tavya.io's mark (the installation's chosen icon; the fixture's default is the diamond).
const MARK = path.join(WEB, 'brand', process.env.BRAND_ICON || 'royal-gold-arrow', 'icon-192.png');

// Transcribed word for word from the report as the reader showed it (the owner's
// picture, task #1910): the end of item 1, all of item 2, the start of item 3.
const REPORT = fs.readFileSync(path.join(__dirname, 'social-report.md'), 'utf8');
// The owner's project and task (what the reader's footer says: project · #num title).
const PROJECT = 'xatra', NUM = 64, TITLE = 'Early Sātavāhana–Khāravela–Śuṅga chronology: all the evidence, side-by-side epigraphy chart, independent palaeographic judgement (report)';
const FOOT = { who: 'README.md', where: `${PROJECT} · #${NUM} ${TITLE}` };
// What is selected: the whole of item 2, from its first words to its last (PASSAGE=e|g: one item).
const ALL = { section: ['The Sātavāhanas begin', 'Moderate to strong.'], e: ['(e) The Nanda', '"long ago".'], g: ['(g) Other', 'Moderate to strong.'] };
const PASSAGES = Object.fromEntries((process.env.PASSAGE || 'section').split(',').map((name) => [name, ALL[name]]));

async function open(browser, scheme) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 }, colorScheme: scheme, deviceScaleFactor: 2, locale: 'en-GB', timezoneId: 'UTC' });
  const project = { id: 'p', organizationId: 'o', name: PROJECT, config: {} };
  const task = { id: 't', projectId: 'p', num: NUM, title: TITLE, workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'waiting' } };
  const view = taskView(task, { num: NUM, messages: [{ id: 'a', role: 'agent', text: REPORT, ts: Date.parse('2027-01-02T09:00:00Z') }] });
  await fakeConsole(context, { origin: 'https://tavya.io', project, tasks: [task], api(p) {
    if (p === '/api/meta') return { siteName: 'tavya', hosted: true, consoleRevision: 'one', agent: { provider: 'mock' }, worldProviders: [] };
    if (p === '/api/tasks/t') return view;
    if (p.endsWith('/events')) return { events: [], turns: [], from: 0, seq: 0 };
    return undefined;
  } });
  await context.route('https://tavya.io/brand/icon-192.png*', (route) => route.fulfill({ path: MARK, contentType: 'image/png' }));
  const page = await context.newPage();
  page.on('pageerror', (error) => console.error('pageerror', error.message));
  await page.goto(`https://tavya.io/org/${PROJECT}/tasks/${NUM}`);
  await page.locator('#ck-thread .msg.agent .msg-text li').first().waitFor();
  await page.evaluate(() => document.fonts.ready);
  return { context, page };
}

// Item 2 cut into cards at item boundaries (PASSAGE=split): each item from its first words to its last.
const UNITS = [['The Sātavāhanas begin', 'What decides it:'], ['(a) The Yavana', 'century best. Weak.'], ['(b) Bahasatimita', 'Weak to moderate.'],
  ['(c) The Purāṇas', 'Leans short. Moderate.'], ['(d) Palaeography', 'weakly short. Weak.'], ['(e) The Nanda', '"long ago".'],
  ['(f) The Tamil', 'Leans long. Weak.'], ['(g) Other', 'Moderate to strong.']];

/** The card Screenshot makes of the text from `from` to `to`: built (and, with `draw`, drawn) by the shipped code. */
const card = (page, from, to, foot, draw) => page.evaluate(async ([from, to, foot, draw]) => {
  // Select the passage as a reader would (from its first word to its last).
  const root = document.querySelector('#ck-thread .msg.agent .msg-text');
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let start, end;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!start && node.data.includes(from)) start = [node, node.data.indexOf(from)];
    if (start && node.data.includes(to)) { end = [node, node.data.indexOf(to) + to.length]; break; }
  }
  const range = document.createRange();
  range.setStart(...start);
  range.setEnd(...end);
  getSelection().removeAllRanges();
  getSelection().addRange(range);
  const md = globalThis.TavyaSelection.markdown();
  getSelection().removeAllRanges();
  // What Screenshot draws from it: the same buildCard/drawCard, tavya.io's brand.
  const share = globalThis.TavyaSelection;
  const frame = await share.buildCard([{ kind: 'markdown', md }], { foot, brand: { mark: '/brand/icon-192.png', name: 'tavya.io' }, math: true });
  const size = [frame.offsetWidth, frame.offsetHeight];
  if (!draw) { frame.remove(); return { md, size }; }
  const blob = await share.drawCard(frame);
  frame.remove();
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { md, png: btoa(binary), scale: blob.scale, size };
}, [from, to, foot, draw]);

/** The fewest cards, no taller than 4:5, then the most even: consecutive items, the lead paragraph with the first. */
async function split(page) {
  const height = new Map();
  const measure = async (i, j) => {
    const key = `${i}-${j}`;
    if (!height.has(key)) {
      const { size } = await card(page, UNITS[i][0], UNITS[j][1], { ...FOOT, when: '1/3' }, false);
      height.set(key, size);
    }
    return height.get(key);
  };
  for (let count = 1; count <= UNITS.length - 1; count++) {
    let best = null;
    // Cut points between items (never after the lead alone: card 1 holds it and at least (a)).
    const cuts = (from, left) => (left === 0 ? [[]] : Array.from({ length: UNITS.length - 1 - from }, (_, k) => from + 1 + k)
      .flatMap((at) => cuts(at, left - 1).map((rest) => [at, ...rest])));
    for (const at of cuts(1, count - 1)) {
      const bounds = [0, ...at, UNITS.length];
      const sizes = [];
      for (let n = 0; n + 1 < bounds.length; n++) sizes.push(await measure(bounds[n], bounds[n + 1] - 1));
      if (sizes.some(([w, h]) => h > w * 5 / 4)) continue;
      const tallest = Math.max(...sizes.map(([, h]) => h));
      if (!best || tallest < best.tallest) best = { bounds, tallest, sizes };
    }
    if (best) return best;
  }
  throw new Error('no split fits 4:5');
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await launch();
  try {
    for (const scheme of ['light', 'dark']) {
      const { context, page } = await open(browser, scheme);
      if (process.env.PASSAGE === 'split') {
        const { bounds, sizes } = await split(page);
        const total = bounds.length - 1;
        console.log(`${total} cards: ${sizes.map((s) => s.join('×')).join(', ')} CSS px`);
        for (let n = 0; n < total; n++) {
          // The page mark rides in the footer's "when" place: README.md · 1/3.
          const out = await card(page, UNITS[bounds[n]][0], UNITS[bounds[n + 1] - 1][1], { ...FOOT, when: `${n + 1}/${total}` }, true);
          const file = path.join(OUT, `card-split-${n + 1}of${total}-${scheme}.png`);
          fs.writeFileSync(file, Buffer.from(out.png, 'base64'));
          console.log(file, `${out.size.join('×')} CSS px at ${out.scale}× (${(out.size[0] / out.size[1]).toFixed(3)}:1)`);
          if (scheme === 'light') console.log(out.md.split('\n').map((line) => line.slice(0, 60)).join('\n'));
        }
        await context.close();
        continue;
      }
      for (const [name, [from, to]] of Object.entries(PASSAGES)) {
        const out = await card(page, from, to, FOOT, true);
        const file = path.join(OUT, `card-${name}-${scheme}.png`);
        fs.writeFileSync(file, Buffer.from(out.png, 'base64'));
        console.log(file, `${out.size.join('×')} CSS px at ${out.scale}×`);
        if (scheme === 'light') console.log(out.md);
      }
      await context.close();
    }
  } finally { await browser.close(); }
})();
