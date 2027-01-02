// Select text → Copy as Markdown (web/selection-share.js) on real messages
// rendered by the real renderer (web/markdown.js) in Chromium. Math is shown
// typeset (its text replaced as MathJax replaces it), so its TeX must come from
// what the renderer stamped. Covers: a whole message by the DOM path re-renders
// to identical HTML (every fixture: math, tables, nested lists, code fences);
// partial lists, code, tables, math, links and emphasis; escaping; the Files
// code view; the HTML beside the Markdown; and what a card may say.
// Run: node web/selection-markdown.browser.test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { launch } = require('../tests/helpers/fake-console.cjs');

const WEB = __dirname;
const ROOT = path.join(__dirname, '..');
const { messages } = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'selection-messages.json'), 'utf8'));
const repoMarkdown = [
  ...fs.readdirSync(path.join(WEB, 'docs')).filter((f) => f.endsWith('.md')).map((f) => path.join(WEB, 'docs', f)),
  path.join(WEB, 'changelog.md'), path.join(WEB, 'about.md'), path.join(WEB, 'download.md'),
  path.join(ROOT, 'design', 'selection-share', 'DESIGN.md'),
].map((file) => ({ name: path.relative(ROOT, file), text: fs.readFileSync(file, 'utf8') }));
const corpus = [...messages, ...repoMarkdown];
const byName = (part) => messages.find((m) => m.name.includes(part)).text;

