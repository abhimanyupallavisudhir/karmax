// Select text → Copy (as Markdown) / Screenshot (a branded card): the small
// menu beside a selection in a task's conversation or a file in Files.
// Design: design/selection-share/DESIGN.md. No application state: the console
// installs it with callbacks that say what a rendered surface is (install()).
//
// Copy turns the selected part of the page back into the Markdown it was
// rendered from (web/markdown.js stamps what the DOM alone cannot hold: TeX in
// data-tex, a fence's info string, a list's marker, a link's written target).
// A whole message or file copies its exact source. Screenshot re-renders that
// Markdown inside a card and draws it as a PNG in the browser
// (web/vendor/modern-screenshot.min.js, loaded on first use).
(() => {
  const MD = () => globalThis.KarmaxMarkdown;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ── Selection → Markdown ─────────────────────────────────────────────────
  const BLOCK_TAGS = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'PRE', 'BLOCKQUOTE', 'TABLE', 'HR',
    'DIV', 'FORM', 'DETAILS', 'SECTION', 'ARTICLE', 'FIGURE']);
  const isBlock = (node) => node.nodeType === 1 && (BLOCK_TAGS.has(node.tagName) || node.classList.contains('md-display'));
  // Characters a literal needs escaped so it does not turn into formatting again.
  const ESCAPABLE = /[\\`*_[\]~$|]/g;
  // Where an escape may go, while deciding which are needed (a private-use character).
  const MARK = '\uE000';

  const fullRange = (node) => { const range = node.ownerDocument.createRange(); range.selectNodeContents(node); return range; };
  const meets = (range, node) => { try { return range.intersectsNode(node); } catch { return false; } };
  /** The part of a text node inside `range`. */
  function clip(node, range) {
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : node.data.length;
    return node.data.slice(start, Math.max(start, end));
  }
  /** The text of `node` inside `range`, as the page shows it (math as its TeX). */
  function clippedText(node, range) {
    if (node.nodeType === 3) return meets(range, node) ? clip(node, range) : '';
    if (node.nodeType === 11) return [...node.childNodes].map((child) => clippedText(child, range)).join('');
    if (node.nodeType !== 1 || !meets(range, node)) return '';
    if (node.classList?.contains('md-math')) return node.dataset.tex || node.textContent;
    if (node.tagName === 'BR') return '\n';
    return [...node.childNodes].map((child) => clippedText(child, range)).join('');
  }
  const squash = (text) => String(text).replace(/\s+/g, ' ').trim();

  // Inline content → { md, text }: `text` is what it reads as (to check the Markdown against).
  function inline(nodes, ctx, cell = false) {
    let md = '', text = '';
    for (const node of nodes) {
      if (!meets(ctx.range, node)) continue;
      if (node.nodeType === 3) {
        const part = clip(node, ctx.range);
        md += ctx.escape ? part.replace(ESCAPABLE, `${MARK}$&`) : part;
        text += part;
        continue;
      }
      if (node.nodeType !== 1) continue;
      const el = node;
      if (el.classList.contains('md-math')) {
        // A formula is atomic: any part of it selected copies all of it.
        const tex = el.dataset.tex || el.textContent;
        md += tex; text += tex;
        continue;
      }
      if (el.tagName === 'BR') { md += cell ? '<br>' : '\n'; text += '\n'; continue; }
      if (el.tagName === 'IMG') {
        const src = el.dataset.mdSrc || el.getAttribute('src') || '';
        if (src) { md += `![${el.alt || ''}](${src})`; ctx.images?.set(src, el.currentSrc || el.src || ''); }
        text += el.alt || '';
        continue;
      }
      if (el.tagName === 'CODE') {
        const code = clippedText(el, ctx.range);
        if (!code) continue;
        const ticks = code.includes('`') ? '``' : '`';
        md += `${ticks}${ticks.length > 1 ? ' ' : ''}${code}${ticks.length > 1 ? ' ' : ''}${ticks}`;
        text += code;
        continue;
      }
      if (el.matches('mjx-container, button, .msg-copy, script, style')) continue;
      const inner = inline(el.childNodes, ctx, cell);
      text += inner.text;
      if (!inner.text.trim() && el.tagName !== 'A') { md += inner.md; continue; }
      const wrap = (mark) => {
        // Emphasis needs its marks against the words: spaces stay outside.
        const lead = inner.md.match(/^\s*/)[0], trail = inner.md.slice(lead.length).match(/\s*$/)[0];
        return `${lead}${mark}${inner.md.trim()}${mark}${trail}`;
      };
      if (el.tagName === 'STRONG' || el.tagName === 'B') md += wrap('**');
      else if (el.tagName === 'EM' || el.tagName === 'I') md += wrap('*');
      else if (el.tagName === 'DEL' || el.tagName === 'S') md += wrap('~~');
      else if (el.tagName === 'A') md += link(el, inner);
      else md += inner.md;
    }
    return { md, text };
  }

  // A link as written: [text](target), a bare address as itself, an app's own link (#12, [[wiki]]) as its text.
  function link(a, inner) {
    const target = a.dataset.mdHref ?? a.dataset.mdLocal ?? null;
    if (target === null) return inner.md; // an autolink (its text is the address) or a link the page added
    return `[${inner.md}](${target})`;
  }

  const LINE_START = /^(\s*)(#{1,6}\s|>|[-+*]\s|\d+[.)]\s|```|(?:[-*_]\s*){3,}$)/;
  /** Inline content as one paragraph's Markdown, escaped only as much as re-rendering needs. */
  // `prefix`: what stands before it on its line (a heading's `## `), checked with it.
  function paragraph(nodes, ctx, cell = false, prefix = '') {
    const plain = inline(nodes, { ...ctx, escape: false }, cell);
    if (!plain.text.trim() && !/!\[/.test(plain.md)) return { md: '', text: '' };
    // `1.` is escaped as `1\.`: a backslash escapes punctuation, not digits.
    const guard = (md) => md.split('\n').map((line) => line.replace(LINE_START, (_, space, mark) => `${space}${mark.replace(/^(\d+)(?=[.)])/, '$1\\').replace(/^(?=[^\d])/, '\\')}`)).join('\n');
    // How `md` reads once rendered where it goes: after its prefix, or in a table cell.
    const reads = (md) => {
      const template = document.createElement('template');
      template.innerHTML = MD().renderMarkdown(cell ? `| h |\n| --- |\n| ${md.replace(/\n/g, '<br>')} |` : prefix + md, { math: ctx.math });
      const where = cell ? template.content.querySelector('td') : template.content;
      return where ? squash(clippedText(where, fullRange(where))) : '';
    };
    const want = squash(plain.text);
    if (reads(plain.md) === want) return { md: plain.md.trim(), text: plain.text };
    if (!prefix && !cell && reads(guard(plain.md)) === want) return { md: guard(plain.md).trim(), text: plain.text };
    // Escaping everything reads right; keep only the escapes it needs. First by
    // kind (every `_`, every `$`), then one by one where a mark may be literal
    // (`2 * 3`, snake_case), never a delimiter's (`*literal*` keeps both).
    const marked = inline(nodes, { ...ctx, escape: true }, cell).md;
    const finish = (md) => (prefix || cell ? md : guard(md));
    const parts = marked.split(MARK);
    let keep = parts.slice(1).map(() => true);
    const build = (kept) => parts[0] + parts.slice(1).map((part, n) => (kept[n] ? '\\' : '') + part).join('');
    const fine = (kept) => reads(finish(build(kept))) === want;
    if (keep.length <= 200) {
      for (const kind of new Set(parts.slice(1).map((part) => part[0]))) {
        const without = keep.map((on, n) => on && parts[n + 1][0] !== kind);
        if (fine(without)) keep = without;
      }
      keep.forEach((on, n) => {
        if (!on) return;
        const ch = parts[n + 1][0], before = parts[n].slice(-1), after = parts[n + 1][1] || '';
        const flank = (c) => !c || /\s/.test(c);
        const literal = /[*~]/.test(ch) ? flank(before) && flank(after) : ch === '_' ? /\w/.test(before) && /\w/.test(after) : true;
        if (!literal) return;
        const without = keep.slice();
        without[n] = false;
        if (fine(without)) keep = without;
      });
    }
    return { md: finish(build(keep)).trim(), text: plain.text };
  }

  /** A container's children as Markdown blocks (strings). `tight`: an item of a tight list. */
  function blocks(container, ctx) {
    const out = [];
    let run = [];
    const flush = () => {
      if (!run.length) return;
      const { md } = paragraph(run, ctx);
      if (md) out.push({ md, lead: true });
      run = [];
    };
    for (const node of container.childNodes) {
      if (!isBlock(node)) { run.push(node); continue; }
      flush();
      if (!meets(ctx.range, node)) continue;
      for (const md of block(node, ctx)) if (md.trim()) out.push({ md });
    }
    flush();
    return out;
  }
  const joinBlocks = (parts, sep = '\n\n') => parts.map((part) => part.md).join(sep);

  function block(el, ctx) {
    const tag = el.tagName;
    if (/^H[1-6]$/.test(tag)) {
      const mark = `${'#'.repeat(Number(tag[1]))} `;
      const { md } = paragraph(el.childNodes, ctx, false, mark);
      return md ? [`${mark}${md.replace(/\n/g, ' ')}`] : [];
    }
    if (tag === 'P') return [paragraph(el.childNodes, ctx).md];
    if (tag === 'HR') return ['---'];
    if (tag === 'PRE') return [fence(el, ctx)];
    if (tag === 'UL' || tag === 'OL') return list(el, ctx);
    if (tag === 'BLOCKQUOTE') {
      const inner = joinBlocks(blocks(el, ctx));
      return inner ? [inner.split('\n').map((line) => (line ? `> ${line}` : '>')).join('\n')] : [];
    }
    if (tag === 'TABLE') return [table(el, ctx)];
    if (el.classList.contains('md-display')) return [el.dataset.tex || el.textContent];
    if (tag === 'FORM') return []; // a message form is a control, not text
    if (tag === 'LI') return [joinBlocks(blocks(el, ctx))];
    return [joinBlocks(blocks(el, ctx))];
  }

  function fence(pre, ctx) {
    const code = pre.querySelector('code') || pre;
    const text = clippedText(code, ctx.range).replace(/\n$/, '');
    if (!text) return '';
    const lang = [...pre.classList].find((name) => name.startsWith('lang-'))?.slice(5) || '';
    const info = pre.dataset.info || lang;
    const longest = Math.max(2, ...(text.match(/`+/g) || []).map((run) => run.length));
    const ticks = '`'.repeat(longest + 1);
    return `${ticks}${info}\n${text}\n${ticks}`;
  }

  function list(el, ctx) {
    const ordered = el.tagName === 'OL';
    const marker = el.dataset.marker || (ordered ? '.' : '-');
    const start = ordered ? Number.parseInt(el.getAttribute('start') || '1', 10) || 1 : 1;
    const loose = el.classList.contains('md-loose');
    const before = [], items = [];
    // Whether any of an item's own text (not its sublists') is selected.
    const ownText = (li) => [...li.childNodes].some((node) => node.nodeName !== 'UL' && node.nodeName !== 'OL' && meets(ctx.range, node)
      && squash(node.nodeType === 3 ? clip(node, ctx.range) : clippedText(node, ctx.range)));
    [...el.children].filter((child) => child.tagName === 'LI').forEach((li, index) => {
      if (!meets(ctx.range, li)) return;
      const parts = blocks(li, ctx);
      if (!parts.length) return;
      // An item whose own text is not selected (the selection starts in its
      // sublist): its sublist stands on its own, no empty item above it. In a
      // loose list too, where the item's text is a paragraph (it came out as
      // "2. - (e) …", a list inside an item's first line).
      if (!items.length && !ownText(li)) { before.push(joinBlocks(parts)); return; }
      const mark = ordered ? `${start + index}${marker} ` : `${marker} `;
      const body = joinBlocks(parts, loose ? '\n\n' : '\n');
      items.push(body.split('\n').map((line, n) => (n === 0 ? mark + line : line ? ' '.repeat(mark.length) + line : '')).join('\n'));
    });
    return [...before, ...(items.length ? [items.join(loose ? '\n\n' : '\n')] : [])];
  }

  function table(el, ctx) {
    const rows = [...el.rows];
    if (!rows.length) return '';
    const [head, ...body] = rows;
    const cells = (row, range) => [...row.cells].map((cell) => paragraph(cell.childNodes, { ...ctx, range }, true).md.replace(/\|/g, '\\|').replace(/\n/g, '<br>'));
    // The header and alignment rows always come along, whole: without them it is not a table.
    const header = [...head.cells].map((cell) => paragraph(cell.childNodes, { ...ctx, range: fullRange(cell) }, true).md.replace(/\|/g, '\\|'));
    const align = [...head.cells].map((cell) => ({ left: ':---', center: ':---:', right: '---:' }[cell.style.textAlign] || '---'));
    const lines = [`| ${header.join(' | ')} |`, `| ${align.join(' | ')} |`];
    for (const row of body) if (meets(ctx.range, row) && squash(clippedText(row, ctx.range))) lines.push(`| ${cells(row, ctx.range).join(' | ')} |`);
    return lines.join('\n');
  }

  /**
   * The selected part of one rendered surface as Markdown: `{ md, whole }`.
   * `root`: the rendered element; `kind`: markdown | plain | code; `source`:
   * its exact source, used when all of it is selected; `lang`: a code view's
   * language. `exact: false` always serializes the DOM (tests).
   */
  function rootMarkdown(range, root, { kind = 'markdown', source, lang = '', exact = true, images } = {}) {
    const all = fullRange(root);
    const clipped = range.cloneRange();
    if (clipped.compareBoundaryPoints(Range.START_TO_START, all) < 0) clipped.setStart(all.startContainer, all.startOffset);
    if (clipped.compareBoundaryPoints(Range.END_TO_END, all) > 0) clipped.setEnd(all.endContainer, all.endOffset);
    const whole = squash(clippedText(root, clipped)) === squash(clippedText(root, all));
    if (kind === 'code' && !root.querySelector('.files-line')) {
      // Plain text in one block (the file viewer's): its lines are counted, not marked.
      const before = document.createRange();
      before.setStart(root, 0);
      before.setEnd(clipped.startContainer, clipped.startOffset);
      const earlier = before.toString().split('\n');
      // A selection that starts at a line's first character keeps that line's indentation.
      const lead = /^[ \t]*$/.test(earlier.at(-1)) ? earlier.at(-1) : '';
      const text = whole && source != null ? source.replace(/\r\n?/g, '\n').replace(/\n$/, '') : (lead + clippedText(root, clipped)).replace(/\n$/, '');
      const first = whole ? 1 : earlier.length;
      const ticks = '`'.repeat(Math.max(2, ...(text.match(/`+/g) || []).map((run) => run.length)) + 1);
      return { md: `${ticks}${lang || ''}\n${text}\n${ticks}`, whole, text, lines: [first, first + text.split('\n').length - 1] };
    }
    if (kind === 'code') {
      const lines = [...root.querySelectorAll('.files-line')].filter((line) => meets(clipped, line) && clippedText(line, clipped) !== '');
      // A selection that starts at a line's first character keeps that line's indentation.
      const lineText = (line) => {
        const cell = line.querySelector('.files-lc') || line;
        const part = clippedText(cell, clipped);
        if (!cell.contains(clipped.startContainer)) return part;
        const before = document.createRange();
        before.selectNodeContents(cell);
        before.setEnd(clipped.startContainer, clipped.startOffset);
        const lead = before.toString();
        return /^[ \t]*$/.test(lead) ? lead + part : part;
      };
      const text = whole && source != null ? source.replace(/\n$/, '') : lines.map(lineText).join('\n');
      const ticks = '`'.repeat(Math.max(2, ...(text.match(/`+/g) || []).map((run) => run.length)) + 1);
      const numbers = lines.map((line) => Number(line.id?.slice(1))).filter(Boolean);
      return { md: `${ticks}${lang || ''}\n${text}\n${ticks}`, whole, text, lines: numbers.length ? [numbers[0], numbers.at(-1)] : null };
    }
    if (whole && exact && source != null) {
      // Its pictures as the page shows them, as a part's are (blocks → paragraph).
      for (const img of root.querySelectorAll('img[data-md-src]')) images?.set(img.dataset.mdSrc, img.currentSrc || img.src || '');
      return { md: String(source).replace(/\r\n?/g, '\n').trim(), whole };
    }
    if (kind === 'plain') return { md: clippedText(root, clipped).trim(), whole };
    const math = !!root.querySelector('.md-math');
    // A selection inside one table cell is that cell's text, not a table.
    const cell = clipped.commonAncestorContainer.nodeType === 1 ? clipped.commonAncestorContainer.closest?.('td, th') : clipped.commonAncestorContainer.parentElement?.closest('td, th');
    if (cell && root.contains(cell)) return { md: paragraph(cell.childNodes, { range: clipped, math, images }).md, whole };
    return { md: joinBlocks(blocks(root, { range: clipped, math, images })).replace(/\n{3,}/g, '\n\n').trim(), whole };
  }

  /** Markdown → the HTML rich editors take: the same renderer's, without its classes or stamps; math as its TeX. */
  function richHtml(markdown) {
    const template = document.createElement('template');
    template.innerHTML = MD().renderMarkdown(markdown, { math: false });
    for (const el of template.content.querySelectorAll('*')) {
      for (const attr of Array.from(el.attributes)) if (attr.name === 'class' || attr.name.startsWith('data-') || attr.name === 'loading' || attr.name === 'referrerpolicy') el.removeAttribute(attr.name);
    }
    template.content.querySelectorAll('a[href="#"]').forEach((a) => a.replaceWith(...a.childNodes));
    template.content.querySelectorAll('img:not([src])').forEach((img) => img.replaceWith(img.alt || ''));
    return template.innerHTML;
  }

  // ── Between the rendered roots: what the page shows ──────────────────────
  // A content area holds more than messages: a tool group's line, its steps,
  // a card, a note. The console names those items (install's `items`); each
  // copies as the text a reader sees there and draws as it looks. A control
  // (a button, a field), hidden or unselectable text and what a closed group
  // holds are never part of it; icons are drawn but not copied. Nothing is
  // opened or loaded to copy it: only what shows counts.
  const CONTROLS = 'button, input, select, textarea, option, [role="button"], img, script, style, template, iframe, canvas, video, audio, .sel-menu, .shot-overlay';
  const ICONISH = '[aria-hidden="true"], svg';

  /** Is an element drawn? (Not inside a closed group, `display: none`, invisible or transparent; a box-less wrapper is.) */
  function isDrawn(el) {
    if (!el.checkVisibility) return getComputedStyle(el).display !== 'none';
    return getComputedStyle(el).display === 'contents' || el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  }
  /** For one selection: is an element hidden or a control (`hidden`), is it an icon (`icon`)? Memoized per walk. */
  function looks(config) {
    const out = new Map();
    const hidden = (el) => {
      if (out.has(el)) return out.get(el);
      let gone = !!(el.matches(CONTROLS) || (config.chrome && el.matches(config.chrome)));
      if (!gone) {
        const style = getComputedStyle(el);
        gone = (style.userSelect || style.webkitUserSelect) === 'none' || !isDrawn(el);
      }
      if (!gone && el.parentElement && !el.parentElement.matches(config.areas)) gone = hidden(el.parentElement);
      out.set(el, gone);
      return gone;
    };
    const icon = (el) => !!el.closest(ICONISH);
    return { hidden, icon };
  }

  const LINE_BOX = /^(?:block|flex|grid|list-item|table|table-row|table-caption|flow-root)$/;
  /** What stands between two text nodes of an item as it reads: a new line, a field separator, a space or nothing. */
  function between(a, b, pendingSpace) {
    const range = document.createRange();
    range.setStartBefore(a);
    range.setEndAfter(b);
    let common = range.commonAncestorContainer;
    if (common.nodeType !== 1) common = common.parentElement;
    const style = getComputedStyle(common);
    if (style.display.endsWith('flex') && !style.flexDirection.startsWith('column')) return ' · ';
    for (const node of [a, b]) {
      for (let el = node.parentElement; el && el !== common; el = el.parentElement) if (LINE_BOX.test(getComputedStyle(el).display)) return '\n';
    }
    return pendingSpace ? ' ' : '';
  }

  /** A run of plain text as Markdown that reads as that text again (escapes only where needed). */
  function literal(text) {
    const p = document.createElement('p');
    p.textContent = text;
    return paragraph(p.childNodes, { range: fullRange(p), math: true }).md;
  }

  /**
   * An item's selected text as Markdown: its lines as they show (fields of a
   * row joined by " · "), preformatted text fenced. `nodes`: its text nodes
   * the walk kept, in order.
   */
  function itemMarkdown(nodes, range) {
    const blocks = [];
    let line = '', prev = null, space = false, fence = null;
    const endLine = () => { const text = line.replace(/\s+/g, ' ').trim(); if (text) blocks.push(literal(text)); line = ''; };
    const endFence = () => {
      if (!fence) return;
      const text = fence.text.replace(/^\n+|\n+$/g, '');
      const ticks = '`'.repeat(Math.max(2, ...(text.match(/`+/g) || []).map((run) => run.length)) + 1);
      if (text.trim()) blocks.push(`${ticks}\n${text}\n${ticks}`);
      fence = null;
    };
    for (const node of nodes) {
      const text = clip(node, range);
      const pre = node.parentElement.closest('pre');
      if (pre) {
        if (fence?.pre !== pre) { endLine(); endFence(); fence = { pre, text: '' }; }
        fence.text += text;
        prev = node; space = false;
        continue;
      }
      if (!text.trim()) { space ||= text.length > 0; continue; }
      if (fence) { endFence(); prev = null; }
      const sep = prev ? between(prev, node, space || /^\s/.test(text)) : '';
      if (sep === '\n') endLine();
      else if (sep === ' · ' && line.trim()) line = `${line.trimEnd()} · `;
      else line += sep;
      line += text;
      prev = node; space = /\s$/.test(text);
    }
    endLine();
    endFence();
    return blocks.join('\n');
  }

  /**
   * An item drawn for the card: a copy of the element holding only what the
   * selection shows of it (`nodes`), without controls or hidden parts; its
   * icons come along. Nothing in it links, names an id or carries data.
   */
  function itemClone(unit, nodes, range, look) {
    const keep = new Set(nodes);
    const copy = (node) => {
      if (node.nodeType === 3) return keep.has(node) ? [document.createTextNode(clip(node, range)), !!clip(node, range).trim()] : null;
      if (node.nodeType !== 1 || !meets(range, node) || look.hidden(node)) return null;
      const el = node.cloneNode(false);
      for (const name of el.getAttributeNames()) if (!['class', 'open', 'datetime', 'aria-hidden', 'style'].includes(name)) el.removeAttribute(name);
      let text = false;
      const icons = [];
      for (const child of node.childNodes) {
        if (child.nodeType === 1 && look.icon(child) && !child.matches(CONTROLS) && isDrawn(child)) {
          const icon = child.cloneNode(true);
          icon.removeAttribute?.('id');
          icons.push(icon);
          el.append(icon);
          continue;
        }
        const made = copy(child);
        if (!made) continue;
        el.append(made[0]);
        text ||= made[1];
      }
      if (!text) return null;
      // A group opened in the page whose own line is not selected: no browser-made "Details" line either.
      if (el.tagName === 'DETAILS' && !el.querySelector(':scope > summary')) {
        const summary = document.createElement('summary');
        summary.hidden = true;
        summary.style.display = 'none';
        el.prepend(summary);
      }
      if (el.tagName === 'A') {
        const span = document.createElement('span');
        span.className = `${el.className} shot-link`.trim();
        span.append(...el.childNodes);
        return [span, true];
      }
      return [el, true];
    };
    return copy(unit)?.[0] || null;
  }

  // ── Privacy: what a card's own lines (its source, who, path) may say ──────
  // Only names, numbers and titles: an address, an e-mail address or anything
  // shaped like a key or token is cut, whatever the title or path holds.
  function cardSafe(text) {
    return String(text ?? '')
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '')
      .replace(/\bwww\.\S+/gi, '')
      .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '')
      .replace(/\b(?:sk|pk|rk|ghp|gho|ghs|ghu|github_pat|xox[abpors]|glpat|AKIA|eyJ)[\w-]*[\w.-]*/g, '')
      .replace(/\b(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{24,}\b/g, '')
      .replace(/[?&][\w-]*(?:token|key|secret|sig|signature|auth|password|code)=\S*/gi, '')
      .replace(/\s{2,}/g, ' ').replace(/(?:\s*·\s*){2,}/g, ' · ').replace(/^(?:\s*·\s*)+|(?:\s*·\s*)+$/g, '').trim();
  }

  // ── Clipboard ────────────────────────────────────────────────────────────
  /** Copy Markdown with its HTML beside it. Synchronous within the click (a one-off copy event), else the async API. */
  function copyRich(markdown, html) {
    let done = false;
    const onCopy = (event) => {
      event.clipboardData.setData('text/plain', markdown);
      event.clipboardData.setData('text/html', html);
      event.preventDefault();
      done = true;
    };
    document.addEventListener('copy', onCopy, true);
    try { document.execCommand('copy'); } catch { /* not offered: the async API below */ }
    document.removeEventListener('copy', onCopy, true);
    if (done) return Promise.resolve();
    if (globalThis.ClipboardItem && navigator.clipboard?.write) {
      return navigator.clipboard.write([new ClipboardItem({
        'text/plain': new Blob([markdown], { type: 'text/plain' }), 'text/html': new Blob([html], { type: 'text/html' }) })]);
    }
    return navigator.clipboard?.writeText ? navigator.clipboard.writeText(markdown) : Promise.reject(new Error('No clipboard'));
  }

  /**
   * Put a PNG that is still being drawn on the clipboard. Safari accepts an
   * image only from a ClipboardItem made in the click itself, holding a
   * promise of the blob; Chrome and Firefox take the same, so every browser
   * goes this way. Must be called synchronously from the gesture.
   */
  function copyImage(pngPromise) {
    if (!globalThis.ClipboardItem || !navigator.clipboard?.write) return Promise.reject(new Error('This browser can’t copy images'));
    try {
      return navigator.clipboard.write([new ClipboardItem({ 'image/png': pngPromise })]);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  // ── The card ─────────────────────────────────────────────────────────────
  let screenshotLib = null;
  function loadScreenshot() {
    if (globalThis.modernScreenshot) return Promise.resolve(globalThis.modernScreenshot);
    return (screenshotLib ||= new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = '/vendor/modern-screenshot.min.js';
      script.onload = () => (globalThis.modernScreenshot ? resolve(globalThis.modernScreenshot) : reject(new Error('Screenshot library missing')));
      script.onerror = () => { screenshotLib = null; script.remove(); reject(new Error('Couldn’t load the screenshot library')); };
      document.head.appendChild(script);
    }));
  }
  function loadHighlighter() {
    if (globalThis.hljs) return Promise.resolve(globalThis.hljs);
    return globalThis.KarmaxFileView?.loadHighlighter?.() ?? Promise.resolve(null);
  }

  /** Colour a rendered block's fenced code that names a language (as Files colours code). */
  async function highlightCode(root) {
    const blocks = [...root.querySelectorAll('pre.md-code[class*="lang-"]:not(.lang-form):not(.lang-form-refused) > code:not([data-highlighted])')]
      .filter((code) => code.textContent.length <= 200_000);
    if (!blocks.length) return;
    const hljs = await loadHighlighter();
    if (!hljs) return;
    for (const code of blocks) {
      const lang = [...code.parentElement.classList].find((name) => name.startsWith('lang-')).slice(5);
      if (!hljs.getLanguage(lang) || !code.isConnected && !root.contains(code)) continue;
      try { code.innerHTML = hljs.highlight(code.textContent, { language: lang, ignoreIllegals: true }).value; } catch { continue; }
      code.dataset.highlighted = '1';
    }
  }

  const time = (ts, withTime) => {
    if (!ts) return '';
    const date = new Date(Number(ts));
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}) });
  };
  const clock = (ts) => (ts ? new Date(Number(ts)).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '');

  /**
   * The card's element for `parts` ([{ md, who, ts, user, kind, lang, lines, path }],
   * or { kind: 'item', clone, area } for what lies between messages, drawn as
   * the page draws it) with `foot` ({ who, when, where }) and `brand` ({ mark,
   * name }). Attached out of sight so the page's styles (and theme) apply; the
   * caller removes it. A card shows at most MAX_HEIGHT of a selection, so parts
   * stop being added well past it (MAX_BUILT): selecting a whole conversation
   * laid all of it out, pictures and all, to draw its first screens.
   */
  async function buildCard(parts, { foot, brand, math, typeset, images }) {
    const frame = document.createElement('div');
    frame.className = 'shot-frame';
    frame.setAttribute('aria-hidden', 'true');
    const several = parts.length > 1;
    const code = parts.find((part) => part.kind === 'code');
    const head = code?.path ? `<div class="shot-path"><span>${esc(cardSafe(code.path))}</span>${code.lines ? `<span class="shot-lines">${code.lines[0] === code.lines[1] ? `line ${code.lines[0]}` : `lines ${code.lines[0]}–${code.lines[1]}`}</span>` : ''}</div>` : '';
    // Items next to each other share one copy of the page's thread around them.
    const groups = [];
    for (const part of parts) {
      if (part.kind === 'item' && groups.at(-1)?.items && groups.at(-1).area === part.area) groups.at(-1).items.push(part);
      else groups.push(part.kind === 'item' ? { items: [part], area: part.area } : part);
    }
    const partHtml = (part, n) => {
      if (part.items) return `<div class="shot-part shot-items-part" data-group="${n}"></div>`;
      const who = several && part.who ? `<div class="shot-said">${esc(cardSafe(part.who))}${part.ts ? `<time>${esc(clock(part.ts))}</time>` : ''}</div>` : '';
      if (part.kind === 'code') {
        const first = part.lines?.[0] || 1;
        return `<div class="shot-part">${who}<div class="files-code shot-code">${part.text.split('\n').map((line, n) =>
          `<div class="shot-line"><span class="shot-ln">${first + n}</span><span class="shot-lc" data-line="${esc(line)}">${esc(line) || ' '}</span></div>`).join('')}</div></div>`;
      }
      return `<div class="shot-part">${who}<div class="msg-text md shot-body${part.user ? ' shot-user' : ''}">${MD().renderMarkdown(part.md, { math })}</div></div>`;
    };
    const brandHtml = `<div class="shot-brand">${brand?.mark ? `<img src="${esc(brand.mark)}" alt="">` : ''}<span>${esc(brand?.name || 'tavya.io')}</span></div>`;
    const footWho = [foot?.who, foot?.when].map(cardSafe).filter(Boolean).join(' · ');
    frame.innerHTML = `<div class="shot-card">${head}<div class="shot-content"></div><div class="shot-foot"><div class="shot-source">${footWho ? `<span class="shot-who">${esc(footWho)}</span>` : ''}${foot?.where ? `<span class="shot-where">${esc(cardSafe(foot.where))}</span>` : ''}</div>${brandHtml}</div></div>`;
    document.body.appendChild(frame);
    const content = frame.querySelector('.shot-content');
    // The area and whatever holds the items in it, as bare shells: the page's own rules draw them.
    const shell = (el) => { const copy = el.cloneNode(false); for (const name of copy.getAttributeNames()) if (name !== 'class') copy.removeAttribute(name); return copy; };
    for (const [n, group] of groups.entries()) {
      // Enough to fill the cut even once tables widen the card (1.5×) and formulas are typeset.
      if (content.scrollHeight > MAX_BUILT) { frame.dataset.more = '1'; break; }
      content.insertAdjacentHTML('beforeend', partHtml(group, n));
      if (!group.items) continue;
      const area = shell(group.area);
      area.classList.add('shot-items');
      const holders = new Map();
      for (const item of group.items) {
        let into = area;
        const chain = [];
        for (let el = item.root.parentElement; el && el !== group.area; el = el.parentElement) chain.unshift(el);
        for (const el of chain) {
          if (!holders.has(el)) { holders.set(el, shell(el)); into.append(holders.get(el)); }
          into = holders.get(el);
        }
        if (item.clone) into.append(item.clone);
      }
      content.querySelector(`[data-group="${n}"]`).append(area);
    }
    // A link in the card is its text: an image cannot be clicked, and its address stays private.
    frame.querySelectorAll('.shot-content a').forEach((a) => {
      const span = document.createElement('span');
      span.className = 'shot-link';
      span.append(...a.childNodes);
      a.replaceWith(span);
    });
    // Images: those the page showed (same origin) come along; anything else is its alt text.
    frame.querySelectorAll('.shot-body img').forEach((img) => {
      const shown = images?.get(img.dataset.mdSrc || img.getAttribute('src') || '') || img.getAttribute('src') || '';
      let sameOrigin = false;
      try { sameOrigin = !!shown && new URL(shown, location.href).origin === location.origin; } catch { /* not an address */ }
      if (sameOrigin) { img.src = shown; img.removeAttribute('loading'); } else img.replaceWith(document.createTextNode(img.alt || ''));
    });
    // Code coloured, then each code-view line coloured as a whole file would be.
    await highlightCode(frame);
    if (code?.lang) {
      const hljs = await loadHighlighter();
      if (hljs?.getLanguage(code.lang)) {
        const cells = [...frame.querySelectorAll('.shot-lc')];
        try {
          const lines = globalThis.KarmaxFileView.splitHighlightedLines(hljs.highlight(cells.map((cell) => cell.dataset.line).join('\n'), { language: code.lang, ignoreIllegals: true }).value);
          cells.forEach((cell, n) => { cell.innerHTML = lines[n] || ' '; });
        } catch { /* plain is fine */ }
      }
    }
    frame.querySelectorAll('[data-line]').forEach((cell) => cell.removeAttribute('data-line'));
    if (math && frame.querySelector('.md-math') && typeset) await typeset(frame);
    await Promise.all([...frame.querySelectorAll('img')].map((img) => (img.complete ? null : new Promise((done) => { img.onload = img.onerror = done; }))));
    await document.fonts?.ready;
    fitCard(frame);
    frame.querySelectorAll('.shot-source > span').forEach(shortenLine);
    return frame;
  }

  /**
   * A footer line too long for the card, shortened where it reads well rather
   * than cut mid-word by an ellipsis: at a colon (a title's subtitle goes),
   * else at the last whole word that fits, then "…".
   */
  function shortenLine(span) {
    const fits = () => span.scrollWidth <= span.clientWidth + 0.5;
    if (fits()) return;
    const full = span.textContent;
    const colon = full.indexOf(': ');
    if (colon > 0) {
      span.textContent = full.slice(0, colon);
      if (fits()) return;
    }
    const words = full.slice(0, colon > 0 ? colon : undefined).split(' ');
    while (words.length > 1) {
      words.pop();
      span.textContent = `${words.join(' ').replace(/[\s,;:·–—-]+$/, '')}…`;
      if (fits()) return;
    }
  }

  // A table may widen a card to this (CSS px) rather than wrap its headers; prose stays at 640 (styles.css .shot-card).
  const WIDE_CARD = 960;
  /**
   * Widens a laid-out card for what prose's 640 px cannot hold: a table, to its
   * natural width up to WIDE_CARD (past it, its cells wrap); then whatever still
   * cannot wrap (a row of short values, a long formula), to hold all of it. An
   * image cannot scroll, so nothing in a card is ever cut off.
   */
  function fitCard(frame) {
    const card = frame.querySelector('.shot-card');
    const content = card.querySelector('.shot-content');
    const edges = card.offsetWidth - content.clientWidth;
    let wants = 0;
    for (const table of content.querySelectorAll('.md-table')) {
      table.style.width = 'max-content';
      wants = Math.max(wants, table.getBoundingClientRect().right - content.getBoundingClientRect().left);
      table.style.width = '';
    }
    if (wants > content.clientWidth) card.style.maxWidth = `${Math.min(WIDE_CARD, Math.ceil(wants) + edges)}px`;
    const over = content.scrollWidth - content.clientWidth;
    if (over > 0) { card.style.maxWidth = 'none'; card.style.minWidth = `${card.offsetWidth + over}px`; }
  }

  // A card holds at most this much of the selection (CSS px; styles.css .shot-cut): past it, a fade.
  const MAX_HEIGHT = 4000;
  // How much of a selection a card is built from (buildCard): three times what it can show.
  const MAX_BUILT = 3 * MAX_HEIGHT;
  // Safari draws no canvas over 16 777 216 pixels (4096²): it comes out blank. A card stays under it.
  const MAX_PIXELS = 16_000_000;
  /** How densely to draw a card of `width`×`height` CSS px: 2×, or the screen's density up to 3×, but never past MAX_PIXELS. */
  function cardScale(width, height, density = globalThis.devicePixelRatio || 1) {
    const wanted = Math.max(2, Math.min(3, density));
    return width > 0 && height > 0 ? Math.min(wanted, Math.sqrt(MAX_PIXELS / (width * height))) : wanted;
  }
  /**
   * The card drawn as a PNG blob, at 2× or the screen's density (see cardScale);
   * `blob.scale` says which. The library copies every node's computed style
   * and inlines every picture into one SVG, then draws all of it: so the card
   * first loses what its cut hides (cutToShown) and its pictures are drawn
   * from copies of the size they show at (`shrink`: the console's shrinkImage).
   * A long selection took a tab past 1 GB and a minute before (task #1878).
   */
  async function drawCard(frame, { shrink } = {}) {
    const lib = await loadScreenshot();
    if (frame.querySelector('.shot-content').scrollHeight > MAX_HEIGHT || frame.dataset.more) {
      frame.classList.add('shot-cut');
      cutToShown(frame);
    }
    const scale = cardScale(frame.offsetWidth, frame.offsetHeight);
    const made = await picturesAsDrawn(frame, scale, shrink);
    try {
      const blob = await lib.domToBlob(frame, {
        scale, type: 'image/png', backgroundColor: null, timeout: 15000,
        fetch: { bypassingCache: false, placeholderImage: 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==' },
      });
      blob.scale = scale;
      return blob;
    } finally {
      made.forEach((url) => URL.revokeObjectURL(url));
    }
  }

  // What may lose its children below the cut without moving anything above it:
  // a block's flow, a column of flex items. Not a table (its columns are sized
  // by every row) nor a grid or a row: those stay whole.
  const FLOWS = /^(?:block|flow-root|list-item)$/;
  /**
   * Takes out of a cut card everything wholly below its cut (MAX_HEIGHT): it
   * would not show, yet it would be copied and drawn. The card keeps its width,
   * so what stays lays out as it did.
   */
  function cutToShown(frame) {
    const card = frame.querySelector('.shot-card');
    const content = frame.querySelector('.shot-content');
    card.style.width = `${card.getBoundingClientRect().width}px`;
    const bottom = content.getBoundingClientRect().top + MAX_HEIGHT;
    const keeps = (el) => {
      const style = getComputedStyle(el);
      return !(FLOWS.test(style.display) || (style.display.endsWith('flex') && style.flexDirection === 'column' && style.flexWrap === 'nowrap'));
    };
    const cut = (el) => {
      if (keeps(el) && el !== content) return;
      for (const child of Array.from(el.children)) { // a copy: children go as it runs
        const box = child.getBoundingClientRect();
        if (box.top >= bottom && getComputedStyle(child).position !== 'fixed') child.remove();
        else if (box.bottom > bottom) cut(child);
      }
    };
    cut(content);
  }

  /**
   * Each picture in the card drawn from a copy the size it is drawn at
   * (its box × `scale`) rather than its own: a 12 MP photo is otherwise
   * inlined whole and decoded whole. Returns the copies' addresses.
   */
  async function picturesAsDrawn(frame, scale, shrink) {
    const made = [];
    if (!shrink) return made;
    for (const img of frame.querySelectorAll('.shot-content img')) {
      const box = img.getBoundingClientRect();
      const edge = Math.ceil(Math.max(box.width, box.height) * scale);
      if (!edge || !img.naturalWidth || Math.max(img.naturalWidth, img.naturalHeight) <= edge * 1.25) continue;
      const small = await shrink(() => fetch(img.currentSrc || img.src).then((r) => (r.ok ? r.blob() : null), () => null), edge,
        (canvas) => new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', 0.92)));
      if (!small) continue;
      const url = URL.createObjectURL(small);
      made.push(url);
      // Its box stays as it was.
      img.style.width = `${box.width}px`;
      img.style.height = `${box.height}px`;
      img.src = url;
      await img.decode().catch(() => {});
    }
    return made;
  }

  // ── The menu ─────────────────────────────────────────────────────────────
  const svg = (body, size = 17) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  const ICONS = {
    copy: svg('<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'),
    shot: svg('<path d="M3 8.5A2.5 2.5 0 0 1 5.5 6h1.6l1.6-2.2h6.6L16.9 6h1.6A2.5 2.5 0 0 1 21 8.5v9a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5Z"/><circle cx="12" cy="12.8" r="3.6"/>'),
    check: svg('<path d="m5 12.5 4.5 4.5L19 7.5"/>'),
    download: svg('<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/>'),
    // The system share sheet: Share's one glyph (web/file-view.js GLYPHS).
    share: svg(globalThis.KarmaxFileView?.GLYPHS.share ?? ''),
    close: svg('<path d="M6 6l12 12"/><path d="M18 6 6 18"/>', 20),
    busy: '<span class="sel-spin" aria-hidden="true"></span>',
  };
  const MIN_CHARS = 2;

  function install(config) {
    if (install.done || typeof document === 'undefined') return;
    install.done = true;
    const touch = () => matchMedia('(pointer: coarse)').matches;
    let menu = null, shown = null, pointerDown = false, settle = 0, returnFocus = null, overlay = null;

    const editable = (node) => {
      const el = node?.nodeType === 1 ? node : node?.parentElement;
      return !!el?.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], .cm-editor, .sel-menu');
    };
    const areaOf = (node) => (node?.nodeType === 1 ? node : node?.parentElement)?.closest(config.areas) || null;
    // Where the menu and the image go: an open dialog the area is in (a modal
    // dialog is the top layer, and everything outside it inert), else the page.
    const layerOf = (area) => area?.closest('dialog[open]') || document.body;
    /** The part of the screen the menu may use: the area's visible box, so it never covers what is around it (a dialog's toolbar, the composer). */
    const boundsOf = (area) => {
      const box = area?.isConnected ? area.getBoundingClientRect() : null;
      return { top: Math.max(4, box ? box.top + 2 : 0), bottom: Math.min(innerHeight - 4, box ? box.bottom - 2 : innerHeight) };
    };
    /**
     * What `range` holds, in page order: each rendered root it touches (a
     * message, a file: `{ root, …describe(root) }`) and, between them, each
     * item's visible part (`{ kind: 'item', root: item, nodes }`). One walk
     * for Copy, Screenshot and the menu.
     */
    function pieces(range, area) {
      const parts = [], look = looks(config);
      const walk = (node) => {
        if (!meets(range, node)) return;
        if (node.nodeType === 3) {
          const unit = config.items ? node.parentElement.closest(config.items) : null;
          if (!unit || !area.contains(unit) || unit.closest(config.roots) || look.hidden(node.parentElement) || look.icon(node.parentElement)) return;
          const last = parts.at(-1);
          if (last?.kind === 'item' && last.root === unit) last.nodes.push(node);
          else parts.push({ kind: 'item', root: unit, nodes: [node] });
          return;
        }
        if (node.nodeType !== 1 || !isDrawn(node)) return;
        if (node.matches(config.roots)) {
          if (squash(clippedText(node, range))) parts.push({ root: node, ...config.describe(node) });
          return;
        }
        for (const child of node.childNodes) walk(child);
      };
      // A selection inside one root is that root's.
      const inside = (range.commonAncestorContainer.nodeType === 1 ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement)?.closest(config.roots);
      let outer = inside;
      while (outer?.parentElement?.closest(config.roots)) outer = outer.parentElement.closest(config.roots);
      walk(outer && area.contains(outer) ? outer : area);
      return parts.filter((part) => part.kind !== 'item' || part.nodes.some((node) => clip(node, range).trim()));
    }

    /** The current selection, if the menu belongs beside it. */
    function current() {
      const sel = getSelection();
      if (!sel || !sel.rangeCount || sel.isCollapsed) return null;
      const range = sel.getRangeAt(0);
      if (editable(sel.anchorNode) || editable(sel.focusNode)) return null;
      const area = areaOf(range.startContainer);
      if (!area || area !== areaOf(range.endContainer)) return null;
      if (sel.toString().replace(/\s+/g, '').length < MIN_CHARS) return null;
      const parts = pieces(range, area);
      if (!parts.length) return null;
      const forward = !(sel.focusNode === range.startContainer && sel.focusOffset === range.startOffset);
      return { range: range.cloneRange(), area, parts, forward };
    }

    function build() {
      menu = document.createElement('div');
      menu.className = 'sel-menu';
      menu.setAttribute('role', 'toolbar');
      menu.setAttribute('aria-label', 'Selection');
      menu.innerHTML = `<button type="button" class="sel-btn" data-sel="copy" title="Copy as Markdown" aria-label="Copy as Markdown">${ICONS.copy}</button>`
        + `<button type="button" class="sel-btn" data-sel="shot" title="Copy as image" aria-label="Copy as image">${ICONS.shot}</button>`;
      // Pressing a button must not clear the selection it acts on.
      menu.addEventListener('pointerdown', (event) => { if (!event.target.closest('a')) event.preventDefault(); });
      menu.addEventListener('mousedown', (event) => { if (!event.target.closest('a')) event.preventDefault(); });
      menu.addEventListener('click', (event) => {
        const button = event.target.closest('[data-sel]');
        if (!button) return;
        if (button.dataset.sel === 'copy') doCopy(button);
        else if (button.dataset.sel === 'shot') doShot(button);
      });
      menu.addEventListener('keydown', (event) => {
        const buttons = [...menu.querySelectorAll('button, a[href]')];
        const at = buttons.indexOf(document.activeElement);
        if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
          event.preventDefault();
          buttons[(at + (event.key === 'ArrowRight' ? 1 : buttons.length - 1)) % buttons.length]?.focus();
        }
      });
      document.body.appendChild(menu);
    }

    function place() {
      if (!menu || !shown) return;
      let rects;
      try { rects = [...shown.range.getClientRects()].filter((rect) => rect.width > 0 || rect.height > 0); } catch { rects = []; }
      if (!rects.length || !shown.range.startContainer.isConnected) { hide(); return; }
      const gap = touch() ? 30 : 8;
      const w = menu.offsetWidth, h = menu.offsetHeight;
      const last = rects.at(-1), first = rects[0];
      const { top, bottom } = boundsOf(shown.area);
      // Beside where the pointer let go: below the last line, or above the first for a selection made upward.
      let x = shown.forward ? last.right : first.left;
      let y = shown.forward ? last.bottom + gap : first.top - h - gap;
      if (y + h > bottom) y = first.top - h - (touch() ? 14 : gap);
      if (y < top) y = Math.max(top, Math.min(bottom - h, last.bottom + gap));
      x = Math.min(innerWidth - w - 6, Math.max(6, x - w / 2));
      const visible = rects.some((rect) => rect.bottom > top && rect.top < bottom);
      menu.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
      menu.style.visibility = visible ? '' : 'hidden';
    }

    function show(state) {
      if (!menu) build();
      const layer = layerOf(state.area);
      if (menu.parentElement !== layer) layer.appendChild(menu);
      shown = state;
      menu.hidden = false;
      menu.classList.toggle('touch', touch());
      place();
    }
    function hide() {
      if (!menu || menu.hidden) return;
      const hadFocus = menu.contains(document.activeElement);
      menu.hidden = true;
      shown = null;
      if (hadFocus) (returnFocus?.isConnected ? returnFocus : document.body).focus?.({ preventScroll: true });
      returnFocus = null;
    }
    function evaluate() {
      // The image went with the dialog it showed in (Back closed the file viewer under it).
      if (overlay && !overlay.root.isConnected) closeOverlay(false);
      if (pointerDown || overlay) return;
      const state = current();
      if (!state) { if (!menu?.contains(document.activeElement)) hide(); return; }
      show(state);
    }

    // The selection acted on: the live one if it is still there (a repaint may
    // have rebuilt the conversation under it), else the one the menu was shown for.
    const acting = () => current() || shown;

    /** The selection's Markdown, in page order (several messages: who said each; what lies between as it reads). */
    function markdownOf(state) {
      const images = new Map();
      const parts = state.parts.map((part) => (part.kind === 'item' ? { ...part, md: itemMarkdown(part.nodes, state.range) }
        : { ...part, images, ...rootMarkdown(state.range, part.root, { ...part, images }) })).filter((part) => part.md);
      const several = parts.length > 1;
      const md = parts.map((part) => (several && part.who ? `**${part.who}**${part.ts ? ` · ${time(part.ts, true)}` : ''}\n\n${part.md}` : part.md)).join('\n\n');
      return { md, parts, images };
    }

    function flash(button, ok, title) {
      const before = button.innerHTML, label = button.title;
      button.innerHTML = ok ? ICONS.check : before;
      button.classList.toggle('done', ok);
      button.classList.toggle('failed', !ok);
      if (title) button.title = title;
      setTimeout(() => { button.innerHTML = before; button.classList.remove('done', 'failed'); button.title = label; }, ok ? 1200 : 2400);
    }

    function doCopy(button) {
      const state = acting();
      if (!state) return;
      const { md } = markdownOf(state);
      const copiedFor = shown;
      copyRich(md, richHtml(md)).then(() => {
        flash(button, true);
        config.onCopied?.('markdown');
        // Gone once copied, unless a new selection has its own menu by then.
        setTimeout(() => { if (shown === copiedFor && !menu?.contains(document.activeElement)) hide(); }, 900);
      }, () => { flash(button, false, 'Couldn’t copy. Select the text and copy it with the keyboard.'); });
    }

    function doShot(button) {
      const state = acting();
      if (!state) return;
      const before = document.activeElement;
      const { parts, images } = markdownOf(state);
      button.innerHTML = ICONS.busy;
      button.disabled = true;
      const card = config.card?.(state.parts) || {};
      const look = looks(config);
      const drawn = parts.map((part) => (part.kind === 'item'
        ? { kind: 'item', area: state.area, root: part.root, clone: itemClone(part.root, part.nodes, state.range, look) }
        : { md: part.md, kind: part.kind, text: part.text, lines: part.lines, lang: part.lang, path: part.path, who: part.who, ts: part.ts, user: part.user }));
      const png = (async () => {
        const over = config.doing?.('drawing a screenshot');
        try {
          const frame = await buildCard(drawn, { foot: card.foot, brand: card.brand || config.brand?.(), math: config.math?.() ?? true, typeset: config.typeset, images });
          try { return await drawCard(frame, { shrink: config.shrink }); } finally { frame.remove(); }
        } finally { over?.(); }
      })();
      // In the click itself, for Safari (see copyImage).
      const can = canCopyImage();
      const copied = can ? copyImage(png) : Promise.reject(new Error('unsupported'));
      Promise.allSettled([png, copied]).then(([made, clip]) => {
        button.disabled = false;
        button.innerHTML = ICONS.shot;
        if (made.status !== 'fulfilled') { flash(button, false, 'Couldn’t make the image.'); return; }
        openOverlay(made.value, can ? (clip.status === 'fulfilled' ? 'copied' : 'failed') : 'unsupported', card.name, { before, area: state.area });
      });
    }

    // ── The image, large: "Copied" only once the clipboard took it ─────────
    const SAID = { copied: 'Copied', failed: 'Couldn’t copy', unsupported: 'Can’t copy images here' };
    function openOverlay(blob, outcome, name, { before, area }) {
      closeOverlay(false);
      const url = URL.createObjectURL(blob);
      const file = `${(name || 'tavya').replace(/[^\w#.-]+/g, '-').replace(/^-+|-+$/g, '') || 'tavya'}.png`;
      const shareable = touch() && !!navigator.share && !!navigator.canShare?.({ files: [new File([blob], file, { type: 'image/png' })] });
      const primary = outcome === 'copied' ? '' : ' primary';
      const root = document.createElement('div');
      // .modal-overlay: what the console's shortcuts take for a modal on <body> (they stand still behind it).
      root.className = 'shot-overlay modal-overlay';
      root.innerHTML = `<div class="shot-dialog" role="dialog" aria-modal="true" aria-labelledby="shot-status">
        <div class="shot-bar">
          <span class="shot-status ${outcome}" id="shot-status" role="status">${outcome === 'copied' ? ICONS.check : ''}${SAID[outcome]}</span>
          ${shareable ? `<button type="button" class="shot-act${primary}" data-shot="share" title="Share" aria-label="Share">${ICONS.share}<span>Share</span></button>` : ''}
          <a class="shot-act${shareable ? '' : primary}" href="${url}" download="${esc(file)}" data-shot="download" title="Download" aria-label="Download">${ICONS.download}<span>Download</span></a>
          <button type="button" class="shot-close" data-shot="close" title="Close (Esc)" aria-label="Close">${ICONS.close}</button>
        </div>
        <div class="shot-view"><img src="${url}" alt="Image of the selection"></div>
      </div>`;
      // Pressing anything here keeps the page's selection; a press on the backdrop closes.
      root.addEventListener('mousedown', (event) => { if (!event.target.closest('a, img')) event.preventDefault(); });
      // A click beside it closes it: pressed and let go on the backdrop, not a drag from inside out.
      let pressedOutside = false;
      root.addEventListener('pointerdown', (event) => { pressedOutside = event.target === root; });
      root.addEventListener('click', (event) => {
        if (event.target === root) { if (pressedOutside) closeOverlay(); return; }
        const act = event.target.closest('[data-shot]')?.dataset.shot;
        if (act === 'close') closeOverlay();
        else if (act === 'share') navigator.share({ files: [new File([blob], file, { type: 'image/png' })] }).catch(() => {});
      });
      // Shown at the size it was drawn for (it is drawn at 2× or more), never wider than the screen.
      const img = root.querySelector('.shot-view img');
      const fit = () => { if (img.naturalWidth) img.style.width = `${Math.round(img.naturalWidth / (blob.scale || 2))}px`; };
      img.addEventListener('load', fit);
      fit();
      layerOf(area).appendChild(root);
      overlay = { root, url, before, area };
      (root.querySelector('.shot-act.primary') || root.querySelector('.shot-close')).focus({ preventScroll: true });
      if (outcome === 'copied') config.onCopied?.('image');
    }
    function closeOverlay(restore = true) {
      if (!overlay) return;
      const { root, url, before, area } = overlay;
      overlay = null;
      root.remove();
      // After the image has had time to download.
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      if (!restore) return;
      // Back where it was; if that is gone or hidden meanwhile (a repaint), to the conversation it was taken from.
      const places = [before !== document.body && before, area, document.querySelector(config.areas)];
      const back = places.find((el) => el?.isConnected && isDrawn(el) && (el.focus({ preventScroll: true }), document.activeElement === el));
      if (!back) document.body.focus?.({ preventScroll: true });
    }
    /** Can this browser put an image on the clipboard at all? */
    function canCopyImage() {
      if (!globalThis.ClipboardItem || !navigator.clipboard?.write) return false;
      try { return ClipboardItem.supports ? ClipboardItem.supports('image/png') : true; } catch { return true; }
    }

    document.addEventListener('pointerdown', (event) => {
      if (overlay?.root.contains(event.target)) return;
      if (menu && !menu.hidden && menu.contains(event.target)) return;
      pointerDown = true;
      if (event.button === 0 || event.pointerType !== 'mouse') hide();
    }, true);
    const release = () => {
      if (!pointerDown) return;
      pointerDown = false;
      clearTimeout(settle);
      // After the click's own selection change (a click inside a selection collapses it).
      settle = setTimeout(evaluate, 10);
    };
    document.addEventListener('pointerup', release, true);
    // A drag that selects text and lets go on a group's line selects: the group neither opens nor closes.
    let pressedAt = null;
    document.addEventListener('pointerdown', (event) => { pressedAt = [event.clientX, event.clientY]; }, true);
    document.addEventListener('click', (event) => {
      const summary = event.target.closest?.('summary');
      const sel = getSelection();
      const dragged = pressedAt && Math.hypot(event.clientX - pressedAt[0], event.clientY - pressedAt[1]) > 4;
      if (summary && dragged && areaOf(summary) && sel && !sel.isCollapsed && sel.toString().trim()) event.preventDefault();
    }, true);
    document.addEventListener('pointercancel', release, true);
    document.addEventListener('dragend', release, true);
    document.addEventListener('selectionchange', () => {
      if (pointerDown) return;
      clearTimeout(settle);
      settle = setTimeout(evaluate, touch() ? 500 : 300);
    });
    document.addEventListener('keydown', (event) => {
      if (overlay) {
        if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); closeOverlay(); return; }
        // Focus stays in it while it shows.
        if (event.key === 'Tab') {
          const stops = [...overlay.root.querySelectorAll('button, a[href]')];
          const at = stops.indexOf(document.activeElement);
          event.preventDefault();
          const next = at < 0 ? (event.shiftKey ? stops.length - 1 : 0) : (at + (event.shiftKey ? stops.length - 1 : 1)) % stops.length;
          stops[next]?.focus();
        }
        return;
      }
      if (!menu || menu.hidden) return;
      if (event.key === 'Escape') {
        // Only the menu goes: not the dialog it sits in (a cancelled Esc closes no dialog).
        event.preventDefault();
        event.stopPropagation();
        hide();
        return;
      }
      // Tab reaches the menu while it shows; Shift+Tab and focus already elsewhere are left alone.
      if (event.key === 'Tab' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey && !menu.contains(document.activeElement)
        && !editable(document.activeElement) && menu.style.visibility !== 'hidden') {
        event.preventDefault();
        returnFocus = document.activeElement;
        menu.querySelector('.sel-btn')?.focus({ preventScroll: true });
      }
    }, true);
    // What Copy would put on the clipboard for the selection now (null: no menu for it). Tests and agents read it.
    globalThis.TavyaSelection.markdown = () => { const state = current(); return state ? markdownOf(state).md : null; };
    let frameRequest = 0;
    const follow = () => { cancelAnimationFrame(frameRequest); frameRequest = requestAnimationFrame(place); };
    document.addEventListener('scroll', follow, true);
    addEventListener('resize', follow);
  }

  globalThis.TavyaSelection = { ICONS, install, rootMarkdown, richHtml, cardSafe, copyRich, copyImage, buildCard, drawCard, cardScale, cutToShown, highlightCode, loadScreenshot };
})();
