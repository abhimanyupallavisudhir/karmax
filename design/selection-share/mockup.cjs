// Design mockups for Select text → Copy / Screenshot, drawn on the real console
// (fake API, tests/helpers/fake-console.cjs) with the proposed menu and card
// laid over it. Run: node design/selection-share/mockup.cjs [outDir]
const fs = require('node:fs');
const path = require('node:path');
const { fakeConsole, launch } = require('../../tests/helpers/fake-console.cjs');

const OUT = process.argv[2] || path.join(__dirname, 'mockups');
const WEB = path.join(__dirname, '..', '..', 'web');
const CSS = fs.readFileSync(path.join(__dirname, 'mock.css'), 'utf8');
const T0 = Date.parse('2026-12-16T14:02:00Z');

const answer = String.raw`## Why the bound holds

After $T$ rounds the regret is at most $\sqrt{2T\ln K}$, so the average regret vanishes:

$$\frac{1}{T}\sum_{t=1}^{T} \ell_t(x_t) - \min_x \frac{1}{T}\sum_{t=1}^{T}\ell_t(x) \le \sqrt{\frac{2\ln K}{T}}$$

1. **Pick the learning rate** $\eta = \sqrt{8\ln K / T}$.
2. Update every weight multiplicatively by $e^{-\eta \ell}$.
3. Sample an expert in proportion to its weight.

` + '```ts\n' + `export function hedge(losses: number[][], eta: number): number[] {
  const w = losses[0].map(() => 1);
  for (const row of losses) row.forEach((l, i) => { w[i] *= Math.exp(-eta * l); });
  const total = w.reduce((a, b) => a + b, 0);
  return w.map((x) => x / total);
}
` + '```' + String.raw`

| Rounds | Bound | Measured |
| ---: | ---: | ---: |
| 100 | 0.30 | 0.21 |
| 10 000 | 0.03 | 0.02 |`;

const messages = [
  { id: 'm0', role: 'user', author: 'user:u', text: 'Why does Hedge get vanishing regret? Show the update.', ts: T0 },
  { id: 'a1', role: 'agent', text: answer, ts: T0 + 90_000 },
];

const ICONS = {
  copy: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
  shot: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5A2.5 2.5 0 0 1 5.5 6h1.6l1.6-2.2h6.6L16.9 6h1.6A2.5 2.5 0 0 1 21 8.5v9a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5Z"/><circle cx="12" cy="12.8" r="3.6"/></svg>',
  check: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
  download: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg>',
};

async function openConsole(browser, scheme, viewport, mobile = false) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport, colorScheme: scheme, deviceScaleFactor: 2,
    ...(mobile ? { isMobile: true, hasTouch: true } : {}) });
  const project = { id: 'p', organizationId: 'o', name: 'Research', config: {} };
  const task = { id: 't', projectId: 'p', num: 1501, title: "Online learning notes", workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'waiting' } };
  const view = { taskId: 't', num: 1501, title: task.title, stage: 'do', status: 'waiting', workflow: 'software-dev', messages, actions: [{ name: 'followUp', label: 'Send', enabled: true }] };
  await fakeConsole(context, { project, tasks: [task], async api(p) {
    if (p === '/api/tasks/t') return view;
    if (p.endsWith('/events')) return [];
    return undefined;
  } });
  // Fonts, the brand mark and highlight.js from web/, as the gateway serves them.
  if (process.env.NOROUTE) {} else await context.route(/\/(fonts|brand|vendor)\//, (route) => {
    const p = new URL(route.request().url()).pathname.replace('/brand/', '/brand/diamond/');
    const file = path.join(WEB, p);
    if (!fs.existsSync(file)) { console.error('missing', p); return route.fulfill({ status: 404, body: '' }); }
    route.fulfill({ body: fs.readFileSync(file), contentType: p.endsWith('.woff2') ? 'font/woff2' : p.endsWith('.png') ? 'image/png' : 'text/javascript' });
  });
  const page = await context.newPage();
  page.on('pageerror', (e) => console.error('pageerror', e.message));
  page.on('console', (m) => m.type() === 'error' && console.error('console', m.text()));
  await page.goto('http://console.test/org/research');
  await page.screenshot({ path: '/tmp/dbg.png' });
  await page.locator('[data-id="t"] .row-link').click();
  await page.locator('#ck-thread .msg.agent .md-table').waitFor();
  await page.waitForFunction(() => document.querySelectorAll('#ck-thread mjx-container').length >= 4, null, { timeout: 20000 }).catch(() => console.error('MathJax did not typeset'));
  await page.evaluate(() => document.fonts.ready);
  await page.addStyleTag({ content: CSS });
  return { context, page };
}

