// Shared by the console and public conversation reader. No application state.
(() => {
  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // A compact, dependency-free Markdown renderer. It escapes first (untrusted
  // agent/user text), then applies a small, common subset: fenced + inline code,
  // headings, lists, blockquotes, rules, bold/italic/strike, links, and — when
  // math is on — $…$ / $$…$$ and \(…\) / \[…\] spans left intact for MathJax to
  // typeset. Code and math are stashed up front so inline formatting can't
  // corrupt their contents. Inline math follows Pandoc's rules: it may wrap onto
  // the next line but never crosses a blank one, `$` opens only before a
  // non-space and closes only after one (and not before a digit, so "$5 and $10"
  // stay prices), and `\$` is a literal dollar;
  // the single stash is restored once at the end (nested blocks recurse through
  // mdBlocks, never renderMarkdown, so indices never clash).
  function renderMarkdown(src, opts = {}) {
    const withMath = !!opts.math;
    const stash = [];
    const keep = (html) => `\u0000${stash.push(html) - 1}\u0000`;
    const source = String(src ?? '').replace(/\r\n?/g, '\n');
    let s = source;
    // Fenced code blocks first (a blank line around the placeholder keeps it its
    // own block).
    // A fence's language becomes a class (`lang-form` is a message form, below).
    s = s.replace(/```([^\n]*)\n([\s\S]*?)```/g, (_, info, body) => {
      const lang = String(info).trim().split(/\s+/)[0].toLowerCase().replace(/[^a-z0-9-]/g, '');
      // An info string the class cannot hold (`ts title=x`, `TS`) rides along for Copy (web/selection-share.js).
      const whole = String(info).trim();
      return `\n${keep(`<pre class="md-code${lang ? ` lang-${lang}` : ''}"${whole && whole !== lang ? ` data-info="${esc(whole)}"` : ''}><code>${esc(body.replace(/\n$/, ''))}</code></pre>`)}\n`;
    });
    // Display math is a line of its own that scrolls sideways when too wide.
    // Each formula keeps its TeX as written in data-tex: typesetting replaces its text, and Copy needs it back.
    if (withMath) s = s.replace(/\$\$([\s\S]+?)\$\$/g, (tex, body) => keep(`<span class="md-math md-display md-scroll" data-tex="${esc(tex)}">$$${esc(body)}$$</span>`));
    if (withMath) s = s.replace(/\\\[([\s\S]+?)\\\]/g, (tex, body) => keep(`<span class="md-math md-display md-scroll" data-tex="${esc(tex)}">\\[${esc(body)}\\]</span>`));
    s = s.replace(/`([^`\n]+)`/g, (_, body) => keep(`<code class="md-inline">${esc(body)}</code>`));
    // A line break inside inline math, but not a blank line (a paragraph break).
    const softBreak = String.raw`\\?\n(?![ \t]*\n)`;
    if (withMath) s = s.replace(new RegExp(String.raw`(?<!\\)\$(?![\s$])((?:\\[^\n]|[^\\$\n]|${softBreak})+?)(?<!\s)\$(?!\d)`, 'g'),
      (tex, body) => keep(`<span class="md-math" data-tex="${esc(tex)}">$${esc(body)}$</span>`));
    if (withMath) s = s.replace(new RegExp(String.raw`\\\(((?:[^\n]|${softBreak})+?)\\\)`, 'g'),
      (tex, body) => keep(`<span class="md-math" data-tex="${esc(tex)}">\\(${esc(body)}\\)</span>`));
    let html = mdBlocks(s, stash);
    html = html.replace(/\u0000(\d+)\u0000/g, (_, n) => stash[Number(n)] ?? '');
    return sanitizeMarkdownHtml(html, source);
  }

  // Parse the renderer's output in a detached fragment before it becomes part of
  // the page. Besides enforcing the renderer's small element/attribute allowlist,
  // this makes the browser repair and close any accidentally malformed formatting
  // tags *inside this message*. Formatting-element recovery can otherwise carry an
  // unclosed <strong>/<em> through later siblings, affecting subsequent messages
  // and even controls outside the conversation. Raw message text was escaped
  // before rendering; if the allowlist ever fails, fall back to escaped text.
  function sanitizeMarkdownHtml(html, source) {
    if (typeof document === 'undefined' || !document.createElement) return html;
    const fallback = () => esc(source).replace(/\n/g, '<br>');
    try {
      const template = document.createElement('template');
      template.innerHTML = html;
      const allowedTags = new Set([
        'A', 'BLOCKQUOTE', 'BR', 'CODE', 'DEL', 'DIV', 'EM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
        'HR', 'IMG', 'LI', 'OL', 'P', 'PRE', 'SPAN', 'STRONG', 'TABLE', 'TBODY', 'TD', 'TH',
        'THEAD', 'TR', 'UL',
      ]);
      for (const el of template.content.querySelectorAll('*')) {
        if (!allowedTags.has(el.tagName)) return fallback();
        for (const attr of [...el.attributes]) {
          const name = attr.name.toLowerCase();
          const value = attr.value;
          if (name === 'class') continue;
          if (el.tagName === 'A' && name === 'href') {
            if (!/^(?:https?:|mailto:|\/|#)/i.test(value)) return fallback();
            continue;
          }
          if (el.tagName === 'A' && name === 'target' && value === '_blank') continue;
          if (el.tagName === 'A' && name === 'rel' && value === 'noopener noreferrer') continue;
          if (el.tagName === 'A' && (name === 'data-md-local' || name === 'data-md-href')) continue;
          // What Copy needs that the markup does not hold (web/selection-share.js).
          if ((el.tagName === 'SPAN' && name === 'data-tex') || (el.tagName === 'PRE' && name === 'data-info')) continue;
          if ((el.tagName === 'UL' || el.tagName === 'OL') && name === 'data-marker' && /^[*+)]$/.test(value)) continue;
          // Images: web addresses load directly (no referrer); anything else
          // rides in data-md-src for the page showing it to resolve, else none shows.
          if (el.tagName === 'IMG' && name === 'src' && /^https?:\/\//i.test(value)) continue;
          if (el.tagName === 'IMG' && (name === 'alt' || name === 'title' || name === 'data-md-src')) continue;
          if (el.tagName === 'IMG' && name === 'loading' && value === 'lazy') continue;
          if (el.tagName === 'IMG' && name === 'referrerpolicy' && value === 'no-referrer') continue;
          if (el.tagName === 'OL' && name === 'start' && /^-?\d+$/.test(value)) continue;
          if ((el.tagName === 'TH' || el.tagName === 'TD') && name === 'style'
            && /^text-align:\s*(?:left|center|right);?$/i.test(value)) continue;
          return fallback();
        }
      }
      return template.innerHTML;
    } catch {
      return fallback();
    }
  }

  function mdBlocks(s, stash) {
    const lines = s.split('\n');
    const out = [];
    const bullet = /^\s*([-*+]|\d+[.)])\s+/;
    const rule = /^\s*([-*_])(\s*\1){2,}\s*$/;
    // A GFM pipe table: a header row followed by a |---|:--:| delimiter row.
    const isTableStart = (idx) => idx + 1 < lines.length && lines[idx].includes('|')
      && mdIsDelimiterRow(lines[idx + 1]) && mdSplitRow(lines[idx]).length > 1;
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (/^\s*$/.test(line)) { i++; continue; }
      let m;
      if ((m = /^(#{1,6})\s+(.*)$/.exec(line))) {
        out.push(`<h${m[1].length} class="md-h">${mdInline(m[2].trim())}</h${m[1].length}>`);
        i++; continue;
      }
      if (rule.test(line)) { out.push('<hr class="md-hr"/>'); i++; continue; }
      if (/^\s*>\s?/.test(line)) {
        const buf = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^\s*>\s?/, '')); i++; }
        out.push(`<blockquote class="md-quote">${mdBlocks(buf.join('\n'), stash)}</blockquote>`);
        continue;
      }
      if (bullet.test(line)) {
        const { html, next } = mdParseList(lines, i, stash);
        out.push(html);
        i = next;
        continue;
      }
      if (isTableStart(i)) {
        const headers = mdSplitRow(lines[i]);
        const aligns = mdSplitRow(lines[i + 1]).map(mdCellAlign);
        i += 2;
        const rows = [];
        while (i < lines.length && !/^\s*$/.test(lines[i]) && lines[i].includes('|') && !mdIsDelimiterRow(lines[i])) {
          rows.push(mdSplitRow(lines[i])); i++;
        }
        // A column of short values keeps each on one line (md-nowrap); a column of
        // prose wraps, but never narrower than a readable line (CSS). Together they
        // keep a wide table at its natural width, scrolling in its own box, instead
        // of squeezing every cell to a word per line on a phone.
        const short = headers.map((h, x) => [h, ...rows.map((r) => r[x] || '')].every(mdIsShortCell));
        const attrs = (x) => `${short[x] ? ' class="md-nowrap"' : ''}${aligns[x] ? ` style="text-align:${aligns[x]}"` : ''}`;
        // A cell is one line of source, so `<br>` is how it holds several (as on GitHub).
        const cell = (text) => mdInline(text).replace(/&lt;br\s*\/?&gt;/gi, '<br>');
        const head = `<thead><tr>${headers.map((h, x) => `<th${attrs(x)}>${cell(h)}</th>`).join('')}</tr></thead>`;
        const body = rows.length
          ? `<tbody>${rows.map((r) => `<tr>${headers.map((_, x) => `<td${attrs(x)}>${cell(r[x] || '')}</td>`).join('')}</tr>`).join('')}</tbody>`
          : '';
        out.push(`<div class="md-scroll md-table-scroll"><table class="md-table">${head}${body}</table></div>`);
        continue;
      }
      const buf = [line];
      i++;
      while (i < lines.length && !/^\s*$/.test(lines[i]) && !/^(#{1,6})\s+/.test(lines[i])
        && !bullet.test(lines[i]) && !/^\s*>\s?/.test(lines[i]) && !rule.test(lines[i]) && !isTableStart(i)) {
        buf.push(lines[i]); i++;
      }
      const joined = buf.join('\n');
      const sole = /^\u0000(\d+)\u0000$/.exec(joined.trim());
      if (sole) { out.push(joined.trim()); continue; } // a lone code/display-math block: no wrapping <p>
      out.push(`<p class="md-p">${mdInline(joined).replace(/\n/g, '<br>')}</p>`);
    }
    return out.join('\n');
  }

  // One list-item line: leading indent, the marker (bullet or `N.`/`N)`), the gap
  // after it, and the item's first-line content.
  const MD_ITEM = /^([ \t]*)([-*+]|\d+[.)])([ \t]+)(.*)$/;
  const mdListKind = (marker) => (/^\d/.test(marker) ? 'ol' : 'ul');
  // Leading-whitespace width of a line (a tab counts as 4 columns).
  function mdIndent(line) {
    let w = 0;
    for (const c of line) { if (c === ' ') w++; else if (c === '\t') w += 4; else break; }
    return w;
  }

  // Parse a bullet/number list starting at lines[start]; returns { html, next }.
  // This is deliberately thorough because loose lists are where naive renderers
  // break: blank lines between items must NOT split one list into many one-item
  // lists (that is the classic bug where every ordered item shows "1."). It also
  // honours an arbitrary ordered start value (start=N), nested sublists by
  // indentation, and multi-line / multi-paragraph item bodies.
  function mdParseList(lines, start, stash) {
    const first = MD_ITEM.exec(lines[start]);
    const baseIndent = mdIndent(lines[start]);
    const kind = mdListKind(first[2]);
    const startNum = kind === 'ol' ? parseInt(first[2], 10) : 1;

    // Extent of the whole list block: sibling markers at this indent, their more-
    // indented continuation/nested lines, and interior blank lines (a blank counts
    // as interior only when a later line resumes the list).
    let end = start + 1;
    while (end < lines.length) {
      const line = lines[end];
      if (/^\s*$/.test(line)) {
        let j = end;
        while (j < lines.length && /^\s*$/.test(lines[j])) j++;
        if (j >= lines.length) break;
        const nm = MD_ITEM.exec(lines[j]);
        const sameList = nm && mdIndent(lines[j]) === baseIndent && mdListKind(nm[2]) === kind;
        const deeper = mdIndent(lines[j]) > baseIndent;
        if (sameList || deeper) { end = j; continue; }
        break;
      }
      const m = MD_ITEM.exec(line);
      if (m && mdIndent(line) === baseIndent) {
        if (mdListKind(m[2]) !== kind) break; // a switch of marker type starts a new list
        end++; continue;
      }
      if (mdIndent(line) > baseIndent) { end++; continue; } // continuation / nested
      break; // a dedented, non-item line ends the list
    }

    // A list is "loose" if any blank line falls inside its extent — CommonMark then
    // wraps each item's text in a paragraph; we mirror that with extra spacing.
    let loose = false;
    for (let k = start; k < end - 1; k++) { if (/^\s*$/.test(lines[k])) { loose = true; break; } }

    // Split the extent into items at each sibling marker; dedent each item's body
    // by its own content indent so nested markup parses at the right level.
    const items = [];
    let k = start;
    while (k < end) {
      const m = MD_ITEM.exec(lines[k]);
      if (!(m && mdIndent(lines[k]) === baseIndent && mdListKind(m[2]) === kind)) { k++; continue; }
      const contentIndent = m[1].length + m[2].length + m[3].length;
      const body = [m[4]];
      k++;
      while (k < end) {
        const sib = MD_ITEM.exec(lines[k]);
        if (sib && mdIndent(lines[k]) === baseIndent && mdListKind(sib[2]) === kind) break;
        body.push(/^\s*$/.test(lines[k]) ? '' : lines[k].slice(contentIndent));
        k++;
      }
      items.push(body.join('\n').replace(/\s+$/, ''));
    }

    // Render each item. A loose list wraps every item body in paragraphs (via
    // mdBlocks). In a tight list, a plain item renders inline; one that carries a
    // nested sublist keeps its lead text inline and parses only the sublist as a
    // block, so tight lists don't sprout stray paragraph margins.
    const li = items.map((text) => {
      const rows = text.split('\n');
      if (loose) return `<li>${mdBlocks(text, stash)}</li>`;
      const cut = rows.findIndex((l, x) => x > 0 && MD_ITEM.test(l));
      if (cut > 0) {
        const lead = rows.slice(0, cut).join('\n').trim();
        const rest = rows.slice(cut).join('\n');
        const leadHtml = lead ? mdInline(lead).replace(/\n/g, '<br>') : '';
        return `<li>${leadHtml}${leadHtml ? '\n' : ''}${mdBlocks(rest, stash)}</li>`;
      }
      return `<li>${mdInline(text).replace(/\n/g, '<br>')}</li>`;
    }).join('');

    // A marker other than `-` / `1.` is kept for Copy.
    const marker = kind === 'ol' ? first[2].slice(-1) : first[2];
    const attr = `${kind === 'ol' && startNum !== 1 ? ` start="${startNum}"` : ''}${marker === '*' || marker === '+' || marker === ')' ? ` data-marker="${marker}"` : ''}`;
    return { html: `<${kind} class="md-list${loose ? ' md-loose' : ''}"${attr}>${li}</${kind}>`, next: end };
  }

  // Split one pipe-table row into trimmed cells, tolerating optional leading and
  // trailing pipes and backslash-escaped `\|` inside a cell.
  function mdSplitRow(line) {
    const s = line.trim().replace(/^\|/, '').replace(/\|$/, '');
    const cells = [];
    let cur = '';
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue; }
      if (s[i] === '|') { cells.push(cur.trim()); cur = ''; continue; }
      cur += s[i];
    }
    cells.push(cur.trim());
    return cells;
  }

  // The row under a table header: every cell is dashes with optional alignment
  // colons (`---`, `:--`, `--:`, `:-:`). The pipe requirement keeps a bare `---`
  // (a horizontal rule) from being mistaken for a one-column delimiter.
  function mdIsDelimiterRow(line) {
    if (!line.includes('|') || !line.includes('-')) return false;
    const cells = mdSplitRow(line);
    return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
  }

  // Whether a cell is short enough to stay on one line: its longest line, without
  // link targets or emphasis marks, reads in at most 28 characters.
  function mdIsShortCell(text) {
    return String(text).split(/<br\s*\/?>/i).every((line) => line
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`~]/g, '').trim().length <= 28);
  }

  function mdCellAlign(cell) {
    const s = cell.trim();
    const left = s.startsWith(':');
    const right = s.endsWith(':');
    return left && right ? 'center' : right ? 'right' : left ? 'left' : '';
  }

  // Inline formatting over already-block-split text. Escaping happens here so the
  // stash placeholders (bare digits) survive untouched.
  function mdInline(t) {
    let x = esc(t);
    // Backslash escapes: stash the escaped punctuation (as \u0001N\u0001) so the
    // emphasis/link passes treat it as a literal, then restore it at the very end.
    const lit = [];
    x = x.replace(/\\([\\`*_{}[\]()#+\-.!~|>$])/g, (_, ch) => `\u0001${lit.push(ch) - 1}\u0001`);
    // Generated anchors must not go through the emphasis regexes: doing so lets
    // Markdown punctuation in a URL rewrite the generated href attribute. Keep
    // each complete anchor behind an opaque placeholder until formatting is done.
    const links = [];
    const keepLink = (html) => `\u0002${links.push(html) - 1}\u0002`;
    const format = (value) => {
      let out = value;
      out = out.replace(/\*\*\*([^\s](?:[\s\S]*?[^\s])??)\*\*\*/g, '<strong><em>$1</em></strong>');
      out = out.replace(/___([^\s](?:[\s\S]*?[^\s])??)___/g, '<strong><em>$1</em></strong>');
      out = out.replace(/\*\*([^\s](?:[\s\S]*?[^\s])??)\*\*/g, '<strong>$1</strong>');
      out = out.replace(/__([^\s](?:[\s\S]*?[^\s])??)__/g, '<strong>$1</strong>');
      out = out.replace(/(^|[^*])\*([^\s*][^*]*?)\*(?!\*)/g, '$1<em>$2</em>');
      out = out.replace(/(^|[^_\w])_([^\s_][^_]*?)_(?![_\w])/g, '$1<em>$2</em>');
      return out.replace(/~~([\s\S]+?)~~/g, '<del>$1</del>');
    };
    // Inline links [text](url "optional title") — safe schemes only; the title is
    // dropped. Runs before autolinking so a bare URL inside a link is left alone.
    // A target without a leading URI scheme (so `javascript:`/`data:` are
    // neutralised, while an editor suffix like `file.ts:12` remains local) rides in
    // data-md-local so an in-app resolver (e.g. the wiki view) can route it to a
    // page, while it stays inert (href="#") everywhere else.
    // Images ![alt](src "title"): before links, which would take their brackets.
    // A web address loads as is; a relative path (the file beside a README, a
    // wiki page's image, a screenshot in an agent's world) waits in data-md-src
    // for the page to resolve; any other scheme shows only its alt text.
    x = x.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;(.*?)&quot;)?\s*\)/g, (_, alt, src, title) => {
      const titled = title ? ` title="${title}"` : '';
      if (/^https?:\/\//i.test(src)) return keepLink(`<img src="${src}" alt="${alt}"${titled} loading="lazy" referrerpolicy="no-referrer">`);
      if (!/^[a-z][a-z0-9+.-]*:/i.test(src) && !src.startsWith('//')) return keepLink(`<img data-md-src="${src}" alt="${alt}"${titled} loading="lazy">`);
      return alt;
    });
    x = x.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+[^)]*)?\)/g, (_, txt, href) => {
      // data-md-href keeps the target as written: pages rewrite href (task links, cited files), Copy wants the source.
      if (/^(https?:|mailto:|\/)/i.test(href))
        return keepLink(`<a href="${href}" data-md-href="${href}" target="_blank" rel="noopener noreferrer">${format(txt)}</a>`);
      if (href[0] === '#') return keepLink(`<a href="${href}" data-md-href="${href}">${format(txt)}</a>`);
      if (!/^[a-z][a-z0-9+.-]*:/i.test(href)) return keepLink(`<a href="#" data-md-local="${href}">${format(txt)}</a>`);
      return keepLink(`<a href="#" data-md-href="${href}" target="_blank" rel="noopener noreferrer">${format(txt)}</a>`);
    });
    // Autolink bare http(s) URLs (explicit links are opaque placeholders now).
    // A closing emphasis marker adjacent to the URL belongs to the surrounding
    // Markdown when the matching opener occurs before it. Strip that delimiter
    // first, then ordinary sentence punctuation, and keep both outside the anchor.
    x = x.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (whole, pre, matchedUrl, offset, input) => {
      let url = matchedUrl;
      let markdownTail = '';
      const marker = (url.match(/(\*{1,3}|_{1,3}|~~)$/) || [])[1];
      const before = input.slice(0, offset + pre.length);
      if (marker && before.includes(marker)) {
        url = url.slice(0, -marker.length);
        markdownTail = marker;
      }
      const tail = (url.match(/[.,;:!?]+$/) || [''])[0];
      const bare = url.slice(0, url.length - tail.length);
      return `${pre}${keepLink(`<a href="${bare}" target="_blank" rel="noopener noreferrer">${bare}</a>`)}${tail}${markdownTail}`;
    });
    x = format(x);
    x = x.replace(/\u0002(\d+)\u0002/g, (_, n) => links[Number(n)] ?? '');
    x = x.replace(/\u0001(\d+)\u0001/g, (_, n) => lit[Number(n)]);
    return x;
  }

  // MathJax is loaded lazily from a CDN the first time a rendered message actually
  // contains math, and only while the flag is on. If it can't load (offline), the
  // raw $…$ simply stays visible — a graceful, non-fatal degradation.
  //
  // Every file comes from one pinned release and is integrity-checked: the entry
  // bundle here, and whatever MathJax's own loader fetches later (ui/safe, TeX
  // extensions pulled in by autoload or \require) through `loader.require`, which
  // refuses any file this table does not pin. Regenerate the table with
  // `node scripts/mathjax-integrity.mjs` when the release changes.
  const MATHJAX_ROOT = 'https://cdn.jsdelivr.net/npm/mathjax@3.2.2/es5/';
  const MATHJAX_INTEGRITY = {
    'tex-svg': 'sha384-KKWa9jJ1MZvssLeOoXG6FiOAZfAgmzsIIfw8BXwI9+kYm0lPCbC6yTQPBC00F1/L',
    'a11y/assistive-mml': 'sha384-qSxBwhwvtvRyFQg5tIdeWHfceQdw8SyGOF6mQJlXrR2xIkv0MhdNVoQ47EjFLHK7',
    'input/tex/extensions/action': 'sha384-PY+ttyB5xUWU3vWZAgp/O8oPFVbYUe02ASBZxCu2RQ4EAccyrmJCHmUjy+LwhLbT',
    'input/tex/extensions/all-packages': 'sha384-5jv4tuho7ZYU9LpjRU7iBQHU8semS1AWEA+8xD86BZiJGK2aqVlvfCIm8LsCjb/d',
    'input/tex/extensions/ams': 'sha384-VkLIFB4IrvgzmtOf8Q13gM/lTJnF91FOfAZXcfUkDY94FnbBPbVU3cyhESqBzNa/',
    'input/tex/extensions/amscd': 'sha384-es5T1F+CeXLEJNCY8oyWXCMMF3OG3XZkjm9NaKsH0VsvKJ5KIv0+UzLsXVT8SuAw',
    'input/tex/extensions/autoload': 'sha384-byPhdtsMhI2d4TAdqfk01YEcjXqT5v/xk5fEHEmvhpqGsa5nVzMGQnlqQeq9R4G0',
    'input/tex/extensions/bbox': 'sha384-I4gnUmwoHTR+/u+XafWkn/T0em8dkv0APufIvx99glfdWavSFpndWwIogE63diS+',
    'input/tex/extensions/boldsymbol': 'sha384-m7IgUOndpCawN1qQw/yHbl8Owz0gCZWtO23dTNqPARGk/v54JLqLIG88NbzJkdZf',
    'input/tex/extensions/braket': 'sha384-zKoj5hkO1udEwbNQwB8VS5s52sy4MPkoJrB2OtKfnEVG+4BwxBG+LXwTI06Tb4i8',
    'input/tex/extensions/bussproofs': 'sha384-hjII5qg0Sq5FqXnLGU2bOf5jXtd3mM3U1rsI7U7w+Ucu2bj0ozjL8qhXEmExgQgY',
    'input/tex/extensions/cancel': 'sha384-Q0WkNOaovkeett90kCzEDj+iNtwY1YZYn/P699lTwaoBPpTY7XiKaI3yR1fABEwj',
    'input/tex/extensions/cases': 'sha384-6hfnPmtF/EiP1F+zmLYzdL/RbDZQcTOSCDs4XWxCu7tztnZoYVBOI6xMnDDlR6Oa',
    'input/tex/extensions/centernot': 'sha384-DlyRewLqhFjdD7tLijMVfpR3ec14hrbhCKTQoThNfkTgj0Z7dywCXCFnZap5eUVB',
    'input/tex/extensions/color': 'sha384-MD7Q10XmadwswyGCjioiT030pwt0JMbzlEIabTz6FO4GftpOoasSzgtCBYbJxtYR',
    'input/tex/extensions/colortbl': 'sha384-KLcatUDnqHArbThLcgchTAaCZZB5CRBnuBRPUyJJC1UFGkNxj6qQn2iBEx9Q/zgP',
    'input/tex/extensions/colorv2': 'sha384-NuDgXFnc8AMwP+8oXxBfGPPLZYJTErMmMjczXIlgZcubC/rr+cjmIlfLJu3BJBTg',
    'input/tex/extensions/configmacros': 'sha384-iaA8KoDHshQ6w/z5EZV2GQIzWEDHoqVowLcxdjDXRSNwf+cPE8vfkOnX5vNm0iqA',
    'input/tex/extensions/empheq': 'sha384-NDrQ3nLXyj+QXfkFtCHcUO7Ne9OwBVa54sjftuKLJDS+QAT0Bdu9F2Trmx47+GEJ',
    'input/tex/extensions/enclose': 'sha384-sDDHCXb1Na2LxKaRYrhPgSMx4b8u3t6XGCE3pmB940s7+9FFlJgalFLz4NxED4GZ',
    'input/tex/extensions/extpfeil': 'sha384-BCtWPkWwg6JjzCIJal0gDonYJQ6xBBkzK3iULG4IndlDrsHPXh6qureIkRc4LlOH',
    'input/tex/extensions/gensymb': 'sha384-KGbCyKPF+J6LFt+3DGxPWqI1A2a5tmYoNnOsj8LRoYOaAfjaPmj+BC4S+52Z0aPJ',
    'input/tex/extensions/html': 'sha384-6wlucvU0GPBpKSp7j0ux0wi8lDnvzWQuPXpYBwhTqRaTHm0rdCcM6brLKy7yqZhD',
    'input/tex/extensions/mathtools': 'sha384-TdOgJf69C0d2sJoYGwsmRvexBSVd6kK1t4cOCTC3DshuqrWxyfqdqNuIGKP9/YkI',
    'input/tex/extensions/mhchem': 'sha384-G2viS3iW7b46EkElgsoYinFdp3u+p9pP3W5m7mrWQiv3KOeHpFj+AiA292ibBTq9',
    'input/tex/extensions/newcommand': 'sha384-IRsdg68rX3FWNm27QOx+SVJYsE5hP9wdIPe4WeWGJ0n++1VQeaL26iPyLKreQkw8',
    'input/tex/extensions/noerrors': 'sha384-yoLuYEI/Q9pBmUdE7vvg82dPBdtzAFR+u1109LTxSoH5kQZbFk9kzBUu+cVu02pd',
    'input/tex/extensions/noundefined': 'sha384-fch4rg47Pu3x/HF2Yj5k2XlcVGLnxFRkDKiLFPlfUCLuFiW0PRPPZCtI0ZcJuKdN',
    'input/tex/extensions/physics': 'sha384-uDmrF1tLROBL+9qI8qJ3eWmAve6NlSOMnIdeZ6WXI6IELq0WIwifITCkeb+MrTfM',
    'input/tex/extensions/require': 'sha384-2olh1gVZV9hKPmVyYBifQM29Og2sCHIWhiNfIHcLftlqdQXncV8R/VMbHQVPqceS',
    'input/tex/extensions/setoptions': 'sha384-HHd0JDin1nf0pZ4gNNMMEVjsshbCcFxQ0e9RquiKyxS9gtMKG7qSNU7c9w4BN3pF',
    'input/tex/extensions/tagformat': 'sha384-wklnj9jcwLTCQnPCOM0m1GuMJ45jUAi89j4010BwJR7NDCQ9elSCS93J3Ht+0xCg',
    'input/tex/extensions/textcomp': 'sha384-/k0pbTRYKP1boPXI456tWN87qaf7ua6c1bmCxYVD2sGW4WuFy/AM9bYzDv78Y77U',
    'input/tex/extensions/textmacros': 'sha384-5n28pmVjAtqrt7IAgwK3xBYAq4EaEWF/b8u6NSDI1+Pa/A0C9Or+Y0lxaPDEd7bZ',
    'input/tex/extensions/unicode': 'sha384-0lGBc3eOwLh9yc8/zACEPaZx3B+EwFAYTOHk6r/Bu9A3DuoudomuHbHdhPI3FDaG',
    'input/tex/extensions/upgreek': 'sha384-z1OOiA8tK1fI419+erxWaYBkugaJ2XnN5jNbZJMuUiFS5mdrgb3bz06xoHEQbvSw',
    'input/tex/extensions/verb': 'sha384-+G9ZvDcejeTyTqze0Uz6l4UmagCECucAn4WpmW07v38mTstLfF9vRX2m6LaaxRpY',
    'ui/safe': 'sha384-BAIqbtawDyB5QXh8BrGd4h2FmhlZB70FJqMpHt2LxKkPSRa29VXhrB/DV3xLP+/B',
  };
  function loadPinnedScript(url) {
    const file = url.startsWith(MATHJAX_ROOT) ? url.slice(MATHJAX_ROOT.length).replace(/\.js$/, '') : '';
    const integrity = Object.hasOwn(MATHJAX_INTEGRITY, file) ? MATHJAX_INTEGRITY[file] : '';
    if (!integrity) return Promise.reject(new Error(`${url} is not a pinned MathJax file`));
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = url;
      script.integrity = integrity;
      script.crossOrigin = 'anonymous';
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error(`could not load ${url}`));
      document.head.appendChild(script);
    });
  }
  let mathjaxLoad = null;
  function ensureMathJax() {
    if (mathjaxLoad) return mathjaxLoad;
    mathjaxLoad = new Promise((resolve) => {
      window.MathJax = {
        loader: { load: ['ui/safe'], require: loadPinnedScript },
        tex: { inlineMath: [['$', '$'], ['\\(', '\\)']], displayMath: [['$$', '$$'], ['\\[', '\\]']] },
        options: { skipHtmlTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code'],
          safeOptions: { allow: { URLs: 'none', classes: 'safe', cssIDs: 'safe', styles: 'safe' } } },
        startup: { typeset: false, ready: () => { window.MathJax.startup.defaultReady(); resolve(true); } },
      };
      loadPinnedScript(`${MATHJAX_ROOT}tex-svg.js`).catch(() => resolve(false));
    });
    return mathjaxLoad;
  }
  // ── Message forms ─────────────────────────────────────────────────────────
  // An agent asks for input with a ```form fence holding JSON: the console draws
  // it as a form, and what a person submits is sent as their ordinary reply.
  //   {"options": ["Postgres", "SQLite"]}                      one click answers
  //   {"title"?, "fields": [{name, label?, type?, options?, multiple?, optional?,
  //     placeholder?, default?, hint?, min?, max?, accept?, media?} | "Markdown"], "submit"?, "save"?}
  // Types: text, paragraph, number, date, email, url, choice, toggle, secret, code (a one-time code),
  // file (photo: accept image), voice, spot (a mark on `media`), draft (its
  // text in `default`, approved or edited). An option may show `media` (a path
  // in the task's world or an https URL, saved when asked) and be
  // `recommended`; a string between fields is shown as Markdown, its images as
  // media. `expiresInMinutes` (1–60; a code field's default 10): a time-limited ask.
  // `save` ({method, path, body}) is an API request the person's own browser
  // makes on submit, with {{name}} in the body replaced by that field's value:
  // how a secret field reaches settings without ever entering the conversation.
  // Mirrors src/domain/message-forms.ts parseForm (tests hold them equal).
  const FORM_TYPES = ['text', 'paragraph', 'number', 'date', 'email', 'url', 'choice', 'toggle', 'secret', 'code', 'file', 'voice', 'spot', 'draft'];
  const FORM_LIMITS = { fields: 20, options: 50, text: 200, blocks: 10, blockText: 4000, draft: 20000, media: 12, files: 5, marks: 5 };
  const ACCEPTS = ['image', 'video', 'audio', 'pdf', 'any'];
  const TYPE_ALIASES = { boolean: 'toggle', checkbox: 'toggle', textarea: 'paragraph', password: 'secret',
    photo: 'file', image: 'file', upload: 'file', audio: 'voice', recording: 'voice', mark: 'spot', point: 'spot', otp: 'code', 'one-time-code': 'code' };
  const CODE_FIELD_MINUTES = 10;
  const MAX_ASK_MINUTES = 60;
  // Mirrors src/domain/message-forms.ts RESEND_ANSWERS / RESEND_WORDS: a time-limited ask's built-in "send it again".
  const RESEND_ANSWERS = { code: { label: 'Resend code', reply: 'Resend the code' }, again: { label: 'Send again', reply: 'Send it again' } };
  const RESEND_WORDS = /^(?:please[,\s]+)?(?:re-?send(?:\s+(?:it|that|the\s+code|(?:a\s+)?(?:new\s+)?code|(?:the\s+)?(?:sms|text|e-?mail|prompt|notification)))?(?:\s+again)?|send\s+(?:it|that|the\s+code|a\s+new\s+code|(?:the\s+)?(?:sms|text|e-?mail|prompt|notification))?\s*again|send\s+(?:me\s+)?a\s+new\s+(?:code|one)|(?:a\s+)?new\s+code)(?:[,\s]+please)?\s*[.!]?$/i;
  const RESEND_FIELD_WORDS = /\bre-?send\b|\bsend\b.*\bagain\b|\bnew code\b|\b(?:didn'?t|did not|never)\s+(?:get|receive|arrive|come)|\bno\s+(?:text|code|sms|e-?mail|message|prompt|notification)\b.*\b(?:arrived|came|received|showed)/i;
  const asksResend = (words) => RESEND_WORDS.test(String(words ?? '').replace(/\s+/g, ' ').trim());
  // Mirrors src/domain/message-forms.ts askMinutes / looksLikeOneTimeCode.
  function askMinutes(value) {
    const minutes = Math.round(Number(value));
    return value !== null && value !== '' && value !== undefined && Number.isFinite(minutes) && minutes >= 1 ? Math.min(minutes, MAX_ASK_MINUTES) : undefined;
  }
  function looksLikeOneTimeCode(field) {
    const words = [field.name, field.label, field.placeholder, field.hint].map((part) => String(part ?? '').replace(/[_-]+/g, ' ')).join(' ');
    if (/\b(?:otp|totp|passcode|one time (?:pass ?)?code)\b/i.test(words)) return true;
    return /\bcodes?\b/i.test(words)
      && /\b(?:verification|verify|security|confirmation|sign ?in|log ?in|login|auth\w*|2fa|mfa|two factor|sms|text(?:ed)?|\d+ ?digits?)\b/i.test(words);
  }
  const clip = (value, max = FORM_LIMITS.text) => String(value ?? '').slice(0, max);
  function humanize(name) {
    const words = String(name).replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, (_, a, b) => `${a} ${b.toLowerCase()}`).trim();
    return words ? words[0].toUpperCase() + words.slice(1) : '';
  }
  const RECOMMENDED_SUFFIX = /\s*[([]\s*recommended\s*[)\]]\s*$/i;
  const mediaName = (ref) => humanize(ref.split(/[?#]/)[0].split('/').pop().replace(/\.[a-z0-9]+$/i, ''));
  function formOption(option) {
    if (option && typeof option === 'object') {
      const media = typeof option.media === 'string' && option.media.trim() ? option.media.trim() : undefined;
      const said = clip(option.label ?? option.value ?? (media ? mediaName(media) : ''));
      const label = said.replace(RECOMMENDED_SUFFIX, '') || said;
      const value = clip(option.value ?? label);
      return value ? { value, label, ...(option.hint ? { hint: clip(option.hint) } : {}), ...(media ? { media } : {}),
        ...(option.recommended === true || label !== said ? { recommended: true } : {}) } : null;
    }
    const said = clip(option);
    const label = said.replace(RECOMMENDED_SUFFIX, '') || said;
    return label ? { value: label, label, ...(label !== said ? { recommended: true } : {}) } : null;
  }
  const accepted = (raw, type) => {
    if (type === 'photo' || type === 'image') return 'image';
    const said = String(raw ?? '').toLowerCase().replace(/\/\*$/, '').replace(/^application\//, '');
    return ACCEPTS.includes(said) ? said : 'any';
  };
  function mediaRefProblem(ref) {
    if (/^https:\/\/[^\s/]+\S*$/i.test(ref)) return ref.length > 2000 ? 'is a URL over 2000 characters' : undefined;
    if (/^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith('//')) return 'is neither a path in your world nor an https:// URL';
    if (/[\0\n\r]/.test(ref) || ref.split(/[\\/]/).includes('..') || ref.startsWith('~')) return 'is not a plain path inside your world';
    return undefined;
  }
  /** The kind of media a reference names, by its name (a saved copy's own type wins where known). */
  function formMediaKind(ref) {
    const ext = /\.([a-z0-9]+)$/i.exec(String(ref).split(/[?#]/)[0])?.[1]?.toLowerCase() ?? '';
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg'].includes(ext)) return 'image';
    if (['mp4', 'webm', 'mov', 'm4v'].includes(ext)) return 'video';
    if (['mp3', 'wav', 'ogg', 'oga', 'm4a', 'flac', 'opus', 'weba', 'aac'].includes(ext)) return 'audio';
    if (ext === 'pdf') return 'pdf';
    if (['md', 'markdown'].includes(ext)) return 'markdown';
    if (['html', 'htm'].includes(ext)) return 'html';
    if (['txt', 'csv', 'json', 'log'].includes(ext)) return 'text';
    return /^https:/i.test(ref) && !ext ? 'image' : 'file';
  }
  const blockMedia = (markdown) => [...markdown.matchAll(/!\[[^\]]*\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)/g)].map((match) => match[1]);
  /** Every media reference a form shows, once each, in the order it shows them. */
  function formMediaRefs(form) {
    const refs = [];
    const blocks = form.blocks || [];
    form.fields.forEach((field, index) => {
      for (const block of blocks) if (block.at === index) refs.push(...blockMedia(block.markdown));
      if (field.media) refs.push(field.media);
      for (const option of field.options || []) if (option.media) refs.push(option.media);
    });
    for (const block of blocks) if (block.at >= form.fields.length) refs.push(...blockMedia(block.markdown));
    return [...new Set(refs)];
  }
  const refuse = (problem) => ({ error: 'This form could not be shown.', problem });
  /** A form fence's source → `{form}` (normalized) or `{error}` (said where the form would be; `problem`: the rule its agent broke). */
  function parseForm(source) {
    let raw;
    try { raw = JSON.parse(String(source)); } catch { return { error: 'This form could not be read.' }; }
    if (Array.isArray(raw)) raw = { fields: raw };
    if (!raw || typeof raw !== 'object') return { error: 'This form could not be read.' };
    const listed = Array.isArray(raw.options) ? [{ name: 'answer', label: raw.label || raw.question || '', type: 'choice', options: raw.options }]
      : Array.isArray(raw.fields) ? raw.fields : [];
    const seen = new Set();
    const fields = [];
    const blocks = [];
    for (const [index, field] of listed.slice(0, FORM_LIMITS.fields + FORM_LIMITS.blocks).entries()) {
      if (typeof field === 'string') {
        if (!field.trim()) continue;
        if (blocks.length >= FORM_LIMITS.blocks) return refuse(`it has more than ${FORM_LIMITS.blocks} text or media blocks`);
        if (field.length > FORM_LIMITS.blockText) return refuse(`a block between fields is over ${FORM_LIMITS.blockText} characters`);
        blocks.push({ at: fields.length, markdown: field.trim() });
        continue;
      }
      if (!field || typeof field !== 'object' || fields.length >= FORM_LIMITS.fields) continue;
      let name = clip(field.name || `field${index + 1}`, 60).replace(/[^\w.-]/g, '_');
      while (seen.has(name)) name += '_';
      seen.add(name);
      const options = Array.isArray(field.options) ? field.options.slice(0, FORM_LIMITS.options).map(formOption).filter(Boolean) : [];
      let type = FORM_TYPES.includes(field.type) ? field.type : options.length ? 'choice' : TYPE_ALIASES[String(field.type)] ?? 'text';
      if (type === 'choice' && !options.length) type = 'text';
      if (type === 'text' && looksLikeOneTimeCode(field)) type = 'code';
      const media = typeof field.media === 'string' && field.media.trim() ? field.media.trim() : undefined;
      const label = clip(field.label ?? (raw.options ? '' : humanize(name)));
      if (type === 'spot' && (!media || formMediaKind(media) !== 'image')) return refuse(`field "${label || name}" (spot) needs "media": the image to mark`);
      if (type === 'draft' && (typeof field.default !== 'string' || !field.default.trim())) return refuse(`field "${label || name}" (draft) needs the draft's text in "default"`);
      if (type === 'draft' && field.default.length > FORM_LIMITS.draft) return refuse(`field "${label || name}" (draft) is over ${FORM_LIMITS.draft} characters`);
      fields.push({
        name, type, label,
        ...(field.hint ? { hint: clip(field.hint) } : {}),
        ...(field.placeholder ? { placeholder: clip(field.placeholder) } : {}),
        ...(field.default !== undefined && !['secret', 'file', 'voice', 'spot'].includes(type) ? { default: type === 'draft' ? String(field.default) : field.default } : {}),
        ...(type === 'choice' ? { options, multiple: field.multiple === true } : {}),
        ...(type === 'file' || type === 'spot' ? { multiple: field.multiple === true } : {}),
        ...(type === 'file' ? { accept: accepted(field.accept, String(field.type)) } : {}),
        ...(type === 'spot' ? { media } : {}),
        ...(type === 'number' && Number.isFinite(Number(field.min)) && field.min !== null && field.min !== '' ? { min: Number(field.min) } : {}),
        ...(type === 'number' && Number.isFinite(Number(field.max)) && field.max !== null && field.max !== '' ? { max: Number(field.max) } : {}),
        optional: field.optional === true || field.required === false || type === 'toggle',
      });
    }
    if (!fields.length) return { error: 'This form asks for nothing.' };
    const shown = { fields, blocks };
    for (const ref of formMediaRefs(shown)) {
      const problem = mediaRefProblem(ref);
      if (problem) return refuse(`its media "${ref.slice(0, 80)}" ${problem}`);
    }
    const refs = formMediaRefs(shown).length;
    if (refs > FORM_LIMITS.media) return refuse(`it shows ${refs} media files; at most ${FORM_LIMITS.media} per form`);
    let save;
    if (raw.save != null) {
      const method = String(raw.save.method || 'POST').toUpperCase();
      const path = String(raw.save.path || '');
      if (!['POST', 'PUT', 'PATCH'].includes(method) || !/^\/api\/[\w./:@%?=&-]+$/.test(path) || path.includes('..'))
        return { error: 'This form saves somewhere it may not.' };
      save = { method, path, body: raw.save.body && typeof raw.save.body === 'object' ? raw.save.body : {} };
    }
    if (fields.some((field) => field.type === 'secret') && !save)
      return { error: 'This form asks for a secret without saying where it is kept, so it was not shown.' };
    if (save && fields.some((field) => field.type === 'file' || field.type === 'voice' || field.type === 'spot'))
      return refuse('it saves to settings but asks for a file, a recording or a mark: those come back in the answer only, so ask for them in a form without "save"');
    const expiresInMinutes = askMinutes(raw.expiresInMinutes) ?? (fields.some((field) => field.type === 'code') ? CODE_FIELD_MINUTES : undefined);
    // A time-limited ask carries tavya's own Resend: an option the agent added for it goes (one stays, whatever it says).
    const resend = expiresInMinutes ? (fields.some((field) => field.type === 'code') ? 'code' : 'again') : undefined;
    if (resend) {
      for (const field of fields) {
        const kept = field.options?.filter((option) => !asksResend(option.label) && !asksResend(option.value));
        if (kept?.length && kept.length < field.options.length) field.options = kept;
      }
      const asked = fields.filter((field) => !(field.type === 'toggle' && RESEND_FIELD_WORDS.test(`${field.label} ${field.name}`)));
      if (asked.length && asked.length < fields.length) fields.splice(0, fields.length, ...asked);
    }
    const quick = !save && fields.length === 1 && fields[0].type === 'choice' && !fields[0].multiple && fields[0].options.length <= 6;
    return { form: { ...(raw.title ? { title: clip(raw.title) } : {}), fields, ...(blocks.length ? { blocks } : {}),
      submit: clip(raw.submit || (save ? 'Save' : 'Send'), 40), ...(save ? { save } : {}), quick, ...(expiresInMinutes ? { expiresInMinutes, resend } : {}) } };
  }

  // ── Drawing a form ──
  const SVG = (d, size = 16) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const FORM_ICON = {
    expand: SVG('<path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5"/>', 14),
    play: '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M7 4.5v15l13-7.5z" fill="currentColor"/></svg>',
    camera: SVG('<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>', 18),
    file: SVG('<path d="M14 3H6v18h12V7z"/><path d="M14 3v4h4"/>', 18),
    mic: SVG('<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v5"/>', 16),
    pen: SVG('<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>', 14),
    check: SVG('<path d="m5 12 5 5L20 7"/>', 14),
  };
  // A media placeholder the page fills from the saved copy (app.js loadFormMedia): never a URL from the form itself.
  const mediaSlot = (ref, label) => `<span class="ask-media" data-media-ref="${esc(ref)}" data-kind="${formMediaKind(ref)}" role="img" aria-label="${esc(label || mediaName(ref))}"></span>`;
  // Media as something to look at: a tap enlarges it in the viewer; a clip plays where it is.
  function mediaView(ref, label) {
    const kind = formMediaKind(ref);
    if (kind === 'audio')
      return `<div class="ask-audio" data-media-ref="${esc(ref)}"><button type="button" class="ask-play" data-media-play="${esc(ref)}" aria-label="${esc(`Play ${label || mediaName(ref)}`)}">${FORM_ICON.play}</button><span class="ask-audio-bar"><span></span></span><span class="ask-audio-time">–:––</span></div>`;
    return `<button type="button" class="ask-view" data-media-open="${esc(ref)}" aria-label="${esc(`Enlarge ${label || mediaName(ref)}`)}" title="Enlarge">${mediaSlot(ref, label)}<span class="ask-view-zoom" aria-hidden="true">${FORM_ICON.expand}</span>${kind === 'video' ? `<span class="ask-view-play" aria-hidden="true">${FORM_ICON.play}</span>` : ''}</button>`;
  }
  // A block between fields: its Markdown, each image of it drawn as media with its alt text as caption.
  function blockHtml(block) {
    const html = renderMarkdown(block.markdown).replace(/<img (?:data-md-src|src)="([^"]+)" alt="([^"]*)"[^>]*>/g, (_, ref, alt) => {
      const raw = ref.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
      return `<span class="ask-figure">${mediaView(raw, alt)}${alt ? `<span class="ask-caption">${alt}</span>` : ''}</span>`;
    });
    return `<div class="ask-block md">${html}</div>`;
  }
  // An option card: the whole card picks it (its picture and its label strip); the corner button enlarges it.
  // A clip plays from its own row above the strip, so listening never answers.
  function optionCard(option, n, pickOpen, pickClose, keys, recTagFn) {
    const kind = option.media ? formMediaKind(option.media) : '';
    const face = !option.media ? '' : kind === 'audio' ? '' : `<span class="ask-card-media">${mediaSlot(option.media, option.label)}${kind === 'video' ? `<span class="ask-view-play" aria-hidden="true">${FORM_ICON.play}</span>` : ''}</span>`;
    const zoom = option.media && kind !== 'audio' ? `<button type="button" class="ask-zoom" data-media-open="${esc(option.media)}" aria-label="${esc(`Enlarge ${option.label}`)}" title="Enlarge">${FORM_ICON.expand}</button>` : '';
    return `<div class="ask-card${option.recommended ? ' rec' : ''}${kind ? ` media-${kind}` : ''}">${kind === 'audio' ? mediaView(option.media, option.label) : ''}${pickOpen}${face}<span class="ask-pick-strip">${keyCap(n, keys)}<span class="ask-pick-label">${esc(option.label)}</span>${recTagFn(option)}</span>${pickClose}${zoom}</div>`;
  }
  // The digit is drawn, not written: it stays out of the option's text (its name, a copy, a test).
  const keyCap = (n, keys) => keys && n < 9 ? `<kbd class="ask-key" data-key="${n + 1}" aria-hidden="true"></kbd>` : '';
  const recTag = (option) => option.recommended ? '<span class="ask-rec">Recommended</span>' : '';
  const ACCEPT_ATTR = { image: 'image/*', video: 'video/*', audio: 'audio/*', pdf: 'application/pdf', any: '' };
  const DROP_WORDS = { image: ['camera', 'Add a photo'], video: ['file', 'Add a video'], audio: ['file', 'Add audio'], pdf: ['file', 'Add a PDF'], any: ['file', 'Add a file'] };
  const fmtSeconds = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

  /**
   * A form's markup. `key` names it (unique on the page); a form that is not
   * `live` (answered, or shown read-only) is drawn with its controls disabled.
   * `values` are a draft to put back; `note` sits beside the submit button;
   * `keys` shows the digit that picks each option of its first choice.
   */
  // A time-limited ask's own "send it again" (RESEND_ANSWERS): asks the agent for a new code or prompt; the form stays open for it.
  const resendButton = (form) => `<button type="button" class="btn ghost ask-resend" data-ask-resend="${esc(form.resend)}" title="Ask for a new one: answer here when it comes">${esc(RESEND_ANSWERS[form.resend].label)}</button>`;
  function renderForm(form, { key = 'form', live = false, values = {}, note = '', error = '', keys = false, headless = false, resend = false } = {}) {
    const id = `ask-${String(key).replace(/[^\w-]/g, '-')}`;
    const off = live ? '' : ' disabled';
    const value = (field) => values[field.name] ?? field.default;
    const hint = (field) => field.hint ? `<span class="ask-hint" id="${id}-${field.name}-hint">${esc(field.hint)}</span>` : '';
    const described = (field) => field.hint ? ` aria-describedby="${id}-${field.name}-hint"` : '';
    const label = (field, own) => field.label
      ? `<${own ? `label for="${id}-${esc(field.name)}"` : `span id="${id}-${esc(field.name)}-label"`} class="ask-label">${esc(field.label)}${field.optional && field.type !== 'toggle' ? ' <span class="ask-optional">optional</span>' : ''}</${own ? 'label' : 'span'}>` : '';
    const blocks = (at) => (form.blocks || []).filter((block) => at === Infinity ? block.at >= form.fields.length : block.at === at).map(blockHtml).join('');
    const keyed = form.fields.findIndex((field) => field.type === 'choice');
    const cards = (field) => field.options.some((option) => option.media);
    if (form.quick) {
      const field = form.fields[0];
      const choices = cards(field)
        ? `<div class="ask-cards" role="group"${field.label ? ` aria-labelledby="${id}-${esc(field.name)}-label"` : ''}>${field.options.map((option, n) =>
          optionCard(option, n, `<button type="submit" class="ask-pick" name="${esc(field.name)}" value="${esc(option.value)}"${option.hint ? ` title="${esc(option.hint)}"` : ''}${off}>`, '</button>', keys, recTag)).join('')}</div>`
        : `<div class="ask-quick" role="group"${field.label ? ` aria-labelledby="${id}-${esc(field.name)}-label"` : ''}>${field.options.map((option, n) =>
          `<button type="submit" class="btn ask-choice${option.recommended ? ' rec' : ''}" name="${esc(field.name)}" value="${esc(option.value)}"${option.hint ? ` title="${esc(option.hint)}"` : ''}${off}>${keyCap(n, keys)}${esc(option.label)}${recTag(option)}</button>`).join('')}</div>`;
      // `headless`: its question is drawn above it, as the card's heading (app.js decision card).
      return `<form class="ask-form quick${cards(field) ? ' has-cards' : ''}${live ? ' live' : ''}" data-form="${esc(key)}" novalidate>${form.title && !headless ? `<div class="ask-title">${esc(form.title)}</div>` : ''}${blocks(0)}${headless ? '' : label(field, false)}${hint(field)}
        ${choices}${blocks(Infinity)}${live && resend && form.resend ? `<div class="ask-actions">${resendButton(form)}</div>` : ''}
        ${error ? `<div class="ask-error" role="alert">${esc(error)}</div>` : ''}</form>`;
    }
    const lone = form.fields.length === 1 ? form.fields[0] : null;
    const control = (field, index) => {
      const name = esc(field.name);
      const fid = `${id}-${name}`;
      const current = value(field);
      const required = field.optional ? '' : ' required';
      if (field.type === 'paragraph')
        return `${label(field, true)}${hint(field)}<textarea class="ask-input" id="${fid}" name="${name}" rows="3"${field.placeholder ? ` placeholder="${esc(field.placeholder)}"` : ''}${described(field)}${required}${off}>${esc(current ?? '')}</textarea>`;
      if (field.type === 'toggle')
        return `<label class="ask-toggle" for="${fid}"><input class="toggle" type="checkbox" id="${fid}" name="${name}"${current === true || current === 'true' ? ' checked' : ''}${described(field)}${off}><span>${esc(field.label || humanize(field.name))}</span></label>${hint(field)}`;
      if (field.type === 'choice') {
        const chosen = new Set((Array.isArray(current) ? current : current == null ? [] : [current]).map(String));
        const digits = keys && index === keyed;
        if (field.options.length > 8 && !field.multiple && !cards(field))
          return `${label(field, true)}${hint(field)}<select class="ask-input" id="${fid}" name="${name}"${described(field)}${required}${off}><option value="">Choose…</option>${field.options.map((option) =>
            `<option value="${esc(option.value)}"${chosen.has(option.value) ? ' selected' : ''}>${esc(option.label)}${option.recommended ? ' (recommended)' : ''}</option>`).join('')}</select>`;
        const input = (option, n) => `<input type="${field.multiple ? 'checkbox' : 'radio'}" name="${name}" value="${esc(option.value)}"${chosen.has(option.value) ? ' checked' : ''}${!field.multiple && !field.optional && n === 0 ? required : ''}${off}>`;
        if (cards(field))
          return `${label(field, false)}${hint(field)}<div class="ask-cards" role="${field.multiple ? 'group' : 'radiogroup'}"${field.label ? ` aria-labelledby="${fid}-label"` : ''}>${field.options.map((option, n) =>
            optionCard(option, n, `<label class="ask-pick">${input(option, n)}`, '</label>', digits, recTag)).join('')}</div>`;
        return `${label(field, false)}${hint(field)}<div class="ask-options" role="${field.multiple ? 'group' : 'radiogroup'}"${field.label ? ` aria-labelledby="${fid}-label"` : ''}>${field.options.map((option, n) =>
          `<label class="ask-option${option.recommended ? ' rec' : ''}">${input(option, n)}<span>${digits || option.recommended ? `<span class="ask-option-line">${keyCap(n, digits)}${esc(option.label)}${recTag(option)}</span>` : esc(option.label)}${option.hint ? `<small>${esc(option.hint)}</small>` : ''}</span></label>`).join('')}</div>`;
      }
      if (field.type === 'file') {
        const [icon, words] = DROP_WORDS[field.accept] || DROP_WORDS.any;
        return `${label(field, true)}${hint(field)}<div class="ask-drop" data-accept="${field.accept}"><input class="ask-file" type="file" id="${fid}" name="${name}"${ACCEPT_ATTR[field.accept] ? ` accept="${ACCEPT_ATTR[field.accept]}"` : ''}${field.multiple ? ' multiple' : ''}${described(field)}${off}><span class="ask-drop-face" aria-hidden="true">${FORM_ICON[icon]}<span>${words}</span></span><span class="ask-files"></span></div>`;
      }
      if (field.type === 'voice') {
        const said = current && typeof current === 'object' ? current : {};
        const state = said.seconds ? 'recorded' : 'idle';
        // Its words come through tavya's dictation (app.js): the hidden mic names the transcript box it types into.
        return `${label(field, false)}${hint(field)}<div class="ask-voice" data-state="${state}" data-name="${name}" data-dictation-box role="group"${field.label ? ` aria-labelledby="${fid}-label"` : ''}>
          <button type="button" data-mic="${esc(`form:${key}:${field.name}`)}" hidden tabindex="-1" aria-hidden="true"></button>
          <button type="button" class="ask-rec-btn" data-voice="record"${off}><span class="ask-rec-dot" aria-hidden="true"></span><span>Record</span></button>
          <button type="button" class="ask-rec-btn stop" data-voice="stop"${off}><span class="ask-stop-sq" aria-hidden="true"></span><span>Stop</span></button>
          <button type="button" class="ask-play" data-voice="play" aria-label="Play recording"${off}>${FORM_ICON.play}</button>
          <span class="ask-voice-meter" aria-hidden="true">${'<i></i>'.repeat(24)}</span>
          <span class="ask-voice-time">${fmtSeconds(said.seconds || 0)}</span>
          <button type="button" class="ask-redo" data-voice="redo" title="Record again" aria-label="Record again"${off}>↺</button>
          <textarea class="ask-input ask-transcript" name="${name}.transcript" rows="2" placeholder="Transcript" aria-label="Transcript"${off}>${esc(said.transcript || '')}</textarea></div>`;
      }
      if (field.type === 'spot') {
        const marks = Array.isArray(current) ? current : [];
        return `${label(field, false)}${hint(field)}<div class="ask-spot" data-media-ref="${esc(field.media)}" data-name="${name}"${field.multiple ? ' data-multiple' : ''} role="group"${field.label ? ` aria-labelledby="${fid}-label"` : ''}>${mediaSlot(field.media, field.label)}${marks.map((mark, n) =>
          `<button type="button" class="ask-pin" style="left:${Number(mark.x) * 100}%;top:${Number(mark.y) * 100}%" data-pin="${n}" aria-label="Remove mark ${n + 1}"${off}>${n + 1}</button>`).join('')}</div>`;
      }
      if (field.type === 'draft') {
        const text = String(current ?? '');
        const edited = values[field.name] !== undefined && values[field.name] !== field.default;
        return `${label(field, false)}${hint(field)}<div class="ask-draft" data-state="${edited ? 'edit' : 'preview'}" data-name="${name}">
          <div class="ask-draft-paper md">${renderMarkdown(text)}</div>
          <textarea class="ask-input ask-draft-text" id="${fid}" name="${name}" rows="8"${described(field)}${required}${off}>${esc(text)}</textarea>
          ${lone ? '' : `<button type="button" class="btn sm ask-draft-edit" data-draft="edit"${off}>${FORM_ICON.pen}<span>Edit</span></button>`}</div>`;
      }
      if (field.type === 'code') {
        // A one-time code: the phone offers the code it just received (autocomplete one-time-code), digits on a number pad.
        const digits = /\bdigits?\b|^\d+$/i.test(`${field.label} ${field.placeholder ?? ''} ${field.hint ?? ''}`);
        return `${label(field, true)}${hint(field)}<input class="ask-input ask-code" id="${fid}" name="${name}" type="text" autocomplete="one-time-code" inputmode="${digits ? 'numeric' : 'text'}" autocapitalize="off" spellcheck="false"${field.placeholder ? ` placeholder="${esc(field.placeholder)}"` : ''}${current != null ? ` value="${esc(current)}"` : ''}${described(field)}${required}${off}>`;
      }
      const type = { number: 'number', date: 'date', email: 'email', url: 'url', secret: 'password' }[field.type] || 'text';
      return `${label(field, true)}${hint(field)}<input class="ask-input${field.type === 'secret' ? ' ask-secret' : ''}" id="${fid}" name="${name}" type="${type}"${field.type === 'secret' ? ' autocomplete="off" spellcheck="false" data-secret' : ''}${type === 'text' ? ' autocomplete="off"' : ''}${field.min !== undefined ? ` min="${field.min}"` : ''}${field.max !== undefined ? ` max="${field.max}"` : ''}${field.type === 'number' ? ' step="any"' : ''}${field.placeholder ? ` placeholder="${esc(field.placeholder)}"` : ''}${current != null && field.type !== 'secret' ? ` value="${esc(current)}"` : ''}${described(field)}${required}${off}>`;
    };
    // A form that is only a draft: approved in one click, or edited and sent.
    const actions = lone?.type === 'draft'
      ? `<button type="button" class="btn ask-draft-edit" data-draft="edit"${off}>${FORM_ICON.pen}<span>Edit</span></button><button type="submit" class="btn primary ask-submit ask-approve" name="${esc(lone.name)}.approved" value="1"${off}>${FORM_ICON.check}<span>Looks good</span></button><button type="submit" class="btn primary ask-submit ask-send-edit"${off}>${esc(form.submit)}</button>`
      : `${live && resend && form.resend ? resendButton(form) : ''}<button type="submit" class="btn primary ask-submit"${off}>${esc(form.submit)}</button>`;
    // A time-limited ask says so beside its title, briefly; the tooltip says how long.
    const limit = form.expiresInMinutes ? `<span class="ask-limit" title="Lapses about ${form.expiresInMinutes} min after it was asked: answer now">Time-limited</span>` : '';
    return `<form class="ask-form${live ? ' live' : ''}${form.save ? ' saves' : ''}${limit ? ' time-limited' : ''}${lone?.type === 'draft' ? ' draft-only' : ''}" data-form="${esc(key)}" novalidate>${(form.title && !headless) || limit ? `<div class="ask-title">${esc(headless ? '' : form.title || '')}${limit}</div>` : ''}
      ${form.fields.map((field, index) => `${blocks(index)}<div class="ask-field" data-name="${esc(field.name)}" data-type="${field.type}">${control(field, index)}</div>`).join('')}${blocks(Infinity)}
      ${error ? `<div class="ask-error" role="alert">${esc(error)}</div>` : ''}
      <div class="ask-actions">${note ? `<span class="ask-note">${note}</span>` : ''}${actions}</div></form>`;
  }

  // ── Text boxes that fit their text ─────────────────────────────────────────
  // Every multi-line box (a form's paragraph, the message box, a Status reply,
  // settings) grows as it is written in and shrinks as text goes, up to
  // --text-box-max (styles.css), then scrolls inside. That caps only the growth:
  // its grip may make it as tall as the person likes, and that height is its
  // least from then on, also for the box drawn again in its place (the same key:
  // data-fit-key, else its live form's field, else its id) until
  // forgetTextBoxes, for the page's life. One observer fits a box as it is drawn
  // or shown and as its width changes; a height change that fitting did not make
  // is its grip's. Opt out with data-fit="off".
  const FIT_SKIP = '[data-fit="off"], [wrap="off"], .title-input';
  const gripHeights = new Map();
  const boxKey = (ta) => ta.dataset.fitKey
    || (ta.name && ta.form?.matches('.live[data-form]') ? `form:${ta.form.dataset.form}/${ta.name}` : '')
    || (ta.id ? `#${ta.id}` : '');
  function noteGrip(ta) {
    const height = ta.style.height;
    if (!ta.fitWatched || !height || height === ta.fitHeight) return;
    ta.fitHeight = height;
    const key = boxKey(ta);
    if (key) gripHeights.set(key, parseFloat(height) || 0); else ta.gripHeight = parseFloat(height) || 0;
  }
  // How tall the box grows by itself: --text-box-max, a registered length (so
  // read in px), 'none' for no limit; else half the window, at least 8em.
  function growthLimit(ta) {
    const style = getComputedStyle(ta);
    const max = style.getPropertyValue('--text-box-max').trim();
    if (max === 'none') return Infinity;
    if (/^[\d.]+px$/.test(max)) return parseFloat(max);
    return Math.max(8 * (parseFloat(style.fontSize) || 16), (globalThis.innerHeight || 0) / 2);
  }
  function fitTextBox(ta) {
    if (!ta?.fitWatched || !ta.isConnected) return;
    const width = ta.offsetWidth;
    ta.fitWidth = width;
    if (!width) return; // hidden: fitted once it shows
    noteGrip(ta);
    const key = boxKey(ta);
    const least = (key ? gripHeights.get(key) : ta.gripHeight) || 0;
    // Measured at its natural height (its rows), so deleting text shrinks it;
    // what scrolls around it, and its own text, stay where they were.
    const scrolled = [];
    for (let el = ta.parentElement; el; el = el.parentElement) if (el.scrollTop) scrolled.push([el, el.scrollTop]);
    const inner = ta.scrollTop;
    ta.style.height = 'auto';
    const edges = ta.offsetHeight - ta.clientHeight;
    ta.style.height = `${Math.max(least, Math.min(ta.scrollHeight + edges, growthLimit(ta)))}px`;
    ta.fitHeight = ta.style.height;
    if (ta.scrollTop !== inner) ta.scrollTop = inner;
    for (const [el, top] of scrolled) if (el.scrollTop !== top) el.scrollTop = top;
  }
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver((entries) => {
    for (const { target: ta } of entries) {
      if (!ta.isConnected) { observer.unobserve(ta); ta.fitWatched = false; }
      else if (ta.offsetWidth !== ta.fitWidth) fitTextBox(ta);
      else noteGrip(ta);
    }
  }) : null;
  const eachBox = (node, fn) => {
    if (node.nodeType !== 1) return;
    if (node.tagName === 'TEXTAREA') fn(node);
    else for (const ta of node.getElementsByTagName('textarea')) fn(ta);
  };
  const adopt = (ta) => {
    if (ta.fitWatched || ta.matches(FIT_SKIP)) return;
    ta.fitWatched = true;
    observer.observe(ta);
  };
  /** Starts fitting every text box under `root` (the page), now and as boxes are drawn. */
  function watchTextBoxes(root = globalThis.document?.body) {
    if (!observer || typeof MutationObserver !== 'function' || !root || root.textBoxesWatched) return;
    root.textBoxesWatched = true;
    new MutationObserver((records) => {
      for (const record of records) {
        // A box drawn over keeps the height its grip gave it, for the one drawn in its place.
        record.removedNodes.forEach((node) => eachBox(node, noteGrip));
        record.addedNodes.forEach((node) => eachBox(node, adopt));
      }
    }).observe(root, { childList: true, subtree: true });
    eachBox(root, adopt);
    // Typing; and coming to a box whose text code set without an input event.
    const fit = (event) => { if (event.target.fitWatched) fitTextBox(event.target); };
    root.addEventListener('input', fit, true);
    root.addEventListener('focusin', fit, true);
  }
  /** Fits the boxes under `root` now (a box given a value without an input event). */
  function fitTextBoxes(root) {
    if (!root || !observer) return;
    eachBox(root, (ta) => { adopt(ta); fitTextBox(ta); });
  }
  /** Records grip heights under `root` before it is drawn over (a drag the observer has not seen yet). */
  function noteTextBoxes(root) {
    if (root) eachBox(root, noteGrip);
  }
  /** Forgets the grip height kept as `key`, and those under `key/` (a form's fields): what they were for was sent. */
  function forgetTextBoxes(key) {
    for (const kept of gripHeights.keys()) if (kept === key || kept.startsWith(`${key}/`)) gripHeights.delete(kept);
  }

  globalThis.KarmaxMarkdown = { renderMarkdown, ensureMathJax, parseForm, RESEND_ANSWERS, asksResend, renderForm, formMediaKind, formMediaRefs, watchTextBoxes, fitTextBoxes, noteTextBoxes, forgetTextBoxes };
})();
