// Resumable uploads (tus 1.0), the one engine of the console's big uploads
// into data and of upload-only links' drop page (wiki features/project-files
// § Resumable uploads, § Sharing). The server cuts each part into the data's
// own blobs as it arrives, so a dropped connection, a pause or a reload loses
// at most the part in flight: HEAD says how much it has, and the next part
// starts there. Where an upload is made and when it is finished are the
// caller's (`create`, `finished`); this sends the bytes.
(() => {
  // Small files go in one request: faster below this (a part waits on restic's lock settle).
  const MIN = 16 * 1024 * 1024;
  // Each part lasts about `seconds` at the rate the last one went, within these bounds.
  const PART = { min: 8 * 1024 * 1024, max: 1024 * 1024 * 1024, seconds: 20 };

  function metadataHeader(fields) {
    return Object.entries(fields).filter(([, value]) => value !== undefined && value !== '')
      .map(([key, value]) => `${key} ${btoa(unescape(encodeURIComponent(String(value))))}`).join(',');
  }
  function nextPartSize(bytes, ms) {
    const rate = bytes / Math.max(ms, 50) * 1000;
    const size = Math.round(rate * PART.seconds / (1024 * 1024)) * 1024 * 1024;
    return Math.max(PART.min, Math.min(PART.max, size));
  }
  // A dropped connection, a restart, a busy upload or a rate limit: try again. Anything else is the server's answer.
  function retryable(status) {
    return status === 0 || status === 408 || status === 423 || status === 429 || (status >= 500 && status !== 501 && status !== 507);
  }
  const cancelled = () => Object.assign(new Error('cancelled'), { cancelled: true });
  // `ms`, or sooner when the browser is back online; a cancel rejects.
  function waitToRetry(ms, signal) {
    return new Promise((resolve, reject) => {
      const done = () => { clearTimeout(timer); window.removeEventListener('online', done); signal?.removeEventListener('abort', stop); resolve(); };
      const stop = () => { clearTimeout(timer); window.removeEventListener('online', done); reject(cancelled()); };
      const timer = setTimeout(done, ms);
      window.addEventListener('online', done);
      signal?.addEventListener('abort', stop, { once: true });
    });
  }
  // One tus request, as XHR (upload progress): resolves with any answer, status 0 when none came.
  function request(method, url, { headers = {}, body, onProgress, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(cancelled());
      const xhr = new XMLHttpRequest();
      signal?.addEventListener('abort', () => xhr.abort(), { once: true });
      xhr.open(method, url);
      xhr.setRequestHeader('tus-resumable', '1.0.0');
      for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
      if (onProgress) xhr.upload.onprogress = (event) => onProgress(event.loaded);
      xhr.onload = () => {
        let json = {};
        try { json = JSON.parse(xhr.responseText || '{}'); } catch {}
        resolve({ status: xhr.status, header: (name) => xhr.getResponseHeader(name), json });
      };
      xhr.onerror = () => resolve({ status: 0, header: () => null, json: {} });
      xhr.ontimeout = xhr.onerror;
      xhr.onabort = () => reject(cancelled());
      xhr.send(body ?? null);
    });
  }
  // The file changed or went away on this device: no retry brings it back.
  const readable = (file) => file.slice(0, 1).arrayBuffer().then(() => true, () => false);
  // The server's refusal as an error: its status, its reason, and when to try again (a rate limit's Retry-After).
  const refused = (answer) => Object.assign(new Error(answer.json?.error || `HTTP ${answer.status}`),
    { status: answer.status, retryAfter: Number(answer.header?.('retry-after')) || 0 });

  /**
   * Send `file` as a resumable upload, from where the server has it. `location`
   * is an upload already made (a reload); else `create(signal)` makes one and
   * answers `{location, answer}` (throwing the server's refusal). `finished(answer,
   * offset, location)` says when it is done and with what (default: every byte
   * sent, the upload's id); until then parts go, an empty one when every byte is
   * there but the server has not finished it. `gone()` hears that the server no
   * longer has `location` (a new one is made). `control.paused` holds it between
   * parts (setting it aborts the part in flight; `control.resume()` goes on);
   * `onState` hears '', 'paused', 'retrying', 'offline' or 'waiting' (a rate limit, with when).
   */
  async function send({ file, location = null, create, finished, gone = () => {}, request: ask = request, signal, onProgress = () => {}, onState = () => {},
    control = {}, retryMs = 1000, isReadable = readable }) {
    const size = file.size;
    const done = finished || ((answer, offset, at) => offset >= size ? decodeURIComponent(at.split('/').pop()) : undefined);
    let part = PART.min, delay = retryMs;
    for (;;) {
      if (signal?.aborted) throw cancelled();
      if (control.paused) {
        onState('paused');
        await new Promise((resolve, reject) => { control.resume = resolve; signal?.addEventListener('abort', () => reject(cancelled()), { once: true }); });
        control.resume = null;
        onState('');
        continue;
      }
      const partAbort = new AbortController();
      const stop = () => partAbort.abort();
      signal?.addEventListener('abort', stop, { once: true });
      control.stopPart = stop;
      try {
        let offset, answer;
        if (!location) {
          ({ location, answer } = await create(partAbort.signal));
          offset = 0;
        } else {
          answer = await ask('HEAD', location, { signal: partAbort.signal });
          // Gone (expired, or given up elsewhere): start it again.
          if (answer.status === 404 || answer.status === 410) { gone(); location = null; continue; }
          if (answer.status !== 200) throw refused(answer);
          offset = Number(answer.header('upload-offset')) || 0;
        }
        // The server answered: whatever was wrong with the connection is over.
        onState('');
        onProgress(offset);
        for (;;) {
          const result = done(answer, offset, location);
          if (result !== undefined) return result;
          if (control.paused) break;
          const end = Math.min(size, offset + part), started = performance.now();
          const sent = await ask('PATCH', location, { headers: { 'content-type': 'application/offset+octet-stream', 'upload-offset': String(offset) },
            body: file.slice(offset, end), signal: partAbort.signal, onProgress: (loaded) => onProgress(offset + loaded) });
          if (sent.status === 409 && sent.header('upload-offset') != null) { offset = Number(sent.header('upload-offset')); answer = sent; onProgress(offset); continue; }
          if (sent.status !== 204) throw refused(sent);
          if (end > offset) part = nextPartSize(end - offset, performance.now() - started);
          offset = Number(sent.header('upload-offset'));
          answer = sent;
          onProgress(offset);
          delay = retryMs;
          onState('');
        }
      } catch (error) {
        if (signal?.aborted) throw cancelled();
        if (error.cancelled) continue; // paused in the middle of a part: what arrived is kept
        if (!retryable(error.status)) throw error;
        if (error.status === 0 && !(await isReadable(file))) throw Object.assign(new Error('unreadable'), { status: 0, unreadable: true });
        // A rate limit says when; anything else backs off to 30 s.
        const wait = error.status === 429 && error.retryAfter ? error.retryAfter * 1000 : delay;
        onState(navigator.onLine === false ? 'offline' : error.status === 429 ? 'waiting' : 'retrying', wait);
        await waitToRetry(wait, signal);
        if (error.status !== 429) delay = Math.min(delay * 2, 30_000);
      } finally {
        signal?.removeEventListener('abort', stop);
        control.stopPart = null;
      }
    }
  }

  // What a page started and has not finished, kept in this browser (localStorage
  // `store`) so a reload resumes it: records with a `key`.
  function records(store) {
    const all = () => { try { const list = JSON.parse(localStorage.getItem(store) || '[]'); return Array.isArray(list) ? list : []; } catch { return []; } };
    const save = (list) => { try { if (list.length) localStorage.setItem(store, JSON.stringify(list.slice(-200))); else localStorage.removeItem(store); } catch {} };
    return { all, save, remember: (record) => save([...all().filter((other) => other.key !== record.key), record]),
      forget: (key) => save(all().filter((other) => other.key !== key)) };
  }

  globalThis.KarmaxResumable = { MIN, PART, metadataHeader, nextPartSize, retryable, waitToRetry, request, readable, refused, send, records };
})();
