// The public page of a shared snapshot of project files (/share/files/<id>[/<path>]),
// drawn with web/file-view.js without loading the console. Navigation inside the
// shared folder stays on this page (history entries per place).
(() => {
  try {
    const theme = localStorage.getItem('karmax-theme');
    if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
  } catch {}
  const root = document.getElementById('shared-files');
  if (!root) return;
  const FV = globalThis.KarmaxFileView;
  const share = root.dataset.share;
  const rootName = root.dataset.root || 'Files';
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const base = `/share/files/${share}`;
  const href = (where) => `${base}${FV.parts(where).length ? `/${FV.parts(where).map(encodeURIComponent).join('/')}` : ''}`;
  const raw = (where, download) => `/api/shared-files/${share}/raw?path=${encodeURIComponent(where)}${download ? '&download=1' : ''}`;
  const here = () => location.pathname.slice(base.length).split('/').filter(Boolean).map((part) => {
    try { return decodeURIComponent(part); } catch { return part; }
  }).join('/');
  // An upload-only link: a drop box. It shows the folder's name and what you send, never what is there.
  if (root.dataset.kind === 'upload') return dropBox();
  let math = true;
  try { math = localStorage.getItem('karmax-mathjax') !== '0'; } catch {}
  const created = new Date(root.dataset.created);
  const latest = root.dataset.kind === 'latest';
  root.innerHTML = `<header class="shared-heading"><div class="shared-eyebrow">Shared files</div>
      <div class="shared-toolbar">${latest ? '<p title="Always what is there now.">Latest</p>'
        : `<p title="A fixed snapshot: later changes aren’t included.">Snapshot · <time datetime="${esc(root.dataset.created)}">${esc(created.toISOString().slice(0, 10))}</time></p>`}</div></header>
    <div class="files-page shared-files-view">
      <div class="files-bar"><div class="files-address"><nav class="files-crumbs" aria-label="Path"></nav></div><span class="files-source"></span></div>
      <div class="files-body"><div class="files-status" role="status" aria-busy="true">Loading…</div></div></div>`;
  const body = root.querySelector('.files-body');
  // The sort holds while you browse the link (one page, so nothing is kept).
  let revision = 0, previous = null, sort = { key: 'name', dir: 1 };

  const draw = async () => {
    const current = ++revision;
    const where = here();
    const parts = FV.parts(where);
    root.querySelector('.files-crumbs').innerHTML = [`<a class="files-crumb files-crumb-root" data-local href="${esc(href(''))}">${esc(rootName)}</a>`,
      ...parts.map((part, i) => `<span class="files-sep" aria-hidden="true">/</span><a class="files-crumb" data-local href="${esc(href(parts.slice(0, i + 1).join('/')))}"${i === parts.length - 1 ? ' aria-current="page"' : ''}>${esc(part)}</a>`)].join('');
    body.innerHTML = '<div class="files-status" role="status" aria-busy="true">Loading…</div>';
    let node;
    try {
      const response = await fetch(`/api/shared-files/${share}?path=${encodeURIComponent(where)}&derived=1`);
      node = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(node.error || FV.statusText(response.status));
    } catch (error) {
      if (current !== revision) return;
      body.innerHTML = `<div class="files-status error" role="alert">${esc(error.message)}</div>`;
      return;
    }
    if (current !== revision) return;
    document.title = `${parts.at(-1) || rootName} · ${document.title.split(' · ').pop()}`;
    root.querySelector('.files-source').innerHTML = FV.sourceHtml(node.source);
    // A shared file's node is named by the file itself; its address is the link.
    const shown = node.shared?.kind === 'directory' ? node : { ...node, path: node.path || rootName };
    const from = previous && FV.parent(previous) === where ? FV.parts(previous).pop() : null;
    previous = where;
    const ctx = {
      href, raw: (path, download) => raw(node.shared?.kind === 'directory' ? path : '', download), link: ' data-local', from,
      sort, onSort: (key) => {
        sort = sort.key === key ? { key, dir: -sort.dir } : { key, dir: FV.firstDir(key) };
        FV.render(body, shown, { ...ctx, sort, from: null });
        body.querySelector(`[data-sort="${key}"]`)?.focus();
      },
      shows: () => current === revision, fetch: (url) => fetch(url),
      markdown: async (el, text, after) => {
        el.innerHTML = KarmaxMarkdown.renderMarkdown(text, { math });
        after(el);
        if (!math || !el.querySelector('.md-math') || !(await KarmaxMarkdown.ensureMathJax())) return;
        try { await window.MathJax.typesetPromise([...el.querySelectorAll('.md-math')]); } catch { /* readable TeX stays */ }
      },
      copy: (text) => navigator.clipboard.writeText(text),
    };
    FV.render(body, shown, ctx);
  };

  // Places inside the snapshot open here; everything else navigates normally.
  root.addEventListener('click', (event) => {
    const link = event.target.closest('a[data-local]');
    if (!link || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    if (link.classList.contains('disabled')) { event.preventDefault(); return; }
    event.preventDefault();
    if (link.getAttribute('href') !== location.pathname) history.pushState({}, '', link.getAttribute('href'));
    draw();
  });
  addEventListener('popstate', draw);
  draw();

  // Upload, progress, done: one request per file (XHR, for its upload progress), a few at a time.
  function dropBox() {
    root.innerHTML = `<section class="shared-drop">
        <div class="shared-eyebrow">Upload files</div>
        <h1 class="shared-drop-title">${esc(rootName)}</h1>
        <label class="shared-drop-zone" tabindex="0" title="You can add files here; you can’t see what is already in this folder.">
          <input type="file" multiple hidden>
          <span class="shared-drop-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4"/><path d="m7 9 5-5 5 5"/><path d="M5 20h14"/></svg></span>
          <span>Drop files here or <u>choose files</u></span>
        </label>
        <ul class="shared-drop-list" aria-live="polite"></ul>
      </section>`;
    const zone = root.querySelector('.shared-drop-zone');
    const input = zone.querySelector('input');
    const list = root.querySelector('.shared-drop-list');
    const queue = [];
    let running = 0;
    const pump = () => {
      while (running < 3 && queue.length) {
        const { file, row } = queue.shift();
        running++;
        send(file, row).finally(() => { running--; pump(); });
      }
    };
    const send = (file, row) => new Promise((resolve) => {
      const bar = row.querySelector('progress');
      const state = row.querySelector('.shared-drop-state');
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/shared-files/${share}/uploads?name=${encodeURIComponent(file.name)}`);
      xhr.setRequestHeader('content-type', 'application/octet-stream');
      xhr.upload.onprogress = (event) => { if (event.lengthComputable) bar.value = event.loaded / event.total; };
      const finish = (ok, text) => {
        bar.hidden = true;
        row.classList.add(ok ? 'done' : 'failed');
        state.textContent = text;
        resolve();
      };
      xhr.onload = () => {
        let answer = {};
        try { answer = JSON.parse(xhr.responseText); } catch {}
        if (xhr.status >= 200 && xhr.status < 300) finish(true, answer.name && answer.name !== file.name ? `Uploaded as ${answer.name}` : 'Uploaded');
        else finish(false, answer.error || 'Couldn’t upload this file.');
      };
      xhr.onerror = () => finish(false, 'Couldn’t reach the server.');
      xhr.send(file);
    });
    const add = (files) => {
      for (const file of files) {
        const row = document.createElement('li');
        row.className = 'shared-drop-file';
        row.innerHTML = `<span class="shared-drop-name">${esc(file.name)}</span><span class="shared-drop-size">${esc(FV.formatBytes(file.size))}</span>
          <progress max="1" value="0" aria-label="Uploading ${esc(file.name)}"></progress><span class="shared-drop-state" role="status"></span>`;
        list.append(row);
        queue.push({ file, row });
      }
      pump();
    };
    input.addEventListener('change', () => { add([...input.files]); input.value = ''; });
    zone.addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); input.click(); } });
    zone.addEventListener('dragover', (event) => { event.preventDefault(); zone.classList.add('over'); });
    zone.addEventListener('dragleave', () => zone.classList.remove('over'));
    zone.addEventListener('drop', (event) => { event.preventDefault(); zone.classList.remove('over'); add([...(event.dataTransfer?.files || [])]); });
  }
})();