(async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage();
    page.on('pageerror', (error) => { throw error; });
    await page.setContent('<!doctype html><html><body><div id="root" class="msg-text md"></div></body></html>');
    await page.addScriptTag({ path: path.join(WEB, 'markdown.js') });
    await page.addScriptTag({ path: path.join(WEB, 'file-view.js') });
    await page.addScriptTag({ path: path.join(WEB, 'selection-share.js') });
    await page.evaluate(() => {
      // Render as the conversation does, then "typeset": MathJax replaces a formula's text with its own markup.
      window.show = (src, math = true) => {
        const root = document.getElementById('root');
        root.className = 'msg-text md';
        root.innerHTML = KarmaxMarkdown.renderMarkdown(src, { math });
        root.querySelectorAll('.md-math').forEach((span) => { span.innerHTML = '<mjx-container class="MathJax"><svg><text>x</text></svg></mjx-container>'; });
        return root;
      };
      const find = (root, needle, nth = 0) => {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let seen = 0;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const at = node.data.indexOf(needle.text ?? needle);
          if (at >= 0 && seen++ === nth) return [node, at + (needle.offset ?? 0)];
        }
        throw new Error(`no text ${JSON.stringify(needle)}`);
      };
      // Select from the start of `from` (+offset) to the start of `to` (+offset) and copy.
      window.copy = (from, to, options = {}) => {
        const root = document.getElementById('root');
        const range = document.createRange();
        range.setStart(...find(root, from));
        range.setEnd(...find(root, to));
        return TavyaSelection.rootMarkdown(range, root, { exact: false, ...options }).md;
      };
      window.copyAll = (options = {}) => {
        const root = document.getElementById('root');
        const range = document.createRange();
        range.selectNodeContents(root);
        return TavyaSelection.rootMarkdown(range, root, options).md;
      };
    });

    // ── 1. A whole message by the DOM path re-renders to identical HTML ──────
    const kinds = { math: 0, dollars: 0, table: 0, nested: 0, fence: 0 };
    for (const { name, text } of corpus) {
      const result = await page.evaluate((src) => {
        const before = KarmaxMarkdown.renderMarkdown(src, { math: true });
        show(src);
        const md = copyAll({ exact: false });
        return { before, after: KarmaxMarkdown.renderMarkdown(md, { math: true }), md };
      }, text);
      if (result.before !== result.after) {
        let at = 0;
        while (result.before[at] === result.after[at]) at++;
        assert.fail(`${name}: copying the whole message changes how it renders at ${at}:\n  was ${result.before.slice(at - 80, at + 80)}\n  now ${result.after.slice(at - 80, at + 80)}`);
      }
      if (/class="md-math/.test(result.before)) kinds.math++;
      if (/data-tex="\$/.test(result.before)) kinds.dollars++;
      if (/<table/.test(result.before)) kinds.table++;
      if (/<li>[^]*?<(ul|ol)\b/.test(result.before)) kinds.nested++;
      if (/<pre class="md-code/.test(result.before)) kinds.fence++;
    }
    for (const [kind, count] of Object.entries(kinds)) assert.ok(count > 0, `the corpus has ${kind}`);

    // A whole message with its source known copies that source exactly.
    const exact = await page.evaluate((src) => { show(src); return copyAll({ source: src }); }, byName('#44'));
    assert.equal(exact, byName('#44').trim(), 'a whole message copies its exact source');

    // ── 2. Partial selections ─────────────────────────────────────────────────
    const brief = byName('#1135');
    // From inside item 2 to inside its second sub-item: still item 2 of an ordered list, sub-items indented.
    let md = await page.evaluate((src) => { show(src); return copy({ text: 'Implement it once', offset: 13 }, { text: 'Code blocks and display', offset: 11 }); }, brief);
    assert.equal(md, '2. **once, in the shared markdown renderer**, so it covers everywhere tavya renders markdown: the conversation, review info, wiki, Files previews, to-do item bodies (#1120\'s overlay), For me, Ask Tavya, and the Android/iOS/desktop apps (they use the same web console).\n'
      + '   - Wide tables: own horizontal scroll box, sensible min column widths, no word-per-line wrapping, edge hint that more is to the right. Page body never scrolls sideways.\n'
      + '   - Code blocks', 'a cut-off item keeps its number; its sublist stays nested');
    // Starting inside a sublist: the sublist stands on its own, then the next item keeps its number.
    md = await page.evaluate((src) => { show(src); return copy({ text: 'Desktop: unchanged' }, { text: 'a browser test at', offset: 1 }); }, brief);
    assert.equal(md, '- Desktop: unchanged unless a table is genuinely wider than the column.\n- If you add a full-screen/expand view, keep it a small icon with a tooltip; no extra text.\n\n3. **Tests**: a', 'a selection from a sublist into the next item');
    // The same in a loose list (a blank line before the sublist): it came out as "2. - (e) …", a list inside an item's first line.
    const loose = '1. One.\n2. **Two** decides it:\n\n   - **(e) The Nanda passage** (l. 6). Leans short.\n   - **(g) Other evidence.** Moderate.\n3. Three.';
    md = await page.evaluate((src) => { show(src); return copy({ text: '(e) The' }, { text: 'Leans short.', offset: 12 }); }, loose);
    assert.equal(md, '- **(e) The Nanda passage** (l. 6). Leans short.', 'a sublist item of a loose list stands on its own');
    md = await page.evaluate((src) => { show(src); return copy({ text: 'decides' }, { text: 'Leans', offset: 5 }); }, loose);
    assert.equal(md, '2. decides it:\n\n   - **(e) The Nanda passage** (l. 6). Leans', 'from the item\'s own text, it stays item 2 with its sublist nested');
    // Plain text in one block (the file viewer's text files): code, its lines counted.
    const plainCode = await page.evaluate(() => {
      const root = document.getElementById('root');
      root.className = '';
      root.innerHTML = '<pre class="reader-code"></pre>';
      const pre = root.firstChild;
      pre.textContent = 'a = 1\n  b = 2\n  c = 3\nd = 4\n';
      const text = pre.firstChild, range = document.createRange();
      range.setStart(text, text.data.indexOf('b = 2'));
      range.setEnd(text, text.data.indexOf('c = 3') + 5);
      const part = TavyaSelection.rootMarkdown(range, pre, { kind: 'code', lang: 'py', source: pre.textContent });
      const all = document.createRange();
      all.selectNodeContents(pre);
      return [part, TavyaSelection.rootMarkdown(all, pre, { kind: 'code', lang: 'py', source: pre.textContent })];
    });
    assert.deepEqual([plainCode[0].md, plainCode[0].lines], ['```py\n  b = 2\n  c = 3\n```', [2, 3]], 'selected lines, indentation kept, numbered');
    assert.deepEqual([plainCode[1].md, plainCode[1].lines], ['```py\na = 1\n  b = 2\n  c = 3\nd = 4\n```', [1, 4]], 'the whole file, exactly');
    // A heading cut in half stays a heading.
    md = await page.evaluate((src) => { show(src); return copy({ text: 'request (2026', offset: 8 }, { text: 'Figure out' }); }, brief);
    assert.equal(md, '## (2026-12-01)\n\n"On mobile, tables and such can get pretty squished.', 'a cut heading stays a heading');

    // Math is atomic: a selection starting inside a formula copies all of it.
    md = await page.evaluate((src) => {
      const root = show(src);
      const formula = root.querySelectorAll('.md-math')[1]; // \(q\)
      const range = document.createRange();
      range.setStart(formula.querySelector('text').firstChild, 0);
      const end = [...formula.parentElement.childNodes].find((node) => node.nodeType === 3 && node.data.includes('while'));
      range.setEnd(end, end.data.indexOf('while') + 5);
      return TavyaSelection.rootMarkdown(range, root, { exact: false }).md;
    }, byName('#44'));
    assert.equal(md, '\\(q\\) is the reported forecast vector, while', 'a formula comes whole, as written');
    md = await page.evaluate((src) => { show(src); return copy({ text: 'For small violations' }, { text: 'So locally', offset: 2 }); }, byName('dollar delimiters'));
    assert.equal(md, 'For small violations,\n\n$$\nV(q)\\approx \\frac12\\min_{r\\in\\operatorname{conv}(\\Omega)}\n\\sum_i\\frac{(r_i-q_i)^2}{q_i(1-q_i)}.\n$$\n\nSo', 'display math between paragraphs');

    // Links keep their target as written (the page may rewrite href); emphasis keeps its marks.
    md = await page.evaluate((src) => { show(src); return copy({ text: 'violation_arbitrage.tex', offset: 10 }, { text: ', with a concise' }); }, byName('#44'));
    assert.equal(md, '[arbitrage.tex](/home/user/karmax/cfcasting-paper/app/violation_arbitrage.tex:41)', 'a partly selected link keeps its target');
    md = await page.evaluate((src) => {
      const root = show(src);
      root.querySelectorAll('a').forEach((a) => { a.href = '/api/projects/p/files/raw?task=1&path=x'; }); // as the conversation rewrites cited files
      return copy({ text: 'I added the' }, { text: ', with a concise' });
    }, byName('#44'));
    assert.equal(md, 'I added the derivation and corrected the conditional-check interpretation in [violation_arbitrage.tex](/home/user/karmax/cfcasting-paper/app/violation_arbitrage.tex:41)', 'the written target, not the page’s');
    md = await page.evaluate((src) => { show(src); return copy({ text: 'Partial copies come', offset: 8 }, { text: 'accepted' }); }, byName('#1501'));
    assert.equal(md, '- **copies come out normalized:**', 'a cut bold run keeps its marks; a cut item stays an item');
    md = await page.evaluate((src) => { show(src); return copy({ text: 'search boxes' }, { text: '$…$', offset: 3 }); }, byName('#1501'));
    assert.equal(md, '- search boxes, email and terminals shouldn\'t pick up `**` and `$…$`', 'inline code keeps its backticks');

    // A half-selected code block stays fenced, with its language and only the selected text.
    const fenced = 'Run it:\n\n```ts title=hedge.ts\nconst w = losses[0].map(() => 1);\nconst total = w.reduce((a, b) => a + b, 0);\n```\n\nDone.';
    md = await page.evaluate((src) => { show(src); return copy({ text: 'Run it' }, { text: 'const total', offset: 5 }); }, fenced);
    assert.equal(md, 'Run it:\n\n```ts title=hedge.ts\nconst w = losses[0].map(() => 1);\nconst\n```', 'a cut code block stays fenced, info string and all');
    md = await page.evaluate((src) => { show(src); return copy({ text: 'losses[0]' }, { text: '=> 1);', offset: 2 }); }, fenced);
    assert.equal(md, '```ts title=hedge.ts\nlosses[0].map(() =>\n```', 'a selection inside one code block');

    // Tables: header and alignment rows always; selected rows; one cell alone is its text.
    const tabled = '| Rounds | Bound | Measured |\n| ---: | :---: | --- |\n| 100 | **0.30** | 0.21 |\n| 10 000 | 0.03 | 0.02 \\| est. |\n| 1e6 | 0.003 | — |';
    md = await page.evaluate((src) => { show(src); return copy({ text: '0.30', offset: 2 }, { text: '0.02', offset: 4 }); }, tabled);
    assert.equal(md, '| Rounds | Bound | Measured |\n| ---: | :---: | --- |\n|  | **30** | 0.21 |\n| 10 000 | 0.03 | 0.02 |', 'rows cut to the selection under the whole header');
    md = await page.evaluate((src) => { show(src); return copy({ text: '0.02 | est.', offset: 0 }, { text: '0.02 | est.', offset: 11 }); }, tabled);
    assert.equal(md, '0.02 | est.', 'inside one cell: its text, not a table');

    // A literal that would otherwise turn into formatting is escaped; ordinary text is not.
    md = await page.evaluate(() => { show('Use 2 \\* 3 and \\*literal\\* stars, snake_case_names and $5 or $10.'); return copy({ text: 'Use' }, { text: '$10', offset: 4 }); });
    assert.equal(md, 'Use 2 * 3 and \\*literal\\* stars, snake_case_names and $5 or $10.', 'escaped only because re-rendering needs it');
    assert.equal(await page.evaluate((src) => KarmaxMarkdown.renderMarkdown(src, { math: true }), md), await page.evaluate(() => KarmaxMarkdown.renderMarkdown('Use 2 \\* 3 and \\*literal\\* stars, snake_case_names and $5 or $10.', { math: true })));
    md = await page.evaluate(() => { show('1\\. not a list, # not a heading'); return copyAll({ exact: false }); });
    assert.equal(md, '1\\. not a list, # not a heading', 'a paragraph that would read as a list is escaped');

    // Blockquotes, rules and a list marker other than `-`.
    md = await page.evaluate(() => { show('> quoted **text**\n> more\n\n---\n\n* one\n* two'); return copyAll({ exact: false }); });
    assert.equal(md, '> quoted **text**\n> more\n\n---\n\n* one\n* two');

    // Markdown rendering off: the text as shown.
    md = await page.evaluate(() => {
      const root = document.getElementById('root');
      root.className = 'msg-text';
      root.textContent = 'plain **text**\nsecond line';
      const range = document.createRange(); range.setStart(root.firstChild, 6); range.setEnd(root.firstChild, 21);
      return TavyaSelection.rootMarkdown(range, root, { kind: 'plain' }).md;
    });
    assert.equal(md, '**text**\nsecond', 'a plain message copies its text');

    // ── 3. Files' code view: the selected lines, fenced in the file's language ──
    const code = await page.evaluate(() => {
      const root = document.getElementById('root');
      root.className = 'files-content files-source-view';
      const lines = ['export function hedge(eta: number) {', '  const w = [1, 1];', '  return w;', '}'];
      root.innerHTML = `<div class="files-code">${lines.map((line, i) => `<div class="files-line" id="L${i + 1}"><span class="files-lnc"><a class="files-ln" data-line="${i + 1}"></a></span><span class="files-lc">${line}</span></div>`).join('')}</div>`;
      const range = document.createRange();
      range.setStart(root.querySelector('#L2 .files-lc').firstChild, 2);
      range.setEnd(root.querySelector('#L3 .files-lc').firstChild, 11);
      const part = TavyaSelection.rootMarkdown(range, root, { kind: 'code', lang: 'typescript', source: `${lines.join('\n')}\n` });
      const mid = document.createRange();
      mid.setStart(root.querySelector('#L2 .files-lc').firstChild, 8);
      mid.setEnd(root.querySelector('#L3 .files-lc').firstChild, 11);
      const middle = TavyaSelection.rootMarkdown(mid, root, { kind: 'code', lang: 'typescript' }).md;
      const all = document.createRange(); all.selectNodeContents(root);
      return { part, middle, whole: TavyaSelection.rootMarkdown(all, root, { kind: 'code', lang: 'typescript', source: `${lines.join('\n')}\n` }) };
    });
    assert.equal(code.part.md, '```typescript\n  const w = [1, 1];\n  return w;\n```', 'from a line\'s first character: the line, indented');
    assert.equal(code.middle, '```typescript\nw = [1, 1];\n  return w;\n```', 'from inside a line: what was selected');
    assert.deepEqual(code.part.lines, [2, 3]);
    assert.equal(code.whole.md, '```typescript\nexport function hedge(eta: number) {\n  const w = [1, 1];\n  return w;\n}\n```');

    // ── 4. The HTML beside the Markdown: plain semantic HTML, math as TeX ─────
    const html = await page.evaluate(() => TavyaSelection.richHtml('## Bound\n\n1. **Pick** $\\eta$ from [the paper](https://example.org/p)\n\n```ts\nconst x = 1;\n```'));
    assert.equal(html, '<h2>Bound</h2>\n<ol><li><strong>Pick</strong> $\\eta$ from <a href="https://example.org/p" target="_blank" rel="noopener noreferrer">the paper</a></li></ol>\n<pre><code>const x = 1;</code></pre>');

    // ── 5. A card says only names, numbers and titles: never an address, e-mail or token ──
    const safe = await page.evaluate(() => [
      'Research · #12 Fix https://example.com/x?token=abc123 for bob@example.com',
      'Deploy with key sk-proj-AbCdEf1234567890xyz now',
      'Rotate ghp_0123456789abcdefABCDEF0123456789abcd',
      'See www.example.org/page and /api/files/raw?path=x&token=s3cr3t',
      'Plain title · #7 Online learning notes',
    ].map((text) => TavyaSelection.cardSafe(text)));
    assert.deepEqual(safe, ['Research · #12 Fix for', 'Deploy with key now', 'Rotate', 'See and /api/files/raw?path=x', 'Plain title · #7 Online learning notes']);
  } finally {
    await browser.close();
  }
  console.log('selection markdown: ok');
})().catch((error) => { console.error(error); process.exit(1); });
