// Sign-ins to end on tavya, kept until tavya hears it (wiki features/apps-multi-account § Remove).
// Removing an account (or a duplicate slot) signs it out where tavya sees it: its device token is
// revoked (which revokes the app's grant and so its console session) and its session cookie logged
// out. Offline, that cannot happen at once, so the slot's sign-in is kept here, only to end it, and
// tried again at every start and with a backoff while the app runs; it leaves once tavya answered.
//
// Kept encrypted with the OS keychain (Electron safeStorage), as the device token is. Where there is
// none (Linux without a keyring), it is kept in memory only: no secret is written in plain text, and
// a quit before tavya is reached leaves that session to expire by its own age (no app holds it).
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const { CLIENT_ID } = require('./device-token.cjs');
const MAX = 50;
const FIRST_RETRY_MS = 30_000;
const LAST_RETRY_MS = 15 * 60_000;

class PendingRevocations {
  /**
   * @param {{dir: string, safeStorage: Electron.SafeStorage, origin: string, fetch?: typeof fetch, platform?: string,
   *   log?: (...args: unknown[]) => void, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout}} options
   */
  constructor({ dir, safeStorage, origin, fetch: fetcher = globalThis.fetch, platform = process.platform, log = () => {},
    setTimer = setTimeout, clearTimer = clearTimeout }) {
    Object.assign(this, { safeStorage, origin, fetcher, platform, log, setTimer, clearTimer });
    this.file = path.join(dir, 'pending-revocations.bin');
    this.entries = this.read();
    this.running = null;
    this.timer = null;
    this.delay = FIRST_RETRY_MS;
  }

  /** As DeviceToken.secure(): the OS keeps it, not Chromium's plain-text fallback. */
  secure() {
    if (!this.safeStorage.isEncryptionAvailable()) return false;
    if (this.platform === 'linux' && typeof this.safeStorage.getSelectedStorageBackend === 'function')
      return !['basic_text', 'unknown'].includes(this.safeStorage.getSelectedStorageBackend());
    return true;
  }

  get size() { return this.entries.length; }

  /** A slot's sign-in to end: its device token (`refresh`) and/or its session cookie header (`cookie`). Then tried. */
  add({ refresh, cookie } = {}) {
    const entry = {
      ...(typeof refresh === 'string' && refresh.startsWith('tvr_') ? { refresh } : {}),
      ...(typeof cookie === 'string' && cookie ? { cookie } : {}),
    };
    if (!entry.refresh && !entry.cookie) return this.flush();
    this.entries = [...this.entries, entry].slice(-MAX);
    this.write();
    // A try already running did not take this one: the next does, right after it.
    return this.running ? this.running.then(() => this.flush()) : this.flush();
  }

  /** Try every entry once (one run at a time); unreached ones stay and are tried again later. */
  flush() {
    if (this.running) return this.running;
    const tried = this.entries.length;
    this.running = (async () => {
      const left = [];
      for (const entry of this.entries) {
        const rest = await this.end(entry);
        if (rest) left.push(rest);
      }
      // Entries added while this ran are kept too.
      const added = this.entries.slice(tried);
      this.entries = [...left, ...added];
      this.write();
      this.schedule();
      return this.entries.length;
    })().finally(() => { this.running = null; });
    return this.running;
  }

  /** What is left of `entry` after trying it: null once tavya answered for every part. */
  async end(entry) {
    const rest = { ...entry };
    if (rest.refresh && await this.reached(`${this.origin}/oauth/revoke`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: rest.refresh, token_type_hint: 'refresh_token', client_id: CLIENT_ID }).toString(),
    })) delete rest.refresh;
    if (rest.cookie && await this.reached(`${this.origin}/api/logout`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: this.origin, cookie: rest.cookie }, body: '{}',
    })) delete rest.cookie;
    return rest.refresh || rest.cookie ? rest : null;
  }

  /** tavya answered (any status but a server error): it knows, or there was nothing left to end. */
  async reached(url, init) {
    try {
      const response = await this.fetcher(url, init);
      return response.status < 500;
    } catch (error) {
      this.log('sign-out not reached yet', error?.message ?? String(error));
      return false;
    }
  }

  schedule() {
    if (this.timer) { this.clearTimer(this.timer); this.timer = null; }
    if (!this.entries.length) { this.delay = FIRST_RETRY_MS; return; }
    this.timer = this.setTimer(() => { this.timer = null; this.flush().catch(() => {}); }, this.delay);
    this.timer?.unref?.();
    this.delay = Math.min(LAST_RETRY_MS, this.delay * 2);
  }

  stop() { if (this.timer) this.clearTimer(this.timer); this.timer = null; }

  read() {
    if (!this.secure()) return [];
    try {
      const list = JSON.parse(this.safeStorage.decryptString(fs.readFileSync(this.file)));
      return Array.isArray(list) ? list.filter((entry) => entry && (typeof entry.refresh === 'string' || typeof entry.cookie === 'string')).slice(-MAX) : [];
    } catch { return []; }
  }

  write() {
    if (!this.secure() || !this.entries.length) { fs.rmSync(this.file, { force: true }); return; }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.tmp`;
    fs.writeFileSync(temporary, this.safeStorage.encryptString(JSON.stringify(this.entries)), { mode: 0o600 });
    fs.renameSync(temporary, this.file);
  }
}

module.exports = { PendingRevocations };
