// Large uploads on a person's computer (wiki features/browser-capabilities § Large files): a file an agent uploads
// through tavya's browser here (person_browser upload_file, over 10 MB) is first streamed from tavya to this computer,
// into a private folder of this relay's own, and the page then gets it by its path (browser-extension/driver.js
// callWithFiles), the way a person's own choice reaches it: its bytes never cross the browser protocol, the page's
// memory or the agent's context.
//
// tavya stages the file in its object store in chunks, each with its SHA-256 (src/platform/person-browser-uploads.ts).
// Here each chunk is fetched in turn (GET /api/user/browser/uploads/:id/chunks/:n, under this relay's own sign-in;
// tavya answers with a short-lived address of its store, fetched without the sign-in), written where it belongs as it
// arrives (the next bytes are read only once these are on disk: back-pressure), and checked against its hash; the
// whole file is checked against the file's own hash at the end. A drop (sleep, a network change, tavya restarting)
// costs at most the chunk under way: the transfer waits and goes on from there by itself, as long as this relay runs.
//
// The folder is this relay's alone (mode 0700, files 0600). A file is deleted once the last tab it was given to has
// closed, 24 h after it was last used, and with everything else when the relay stops or starts (a crash's leftovers).
// Plain JavaScript, Node built-ins only (bundled into the CLI and the desktop app with local-browser.mjs).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { refuse } from '../../browser-extension/lib/commands.js';

/** A received file no tab holds is deleted this long after it was last used. */
export const KEEP_MS = 24 * 3600_000;
/** Free disk left after a file arrives, at least (the person's computer keeps working). */
export const DISK_RESERVE_BYTES = 2 * 1024 ** 3;
/** receive() answers within this, arrived or not (tavya's command waits 75 s). */
const ANSWER_WITHIN_MS = 45_000;
/** The longest wait between tries while tavya is out of reach. */
const RETRY_MAX_MS = 60_000;
/** A chunk whose bytes stop coming for this long is fetched again. */
const STALL_MS = 60_000;
/** A chunk that arrives damaged this many times in a row ends the transfer. */
const DAMAGED_TRIES = 5;
/** HTTP answers that end a transfer (the upload is gone, the sign-in no longer reaches it, today's cap is reached). */
const FINAL_STATUSES = new Set([400, 401, 403, 404, 410, 413, 429]);
const SHA256 = /^[0-9a-f]{64}$/;
const sleep = (ms, signal) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

