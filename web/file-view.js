// Folder listings and file views for project Files (wiki features/project-files),
// shared by the console's Files tab and the public page of a shared snapshot
// (/share/files/…), which loads this without the console's application.
// A view never fetches folders itself: its caller hands it a node
// (GET …/files or …/shared-files) and says how to link, read and render.
(() => {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const TEXT_MAX = 2 * 1024 * 1024;      // shown in the page; larger files download
  const HIGHLIGHT_MAX = 512 * 1024;      // coloured; larger text stays plain
  const PDF_MAX = 50 * 1024 * 1024;
  const THUMB_MAX = 3 * 1024 * 1024;     // images this small get a thumbnail in their folder
  const TABLE_ROWS = 5000;
  const svg = (body, width = 16, stroke = 1.8) => `<svg viewBox="0 0 24 24" width="${width}" height="${width}" fill="none" stroke="currentColor" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  // Share — a button that makes or shows a public link (and the selection
  // menu's system share sheet, web/selection-share.js) — is one glyph
  // everywhere: iOS's square and arrow up, an arrow leaving a box whose top
  // stops short of it. Upload is a cloud with an arrow, so the two never read
  // alike beside each other in Files' bar (an arrow up to a bar did).
  // Copying a tavya address is not Share.
  const GLYPHS = {
    share: '<path d="M12 3v12"/><path d="m8 7 4-4 4 4"/><path d="M8 10H7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7a2 2 0 0 0-2-2h-1"/>',
    upload: '<path d="M12 13v8"/><path d="M4 14.9A7 7 0 1 1 15.7 8h1.8a4.5 4.5 0 0 1 2.5 8.2"/><path d="m8 17 4-4 4 4"/>',
  };
  const ICONS = {
    directory: svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>'),
    file: svg('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z"/><path d="M14 3v6h6"/>'),
    image: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-9 9"/>'),
    video: svg('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m10 9 5 3-5 3Z"/>'),
    symlink: svg('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z"/><path d="M9 16v-2a3 3 0 0 1 3-3h3"/><path d="m13 9 2 2-2 2"/>'),
    submodule: svg('<circle cx="12" cy="12" r="3"/><path d="M3 12h6m6 0h6"/>'),
    repository: svg('<path d="M5 19.5V5a2 2 0 0 1 2-2h12v15H7a2 2 0 0 0-2 2 2 2 0 0 0 2 2h12"/><path d="M9 7h6"/>'),
    data: svg('<ellipse cx="12" cy="5.5" rx="8" ry="2.5"/><path d="M4 5.5v13c0 1.4 3.6 2.5 8 2.5s8-1.1 8-2.5v-13"/><path d="M4 12c0 1.4 3.6 2.5 8 2.5s8-1.1 8-2.5"/>'),
    open: svg('<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>', 15, 2),
    download: svg('<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/>', 15, 2),
    copy: svg('<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>', 15, 2),
    share: svg(GLYPHS.share, 15, 2),
  };
  const IMAGE = /\.(?:png|jpe?g|gif|webp|avif|svg|bmp|ico)$/i;
  const VIDEO = /\.(?:mp4|webm|mov|m4v)$/i;
  const AUDIO = /\.(?:mp3|m4a|wav|ogg|oga|opus|flac)$/i;
  // What the server makes a thumbnail of at write time (src/domain/derivatives.ts mediaKind), and what it previews.
  const DERIVED = /\.(?:jpe?g|jpe|jfif|png|webp|gif|bmp|tiff?|avif|heic|heif|hif|pdf|mp4|m4v|mov|qt|webm|mkv|avi|3gp|ogv|mpe?g|mts|m2ts|wmv|docx?|odt|rtf|xlsx?|ods|pptx?|odp)$/i;
  const HEIC = /\.(?:heic|heif|hif)$/i;
  const OFFICE = /\.(?:docx?|odt|rtf|xlsx?|ods|pptx?|odp)$/i;
  // A thumbnail not made yet is asked for again after these waits, then the tile keeps its icon (loading always ends).
  const DERIVED_RETRIES = [3000, 8000, 20000, 45000];
  // A preview being made: the viewer looks again after these waits, then says it is not ready.
  const PREVIEW_WAITS = [2000, 4000, 8000, 16000];
  const withQuery = (url, query) => `${url}${url.includes('?') ? '&' : '?'}${query}`;

  const parts = (value) => String(value || '').split('/').filter(Boolean);
  const join = (...values) => values.flatMap(parts).join('/');
  const parent = (value) => parts(value).slice(0, -1).join('/');
  // Resolve `target` (a symlink's or a Markdown link's) against `dir`: null when it climbs out.
  function resolve(dir, target) {
    const out = String(target || '').startsWith('/') ? [] : parts(dir);
    for (const part of String(target || '').split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') { if (!out.length) return null; out.pop(); } else out.push(part);
    }
    return out.join('/');
  }
  function formatBytes(value) {
    const bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes < 0) return '—';
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let amount = bytes, unit = -1;
    do { amount /= 1024; unit++; } while (amount >= 1024 && unit < units.length - 1);
    return `${Number(amount.toFixed(amount >= 100 ? 0 : amount >= 10 ? 1 : 2))} ${units[unit]}`;
  }

  /** Give each Markdown image waiting in data-md-src (a relative path) its
   * address: `resolve(path)` answers a URL, or null to show its alt text. */
  function resolveImages(root, resolveSrc) {
    root.querySelectorAll('img[data-md-src]:not([src])').forEach((img) => {
      let src = img.dataset.mdSrc.split(/[?#]/)[0];
      try { src = decodeURIComponent(src); } catch { /* as written */ }
      const url = resolveSrc(src);
      if (url) img.src = url; else img.replaceWith(document.createTextNode(img.alt || ''));
    });
  }
  // An image that cannot load (gone, refused, blocked) shows its alt text instead.
  if (typeof document !== 'undefined') document.addEventListener('error', (event) => {
    const img = event.target;
    if (img?.tagName === 'IMG' && img.closest?.('.md') && !img.closest('.files-media')) img.replaceWith(document.createTextNode(img.alt || ''));
  }, true);

  // ── folders ───────────────────────────────────────────────────────────────
  // `ctx.href(path)` links a place; `ctx.raw(path)` is a file's bytes; `ctx.link`
  // is extra attributes for in-page links (the console's data-spa).
  // `ctx.layout`: list (Name · Modified · Size), grid (tiles), or photos (only
  // images and videos, newest first, by day). `ctx.sort` = {key: name |
  // modified | size, dir: 1 | -1}: folders always come first; what has no date
  // or size goes last either way. `ctx.onSort(key)` makes the headers clickable.
  const SORTS = { name: 'Name', modified: 'Modified', size: 'Size' };
  /** The direction a column sorts in when first chosen: names A→Z, the newest and largest first. */
  const firstDir = (key) => (key === 'name' ? 1 : -1);
  const collator = typeof Intl !== 'undefined' ? new Intl.Collator('en', { numeric: true, sensitivity: 'base' }) : null;
  const isFolder = (entry) => entry.kind === 'directory' || entry.kind === 'submodule';
  const fileType = (name) => (/\.([a-z0-9]{1,8})$/i.exec(name)?.[1] || '').toUpperCase();
  // What a person sees an entry called: the project's Memory (its wiki) is "Memory", never its storage folder's name (CEO 2026-12-11; renamed from "Wiki" with Memory).
  const label = (entry) => (entry.mount === 'wiki' ? 'Memory' : entry.name);
  // A HEIC photo is one when the server makes JPEGs of it (its listing says how far it got).
  const isPhoto = (entry) => entry.kind === 'file' && (IMAGE.test(entry.name) || VIDEO.test(entry.name) || (HEIC.test(entry.name) && !!entry.derived && !entry.derived.failed));

  function sortEntries(entries, sort) {
    const key = SORTS[sort?.key] ? sort.key : 'name';
    const dir = sort?.dir === -1 ? -1 : 1;
    const byName = (a, b) => { const x = label(a), y = label(b); return (collator ? collator.compare(x, y) : 0) || (x < y ? -1 : x > y ? 1 : 0); };
    const value = (entry) => (key === 'modified' ? entry.modified : key === 'size' && (!isFolder(entry) || entry.sized) ? entry.size : undefined);
    return [...entries].sort((a, b) => {
      const folders = Number(isFolder(b)) - Number(isFolder(a));
      if (folders) return folders;
      if (key === 'name') return dir * byName(a, b);
      const va = value(a), vb = value(b);
      if (va === undefined || vb === undefined) return va === vb ? byName(a, b) : va === undefined ? 1 : -1;
      return dir * (va - vb) || byName(a, b);
    });
  }

  // Date formats, made once: toLocale*String builds one per call, which a big folder's drawing felt.
  const formats = new Map();
  const format = (options) => {
    const key = JSON.stringify(options);
    if (!formats.has(key)) formats.set(key, typeof Intl !== 'undefined' ? new Intl.DateTimeFormat(undefined, options) : { format: (d) => d.toLocaleString(undefined, options) });
    return formats.get(key);
  };
  // When it changed, short: today's time, Yesterday, a date this year, else with the year.
  function formatModified(ms, now = Date.now()) {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const when = new Date(ms), today = new Date(now);
    const day = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const days = Math.round((day(today) - day(when)) / 86_400_000);
    if (days === 0) return `Today ${format({ hour: '2-digit', minute: '2-digit' }).format(when)}`;
    if (days === 1) return 'Yesterday';
    return format(when.getFullYear() === today.getFullYear()
      ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' }).format(when);
  }
  const fullTime = (ms) => (Number.isFinite(ms) && ms > 0 ? format({ dateStyle: 'full', timeStyle: 'short' }).format(new Date(ms)) : '');
  // A Photos group: Today, Yesterday, then the day.
  function dayLabel(ms, now = Date.now()) {
    if (!Number.isFinite(ms) || ms <= 0) return 'Undated';
    const label = formatModified(ms, now);
    if (label.startsWith('Today')) return 'Today';
    if (label === 'Yesterday') return label;
    return new Date(ms).toLocaleDateString(undefined, new Date(ms).getFullYear() === new Date(now).getFullYear()
      ? { weekday: 'short', day: 'numeric', month: 'long' } : { day: 'numeric', month: 'long', year: 'numeric' });
  }

  // One folder entry's markup (a List row, or a Grid/Photos tile), at `i` of `n` shown.
  function entryParts(node, ctx) {
    const icon = (entry) => entry.mount === 'data' ? ICONS.data : entry.mount ? ICONS.repository
      : entry.kind === 'file' && IMAGE.test(entry.name) ? ICONS.image : entry.kind === 'file' && VIDEO.test(entry.name) ? ICONS.video
        : ICONS[entry.kind] || ICONS.file;
    // An image small enough is its own icon.
    const rawThumb = (entry) => entry.kind === 'file' && IMAGE.test(entry.name) && (entry.size ?? Infinity) <= THUMB_MAX;
    // Where the server makes thumbnails (node.thumbnails), its own: shown once made, and in Grid and Photos asked
    // for before (that queues a file nobody derived yet; wireListing asks again a few times).
    const derivedThumb = (entry) => !!node.thumbnails && entry.kind === 'file' && DERIVED.test(entry.name) && !entry.derived?.failed
      && (!!entry.derived?.thumb || (ctx.layout === 'grid' || ctx.layout === 'photos'));
    const thumbable = (entry) => derivedThumb(entry) || rawThumb(entry);
    const thumb = (entry, where) => {
      if (derivedThumb(entry)) {
        const src = withQuery(ctx.raw(where), `derived=thumb${entry.derived?.v ? `&v=${encodeURIComponent(entry.derived.v)}` : ''}`);
        return `<img class="files-thumb" src="${esc(src)}" alt="" loading="lazy" decoding="async" data-derived="${entry.derived?.thumb ? 'ready' : 'wait'}"${rawThumb(entry) ? ` data-fallback="${esc(ctx.raw(where))}"` : ''}>`;
      }
      return rawThumb(entry) ? `<img class="files-thumb" src="${esc(ctx.raw(where))}" alt="" loading="lazy" decoding="async">` : '';
    };
    const badge = (entry) => entry.mount === 'data' ? '<span class="files-badge" title="Data resource mounted here">data</span>'
      : '';
    // A folder's size only when known without summing: a data mount's version, or `sized` (a project's stored data at the organization's Files).
    const size = (entry) => entry.size !== undefined && (!isFolder(entry) || entry.mount || entry.sized) ? esc(formatBytes(entry.size)) : '';
    const modified = (entry) => entry.modified ? `<time datetime="${esc(new Date(entry.modified).toISOString())}" title="${esc(fullTime(entry.modified))}">${esc(formatModified(entry.modified))}</time>` : '';
    // aria-setsize/posinset: a screen reader says "12,001 of 100,000" though only the rows near the screen are drawn.
    const rowAttrs = (entry, i, n, extra = '') => `class="files-row kind-${esc(entry.kind)}${entry.mount ? ` mount-${esc(entry.mount)}` : ''}${extra}" data-i="${i}" aria-setsize="${n}" aria-posinset="${i + 1}" data-name="${esc(entry.name)}"${label(entry) !== entry.name ? ` data-label="${esc(label(entry))}"` : ''} data-kind="${esc(entry.kind)}"${entry.mount ? ` data-mount="${esc(entry.mount)}"` : ''}`;
    const linkAttrs = (where) => `class="files-link" href="${esc(ctx.href(where))}"${ctx.link || ''}${ctx.keys === false ? ' tabindex="-1"' : ''}`;
    const row = (entry, i, n) => {
      const where = join(node.path, entry.name);
      return `<li ${rowAttrs(entry, i, n)}><a ${linkAttrs(where)}><span class="files-icon">${icon(entry)}${thumb(entry, where)}</span><span class="files-name">${esc(label(entry))}</span>${badge(entry)}</a><span class="files-modified">${modified(entry)}</span><span class="files-size">${size(entry)}</span></li>`;
    };
    // A tile: the picture (a thumbnail, else a folder's icon or the file's type) and its name.
    const tile = (entry, i, n, photos) => {
      const where = join(node.path, entry.name);
      const video = entry.kind === 'file' && VIDEO.test(entry.name);
      const type = entry.kind === 'file' ? fileType(entry.name) : '';
      const media = isFolder(entry) || entry.mount || !type ? `<span class="files-tile-icon">${icon(entry)}</span>` : `<span class="files-tile-type">${esc(type)}</span>`;
      const hint = [label(entry), entry.modified ? fullTime(entry.modified) : '', entry.size !== undefined && !isFolder(entry) ? formatBytes(entry.size) : ''].filter(Boolean).join('\n');
      return `<li ${rowAttrs(entry, i, n, ' files-tile')}><a ${linkAttrs(where)} title="${esc(hint)}"${photos ? ` aria-label="${esc(label(entry))}"` : ''}><span class="files-tile-media${thumbable(entry) ? ' thumbable' : ''}">${media}${thumb(entry, where)}${video ? '<span class="files-tile-play" aria-hidden="true">▶</span>' : ''}</span>${photos ? '' : `<span class="files-name">${esc(label(entry))}</span>`}</a></li>`;
    };
    return { row, tile };
  }

  // The column headers sort (when the caller can re-draw); in a grid, the same three as a compact strip.
  function headerHtml(cls, sort, ctx, count = '') {
    return `<div class="${cls}" role="group" aria-label="Sort by">${Object.entries(SORTS).map(([key, label]) => {
      const on = sort.key === key;
      const arrow = on ? `<span class="files-sort-arrow" aria-hidden="true">${sort.dir === 1 ? '↑' : '↓'}</span>` : '';
      const hint = on ? `Sorted by ${label.toLowerCase()}, ${(key === 'name') === (sort.dir === 1) ? (key === 'name' ? 'A to Z' : 'oldest or smallest first') : (key === 'name' ? 'Z to A' : 'newest or largest first')}. Click to reverse; folders stay first.`
        : `Sort by ${label.toLowerCase()} (folders stay first)`;
      return ctx.onSort ? `<button type="button" class="files-col files-col-${key}${on ? ' sorted' : ''}" data-sort="${key}" aria-pressed="${on}" title="${esc(hint)}">${label}${arrow}</button>`
        : `<span class="files-col files-col-${key}">${label}</span>`;
    }).map((html, i) => (i === 1 ? count + html : html)).join('')}</div>`;
  }

  /** When a photo was taken, as Photos orders and groups them: its EXIF date (a video's recording time) once known, else when it last changed. */
  const photoTime = (entry) => entry.derived?.taken ?? entry.modified;
  /** A folder's photos and videos as Photos shows them: newest first (undated last), then by name. */
  function photoEntries(entries) {
    const byName = (a, b) => { const x = label(a), y = label(b); return (collator ? collator.compare(x, y) : 0) || (x < y ? -1 : x > y ? 1 : 0); };
    const when = (entry) => { const t = photoTime(entry); return Number.isFinite(t) && t > 0 ? t : -Infinity; };
    return (entries || []).filter(isPhoto).map((entry) => [when(entry), entry]).sort((a, b) => (b[0] - a[0]) || byName(a[1], b[1])).map(([, entry]) => entry);
  }
  // The local day a time falls on (Photos' groups), cheaply: one Date, no formatting.
  const dayKey = (ms) => { if (!Number.isFinite(ms) || ms <= 0) return 'undated'; const d = new Date(ms); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };

  // ── big folders (wiki features/project-files § Big folders) ───────────────
  // Only the rows near the screen are in the page: a folder of 100,000 files
  // draws about a hundred. Its listing (listingOf) holds every entry in the
  // order shown, after a filter, and the layout's geometry: one measured row
  // pitch, the grid's columns, a Photos day's heading. So moves, selection and
  // type-ahead work on every entry; spacers (.files-gap) stand for the rows
  // not drawn, and the focused row and the list's tab stop stay drawn wherever
  // they are, so the focus never drops. A folder of DRAW_ALL or fewer is
  // drawn whole (the browser's own find sees every name there).
  const DRAW_ALL = 400;

  /** The geometry of a listing: `groups` [{start, count}] (Photos: a day
   * each, else one), `cols` per row, `pitch` from a row's top to the next's,
   * `gap` between grid rows, `b` the border a list row carries above it
   * (none on the first), `chrome` a group's heading (with its margins). */
  function layoutOf(groups, { cols = 1, pitch = 34, gap = 0, b = 0, chrome = 0 } = {}) {
    const n = groups.length ? groups.at(-1).start + groups.at(-1).count : 0;
    const rowsOf = (g) => Math.ceil(groups[g].count / cols);
    const tops = [];
    let total = 0;
    for (let g = 0; g < groups.length; g++) { tops.push(total); total += chrome + rowsOf(g) * pitch - gap - b; }
    // The group holding item `i` (binary search over starts).
    const groupOf = (i) => { let lo = 0, hi = groups.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (groups[mid].start <= i) lo = mid; else hi = mid - 1; } return lo; };
    const where = (i) => { const g = groupOf(i), k = i - groups[g].start; return { g, r: Math.floor(k / cols), c: k % cols }; };
    const rowTop = (g, r) => tops[g] + chrome + (r ? r * pitch - b : 0);
    const rowHeight = (r) => pitch - gap - (r ? 0 : b);
    const top = (i) => { const { g, r } = where(i); return rowTop(g, r); };
    const bottom = (i) => { const { g, r } = where(i); return rowTop(g, r) + rowHeight(r); };
    // The first item of the row at `y` (above everything: 0; below: the last row's).
    const at = (y) => {
      if (!n) return 0;
      let lo = 0, hi = groups.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (tops[mid] <= y) lo = mid; else hi = mid - 1; }
      const r = Math.max(0, Math.min(rowsOf(lo) - 1, Math.floor((y - tops[lo] - chrome + b) / pitch)));
      return groups[lo].start + r * cols;
    };
    // One past the last item of `i`'s row.
    const rowEnd = (i) => { const { g, r } = where(i); return Math.min(groups[g].start + groups[g].count, groups[g].start + (r + 1) * cols); };
    // The items from `y0` to `y1` (whole rows).
    const span = (y0, y1) => (n ? [at(y0), rowEnd(at(y1))] : [0, 0]);
    // A spacer standing for rows r0..r1 of a group (its rows' height, less the gap the grid puts after it).
    const gapHeight = (r0, r1) => (r1 - r0) * pitch - gap - (r0 ? 0 : b);
    // The tile above or below `i` as laid out (the same column; a short row: its last), across Photos' days; -1 at an end.
    const step = (i, down) => {
      const { g, r, c } = where(i), group = groups[g];
      if (down) {
        if (r + 1 < rowsOf(g)) return group.start + Math.min(group.count - 1, (r + 1) * cols + c);
        return g + 1 < groups.length ? groups[g + 1].start + Math.min(groups[g + 1].count - 1, c) : -1;
      }
      if (r > 0) return group.start + (r - 1) * cols + c;
      if (!g) return -1;
      const above = groups[g - 1], last = rowsOf(g - 1) - 1;
      return above.start + Math.min(above.count - 1, last * cols + c);
    };
    /** Where a move from `i` lands: next/prev (in order), up/down (the row
     * above/below; none: the first/last), home/end, pageUp/pageDown (the
     * farthest row within `page` px that way, in this column). From no item
     * (`i` < 0): the first, or the last for prev/up/end/pageUp. -1: nothing shown. */
    const move = (i, dir, page = 600) => {
      if (!n) return -1;
      if (i < 0 || i >= n || dir === 'home' || dir === 'end') return dir === 'end' || (i < 0 && ['prev', 'up', 'pageUp'].includes(dir)) ? n - 1 : 0;
      if (dir === 'next') return Math.min(n - 1, i + 1);
      if (dir === 'prev') return Math.max(0, i - 1);
      const down = dir === 'down' || dir === 'pageDown';
      if (dir === 'up' || dir === 'down') { const j = step(i, down); return j >= 0 ? j : down ? n - 1 : 0; }
      const from = top(i);
      let here = i;
      for (;;) {
        const j = step(here, down);
        if (j < 0 || Math.abs(top(j) - from) > page - (pitch - gap)) break;
        here = j;
      }
      return here !== i ? here : down ? Math.min(n - 1, i + 1) : Math.max(0, i - 1);
    };
    return { n, groups, cols, pitch, gap, b, chrome, tops, total, rowsOf, where, top, bottom, at, rowEnd, span, gapHeight, move };
  }

  const listings = new WeakMap();
  /** The listing drawn in `body`, or null. */
  function listingOf(body) { return (body && listings.get(body)) || null; }
  // The nearest ancestor that scrolls (null: the document).
  function scrollerOf(el) {
    for (let p = el?.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      const y = getComputedStyle(p).overflowY;
      if (y === 'auto' || y === 'scroll') return p;
    }
    return null;
  }
  // Put `nodes` into `parent` in order, never moving one already there (a move would drop its focus).
  function reconcile(parent, nodes) {
    const keep = new Set(nodes);
    for (const child of Array.from(parent.children)) if (!keep.has(child)) child.remove();
    let ref = parent.firstElementChild;
    for (const node of nodes) {
      if (node === ref) { ref = ref.nextElementSibling; continue; }
      parent.insertBefore(node, ref);
    }
  }
  const fromHtml = (html) => { const t = document.createElement('template'); t.innerHTML = html; return t.content; };
  const gapNode = (height, tag = 'li') => {
    const el = document.createElement(tag);
    el.className = 'files-gap';
    el.setAttribute('aria-hidden', 'true');
    el.style.height = `${Math.max(0, height)}px`;
    return el;
  };

  class Listing {
    constructor(body, node, ctx, layout, all) {
      Object.assign(this, { body, node, ctx, layout, all, query: '', drawn: null, geo: null, root: null, frame: 0 });
      this.parts = entryParts(node, ctx);
      this.setShown(all);
      this.onScroll = () => { if (!this.frame) this.frame = requestAnimationFrame(() => { this.frame = 0; this.update(); }); };
    }
    setShown(shown) {
      this.shown = shown;
      this.index = null;
      this.labels = null;
      if (this.layout !== 'photos') this.groups = shown.length ? [{ start: 0, count: shown.length }] : [];
      else {
        const groups = [];
        let key = null;
        shown.forEach((entry, i) => {
          const day = dayKey(photoTime(entry));
          if (day !== key) { key = day; groups.push({ start: i, count: 0, label: dayLabel(photoTime(entry)) }); }
          groups.at(-1).count++;
        });
        this.groups = groups;
      }
      this.lay = layoutOf(this.groups, this.geo || undefined);
    }
    /** Where `name` is among the entries shown (-1: not shown). */
    indexOf(name) {
      if (!this.index) { this.index = new Map(); this.shown.forEach((entry, i) => this.index.set(entry.name, i)); }
      return this.index.get(name) ?? -1;
    }
    /** What each entry shown is called where a person reads it ("Memory"). */
    names() { return (this.labels ||= this.shown.map(label)); }
    /** The drawn row of entry `i`, or null. */
    row(i) { return this.root?.querySelector(`li.files-row[data-i="${i}"]`) || null; }
    // The pinned rows: the focused one and the tab stop, wherever they are.
    pins() {
      const out = new Set();
      const active = document.activeElement?.closest?.('li.files-row[data-i]');
      if (active && this.root?.contains(active)) out.add(Number(active.dataset.i));
      const stop = this.root?.querySelector('.files-link[tabindex="0"]')?.closest('li.files-row[data-i]');
      if (stop) out.add(Number(stop.dataset.i));
      return out;
    }
    shellHtml(sort) {
      const ctx = this.ctx;
      // A big folder says how big, compactly (the rows below are only those near the screen).
      const n = this.all.length;
      const count = n > DRAW_ALL ? `<span class="files-count" title="${this.layout === 'photos' ? 'Photos and videos in this folder' : 'Items in this folder'}">${esc(n.toLocaleString())}${this.layout === 'photos' ? '' : ' items'}</span>` : '';
      if (this.layout === 'list') return `${headerHtml('files-head', sort, ctx, count)}<ul class="files-list" role="list"></ul>`;
      if (this.layout === 'grid') return `${ctx.onSort || count ? headerHtml('files-head files-grid-head', sort, ctx, count) : ''}<ul class="files-list files-grid" role="list"></ul>`;
      return `<div class="files-photos">${count}</div>`;
    }
    entryHtml(i) {
      const entry = this.shown[i], n = this.shown.length;
      return this.layout === 'list' ? this.parts.row(entry, i, n) : this.parts.tile(entry, i, n, this.layout === 'photos');
    }
    // One row pitch, the grid's columns and a day heading, from what is drawn.
    measure() {
      const rows = [...this.root.querySelectorAll('li.files-row')];
      if (!rows.length) return false;
      const list = rows[0].parentElement, style = getComputedStyle(list);
      const tiles = this.layout !== 'list';
      const first = rows[0].getBoundingClientRect();
      if (!first.height) return false;
      const geo = { cols: 1, gap: 0, b: 0, chrome: 0 };
      if (tiles) {
        geo.gap = parseFloat(style.rowGap) || 0;
        geo.cols = Math.max(1, style.gridTemplateColumns.split(' ').filter(Boolean).length);
        geo.pitch = first.height + geo.gap;
      } else {
        // A row after another carries a border above it; the first does not.
        const later = rows.find((row) => row.previousElementSibling);
        geo.b = later ? parseFloat(getComputedStyle(later).borderTopWidth) || 0 : 0;
        geo.pitch = (later || rows[0]).getBoundingClientRect().height + (later ? 0 : geo.b);
      }
      const title = this.root.querySelector('.files-day-title');
      if (title) { const t = getComputedStyle(title); geo.chrome = title.getBoundingClientRect().height + (parseFloat(t.marginTop) || 0) + (parseFloat(t.marginBottom) || 0); }
      this.padTop = parseFloat(getComputedStyle(this.root).paddingTop) || 0;
      this.geo = geo;
      this.lay = layoutOf(this.groups, geo);
      return true;
    }
    // The part of the listing on screen, from its first row's top (px).
    viewport() {
      const box = this.root.getBoundingClientRect(), top = box.top + this.padTop;
      const frame = this.scroller ? this.scroller.getBoundingClientRect() : { top: 0, bottom: innerHeight };
      return { top: Math.max(frame.top, 0) - top, bottom: Math.min(frame.bottom, innerHeight) - top };
    }
    /** Draw the rows near the screen (or all, in a small folder). `force`: even if what is drawn still covers it. */
    update(force = false) {
      if (!this.root?.isConnected) return this.stop();
      const n = this.shown.length;
      if (n <= DRAW_ALL) { if (force || !this.drawn) this.draw(0, n); return; }
      // Measured from rows drawn (again after the listing's width changed: a grid's columns follow it).
      if (!this.geo) {
        if (this.drawn) force = true;
        if (!this.measure()) { this.draw(0, Math.min(n, 120)); if (!this.measure()) return; }
      }
      const { top, bottom } = this.viewport();
      const screen = Math.max(300, bottom - top);
      if (!force && this.drawn) {
        const [a, b] = this.lay.span(top - screen / 3, bottom + screen / 3);
        if (a >= this.drawn.a && b <= this.drawn.b) return;
      }
      const [a, b] = this.lay.span(top - screen, bottom + screen);
      this.draw(a, b);
    }
    // Draw items a..b (whole rows), the pinned rows too; reuse what is drawn.
    draw(a, b) {
      const lay = this.lay, n = this.shown.length;
      const all = n <= DRAW_ALL;
      if (all) { a = 0; b = n; }
      const pins = [...this.pins()].filter((i) => i < n && (i < a || i >= b)).sort((x, y) => x - y);
      const have = new Map();
      for (const row of this.root.querySelectorAll('li.files-row[data-i]')) have.set(Number(row.dataset.i), row);
      const wanted = new Set(pins);
      for (let i = a; i < b; i++) wanted.add(i);
      // What is not drawn yet, parsed at once.
      const missing = [...wanted].filter((i) => !have.has(i)).sort((x, y) => x - y);
      const made = missing.length ? [...fromHtml(missing.map((i) => this.entryHtml(i)).join('')).children] : [];
      for (const row of made) have.set(Number(row.dataset.i), row);
      const rowsOf = (group, lo, hi) => {
        // The rows of `group` to draw: lo..hi (its own row numbers), and any pinned row of it.
        const out = [];
        const rows = Math.ceil(group.count / lay.cols);
        const pinned = pins.filter((i) => i >= group.start && i < group.start + group.count).map((i) => ({ i, r: Math.floor((i - group.start) / lay.cols) }));
        let r = 0;
        const gapTo = (to) => { if (to > r) out.push(gapNode(lay.gapHeight(r, to))); r = to; };
        for (const pin of pinned.filter((p) => p.r < lo)) { gapTo(pin.r); out.push(have.get(pin.i)); r = pin.r + 1; }
        if (hi > lo) {
          gapTo(lo);
          for (let i = group.start + lo * lay.cols; i < Math.min(group.start + group.count, group.start + hi * lay.cols); i++) out.push(have.get(i));
          r = hi;
        }
        for (const pin of pinned.filter((p) => p.r >= hi && (hi > lo || p.r >= lo))) { gapTo(pin.r); out.push(have.get(pin.i)); r = pin.r + 1; }
        gapTo(rows);
        return out;
      };
      // Rows lo..hi of group g that items a..b cover.
      const cover = (g) => {
        const group = this.groups[g], end = group.start + group.count;
        if (b <= group.start || a >= end) return [0, 0];
        return [Math.floor((Math.max(a, group.start) - group.start) / lay.cols), Math.ceil((Math.min(b, end) - group.start) / lay.cols)];
      };
      if (this.layout !== 'photos') {
        if (this.groups.length) { const [lo, hi] = cover(0); reconcile(this.root, rowsOf(this.groups[0], lo, hi)); }
        else this.root.replaceChildren();
      } else {
        // A section per day drawn; a spacer for each run of days that is not.
        const sections = new Map([...this.root.querySelectorAll(':scope > .files-day[data-g]')].map((el) => [Number(el.dataset.g), el]));
        const out = [];
        let skipped = 0;
        this.groups.forEach((group, g) => {
          const [lo, hi] = cover(g);
          const pinned = pins.some((i) => i >= group.start && i < group.start + group.count);
          if (hi <= lo && !pinned) { skipped += (lay.tops[g + 1] ?? lay.total) - lay.tops[g]; return; }
          if (skipped) { out.push(gapNode(skipped, 'div')); skipped = 0; }
          let section = sections.get(g);
          if (!section) {
            section = fromHtml(`<section class="files-day" data-g="${g}" aria-label="${esc(group.label)}"><h3 class="files-day-title">${esc(group.label)}</h3><ul class="files-list files-grid files-photo-grid" role="list"></ul></section>`).firstElementChild;
          }
          reconcile(section.querySelector('ul'), rowsOf(group, lo, hi));
          out.push(section);
        });
        if (skipped) out.push(gapNode(skipped, 'div'));
        const count = this.root.querySelector(':scope > .files-count');
        reconcile(this.root, count ? [count, ...out] : out);
      }
      this.drawn = { a, b };
      this.root.dataset.drawn = `${a}-${b}`;
      // The caller's marks (selection, bookmarks, a row's ⋯) on the rows just drawn.
      if (made.length) this.ctx.onRows?.(made);
    }
    /** Where a move from entry `i` lands (layoutOf's move), measured as drawn now. */
    move(i, dir, page) {
      if (!this.geo) this.measure();
      return this.lay.move(i, dir, page);
    }
    /** Draw entry `i` near the screen (scrolling to it if it is not) and answer its link. */
    reveal(i) {
      if (i < 0 || i >= this.shown.length) return null;
      if (this.shown.length > DRAW_ALL && (this.geo || this.measure())) {
        const { top, bottom } = this.viewport();
        const y0 = this.lay.top(i), y1 = this.lay.bottom(i);
        const by = y0 < top ? y0 - top : y1 > bottom ? y1 - bottom : 0;
        if (by) { if (this.scroller) this.scroller.scrollTop += by; else scrollBy(0, by); }
        this.update(!this.drawn || i < this.drawn.a || i >= this.drawn.b);
      }
      return this.row(i)?.querySelector('.files-link') || null;
    }
    /** Show only the entries whose names hold `query` (case aside): how many do. */
    filter(query) {
      const q = String(query || '').trim().toLowerCase();
      if (q === this.query) return this.shown.length;
      this.query = q;
      this.setShown(q ? this.all.filter((entry) => label(entry).toLowerCase().includes(q)) : this.all);
      this.redraw();
      return this.shown.length;
    }
    /** Draw it all again (another filter): the focused entry, if still shown, keeps the focus. */
    redraw() {
      const focused = document.activeElement?.closest?.('li.files-row[data-i]');
      const name = focused && this.root.contains(focused) ? focused.dataset.name : null;
      this.root.replaceChildren();
      this.drawn = null;
      this.update(true);
      if (name !== null) this.reveal(this.indexOf(name))?.focus({ preventScroll: true });
    }
    start() {
      this.scroller = scrollerOf(this.root);
      (this.scroller || window).addEventListener('scroll', this.onScroll, { passive: true });
      let width = 0;
      this.resized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(([change]) => {
        const now = Math.round(change.contentRect.width);
        if (now === width) return;
        if (width) { this.geo = null; this.onScroll(); }
        width = now;
      });
      this.resized?.observe(this.root);
    }
    stop() {
      (this.scroller || window).removeEventListener('scroll', this.onScroll);
      this.resized?.disconnect();
      if (this.frame) cancelAnimationFrame(this.frame);
    }
  }

  function drawListing(body, node, ctx) {
    listingOf(body)?.stop();
    listings.delete(body);
    const entries = node.entries || [];
    if (!entries.length) { body.innerHTML = `<div class="files-status muted">${node.path ? 'Empty folder' : esc(ctx.emptyRoot || 'Empty folder')}</div>`; return null; }
    const layout = ctx.layout === 'grid' || ctx.layout === 'photos' ? ctx.layout : 'list';
    const sort = ctx.sort?.key && SORTS[ctx.sort.key] ? ctx.sort : { key: 'name', dir: 1 };
    const shown = layout === 'photos' ? photoEntries(entries) : sortEntries(entries, sort);
    if (!shown.length) { body.innerHTML = '<div class="files-status muted">No photos or videos in this folder.</div>'; return null; }
    const view = new Listing(body, node, ctx, layout, shown);
    body.innerHTML = view.shellHtml(sort);
    view.root = body.querySelector('.files-list, .files-photos');
    listings.set(body, view);
    view.start();
    view.update(true);
    return view;
  }

  // ↑/↓ move through the rows (in a grid, all four arrows move between tiles);
  // `from` (a name) gets the focus, as when coming back up. `ctx.onSort(key)`
  // answers a header's click; `ctx.onPhoto(name)` opens a photo (a plain click).
  // `ctx.keys === false`: the caller owns the keys (the console's command registry).
  function wireListing(body, from, ctx = {}) {
    const view = listingOf(body);
    // A body re-drawn in place (another sort or layout) keeps one set of handlers.
    listeners.get(body)?.abort();
    const wired = new AbortController();
    listeners.set(body, wired);
    const signal = wired.signal;
    // Thumbnails: one listener for every tile drawn, now or later.
    body.addEventListener('load', (event) => {
      const img = event.target;
      if (!img.classList?.contains('files-thumb')) return;
      img.closest('.files-icon')?.classList.add('has-thumb'); img.closest('.files-tile-media')?.classList.add('has-thumb');
    }, { capture: true, signal });
    // A thumbnail the server has not made yet answers 404: asked again a few times, later each time
    // (the try count lives on the img: a tile drawn again starts afresh), then the image itself
    // when it is small enough, else the file's icon. Loading always ends.
    body.addEventListener('error', (event) => {
      const img = event.target;
      if (!img.classList?.contains('files-thumb')) return;
      if (!img.dataset.derived) { img.remove(); return; }
      const tries = Number(img.dataset.tries || 0);
      if (img.dataset.derived === 'wait' && tries < DERIVED_RETRIES.length) {
        img.dataset.tries = String(tries + 1);
        setTimeout(() => { if (img.isConnected) img.src = withQuery(img.src.replace(/&r=\d+$/, ''), `r=${tries + 1}`); }, DERIVED_RETRIES[tries]);
        return;
      }
      const fallback = img.dataset.fallback;
      delete img.dataset.derived;
      if (fallback) img.src = fallback; else img.remove();
    }, { capture: true, signal });
    body.querySelectorAll('[data-sort]').forEach((button) => button.addEventListener('click', () => ctx.onSort?.(button.dataset.sort), { signal }));
    if (!view) return;
    const grid = view.layout !== 'list';
    if (ctx.keys !== false) body.addEventListener('keydown', (event) => {
      if (event.defaultPrevented || event.target.closest?.('input, textarea, select, [contenteditable]')) return;
      if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(event.key) || event.altKey || event.metaKey || event.ctrlKey) return;
      const row = document.activeElement?.closest?.('li.files-row[data-i]');
      if (!row && document.activeElement !== body && !body.contains(document.activeElement)) return;
      if (!grid && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) return;
      event.preventDefault();
      const dir = { ArrowDown: 'down', ArrowUp: 'up', ArrowLeft: 'prev', ArrowRight: 'next' }[event.key];
      view.reveal(view.move(row ? Number(row.dataset.i) : -1, dir))?.focus();
    }, { signal });
    if (ctx.onPhoto && view.layout === 'photos') body.addEventListener('click', (event) => {
      const link = event.target.closest?.('.files-photos .files-link');
      if (!link || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0 || event.defaultPrevented) return;
      event.preventDefault();
      ctx.onPhoto(link.closest('.files-row').dataset.name);
    }, { signal });
    const back = from ? view.indexOf(from) : -1;
    if (back >= 0) view.reveal(back)?.focus({ focusVisible: true });
  }

  // ── files ─────────────────────────────────────────────────────────────────
  // Which highlight.js language a file may be, from its name; null = plain text.
  // The caller checks it against the loaded library (hljs.getLanguage).
  function language(name) {
    const lower = String(name).toLowerCase();
    const special = { makefile: 'makefile', dockerfile: 'bash', 'cmakelists.txt': 'cmake', gemfile: 'ruby', rakefile: 'ruby', '.bashrc': 'bash', '.zshrc': 'bash', '.env': 'bash' };
    if (special[lower]) return special[lower];
    if (lower.startsWith('.env.')) return 'bash';
    const ext = lower.includes('.') ? lower.split('.').pop() : '';
    const aliases = { mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', mts: 'typescript', cts: 'typescript', tsx: 'typescript', vue: 'xml', svelte: 'xml',
      htm: 'xml', svg: 'xml', toml: 'ini', cfg: 'ini', conf: 'ini', jsonl: 'json', ndjson: 'json', ipynb: 'json', webmanifest: 'json', tf: 'ini', zsh: 'bash', ps1: 'powershell', txt: null, log: null, csv: null, tsv: null };
    if (ext in aliases) return aliases[ext];
    return ext && /^[a-z0-9+#-]{1,12}$/.test(ext) ? ext : null;
  }

  function loadHighlighter() {
    if (globalThis.hljs) return Promise.resolve(globalThis.hljs);
    return (loadHighlighter.pending ||= new Promise((done) => {
      const script = document.createElement('script');
      script.src = '/vendor/highlight.min.js';
      script.onload = () => done(globalThis.hljs || null);
      script.onerror = () => { loadHighlighter.pending = null; done(null); };
      document.head.appendChild(script);
    }));
  }

  // The PDF viewer (web/pdf-view.js, which loads pdf.js itself), only once a PDF opens.
  function loadPdfView() {
    if (globalThis.TavyaPdf) return Promise.resolve(globalThis.TavyaPdf);
    return (loadPdfView.pending ||= new Promise((done, fail) => {
      const script = document.createElement('script');
      script.src = '/pdf-view.js';
      script.onload = () => (globalThis.TavyaPdf ? done(globalThis.TavyaPdf) : fail(new Error('PDF viewer missing')));
      script.onerror = () => { loadPdfView.pending = null; script.remove(); fail(new Error('Could not load the PDF viewer')); };
      document.head.appendChild(script);
    }));
  }
  // A body's PDF, closed when the body shows something else.
  const shownPdfs = new WeakMap();

  // highlight.js's HTML split into lines, each closing and reopening the spans
  // that cross it, so every line is a well-formed element of its own.
  function splitHighlightedLines(html) {
    const lines = [], open = [];
    let line = '', match;
    const token = /<span[^>]*>|<\/span>|\n|[^<\n]+|</g;
    while ((match = token.exec(html))) {
      const t = match[0];
      if (t === '\n') { lines.push(line + '</span>'.repeat(open.length)); line = open.join(''); }
      else if (t.startsWith('<span')) { open.push(t); line += t; }
      else if (t === '</span>') { open.pop(); line += t; }
      else line += t;
    }
    lines.push(line + '</span>'.repeat(open.length));
    return lines;
  }

  const linesHtml = (lines) => `<div class="files-code" role="table" aria-label="File contents">${lines.map((line, i) =>
    `<div class="files-line" id="L${i + 1}" role="row"><span class="files-lnc" role="rowheader"><a class="files-ln" href="#L${i + 1}" data-line="${i + 1}" aria-label="Line ${i + 1}" tabindex="-1"></a></span><span class="files-lc" role="cell">${line || ' '}</span></div>`).join('')}</div>`;

  // RFC 4180 rows (quotes, doubled quotes, newlines inside quotes), at most `limit`.
  function parseDelimited(text, delimiter, limit) {
    const rows = [];
    let row = [], field = '', quoted = false;
    for (let i = 0; i < text.length && rows.length < limit; i++) {
      const c = text[i];
      if (quoted) {
        if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false; } else field += c;
      } else if (c === '"' && field === '') quoted = true;
      else if (c === delimiter) { row.push(field); field = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(field); rows.push(row); row = []; field = '';
      } else field += c;
    }
    if ((field || row.length) && rows.length < limit) { row.push(field); rows.push(row); }
    return rows;
  }

  // Line numbers link to the line (#L12); shift-click a second one for a range.
  function wireLines(content) {
    const mark = () => {
      content.querySelectorAll('.files-line.selected').forEach((line) => line.classList.remove('selected'));
      const match = /^#L(\d+)(?:-L(\d+))?$/.exec(location.hash);
      if (!match) return null;
      const from = Number(match[1]), to = Number(match[2] || match[1]);
      for (let n = Math.min(from, to); n <= Math.max(from, to); n++) content.querySelector(`#L${n}`)?.classList.add('selected');
      return content.querySelector(`#L${Math.min(from, to)}`);
    };
    mark()?.scrollIntoView({ block: 'center' });
    content.addEventListener('click', (event) => {
      const link = event.target.closest('.files-ln');
      if (!link) return;
      event.preventDefault();
      const line = Number(link.dataset.line);
      const anchor = /^#L(\d+)/.exec(location.hash)?.[1];
      const hash = event.shiftKey && anchor && Number(anchor) !== line
        ? `#L${Math.min(Number(anchor), line)}-L${Math.max(Number(anchor), line)}` : `#L${line}`;
      history.replaceState(history.state, '', `${location.pathname}${location.search}${hash}`);
      mark();
    });
  }

  /** Draw a file into `body`. `ctx`: raw(path, download?), href(path), link,
   * fetch(url) → Response, shows() → still wanted, markdown(el, text, after),
   * markdownTools (extra head HTML for Markdown) and wireTools(body), copy(text),
   * errorText(message), textTools (head HTML for a text file) and onText(body, text, node),
   * opensRaw(name) → false where the raw file is only a download (a public link's HTML or SVG). */
  async function renderFile(body, node, ctx) {
    shownPdfs.get(body)?.destroy();
    shownPdfs.delete(body);
    const name = parts(node.path).pop() || 'file';
    const raw = ctx.raw(node.path), download = ctx.raw(node.path, true);
    const head = (meta = '', tools = '') => `<div class="files-file-head"><span class="files-file-name">${esc(name)}</span><span class="files-file-meta">${meta}</span><span class="files-spacer"></span>${tools}
      ${ctx.opensRaw?.(name) === false ? '' : `<a class="btn sm icon" href="${esc(raw)}" target="_blank" rel="noopener" title="Open raw file in a new tab" aria-label="Open raw">${ICONS.open}</a>`}
      <a class="btn sm icon" href="${esc(download)}" download="${esc(name)}" title="Download" aria-label="Download">${ICONS.download}</a></div>`;
    const size = formatBytes(node.size ?? 0);
    const status = (html, kind = 'muted') => `<div class="files-status ${kind}">${html}</div>`;
    shownUrls.get(body)?.forEach((url) => URL.revokeObjectURL(url));
    shownUrls.delete(body);
    // HEIC and Office: what the server made at write time for a browser to show (a JPEG, a PDF).
    if (HEIC.test(name) || OFFICE.test(name)) {
      const downloadLink = `<a href="${esc(download)}" download="${esc(name)}">Download</a>`;
      body.innerHTML = `<div class="files-file">${head(esc(size))}<div class="files-status" role="status" aria-busy="true">Loading…</div></div>`;
      for (let attempt = 0; ; attempt++) {
        const response = await ctx.fetch(withQuery(raw, 'derived=preview')).catch(() => null);
        if (!ctx.shows()) return;
        if (response?.ok) {
          if (HEIC.test(name)) {
            const url = URL.createObjectURL(await response.blob());
            if (!ctx.shows()) return void URL.revokeObjectURL(url);
            shownUrls.set(body, [url]);
            body.innerHTML = `<div class="files-file">${head(esc(size))}<div class="files-media files-image"><img src="${esc(url)}" alt="${esc(name)}"></div></div>`;
            const img = body.querySelector('.files-image img');
            img.addEventListener('load', () => {
              const meta = body.querySelector('.files-file-meta');
              if (meta && img.naturalWidth) meta.textContent = `${img.naturalWidth} × ${img.naturalHeight} · ${size}`;
            }, { once: true });
            return;
          }
          const [data, viewer] = await Promise.all([response.arrayBuffer(), loadPdfView().catch(() => null)]);
          if (!ctx.shows()) return;
          if (!viewer) { body.querySelector('.files-status').outerHTML = status(`This browser can’t show the preview. ${downloadLink}`); return; }
          body.innerHTML = `<div class="files-file">${head(esc(size), '<span class="pdf-controls"></span>')}<div class="files-pdf"></div></div>`;
          shownPdfs.set(body, viewer.mount(body.querySelector('.files-pdf'), { data, name, controls: body.querySelector('.pdf-controls') }));
          return;
        }
        const state = response ? (await response.json().catch(() => ({}))).state : undefined;
        const shown = body.querySelector('.files-status');
        if (state === 'pending' && attempt < PREVIEW_WAITS.length) {
          if (shown) shown.outerHTML = `<div class="files-status muted" role="status" aria-busy="true" title="tavya makes a preview of this file once, when it is saved; it shows here when it is ready.">Preview not ready yet · ${downloadLink}</div>`;
          await new Promise((resolve) => setTimeout(resolve, PREVIEW_WAITS[attempt]));
          if (!ctx.shows()) return;
          continue;
        }
        const now = body.querySelector('.files-status');
        if (now) now.outerHTML = state === 'pending'
          ? `<div class="files-status muted" title="tavya is still making a preview of this file. Open it again in a minute.">Preview not ready yet · ${downloadLink}</div>`
          : status(`No preview of this file. ${downloadLink}`);
        return;
      }
    }
    if (IMAGE.test(name)) {
      body.innerHTML = `<div class="files-file">${head(esc(size))}<div class="files-media files-image"><img src="${esc(raw)}" alt="${esc(name)}"></div></div>`;
      const img = body.querySelector('.files-image img');
      img.addEventListener('load', () => {
        const meta = body.querySelector('.files-file-meta');
        if (meta && img.naturalWidth) meta.textContent = `${img.naturalWidth} × ${img.naturalHeight} · ${size}`;
      }, { once: true });
      img.addEventListener('error', () => { img.parentElement.outerHTML = status(`Couldn’t show this image. <a href="${esc(download)}" download="${esc(name)}">Download</a>`); }, { once: true });
      return;
    }
    if (VIDEO.test(name) || AUDIO.test(name)) {
      const tag = VIDEO.test(name) ? 'video' : 'audio';
      // A video's poster: the frame made at write time (none yet: the player's own first frame).
      const poster = tag === 'video' ? ` poster="${esc(withQuery(raw, 'derived=thumb'))}"` : '';
      body.innerHTML = `<div class="files-file">${head(esc(size))}<div class="files-media"><${tag} controls playsinline preload="metadata"${poster} src="${esc(raw)}"></${tag}></div></div>`;
      body.querySelector(tag).addEventListener('error', (event) => {
        event.target.parentElement.outerHTML = status(`This browser can’t play this file. <a href="${esc(download)}" download="${esc(name)}">Download</a>`);
      }, { once: true });
      if (tag === 'video') {
        // A poster sizes the player as the poster (300 × 150 when it is not made yet): the video's own size, once known, sizes it.
        const player = body.querySelector('video');
        player.addEventListener('loadedmetadata', () => {
          if (player.videoWidth && player.videoHeight) { player.width = player.videoWidth; player.height = player.videoHeight; }
        }, { once: true });
        const probe = new Image();
        probe.onerror = () => player.removeAttribute('poster');
        probe.src = player.poster;
      }
      return;
    }
    const pdf = /\.pdf$/i.test(name);
    if ((node.size ?? 0) > (pdf ? PDF_MAX : TEXT_MAX)) {
      body.innerHTML = `<div class="files-file">${head(esc(size))}${status(`Too large to show here. <a href="${esc(download)}" download="${esc(name)}">Download</a>`)}</div>`;
      return;
    }
    body.innerHTML = `<div class="files-file">${head(esc(size))}<div class="files-status" role="status" aria-busy="true">Loading…</div></div>`;
    let response;
    try {
      response = await ctx.fetch(raw);
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || statusText(response.status));
    } catch (error) {
      if (!ctx.shows()) return;
      body.querySelector('.files-status').outerHTML = `<div class="files-status error" role="alert">${esc(ctx.errorText ? ctx.errorText(error.message) : error.message)}</div>`;
      return;
    }
    if (pdf) {
      // Drawn by pdf.js in our own viewer: its controls join this head.
      const [data, viewer] = await Promise.all([response.arrayBuffer(), loadPdfView().catch(() => null)]);
      if (!ctx.shows()) return;
      if (!viewer) {
        body.querySelector('.files-status').outerHTML = status(`This browser can’t show PDFs here. <a href="${esc(raw)}" target="_blank" rel="noopener">Open it in a new tab</a>`);
        return;
      }
      body.innerHTML = `<div class="files-file">${head(esc(size), '<span class="pdf-controls"></span>')}<div class="files-pdf"></div></div>`;
      shownPdfs.set(body, viewer.mount(body.querySelector('.files-pdf'), { data, name, controls: body.querySelector('.pdf-controls') }));
      return;
    }
    if (/octet-stream/.test(response.headers.get('content-type') || '')) {
      response.body?.cancel().catch(() => {});
      if (!ctx.shows()) return;
      body.querySelector('.files-status').outerHTML = status(`Binary file. <a href="${esc(download)}" download="${esc(name)}">Download</a>`);
      return;
    }
    const text = await response.text();
    const kind = /\.(?:md|markdown|mdx)$/i.test(name) ? 'markdown' : /\.(?:csv|tsv)$/i.test(name) ? 'table' : 'code';
    const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
    const guess = language(name);
    // Colouring needs the library: wait for it only when this file wants it.
    const hljs = guess && text.length <= HIGHLIGHT_MAX ? await loadHighlighter() : null;
    const lang = hljs?.getLanguage(guess) ? guess : null;
    if (!ctx.shows()) return;
    const meta = `${lines.length.toLocaleString()} line${lines.length === 1 ? '' : 's'} · ${esc(size)}`;
    const modes = kind === 'code' ? '' : `<div class="segmented sm files-modes" role="group" aria-label="View">
      <button type="button" data-mode="rendered" aria-pressed="true">${kind === 'markdown' ? 'Preview' : 'Table'}</button><button type="button" data-mode="code" aria-pressed="false">Code</button></div>`;
    const copy = `<button class="btn sm icon files-copy" type="button" title="Copy contents" aria-label="Copy contents">${ICONS.copy}</button>`;
    body.innerHTML = `<div class="files-file">${head(meta, `${modes}${kind === 'markdown' ? ctx.markdownTools || '' : ''}${copy}${ctx.textTools || ''}`)}<div class="files-content" id="files-content"></div></div>`;
    const content = body.querySelector('#files-content');
    // What Copy needs of this file (web/selection-share.js): its text, path and language.
    content.tavyaSource = { text, path: node.path, lang: guess || '' };
    let codeHtml = null;
    const code = () => {
      if (codeHtml === null) {
        let html = null;
        try { if (lang) html = hljs.highlight(lines.join('\n'), { language: lang, ignoreIllegals: true }).value; } catch { html = null; }
        codeHtml = linesHtml(html ? splitHighlightedLines(html) : lines.map(esc));
      }
      content.className = 'files-content files-source-view';
      content.innerHTML = codeHtml;
      wireLines(content);
    };
    const rendered = () => {
      content.className = 'files-content files-rendered';
      if (kind === 'markdown') {
        content.classList.add('msg-text', 'md');
        ctx.markdown(content, text, (el) => {
          // Relative links go to their file in this tree.
          el.querySelectorAll('a[data-md-local]').forEach((link) => {
            let local = link.dataset.mdLocal.split(/[?#]/)[0];
            try { local = decodeURIComponent(local); } catch { /* as written */ }
            const target = resolve(parent(node.path), local);
            if (target === null) return;
            link.href = ctx.href(target);
            for (const attribute of (ctx.link || '').trim().split(/\s+/).filter(Boolean)) link.setAttribute(attribute, '');
          });
          // Images beside it; `/…` is from its repository's root, as on GitHub.
          resolveImages(el, (src) => {
            const base = src.startsWith('/') ? (node.source?.kind === 'repository' ? parts(node.path)[0] || '' : '') : parent(node.path);
            const target = resolve(base, src.replace(/^\/+/, ''));
            return target === null ? null : ctx.raw(target);
          });
        });
        ctx.wireTools?.(body);
        return;
      }
      const rows = parseDelimited(text, /\.tsv$/i.test(name) ? '\t' : ',', TABLE_ROWS + 1);
      const [header = [], ...rest] = rows;
      content.innerHTML = `<div class="files-table-wrap"><table class="files-table"><thead><tr>${header.map((cell) => `<th>${esc(cell)}</th>`).join('')}</tr></thead>
        <tbody>${rest.slice(0, TABLE_ROWS).map((row) => `<tr>${row.map((cell) => `<td>${esc(cell)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
        ${rest.length > TABLE_ROWS ? status(`First ${TABLE_ROWS.toLocaleString()} rows. Switch to Code for the rest.`) : ''}`;
    };
    // A line link (#L12) opens the code, even of a Markdown file.
    const showCode = kind === 'code' || /^#L\d+/.test(location.hash);
    if (showCode) code(); else rendered();
    body.querySelectorAll('.files-modes [data-mode]').forEach((button) => {
      button.setAttribute('aria-pressed', String((button.dataset.mode === 'code') === showCode));
      button.addEventListener('click', () => {
        body.querySelectorAll('.files-modes [data-mode]').forEach((other) => other.setAttribute('aria-pressed', String(other === button)));
        if (button.dataset.mode === 'code') code(); else rendered();
      });
    });
    body.querySelector('.files-copy')?.addEventListener('click', (event) => {
      const button = event.currentTarget;
      Promise.resolve(ctx.copy(text)).then(() => button.blur(), () => {});
    });
    // A text file is shown: its caller may offer to edit it.
    ctx.onText?.(body, text, node);
  }

  const listeners = new WeakMap();
  // Object URLs a viewer shows (a HEIC's JPEG), revoked when it draws something else.
  const shownUrls = new WeakMap();
  /** Draw any node: a folder's rows, a link, a submodule, or a file. */
  function render(body, node, ctx) {
    listeners.get(body)?.abort();
    if (node.kind !== 'directory') { listingOf(body)?.stop(); listings.delete(body); }
    if (node.kind === 'directory') { drawListing(body, node, ctx); wireListing(body, ctx.from, ctx); return; }
    if (node.kind === 'symlink') {
      const target = resolve(parent(node.path), node.target);
      body.innerHTML = `<div class="files-status">${ICONS.symlink}<span>Link to <code>${esc(node.target)}</code></span>
        ${target !== null ? `<a class="btn sm" href="${esc(ctx.href(target))}"${ctx.link || ''}>Open</a>` : ''}</div>`;
      return;
    }
    if (node.kind === 'submodule') {
      body.innerHTML = `<div class="files-status">${ICONS.submodule}<span>Submodule at <code>${esc(String(node.target || '').slice(0, 12))}</code></span></div>`;
      return;
    }
    return renderFile(body, node, ctx);
  }

  /** The chip saying where a place's content comes from. */
  function sourceHtml(source) {
    if (!source || source.kind === 'project' || source.kind === 'world') return '';
    if (source.kind === 'repository') return `<span class="files-chip" title="${esc(source.role === 'project-wiki' ? 'Project Memory' : 'Branch')} ${esc(source.branch)} · commit ${esc(source.commit)}">${ICONS.repository}<span>${esc(source.branch)}</span><code>${esc(String(source.commit).slice(0, 7))}</code></span>`;
    return `<span class="files-chip data" title="Data resource ${esc(source.name)}">${ICONS.data}<span>${esc(source.name)}</span></span>`;
  }

  /** Why a file did not load, when the server said nothing more. */
  function statusText(status) {
    if (status === 429) return 'Too many requests from this network. Try again in a minute.';
    if (status >= 500) return 'tavya is busy or restarting. Try again in a moment.';
    return status === 403 || status === 404 ? 'This no longer exists, or you can’t see it.' : 'This didn’t load. Refresh the page and try again.';
  }

  globalThis.KarmaxFileView = { loadPdfView, loadHighlighter, ICONS, GLYPHS, statusText, parts, join, parent, resolve, formatBytes, formatModified, dayLabel, sortEntries, photoEntries, firstDir,
    isPhoto, label, render, sourceHtml, wireListing, listingOf, layoutOf, language, splitHighlightedLines, parseDelimited, resolveImages };
})();