// Select from `startText` (offset into the text node holding it) to `endText`.
const select = (page, start, end) => page.evaluate(([start, end]) => {
  const root = document.querySelector('#ck-thread');
  const find = (needle) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.data.indexOf(needle.text);
      if (at >= 0) return [node, at + (needle.offset ?? 0)];
    }
    throw new Error(`no ${needle.text}`);
  };
  const range = document.createRange();
  range.setStart(...find(start));
  range.setEnd(...find(end));
  getSelection().removeAllRanges();
  getSelection().addRange(range);
  const rects = [...range.getClientRects()].filter((r) => r.width > 1);
  const last = rects.at(-1), first = rects[0];
  return { last: { x: last.right, y: last.bottom, top: last.top }, first: { x: first.left, y: first.top }, box: range.getBoundingClientRect().toJSON() };
}, [start, end]);

const placeMenu = (page, html, x, y, cls = '') => page.evaluate(([html, x, y, cls]) => {
  const menu = document.createElement('div');
  menu.className = `sel-menu ${cls}`;
  menu.innerHTML = html;
  document.body.appendChild(menu);
  const w = menu.offsetWidth;
  menu.style.left = `${Math.min(innerWidth - w - 8, Math.max(8, x - w / 2)) + scrollX}px`;
  menu.style.top = `${y + scrollY}px`;
  return menu.getBoundingClientRect().toJSON();
}, [html, x, y, cls]);

const tip = (page, text, rect) => page.evaluate(([text, r]) => {
  const el = document.createElement('div');
  el.className = 'sel-tip';
  el.textContent = text;
  document.body.appendChild(el);
  el.style.left = `${r.left + r.width / 2 - el.offsetWidth / 2}px`;
  el.style.top = `${r.bottom + 6}px`;
}, [text, rect]);

// The card for `markdown` (math typeset), as the PNG would hold it.
async function card(page, parts, foot, file) {
  return page.evaluate(async ([parts, foot, file]) => {
    const frame = document.createElement('div');
    frame.className = 'shot-frame';
    frame.style.position = 'absolute'; frame.style.left = '0'; frame.style.top = '0'; frame.style.zIndex = '100';
    const body = file
      ? `<div class="shot-path">${file.path} <span style="color:var(--ink-3)">· ${file.lines}</span></div><div class="files-code files-code-mock">${file.html}</div>`
      : parts.map((p) => `<div class="shot-part">${p.said ? `<div class="shot-said">${p.said}<time>${p.time}</time></div>` : ''}<div class="msg-text md ${p.user ? 'user' : ''}">${KarmaxMarkdown.renderMarkdown(p.md, { math: true })}</div></div>`).join('');
    frame.innerHTML = `<div class="shot-card">${body}<div class="shot-foot"><div class="shot-source"><span class="shot-who">${foot.who}</span><span>${foot.where}</span></div>
      <div class="shot-brand"><img src="/brand/icon-192.png" alt=""><span>tavya.io</span></div></div></div>`;
    document.body.appendChild(frame);
    if (!globalThis.hljs) await new Promise((resolve) => { const s = document.createElement('script'); s.src = '/vendor/highlight.min.js'; s.onload = resolve; document.head.appendChild(s); });
    frame.querySelectorAll('pre.md-code[class*="lang-"] > code').forEach((code) => {
      const lang = [...code.parentElement.classList].find((c) => c.startsWith('lang-')).slice(5);
      if (hljs.getLanguage(lang)) code.innerHTML = hljs.highlight(code.textContent, { language: lang }).value;
      code.parentElement.classList.add('files-code');
    });
    if (frame.querySelector('.md-math')) await MathJax.typesetPromise([frame]);
    await new Promise((r) => setTimeout(r, 300));
    frame.id = 'shot-frame';
  }, [parts, foot, file]);
}