/** A file's name as this computer keeps it: its own name, nothing that leaves the folder. */
export function keptName(name) {
  return String(name ?? '').replace(/[\\/\x00-\x1f<>:"|?*]/g, '_').replace(/^\.+/, '').trim().slice(0, 200) || 'file';
}

/** A file announced by receive_files, checked: {upload, name, size, sha256, chunkBytes, chunks}, or why not. */
export function announced(file) {
  const size = Number(file?.size);
  const chunkBytes = Number(file?.chunkBytes);
  const chunks = Array.isArray(file?.chunks) ? file.chunks.map(String) : [];
  if (typeof file?.upload !== 'string' || !file.upload) return { error: 'no upload id' };
  if (!SHA256.test(String(file?.sha256 ?? ''))) return { error: 'no SHA-256' };
  if (!Number.isSafeInteger(size) || size < 0) return { error: 'no size' };
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1024 * 1024 || chunkBytes > 64 * 1024 * 1024) return { error: 'a chunk size out of range' };
  if (chunks.length !== Math.ceil(size / chunkBytes) || !chunks.every((hash) => SHA256.test(hash))) return { error: 'its chunks do not add up to its size' };
  return { upload: file.upload, name: keptName(file.name), size, sha256: file.sha256, chunkBytes, chunks };
}

/** SHA-256 of a file, read as a stream. */
export async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * The large files of one tavya browser (one account). `dir`: its own folder; `server`: tavya; `token({renew})`: the
 * relay's sign-in; `onEvent({type: 'transfer', name, state, received, size, error?})`: progress, said as it goes;
 * `onReceived(file)`: one arrived whole (tavya is told, so a task waiting on it goes on).
 */
export class Transfers {
  constructor({ dir, server, token, onEvent, onReceived, fetch = globalThis.fetch, freeBytes, answerWithinMs = ANSWER_WITHIN_MS, retryMaxMs = RETRY_MAX_MS, stallMs = STALL_MS }) {
    Object.assign(this, { dir, server: String(server).replace(/\/+$/, ''), token, onEvent, onReceived, fetch, answerWithinMs, retryMaxMs, stallMs });
    // A filesystem that cannot say (statfs is missing on very old Node) is not judged.
    this.freeBytes = freeBytes ?? (async (where) => fs.promises.statfs(where).then((stat) => Number(stat.bavail) * Number(stat.bsize), () => Infinity));
    /** sha256 → entry: {file, state: queued|receiving|ready|failed, received, path?, error?, tabs: Set, givenAt?, usedAt, waiters: Set} */
    this.files = new Map();
    this.queue = [];
    this.stopped = false;
    this.wake = new AbortController();
  }

  /** Everything here is gone: started (a crash's leftovers) or stopped. Transfers under way end. */
  async clear() {
    this.wake.abort();
    this.wake = new AbortController();
    this.files.clear();
    this.queue = [];
    await fs.promises.rm(this.dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.sweeper);
    await this.clear();
  }

  /** The network is back (or the computer woke): a transfer waiting to try again tries now. */
  nudge() {
    this.wake.abort();
    this.wake = new AbortController();
  }

  /**
   * receive_files: start (or go on with) each file, and answer within answerWithinMs with where each is:
   * {files: [{sha256, name, state: ready|receiving|queued|failed, received, size, error?}]}.
   */
  async receive(list, { taskId } = {}) {
    if (this.stopped) throw refuse('tavya’s browser is stopping.', { code: 'stopped' });
    this.sweeper ??= setInterval(() => void this.sweep(), 3600_000);
    this.sweeper.unref?.();
    const entries = [];
    for (const raw of list.slice(0, 20)) {
      const file = announced(raw);
      if (file.error) throw refuse(`A file to receive is malformed (${file.error}).`, { code: 'bad_request' });
      let entry = this.files.get(file.sha256);
      if (entry?.state === 'ready' && !fs.existsSync(entry.path)) { this.files.delete(file.sha256); entry = undefined; }
      if (!entry) {
        entry = { file, state: 'queued', received: 0, tabs: new Set(), usedAt: Date.now(), waiters: new Set(), tasks: new Set() };
        this.files.set(file.sha256, entry);
        this.queue.push(entry);
      } else if (entry.state === 'failed') {
        // Asked again: tried again from where it stopped (with this upload's address: the old one may be gone).
        Object.assign(entry, { file: { ...file }, state: 'queued', error: undefined });
        this.queue.push(entry);
      } else if (entry.state !== 'ready') entry.file.upload = file.upload;
      entry.usedAt = Date.now();
      if (taskId) entry.tasks.add(taskId);
      entries.push(entry);
    }
    void this.pump();
    const settled = () => entries.every((entry) => entry.state === 'ready' || entry.state === 'failed');
    if (!settled()) {
      let done;
      const changed = () => { if (settled()) done(); };
      await Promise.race([new Promise((resolve) => { done = resolve; for (const entry of entries) entry.waiters.add(changed); }), sleep(this.answerWithinMs)]);
      for (const entry of entries) entry.waiters.delete(changed);
    }
    return { files: entries.map((entry) => this.view(entry)) };
  }

  view(entry) {
    return { sha256: entry.file.sha256, name: entry.file.name, state: entry.state, received: entry.state === 'ready' ? entry.file.size : entry.received,
      size: entry.file.size, ...(entry.error ? { error: entry.error } : {}) };
  }

  /** Where a received file is, for upload_file (it is then the tab's: deleted once its last tab closes). */
  async path(file, { tabId } = {}) {
    const entry = this.files.get(String(file?.sha256 ?? ''));
    if (!entry || entry.state !== 'ready' || !fs.existsSync(entry.path)) {
      throw refuse(`${keptName(file?.name)} is not on this computer (yet): call upload_file again to send it.`, { code: 'not_received' });
    }
    entry.usedAt = Date.now();
    entry.givenAt = Date.now();
    if (tabId !== undefined) entry.tabs.add(tabId);
    return entry.path;
  }

  /** Is a file arriving, or one a page may still be sending (given to a tab still open, within the hour)? */
  busy(now = Date.now()) {
    for (const entry of this.files.values()) {
      if (entry.state === 'queued' || entry.state === 'receiving') return true;
      if (entry.tabs.size && now - (entry.givenAt ?? 0) < 3600_000) return true;
    }
    return false;
  }

  /** A tab closed: a file given to it that no other tab holds is deleted (the page that would read it is gone). */
  released(tabId) {
    for (const [sha256, entry] of this.files) {
      if (!entry.tabs.delete(tabId) || entry.tabs.size) continue;
      this.files.delete(sha256);
      void this.remove(entry);
    }
  }

  /** Files unused for KEEP_MS go (a file a tab still holds stays while it is open). */
  async sweep(now = Date.now()) {
    for (const [sha256, entry] of this.files) {
      if (entry.tabs.size || now - entry.usedAt < KEEP_MS || entry.state === 'receiving') continue;
      this.files.delete(sha256);
      await this.remove(entry);
    }
  }

  async remove(entry) {
    entry.removed = true;
    await fs.promises.rm(path.join(this.dir, entry.file.sha256), { recursive: true, force: true }).catch(() => {});
    await fs.promises.rm(path.join(this.dir, `${entry.file.sha256}.part`), { force: true }).catch(() => {});
  }

  // ── receiving ──
  /** One transfer at a time: the person's connection is shared by everything they do. */
  async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (let entry = this.queue.shift(); entry && !this.stopped; entry = this.queue.shift()) {
        if (entry.state !== 'queued' || this.files.get(entry.file.sha256) !== entry) continue;
        await this.download(entry);
      }
    } finally { this.pumping = false; }
  }

  settle(entry, state, error) {
    entry.state = state;
    entry.error = error;
    this.onEvent?.({ type: 'transfer', name: entry.file.name, state, received: entry.received, size: entry.file.size, ...(error ? { error } : {}) });
    for (const waiter of [...entry.waiters]) waiter();
  }

  async download(entry) {
    const { file } = entry;
    const part = path.join(this.dir, `${file.sha256}.part`);
    try {
      await fs.promises.mkdir(this.dir, { recursive: true, mode: 0o700 });
      await fs.promises.chmod(this.dir, 0o700).catch(() => {});
      // What is on disk already (a transfer that stopped part way): kept up to its last whole, checked chunk.
      const onDisk = await fs.promises.stat(part).then((stat) => stat.size, () => 0);
      if (onDisk < entry.received) entry.received = 0;
      const free = await this.freeBytes(this.dir);
      if (free - (file.size - entry.received) < DISK_RESERVE_BYTES) {
        const gb = (bytes) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
        return this.settle(entry, 'failed', `not enough free disk on the person’s computer: ${gb(file.size)} needs more than the ${gb(Math.max(0, free))} free `
          + `(tavya leaves ${gb(DISK_RESERVE_BYTES)} free)`);
      }
      entry.state = 'receiving';
      this.onEvent?.({ type: 'transfer', name: file.name, state: 'receiving', received: entry.received, size: file.size });
      const handle = await fs.promises.open(part, entry.received ? 'r+' : 'w', 0o600);
      try {
        await handle.truncate(entry.received);
        for (let index = Math.floor(entry.received / file.chunkBytes); index < file.chunks.length; index++) {
          const start = index * file.chunkBytes;
          const length = Math.min(file.chunkBytes, file.size - start);
          await this.chunk(entry, index, handle, start, length);
          if (entry.removed || this.files.get(file.sha256) !== entry) return;
          entry.received = start + length;
          this.onEvent?.({ type: 'transfer', name: file.name, state: 'receiving', received: entry.received, size: file.size });
        }
        await handle.sync().catch(() => {});
      } finally { await handle.close(); }
      if (await hashFile(part) !== file.sha256) {
        entry.received = 0;
        await fs.promises.rm(part, { force: true });
        return this.settle(entry, 'failed', 'the file arrived whole but not as it was sent (its SHA-256 differs): call upload_file again');
      }
      const folder = path.join(this.dir, file.sha256);
      await fs.promises.mkdir(folder, { recursive: true, mode: 0o700 });
      entry.path = path.join(folder, file.name);
      await fs.promises.rename(part, entry.path);
      entry.usedAt = Date.now();
      this.settle(entry, 'ready');
      this.onReceived?.({ upload: file.upload, sha256: file.sha256, name: file.name, size: file.size, tasks: [...entry.tasks] });
    } catch (error) {
      if (entry.removed || this.files.get(file.sha256) !== entry) return;
      this.settle(entry, 'failed', String(error?.message ?? error).slice(0, 300));
    }
  }

  /** One chunk, written at `start` as it arrives and checked against its hash; tried again (waiting longer each time) until it comes whole. */
  async chunk(entry, index, handle, start, length) {
    let damaged = 0;
    for (let attempt = 0; ; attempt++) {
      if (this.stopped || entry.removed) throw new Error('stopped');
      const stall = new AbortController();
      let timer;
      const idle = () => { clearTimeout(timer); timer = setTimeout(() => stall.abort(), this.stallMs); };
      try {
        idle();
        const body = await this.open(entry, index, stall.signal);
        const hash = crypto.createHash('sha256');
        let got = 0;
        for await (const piece of body) {
          idle();
          const bytes = Buffer.from(piece);
          if (got + bytes.length > length) throw Object.assign(new Error('more bytes than the chunk holds'), { damaged: true });
          hash.update(bytes);
          await handle.write(bytes, 0, bytes.length, start + got);
          got += bytes.length;
          entry.received = start + got;
        }
        if (got !== length) throw new Error(`chunk ${index} ended early`);
        if (hash.digest('hex') !== entry.file.chunks[index]) throw Object.assign(new Error(`chunk ${index} arrived damaged`), { damaged: true });
        return;
      } catch (error) {
        entry.received = start;
        if (error?.final) throw error;
        if (error?.damaged && ++damaged >= DAMAGED_TRIES) throw new Error(`chunk ${index} arrived damaged ${DAMAGED_TRIES} times`);
        if (this.stopped || entry.removed) throw new Error('stopped');
        await sleep(Math.min(1000 * 2 ** Math.min(attempt, 10), this.retryMaxMs), this.wake.signal);
      } finally { clearTimeout(timer); }
    }
  }

  /** A chunk's bytes: tavya, under the relay's sign-in, answers with its store's own short-lived address (fetched without it) or the bytes. */
  async open(entry, index, signal) {
    const url = `${this.server}/api/user/browser/uploads/${encodeURIComponent(entry.file.upload)}/chunks/${index}`;
    const ask = async (renew) => this.fetch(url, { headers: { authorization: `Bearer ${await this.token({ renew })}` }, redirect: 'manual', signal });
    let response = await ask(false);
    if (response.status === 401) { await response.body?.cancel().catch(() => {}); response = await ask(true); }
    const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : undefined;
    if (location) {
      await response.body?.cancel().catch(() => {});
      response = await this.fetch(new URL(location, url), { signal });
    }
    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => '');
      let said = '';
      try { said = JSON.parse(text).error ?? ''; } catch { said = location ? '' : text.slice(0, 200); }
      throw Object.assign(new Error(said || `HTTP ${response.status}`), { final: FINAL_STATUSES.has(response.status) && !location });
    }
    return response.body;
  }
}
