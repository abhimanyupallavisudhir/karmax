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
    // Share makes a public link: a chain link (an arrow would read as Upload).
    share: svg('<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7.1-7.1l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7.1 7.1l1.7-1.7"/>', 15, 2),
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
  // What a person sees an entry called: the project wiki is "Wiki", never its storage folder's name (CEO 2026-12-11).
  const label = (entry) => (entry.mount === 'wiki' ? 'Wiki' : entry.name);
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

  // When it changed, short: today's time, Yesterday, a date this year, else with the year.
  function formatModified(ms, now = Date.now()) {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const when = new Date(ms), today = new Date(now);
    const day = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const days = Math.round((day(today) - day(when)) / 86_400_000);
    if (days === 0) return `Today ${when.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
    if (days === 1) return 'Yesterday';
    return when.toLocaleDateString(undefined, when.getFullYear() === today.getFullYear()
      ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' });
  }
  const fullTime = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'short' }) : '');
  // A Photos group: Today, Yesterday, then the day.
  function dayLabel(ms, now = Date.now()) {
    if (!Number.isFinite(ms) || ms <= 0) return 'Undated';
    const label = formatModified(ms, now);
    if (label.startsWith('Today')) return 'Today';
    if (label === 'Yesterday') return label;
    return new Date(ms).toLocaleDateString(undefined, new Date(ms).getFullYear() === new Date(now).getFullYear()
      ? { weekday: 'short', day: 'numeric', month: 'long' } : { day: 'numeric', month: 'long', year: 'numeric' });
  }

  function listingHtml(node, ctx) {
    const entries = node.entries || [];
    if (!entries.length) return `<div class="files-status muted">${node.path ? 'Empty folder' : esc(ctx.emptyRoot || 'Empty folder')}</div>`;
    const layout = ctx.layout === 'grid' || ctx.layout === 'photos' ? ctx.layout : 'list';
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
    const rowAttrs = (entry, extra = '') => `class="files-row kind-${esc(entry.kind)}${entry.mount ? ` mount-${esc(entry.mount)}` : ''}${extra}" data-name="${esc(entry.name)}"${label(entry) !== entry.name ? ` data-label="${esc(label(entry))}"` : ''} data-kind="${esc(entry.kind)}"${entry.mount ? ` data-mount="${esc(entry.mount)}"` : ''}`;
    const sort = ctx.sort?.key && SORTS[ctx.sort.key] ? ctx.sort : { key: 'name', dir: 1 };
    // The column headers sort (when the caller can re-draw); in a grid, the same three as a compact strip.
    const header = (cls) => `<div class="${cls}" role="group" aria-label="Sort by">${Object.entries(SORTS).map(([key, label]) => {
      const on = sort.key === key;
      const arrow = on ? `<span class="files-sort-arrow" aria-hidden="true">${sort.dir === 1 ? '↑' : '↓'}</span>` : '';
      const hint = on ? `Sorted by ${label.toLowerCase()}, ${(key === 'name') === (sort.dir === 1) ? (key === 'name' ? 'A to Z' : 'oldest or smallest first') : (key === 'name' ? 'Z to A' : 'newest or largest first')}. Click to reverse; folders stay first.`
        : `Sort by ${label.toLowerCase()} (folders stay first)`;
      return ctx.onSort ? `<button type="button" class="files-col files-col-${key}${on ? ' sorted' : ''}" data-sort="${key}" aria-pressed="${on}" title="${esc(hint)}">${label}${arrow}</button>`
        : `<span class="files-col files-col-${key}">${label}</span>`;
    }).join('')}</div>`;

    if (layout === 'list') {
      return `${header('files-head')}<ul class="files-list" role="list">${sortEntries(entries, sort).map((entry) => {
        const where = join(node.path, entry.name);
        return `<li ${rowAttrs(entry)}>
      <a class="files-link" href="${esc(ctx.href(where))}"${ctx.link || ''}${ctx.keys === false ? ' tabindex="-1"' : ''}><span class="files-icon">${icon(entry)}${thumb(entry, where)}</span><span class="files-name">${esc(label(entry))}</span>${badge(entry)}</a>
      <span class="files-modified">${modified(entry)}</span><span class="files-size">${size(entry)}</span></li>`;
      }).join('')}</ul>`;
    }
    // A tile: the picture (a thumbnail, else a folder's icon or the file's type) and its name.
    const tile = (entry, photos) => {
      const where = join(node.path, entry.name);
      const video = entry.kind === 'file' && VIDEO.test(entry.name);
      const type = entry.kind === 'file' ? fileType(entry.name) : '';
      const media = isFolder(entry) || entry.mount || !type ? `<span class="files-tile-icon">${icon(entry)}</span>` : `<span class="files-tile-type">${esc(type)}</span>`;
      const hint = [label(entry), entry.modified ? fullTime(entry.modified) : '', entry.size !== undefined && !isFolder(entry) ? formatBytes(entry.size) : ''].filter(Boolean).join('\n');
      return `<li ${rowAttrs(entry, ' files-tile')}>
      <a class="files-link" href="${esc(ctx.href(where))}"${ctx.link || ''}${ctx.keys === false ? ' tabindex="-1"' : ''} title="${esc(hint)}"${photos ? ` aria-label="${esc(label(entry))}"` : ''}><span class="files-tile-media${thumbable(entry) ? ' thumbable' : ''}">${media}${thumb(entry, where)}${video ? '<span class="files-tile-play" aria-hidden="true">▶</span>' : ''}</span>${photos ? '' : `<span class="files-name">${esc(label(entry))}</span>`}</a></li>`;
    };
    if (layout === 'grid') return `${ctx.onSort ? header('files-head files-grid-head') : ''}<ul class="files-list files-grid" role="list">${sortEntries(entries, sort).map((entry) => tile(entry, false)).join('')}</ul>`;
    // Photos: only images and videos, newest first, a group per day.
    const photos = photoEntries(entries);
    if (!photos.length) return `<div class="files-status muted">No photos or videos in this folder.</div>`;
    const groups = [];
    for (const entry of photos) {
      const label = dayLabel(photoTime(entry));
      if (groups.at(-1)?.label !== label) groups.push({ label, entries: [] });
      groups.at(-1).entries.push(entry);
    }
    return `<div class="files-photos">${groups.map((group) => `<section class="files-day" aria-label="${esc(group.label)}"><h3 class="files-day-title">${esc(group.label)}</h3>
      <ul class="files-list files-grid files-photo-grid" role="list">${group.entries.map((entry) => tile(entry, true)).join('')}</ul></section>`).join('')}</div>`;
  }
  /** When a photo was taken, as Photos orders and groups them: its EXIF date (a video's recording time) once known, else when it last changed. */
  const photoTime = (entry) => entry.derived?.taken ?? entry.modified;
  /** A folder's photos and videos as Photos shows them: newest first (undated last), then by name. */
  function photoEntries(entries) {
    const byTime = new Map((entries || []).filter(isPhoto).map((entry) => [{ ...entry, modified: photoTime(entry) }, entry]));
    return sortEntries([...byTime.keys()], { key: 'modified', dir: -1 }).map((shown) => byTime.get(shown));
  }

  /** Where a move from link `at` lands: `next`/`prev` (in order), `up`/`down`
   *  (a list: the next row; tiles: the nearest tile in the row above or below, as
   *  laid out), `home`/`end`, `pageUp`/`pageDown` (about a screen). From no link
   *  (`at` < 0): the first, or the last for `prev`/`up`/`end`/`pageUp`. */
  function moveTarget(links, at, dir, grid = false, page = 600) {
    if (!links.length) return null;
    const last = links.length - 1;
    if (at < 0 || dir === 'home' || dir === 'end') return links[dir === 'end' || (at < 0 && ['prev', 'up', 'pageUp'].includes(dir)) ? last : 0];
    if (dir === 'next' || dir === 'prev' || (!grid && (dir === 'down' || dir === 'up'))) return links[Math.max(0, Math.min(last, at + (dir === 'next' || dir === 'down' ? 1 : -1)))];
    const box = (link) => link.getBoundingClientRect();
    const here = box(links[at]), center = here.left + here.width / 2;
    const down = dir === 'down' || dir === 'pageDown';
    if (dir === 'up' || dir === 'down') {
      // The nearest tile in the next row that way (a short last row: its last tile).
      let best = null, bestRow = Infinity, bestX = Infinity;
      for (const link of links) {
        const other = box(link);
        const row = down ? other.top - here.top : here.top - other.top;
        if (row < here.height / 2) continue;
        const x = Math.abs(other.left + other.width / 2 - center);
        if (row < bestRow - 1 || (Math.abs(row - bestRow) <= 1 && x < bestX)) { best = link; bestRow = row; bestX = x; }
      }
      return best || links[down ? last : 0];
    }
    // A page: the farthest row within a screen that way, in this column.
    let best = null, bestRow = 0, bestX = Infinity;
    for (const link of links) {
      const other = box(link);
      const row = down ? other.top - here.top : here.top - other.top;
      if (row < here.height / 2 || row > page - here.height) continue;
      const x = Math.abs(other.left + other.width / 2 - center);
      if (row > bestRow + 1 || (Math.abs(row - bestRow) <= 1 && x < bestX)) { best = link; bestRow = row; bestX = x; }
    }
    return best || links[down ? Math.min(last, at + 1) : Math.max(0, at - 1)];
  }

  // ↑/↓ move through the rows (in a grid, all four arrows move between tiles);
  // `from` (a name) gets the focus, as when coming back up. `ctx.onSort(key)`
  // answers a header's click; `ctx.onPhoto(name)` opens a photo (a plain click).
  // `ctx.keys === false`: the caller owns the keys (the console's command registry).
  function wireListing(body, from, ctx = {}) {
    const links = [...body.querySelectorAll('.files-link')];
    body.querySelectorAll('.files-thumb').forEach((img) => {
      img.addEventListener('load', () => { img.closest('.files-icon')?.classList.add('has-thumb'); img.closest('.files-tile-media')?.classList.add('has-thumb'); }, { once: true });
      img.addEventListener('error', () => { if (!img.dataset.derived) img.remove(); }, { once: true });
    });
    body.querySelectorAll('[data-sort]').forEach((button) => button.addEventListener('click', () => ctx.onSort?.(button.dataset.sort)));
    const grid = !!body.querySelector('.files-grid');
    // A body re-drawn in place (another sort or layout) keeps one key handler.
    listeners.get(body)?.abort();
    const wired = new AbortController();
    listeners.set(body, wired);
    // A thumbnail the server has not made yet answers 404: asked again a few times, later each time
    // (the try count lives on the img: a tile drawn again starts afresh), then the image itself
    // when it is small enough, else the file's icon. Loading always ends.
    body.addEventListener('error', (event) => {
      const img = event.target;
      if (!img.classList?.contains('files-thumb') || !img.dataset.derived) return;
      const tries = Number(img.dataset.tries || 0);
      if (img.dataset.derived === 'wait' && tries < DERIVED_RETRIES.length) {
        img.dataset.tries = String(tries + 1);
        setTimeout(() => { if (img.isConnected) img.src = withQuery(img.src.replace(/&r=\d+$/, ''), `r=${tries + 1}`); }, DERIVED_RETRIES[tries]);
        return;
      }
      const fallback = img.dataset.fallback;
      delete img.dataset.derived;
      if (fallback) img.src = fallback; else img.remove();
    }, { capture: true, signal: wired.signal });
    if (ctx.keys !== false) body.addEventListener('keydown', (event) => {
      if (event.target.closest?.('input, textarea, select, [contenteditable]')) return;
      const at = links.indexOf(document.activeElement);
      if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(event.key) || event.altKey || event.metaKey || event.ctrlKey) return;
      if (at < 0 && document.activeElement !== body && !body.contains(document.activeElement)) return;
      if (!grid && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) return;
      event.preventDefault();
      const dir = { ArrowDown: 'down', ArrowUp: 'up', ArrowLeft: 'prev', ArrowRight: 'next' }[event.key];
      moveTarget(links, at, dir, grid)?.focus();
    }, { signal: wired.signal });
    if (ctx.onPhoto) body.querySelectorAll('.files-photos .files-link').forEach((link) => link.addEventListener('click', (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0 || event.defaultPrevented) return;
      event.preventDefault();
      ctx.onPhoto(link.closest('.files-row').dataset.name);
    }));
    const back = from ? links.find((link) => link.closest('.files-row')?.dataset.name === from) : null;
    if (back) back.focus({ focusVisible: true });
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
   * errorText(message), textTools (head HTML for a text file) and onText(body, text, node). */
  async function renderFile(body, node, ctx) {
    shownPdfs.get(body)?.destroy();
    shownPdfs.delete(body);
    const name = parts(node.path).pop() || 'file';
    const raw = ctx.raw(node.path), download = ctx.raw(node.path, true);
    const head = (meta = '', tools = '') => `<div class="files-file-head"><span class="files-file-name">${esc(name)}</span><span class="files-file-meta">${meta}</span><span class="files-spacer"></span>${tools}
      <a class="btn sm icon" href="${esc(raw)}" target="_blank" rel="noopener" title="Open raw file in a new tab" aria-label="Open raw">${ICONS.open}</a>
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
    if (node.kind === 'directory') { body.innerHTML = listingHtml(node, ctx); wireListing(body, ctx.from, ctx); return; }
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
    if (source.kind === 'repository') return `<span class="files-chip" title="${esc(source.role === 'project-wiki' ? 'Project wiki' : 'Branch')} ${esc(source.branch)} · commit ${esc(source.commit)}">${ICONS.repository}<span>${esc(source.branch)}</span><code>${esc(String(source.commit).slice(0, 7))}</code></span>`;
    return `<span class="files-chip data" title="Data resource ${esc(source.name)}">${ICONS.data}<span>${esc(source.name)}</span></span>`;
  }

  /** Why a file did not load, when the server said nothing more. */
  function statusText(status) {
    if (status === 429) return 'Too many requests from this network. Try again in a minute.';
    if (status >= 500) return 'tavya is busy or restarting. Try again in a moment.';
    return status === 403 || status === 404 ? 'This no longer exists, or you can’t see it.' : 'This didn’t load. Refresh the page and try again.';
  }

  globalThis.KarmaxFileView = { loadPdfView, ICONS, statusText, parts, join, parent, resolve, formatBytes, formatModified, dayLabel, sortEntries, photoEntries, firstDir,
    isPhoto, label, render, sourceHtml, listingHtml, wireListing, moveTarget, language, splitHighlightedLines, parseDelimited, resolveImages };
})();