const SELECTED_MD = '2. Update every weight multiplicatively by $e^{-\\eta \\ell}$.\n3. Sample an expert in proportion to its weight.\n\n```ts\nexport function hedge(losses: number[][], eta: number): number[] {\n  const w = losses[0].map(() => 1);\n```';

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await launch();
  try {
    for (const scheme of ['light', 'dark']) {
      // 1. The menu beside a selection that starts mid-list and ends mid-code.
      let { context, page } = await openConsole(browser, scheme, { width: 1280, height: 860 });
      
      await page.evaluate(() => { const t = document.querySelector('#ck-thread'); t.scrollTop = t.scrollHeight; });
      const sel = await select(page, { text: 'Update every' }, { text: 'map(() => 1);', offset: 13 });
      const menu = await placeMenu(page, `<button title="Copy">${ICONS.copy}</button><button class="hover">${ICONS.shot}</button>`, sel.last.x, sel.last.y + 8);
      await tip(page, 'Copy as image', menu.left + 36 > 0 ? { left: menu.left + 37, width: 32, bottom: menu.bottom } : menu);
      const clip = { x: sel.box.left - 40, y: sel.box.top - 140, width: 720, height: sel.box.height + 260 };
      await page.screenshot({ path: path.join(OUT, `1-menu-${scheme}.png`), clip });

      // 2. The card itself (what is copied as PNG).
      await page.evaluate(() => { getSelection().removeAllRanges(); document.querySelectorAll('.sel-menu, .sel-tip').forEach((el) => el.remove()); });
      await card(page, [{ md: SELECTED_MD }], { who: 'Agent · 16 Dec 2026, 14:03', where: 'Research · #1501 Online learning notes' });
      const frame = page.locator('#shot-frame');
      await frame.screenshot({ path: path.join(OUT, `2-card-${scheme}.png`) });
      const thumb = `data:image/png;base64,${(await frame.screenshot()).toString('base64')}`;
      await page.evaluate(() => document.querySelector('#shot-frame').remove());

      // 3. After Screenshot: copied (✓), Download beside it.
      const sel2 = await select(page, { text: 'Update every' }, { text: 'map(() => 1);', offset: 13 });
      await placeMenu(page, `<span class="sel-thumb"><img src="${thumb}" alt=""><span class="sel-ok">${ICONS.check}</span></span>
        <span class="sel-actions"><button title="Download">${ICONS.download}</button></span>`, sel2.last.x, sel2.last.y + 8, 'sel-shot');
      await page.screenshot({ path: path.join(OUT, `3-copied-${scheme}.png`), clip: { ...clip, height: clip.height + 40 } });
      await page.evaluate(() => { getSelection().removeAllRanges(); document.querySelectorAll('.sel-menu').forEach((el) => el.remove()); });

      // 4. Across two messages: each part says who said it.
      await card(page, [
        { said: 'You', time: '14:02', md: 'Why does Hedge get vanishing regret? Show the update.', user: true },
        { said: 'Agent', time: '14:03', md: 'After $T$ rounds the regret is at most $\\sqrt{2T\\ln K}$, so the average regret vanishes:\n\n$$\\frac{1}{T}\\sum_{t=1}^{T} \\ell_t(x_t) - \\min_x \\frac{1}{T}\\sum_{t=1}^{T}\\ell_t(x) \\le \\sqrt{\\frac{2\\ln K}{T}}$$' },
      ], { who: 'You, Agent · 16 Dec 2026', where: 'Research · #1501 Online learning notes' });
      await page.locator('#shot-frame').screenshot({ path: path.join(OUT, `4-card-two-messages-${scheme}.png`) });
      await page.evaluate(() => document.querySelector('#shot-frame').remove());

      // 5. A file in Files (code, highlighted as Files shows it).
      const code = await page.evaluate(async () => {
        await new Promise((resolve) => { const s = document.createElement('script'); s.src = '/vendor/highlight.min.js'; s.onload = resolve; document.head.appendChild(s); });
        const src = 'export function hedge(losses: number[][], eta: number): number[] {\n  const w = losses[0].map(() => 1);\n  for (const row of losses) row.forEach((l, i) => { w[i] *= Math.exp(-eta * l); });\n  const total = w.reduce((a, b) => a + b, 0);\n  return w.map((x) => x / total);\n}';
        const html = KarmaxFileView.splitHighlightedLines(hljs.highlight(src, { language: 'typescript' }).value);
        return html.map((line, i) => `<div><span class="ln">${i + 12}</span><span>${line}</span></div>`).join('');
      });
      await card(page, [], { who: 'main · a1b2c3d', where: 'Research · Files' }, { path: 'src/learn/hedge.ts', lines: 'lines 12–17', html: code });
      await page.locator('#shot-frame').screenshot({ path: path.join(OUT, `5-card-file-${scheme}.png`) });
      await context.close();

      // 6. A phone: the OS's own callout above the selection, ours under its end handle.
      ({ context, page } = await openConsole(browser, scheme, { width: 390, height: 844 }, true));
      await page.evaluate(() => { const t = document.querySelector('#ck-thread'); t.scrollTop = 0; });
      await page.evaluate(() => document.querySelector('#ck-thread .msg.agent .md-h').scrollIntoView({ block: 'center' }));
      const s3 = await select(page, { text: 'After ' }, { text: 'so the average', offset: 6 });
      await page.evaluate((s) => {
        const os = document.createElement('div');
        os.className = 'os-callout';
        os.innerHTML = '<span>Copy</span><span>Look Up</span><span>Translate</span><span>Share…</span>';
        document.body.appendChild(os);
        os.style.left = `${Math.max(8, s.box.left + s.box.width / 2 - os.offsetWidth / 2)}px`;
        os.style.top = `${s.box.top - os.offsetHeight - 14}px`;
        const cap = document.createElement('div');
        cap.className = 'os-caption'; cap.textContent = 'Dark callout: the phone’s own menu (drawn for placement)';
        document.body.appendChild(cap);
      }, s3);
      await placeMenu(page, `<button>${ICONS.copy}</button><button>${ICONS.shot}</button>`, s3.last.x, s3.last.y + 28);
      await page.screenshot({ path: path.join(OUT, `6-phone-${scheme}.png`) });
      await context.close();
    }
  } finally { await browser.close(); }
  console.log(`wrote ${OUT}`);
})();
