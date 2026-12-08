// A PDF drawn by pdf.js inside tavya's own file viewer, never the browser's:
// one set of controls (the host's header), pages rendered only near what is on
// screen, a text layer to select, copy and find in, links, and the outline.
// The file viewer (web/app.js showArtifactViewer) and Files (web/file-view.js)
// load this on demand; pdf.js itself (web/vendor/pdfjs, scripts/vendor-pdfjs.mjs)
// only when a PDF opens. Wiki features/review-artifacts § PDFs.
(() => {
  // pdf.js 6.5.438. No `?v=` on these addresses: the gateway reads that as a
  // console release and refuses one it does not serve (static-assets.ts); they
  // revalidate by ETag like every unversioned asset.
  const BASE = '/vendor/pdfjs/';
  const asset = (file) => BASE + file;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const svg = (body, size = 16) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  const ICON = {
    contents: svg('<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4 6h.01M4 12h.01M4 18h.01"/>'),
    find: svg('<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>'),
    minus: svg('<path d="M6 12h12"/>'),
    plus: svg('<path d="M12 6v12M6 12h12"/>'),
    up: svg('<path d="m6 15 6-6 6 6"/>', 18),
    down: svg('<path d="m6 9 6 6 6-6"/>', 18),
    close: svg('<path d="m7 7 10 10M17 7 7 17"/>', 16),
    chevron: svg('<path d="m9 6 6 6-6 6"/>', 14),
  };
  const MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const MOD = MAC ? '⌘' : 'Ctrl+';
  const MIN_SCALE = 0.25, MAX_SCALE = 8;
  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

  // The library, its viewer component and their stylesheet, once per page.
  function load() {
    return (load.pending ||= (async () => {
      if (!document.querySelector('link[data-pdfjs]')) {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = asset('pdf_viewer.css');
        link.dataset.pdfjs = '';
        // Before the console's own sheet, so ours wins wherever both style a thing.
        document.head.insertBefore(link, document.head.querySelector('link[rel="stylesheet"]'));
      }
      const pdfjs = await import(asset('pdf.min.mjs'));
      pdfjs.GlobalWorkerOptions.workerSrc = asset('pdf.worker.min.mjs');
      globalThis.pdfjsLib = pdfjs;
      const viewer = await import(asset('pdf_viewer.min.mjs'));
      return { pdfjs, viewer };
    })().catch((error) => { load.pending = null; throw error; }));
  }

  // One live viewer answers ⌘F and the zoom keys: the one in the top open
  // dialog, else one on the page the pointer or focus is in.
  const live = new Set();
  function keyTarget() {
    const dialogs = [...document.querySelectorAll('dialog[open]')];
    const top = dialogs.at(-1);
    for (const view of [...live].reverse()) {
      if (!view.root.isConnected) continue;
      if (top) { if (top.contains(view.root)) return view; continue; }
      if (view.root.contains(document.activeElement) || view.root.matches(':hover')) return view;
    }
    return null;
  }
  document.addEventListener('keydown', (event) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    const view = keyTarget();
    if (!view) return;
    const key = event.key.toLowerCase();
    const action = key === 'f' && !event.shiftKey ? view.find
      : (key === '=' || key === '+') ? view.zoomIn
      : (key === '-' || key === '_') ? view.zoomOut
      : key === '0' ? view.fitWidth : null;
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    action();
  }, true);

  function controlsHtml() {
    const button = (cls, icon, label, title = label) =>
      `<button type="button" class="pdf-tool ${cls}" title="${esc(title)}" aria-label="${esc(label)}">${icon}<span class="artifact-tool-label">${esc(label)}</span></button>`;
    return `${button('pdf-contents', ICON.contents, 'Contents').replace('<button', '<button hidden aria-pressed="false"')}
      <label class="pdf-page" title="Go to page"><input type="text" inputmode="numeric" enterkeyhint="go" autocomplete="off" aria-label="Page" value="–" disabled><span class="pdf-page-total"></span></label>
      <span class="pdf-zoom" role="group" aria-label="Zoom">${button('pdf-zoom-out', ICON.minus, 'Zoom out', `Zoom out (${MOD}−)`)}<button type="button" class="pdf-tool pdf-zoom-value" title="Fit to width (${MOD}0)" aria-label="Fit to width">100%</button>${button('pdf-zoom-in', ICON.plus, 'Zoom in', `Zoom in (${MOD}+)`)}</span>
      ${button('pdf-find-toggle', ICON.find, 'Find', `Find (${MOD}F)`)}`;
  }

  /**
   * Show a PDF in `host` (an element whose size the caller sets).
   * options: url (read in byte ranges) or data (an ArrayBuffer), name,
   * controls (an element in the caller's header for page, zoom, find, contents),
   * onError(message) when it cannot be shown at all (the caller offers its download).
   * Returns { destroy(), find(), ready }.
   */
  function mount(host, options) {
    // A viewer whose page went away without closing it lets its worker go now.
    for (const view of live) if (!view.root.isConnected) view.destroy();
    const root = document.createElement('div');
    root.className = 'pdf-view';
    root.dataset.state = 'loading';
    root.innerHTML = `<div class="pdf-find" role="search" hidden>
        <span class="pdf-find-icon">${ICON.find}</span><input type="text" enterkeyhint="search" autocomplete="off" spellcheck="false" placeholder="Find in document" aria-label="Find in document">
        <span class="pdf-find-count" aria-live="polite"></span>
        <button type="button" class="pdf-tool" data-find="-1" title="Previous (⇧Enter)" aria-label="Previous match">${ICON.up}</button><button type="button" class="pdf-tool" data-find="1" title="Next (Enter)" aria-label="Next match">${ICON.down}</button><button type="button" class="pdf-tool" data-find-close title="Close (Esc)" aria-label="Close find">${ICON.close}</button></div>
      <nav class="pdf-outline" aria-label="Contents" hidden></nav>
      <div class="pdf-scroll" tabindex="0" aria-label="${esc(options.name || 'PDF')}"><div class="pdfViewer"></div></div>
      <div class="pdf-chip" aria-hidden="true"></div>
      <div class="pdf-status" role="status"><span class="pdf-spinner" aria-hidden="true"></span><span class="pdf-status-text">Loading…</span></div>`;
    host.appendChild(root);
    const controls = options.controls || document.createElement('span');
    controls.classList.add('pdf-controls');
    controls.innerHTML = controlsHtml();
    const $ = (sel, from = root) => from.querySelector(sel);
    const scroll = $('.pdf-scroll'), pages = $('.pdfViewer'), outline = $('.pdf-outline'), chip = $('.pdf-chip');
    const findBar = $('.pdf-find'), findInput = $('.pdf-find input'), findCount = $('.pdf-find-count');
    const pageInput = $('.pdf-page input', controls), pageTotal = $('.pdf-page-total', controls), zoomValue = $('.pdf-zoom-value', controls);
    const contentsButton = $('.pdf-contents', controls);
    const abort = new AbortController();
    const on = (target, type, fn, opts = {}) => target.addEventListener(type, fn, { ...opts, signal: abort.signal });
    let task = null, doc = null, viewer = null, eventBus = null, linkService = null, destroyed = false;
    let fitting = true;
    const status = (text, kind = '') => {
      root.dataset.state = kind || 'loading';
      $('.pdf-status-text').textContent = text;
    };

    // Fit-width with a gutter that follows the theme's spacing (pdf.js's own
    // fit leaves none once page borders are off).
    const gutter = () => parseFloat(getComputedStyle(root).getPropertyValue('--pdf-gutter')) || 0;
    const fitScale = () => {
      const page = viewer?.getPageView(Math.max(0, viewer.currentPageNumber - 1));
      if (!page?.width) return null;
      return clamp(((scroll.clientWidth - 2 * gutter()) / page.width) * page.scale, MIN_SCALE, MAX_SCALE);
    };
    const fitWidth = () => {
      if (!viewer?.pagesCount) return;
      fitting = true;
      const scale = fitScale();
      if (scale) viewer.currentScale = scale;
    };
    // pdf.js keeps a scale to the hundredth: the zoom asked for is kept here,
    // so a trackpad's many tiny steps add up instead of rounding away.
    let wanted = null;
    const zoomBy = (factor, origin) => {
      if (!viewer?.pagesCount) return;
      fitting = false;
      const from = wanted && Math.abs(wanted - viewer.currentScale) < 0.02 ? wanted : viewer.currentScale;
      wanted = clamp(from * factor, MIN_SCALE, MAX_SCALE);
      viewer.updateScale({ scaleFactor: wanted / viewer.currentScale, origin, drawingDelay: 250 });
    };
    // A button press steps through round figures (100%, 125%, 150%…).
    const STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5, 6, 8];
    const step = (direction) => {
      if (!viewer?.pagesCount) return;
      const now = viewer.currentScale;
      const next = direction > 0 ? STEPS.find((s) => s > now + 0.005) : [...STEPS].reverse().find((s) => s < now - 0.005);
      if (next) zoomBy(next / now);
    };
    const zoomIn = () => step(1), zoomOut = () => step(-1);

    // The page shown, in the header and (where the header has no room) a chip.
    let chipTimer = 0;
    const showPage = (number) => {
      if (document.activeElement !== pageInput) pageInput.value = String(number);
      chip.textContent = `${number} / ${viewer?.pagesCount || '–'}`;
      root.classList.add('chip-on');
      clearTimeout(chipTimer);
      chipTimer = setTimeout(() => root.classList.remove('chip-on'), 1200);
    };
    const goToPage = (value) => {
      const n = Math.round(Number(value));
      if (viewer?.pagesCount && n >= 1 && n <= viewer.pagesCount) viewer.currentPageNumber = n;
      pageInput.value = String(viewer?.currentPageNumber || '–');
    };

    // Find: a bar over the pages' top right; Enter / ⇧Enter step through matches.
    const findState = (type, findPrevious = false) => eventBus?.dispatch('find', {
      source: root, type, query: findInput.value, caseSensitive: false, entireWord: false,
      highlightAll: true, findPrevious, matchDiacritics: false,
    });
    const find = () => {
      findBar.hidden = false;
      root.classList.add('finding');
      $('.pdf-find-toggle', controls).setAttribute('aria-pressed', 'true');
      findInput.focus();
      findInput.select();
    };
    const closeFind = () => {
      if (findBar.hidden) return;
      findBar.hidden = true;
      root.classList.remove('finding');
      $('.pdf-find-toggle', controls).setAttribute('aria-pressed', 'false');
      findCount.textContent = '';
      findInput.removeAttribute('aria-invalid');
      eventBus?.dispatch('findbarclose', { source: root });
      scroll.focus({ preventScroll: true });
    };

    on($('.pdf-find-toggle', controls), 'click', () => (findBar.hidden ? find() : closeFind()));
    on(findInput, 'input', () => { if (findInput.value) findState(''); else { findCount.textContent = ''; findInput.removeAttribute('aria-invalid'); eventBus?.dispatch('findbarclose', { source: root }); } });
    on(findInput, 'keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); if (findInput.value) findState('again', event.shiftKey); }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeFind(); }
    });
    findBar.querySelectorAll('[data-find]').forEach((button) => on(button, 'click', () => { if (findInput.value) findState('again', button.dataset.find === '-1'); }));
    on($('[data-find-close]'), 'click', closeFind);
    // Esc closes find before whatever holds the viewer.
    on(root, 'keydown', (event) => {
      if (event.key === 'Escape' && !findBar.hidden) { event.preventDefault(); event.stopPropagation(); closeFind(); }
    });
    on($('.pdf-zoom-in', controls), 'click', zoomIn);
    on($('.pdf-zoom-out', controls), 'click', zoomOut);
    on(zoomValue, 'click', fitWidth);
    on(pageInput, 'focus', () => pageInput.select());
    on(pageInput, 'keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); goToPage(pageInput.value); scroll.focus({ preventScroll: true }); }
      else if (event.key === 'Escape') { pageInput.value = String(viewer?.currentPageNumber || '–'); }
      event.stopPropagation();
    });
    on(pageInput, 'change', () => goToPage(pageInput.value));

    // ⌘/Ctrl + wheel (and a trackpad's pinch, which arrives as one) zooms
    // around the pointer; the small steps add up rather than round away.
    on(scroll, 'wheel', (event) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
      zoomBy(Math.exp(-delta / 300), [event.clientX, event.clientY]);
    }, { passive: false });
    // Two fingers pinch the pages, not the whole page around them.
    let pinch = null;
    const span = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    on(scroll, 'touchstart', (event) => {
      if (event.touches.length !== 2) { pinch = null; return; }
      pinch = { distance: span(event.touches) };
      event.preventDefault();
    }, { passive: false });
    on(scroll, 'touchmove', (event) => {
      if (!pinch || event.touches.length !== 2) return;
      event.preventDefault();
      const distance = span(event.touches);
      const factor = distance / pinch.distance;
      if (Math.abs(factor - 1) < 0.02) return;
      pinch.distance = distance;
      const [a, b] = event.touches;
      zoomBy(factor, [(a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2]);
    }, { passive: false });
    on(scroll, 'touchend', (event) => { if (event.touches.length < 2) pinch = null; }, { passive: true });
    // Safari's trackpad pinch on a Mac.
    let gesture = 1;
    on(scroll, 'gesturestart', (event) => { event.preventDefault(); gesture = 1; });
    on(scroll, 'gesturechange', (event) => {
      event.preventDefault();
      zoomBy(event.scale / gesture, [event.clientX, event.clientY]);
      gesture = event.scale;
    });
    // A width change (the window, a phone turned, the contents docked) refits.
    const resized = new ResizeObserver(() => { if (fitting) fitWidth(); });
    resized.observe(scroll);

    // Contents: the document's outline, with each entry's page like a printed
    // table of contents; docked beside the pages where there is room.
    let outlineItems = [], chosen = null;
    const toggleOutline = (open = outline.hidden) => {
      outline.hidden = !open;
      root.classList.toggle('outline-open', open);
      contentsButton.setAttribute('aria-pressed', String(open));
      if (open) markOutline(viewer?.currentPageNumber || 1, true);
    };
    on(contentsButton, 'click', () => toggleOutline());
    const markOutline = (page, reveal = false) => {
      if (outline.hidden || !outlineItems.length) return;
      // The entry last chosen while its page shows, else the last that starts by this page.
      let current = chosen?.page === page ? chosen : null;
      if (!current) for (const item of outlineItems) if (item.page && item.page <= page) current = item;
      outline.querySelectorAll('.current').forEach((el) => el.classList.remove('current'));
      if (!current) return;
      current.el.classList.add('current');
      // Open the branches it sits in.
      for (let li = current.el.closest('li')?.parentElement?.closest('li'); li; li = li.parentElement?.closest('li')) {
        li.classList.add('open');
        li.querySelector(':scope > .pdf-outline-row > .pdf-outline-twist')?.setAttribute('aria-expanded', 'true');
      }
      if (reveal) current.el.scrollIntoView({ block: 'nearest' });
    };
    const destPage = async (dest) => {
      try {
        const explicit = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
        const ref = Array.isArray(explicit) ? explicit[0] : null;
        if (ref == null) return null;
        return Number.isInteger(ref) ? ref + 1 : (await doc.getPageIndex(ref)) + 1;
      } catch { return null; }
    };
    const buildOutline = async (entries) => {
      const list = (items, depth) => `<ul>${items.map((item, i) => {
        const children = item.items?.length ? list(item.items, depth + 1) : '';
        return `<li class="${depth === 0 && children ? 'open' : ''}" data-depth="${depth}"><div class="pdf-outline-row">${children
          ? `<button type="button" class="pdf-outline-twist" aria-label="Show sections" aria-expanded="${depth === 0}">${ICON.chevron}</button>` : '<span class="pdf-outline-twist"></span>'}<a href="#" class="pdf-outline-entry" data-path="${depth}:${i}"><span class="pdf-outline-title">${esc(item.title || 'Untitled')}</span><span class="pdf-outline-page"></span></a></div>${children}</li>`;
      }).join('')}</ul>`;
      outline.innerHTML = `<div class="pdf-outline-head">Contents</div>${list(entries, 0)}`;
      const flat = [];
      const walk = (items) => items.forEach((item) => { flat.push(item); if (item.items?.length) walk(item.items); });
      walk(entries);
      const links = [...outline.querySelectorAll('.pdf-outline-entry')];
      outlineItems = flat.map((item, i) => ({ item, el: links[i], page: null }));
      outlineItems.forEach((entry) => on(entry.el, 'click', (event) => {
        event.preventDefault();
        chosen = entry;
        if (entry.item.dest) linkService.goToDestination(entry.item.dest).then(() => markOutline(viewer.currentPageNumber));
        else if (entry.item.url) window.open(entry.item.url, '_blank', 'noopener');
        if (root.clientWidth < 760) toggleOutline(false);
      }));
      on(outline, 'click', (event) => {
        const twist = event.target.closest('button.pdf-outline-twist');
        if (!twist) return;
        const open = twist.closest('li').classList.toggle('open');
        twist.setAttribute('aria-expanded', String(open));
      });
      // Pages are looked up in the background; the list works before they arrive.
      for (const entry of outlineItems) {
        if (destroyed) return;
        if (!entry.item.dest) continue;
        entry.page = await destPage(entry.item.dest);
        if (entry.page) entry.el.querySelector('.pdf-outline-page').textContent = String(entry.page);
      }
      markOutline(viewer.currentPageNumber);
    };

    const ready = (async () => {
      const { pdfjs, viewer: V } = await load();
      if (destroyed) return;
      eventBus = new V.EventBus();
      // A link or contents entry goes to its place at the zoom chosen here, not the one it names.
      linkService = new V.PDFLinkService({ eventBus, externalLinkTarget: V.LinkTarget.BLANK, externalLinkRel: 'noopener noreferrer nofollow', ignoreDestinationZoom: true });
      const findController = new V.PDFFindController({ eventBus, linkService });
      viewer = new V.PDFViewer({
        container: scroll, viewer: pages, eventBus, linkService, findController,
        removePageBorders: true, textLayerMode: 1, annotationMode: pdfjs.AnnotationMode.ENABLE,
        imageResourcesPath: `${BASE}images/`, l10n: new V.GenericL10n(),
      });
      linkService.setViewer(viewer);
      eventBus.on('pagesinit', () => {
        fitWidth();
        scroll.scrollTop = 0;
        pageInput.disabled = false;
        pageTotal.textContent = `/ ${viewer.pagesCount}`;
        pageInput.style.setProperty('--digits', String(String(viewer.pagesCount).length));
        showPage(1);
        root.dataset.state = 'ready';
      });
      eventBus.on('pagechanging', ({ pageNumber }) => { showPage(pageNumber); markOutline(pageNumber); });
      eventBus.on('scalechanging', ({ scale }) => { zoomValue.textContent = `${Math.round(scale * 100)}%`; });
      eventBus.on('updatefindmatchescount', ({ matchesCount: { current, total } }) => {
        findCount.textContent = total ? `${current} of ${total}` : '';
      });
      eventBus.on('updatefindcontrolstate', ({ state, matchesCount }) => {
        const none = state === V.FindState.NOT_FOUND && findInput.value;
        findInput.toggleAttribute('aria-invalid', !!none);
        if (none) findCount.textContent = 'No matches';
        else if (matchesCount?.total) findCount.textContent = `${matchesCount.current} of ${matchesCount.total}`;
      });
      task = pdfjs.getDocument({
        ...(options.data ? { data: options.data } : { url: options.url }),
        cMapUrl: `${BASE}cmaps/`, cMapPacked: true, standardFontDataUrl: `${BASE}standard_fonts/`,
        wasmUrl: `${BASE}wasm/`, iccUrl: `${BASE}iccs/`,
        // The page fetches these and hands them over: the worker's own policy reads nothing.
        useWorkerFetch: false, enableXfa: false,
      });
      task.onProgress = ({ loaded, total }) => {
        if (root.dataset.state === 'loading' && total > 0) status(`Loading… ${Math.min(99, Math.round((loaded / total) * 100))}%`);
      };
      // A password-protected PDF asks for its password in place.
      task.onPassword = (answer, reason) => {
        root.dataset.state = 'password';
        const box = $('.pdf-status');
        box.innerHTML = `<form class="pdf-password"><span>${reason === 2 ? 'Wrong password. Try again.' : 'This PDF is password-protected.'}</span>
          <input type="password" autocomplete="off" aria-label="Password" placeholder="Password"><button type="submit" class="btn primary sm">Open</button></form>`;
        const form = box.querySelector('form');
        form.querySelector('input').focus();
        on(form, 'submit', (event) => {
          event.preventDefault();
          box.innerHTML = '<span class="pdf-spinner" aria-hidden="true"></span><span class="pdf-status-text">Opening…</span>';
          root.dataset.state = 'loading';
          answer(form.querySelector('input').value);
        });
      };
      doc = await task.promise;
      if (destroyed) return;
      viewer.setDocument(doc);
      linkService.setDocument(doc, null);
      const entries = await doc.getOutline().catch(() => null);
      if (destroyed || !entries?.length) return;
      contentsButton.hidden = false;
      await buildOutline(entries);
    })().catch((error) => {
      if (destroyed) return;
      const message = error?.name === 'InvalidPDFException' ? 'This file isn’t a readable PDF.'
        : error?.name === 'ResponseException' || error?.name === 'MissingPDFException' ? 'Couldn’t load this PDF. It may have moved or its link expired.'
        : 'Couldn’t show this PDF here.';
      status(message, 'error');
      options.onError?.(message, error);
    });

    const view = {
      root,
      find: () => { if (viewer?.pagesCount) find(); },
      zoomIn, zoomOut, fitWidth,
      ready,
      destroy() {
        if (destroyed) return;
        destroyed = true;
        live.delete(view);
        clearTimeout(chipTimer);
        abort.abort();
        resized.disconnect();
        try { viewer?.cleanup(); } catch { /* already gone */ }
        task?.destroy();
        root.remove();
        controls.innerHTML = '';
      },
    };
    live.add(view);
    return view;
  }

  globalThis.TavyaPdf = { mount, load };
})();
