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
  root.innerHTML = `<header class="shared-heading"><div class="shared-eyebrow">${root.dataset.node === 'directory' ? 'Shared files' : 'Shared file'}</div>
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
      // A page that could run script or draw a form is a download here, never a tab at this address.
      opensRaw: (name) => !/\.(?:html?|xhtml|svg)$/i.test(name),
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

  // Upload, progress, done, a few files at a time. A big file goes in resumable
  // parts (web/resumable-upload.js: on through a dropped connection; after a
  // reload, choosing it again goes on from what the server has); a small one in
  // one request (XHR, for its upload progress).
  function dropBox() {
    const R = globalThis.KarmaxResumable;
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
    const uploads = `/api/shared-files/${share}/uploads`;
    // What this browser started through this link and did not see finish: a reload resumes it.
    const records = R.records('tavya.dropUploads.v1');
    const keyOf = (file) => [share, file.name, file.size, file.lastModified].join('\n');
    const unfinished = new Map(); // key → its row, waiting for the same file to be chosen again
    const queue = [];
    let running = 0;
    const pump = () => {
      while (running < 3 && queue.length) {
        const { file, row } = queue.shift();
        running++;
        send(file, row).finally(() => { running--; pump(); });
      }
    };
    const rowFor = (name, size) => {
      const row = document.createElement('li');
      row.className = 'shared-drop-file';
      row.innerHTML = `<span class="shared-drop-name">${esc(name)}</span><span class="shared-drop-size">${esc(FV.formatBytes(size))}</span>
        <button type="button" class="shared-drop-cancel" title="Cancel this upload" aria-label="Cancel ${esc(name)}" hidden>✕</button>
        <progress max="1" value="0" aria-label="Uploading ${esc(name)}"></progress><span class="shared-drop-state" role="status"></span>`;
      list.append(row);
      return row;
    };
    const finish = (row, ok, text) => {
      row.querySelector('progress').hidden = true;
      row.querySelector('.shared-drop-cancel').hidden = true;
      row.classList.remove('waiting');
      row.classList.add(ok ? 'done' : 'failed');
      row.querySelector('.shared-drop-state').textContent = text;
    };
    const uploaded = (file, name) => name && name !== file.name ? `Uploaded as ${name}` : 'Uploaded';
    const until = (ms) => new Date(Date.now() + ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const STATES = { '': '', paused: 'Paused', retrying: 'Reconnecting…', offline: 'Offline · goes on when you’re back online' };
    const send = (file, row) => file.size >= R.MIN ? sendResumable(file, row) : sendOnce(file, row);

    function sendOnce(file, row) {
      return new Promise((resolve) => {
        const bar = row.querySelector('progress');
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `${uploads}?name=${encodeURIComponent(file.name)}`);
        xhr.setRequestHeader('content-type', 'application/octet-stream');
        xhr.upload.onprogress = (event) => { if (event.lengthComputable) bar.value = event.loaded / event.total; };
        xhr.onload = () => {
          let answer = {};
          try { answer = JSON.parse(xhr.responseText); } catch {}
          if (xhr.status >= 200 && xhr.status < 300) finish(row, true, uploaded(file, answer.name));
          else finish(row, false, answer.error || 'Couldn’t upload this file.');
          resolve();
        };
        xhr.onerror = () => { finish(row, false, 'Couldn’t reach the server.'); resolve(); };
        xhr.send(file);
      });
    }

    async function sendResumable(file, row) {
      const key = keyOf(file);
      const bar = row.querySelector('progress'), state = row.querySelector('.shared-drop-state'), cancel = row.querySelector('.shared-drop-cancel');
      const controller = new AbortController();
      let location = records.all().find((record) => record.key === key)?.location || null;
      let special = false;
      cancel.hidden = false;
      cancel.onclick = () => {
        controller.abort();
        if (location) R.request('DELETE', location).catch(() => {});
        records.forget(key);
        finish(row, false, 'Cancelled');
      };
      try {
        const name = await R.send({ file, location, signal: controller.signal,
          onProgress: (at) => { bar.value = file.size ? at / file.size : 1; if (!special) state.textContent = `${Math.floor(bar.value * 100)}%`; },
          onState: (now, wait) => {
            row.classList.toggle('waiting', now === 'waiting');
            special = now !== '';
            state.textContent = now === 'waiting' ? `Too many uploads for now · goes on at ${until(wait)}` : STATES[now] || `${Math.floor(bar.value * 100)}%`;
          },
          gone: () => { records.forget(key); location = null; },
          create: async (abort) => {
            const made = await R.request('POST', uploads, { headers: { 'upload-length': String(file.size), 'upload-metadata': R.metadataHeader({ filename: file.name }) }, signal: abort });
            // Resumable uploads aren't offered here: one request instead.
            if (made.status === 501) throw Object.assign(new Error('one request'), { once: true });
            if (made.status !== 201) throw R.refused(made);
            location = made.header('location');
            records.remember({ key, location, name: file.name, size: file.size, lastModified: file.lastModified, at: Date.now() });
            return { location, answer: made };
          },
          // Done once the server saved it, under the name it got.
          finished: (answer) => { const saved = answer.header('upload-saved-as'); return saved == null ? undefined : decodeURIComponent(saved); } });
        records.forget(key);
        finish(row, true, uploaded(file, name));
      } catch (error) {
        if (error.cancelled) return;
        if (error.once) return sendOnce(file, row);
        // A refusal for room keeps the bytes sent: the same file chosen again later saves it.
        if (error.status !== 507) records.forget(key);
        finish(row, false, error.unreadable ? 'This file changed or can’t be read: choose it again.' : error.message || 'Couldn’t upload this file.');
      }
    }

    const add = (files) => {
      for (const file of files) {
        const key = keyOf(file);
        const waiting = unfinished.get(key);
        unfinished.delete(key);
        const row = waiting ?? rowFor(file.name, file.size);
        row.classList.remove('failed');
        row.querySelector('.shared-drop-state').textContent = '';
        queue.push({ file, row });
      }
      pump();
    };

    // After a reload: what is still on the server waits for the same file to be chosen again.
    (async () => {
      for (const record of records.all().filter((record) => String(record.key).startsWith(`${share}\n`))) {
        const head = await R.request('HEAD', record.location).catch(() => ({ status: 0, header: () => null }));
        if (head.status === 404 || head.status === 410) { records.forget(record.key); continue; }
        const row = rowFor(record.name, record.size);
        const saved = head.status === 200 ? head.header('upload-saved-as') : null;
        if (saved != null) { records.forget(record.key); finish(row, true, uploaded(record, decodeURIComponent(saved))); continue; }
        const bar = row.querySelector('progress');
        if (head.status === 200) bar.value = record.size ? Number(head.header('upload-offset')) / record.size : 0;
        row.classList.add('waiting');
        row.querySelector('.shared-drop-state').textContent = 'Didn’t finish · choose it again to go on';
        const cancel = row.querySelector('.shared-drop-cancel');
        cancel.hidden = false;
        cancel.onclick = () => {
          R.request('DELETE', record.location).catch(() => {});
          records.forget(record.key);
          unfinished.delete(record.key);
          finish(row, false, 'Cancelled');
        };
        unfinished.set(record.key, row);
      }
    })();

    input.addEventListener('change', () => { add([...input.files]); input.value = ''; });
    zone.addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); input.click(); } });
    zone.addEventListener('dragover', (event) => { event.preventDefault(); zone.classList.add('over'); });
    zone.addEventListener('dragleave', () => zone.classList.remove('over'));
    zone.addEventListener('drop', (event) => { event.preventDefault(); zone.classList.remove('over'); add([...(event.dataTransfer?.files || [])]); });
  }
})();
