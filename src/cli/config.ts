import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { Worker } from 'node:worker_threads';

export const DEFAULT_SERVER = 'https://tavya.io';

export interface StoredCredential {
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms; absent for tokens that do not expire soon (personal tokens). */
  expiresAt?: number;
  clientId?: string;
}

export interface AccountUser { id: string; name?: string; email?: string }

/** One signed-in account as the commands see it. */
export interface Account extends AccountUser {
  server: string;
  active: boolean;
  /** Its sign-in ended (revoked, expired): kept so `tavya accounts` and the relay can say so. */
  signedOut?: { at: number; reason: string };
}

interface AccountEntry {
  user: AccountUser;
  /** The token is in the OS keychain (server + user id), else in `credential`. */
  keychain?: boolean;
  credential?: StoredCredential;
  signedOut?: { at: number; reason: string };
  addedAt: number;
}

interface ServerEntry {
  active?: string;
  accounts: Record<string, AccountEntry>;
  /** Which account an organization was resolved to (by id, with its slug): asked once, or the only one that could see it. */
  routes?: Record<string, { account: string; slug?: string }>;
}

/** A sign-in of an older CLI not moved in yet, and why: its server cannot be reached, or its keychain cannot be read here. */
export interface LeftSignIn { server: string; why: 'offline' | 'keychain' }

interface AccountsFile { version: 2; default?: string; servers: Record<string, ServerEntry> }

/** The CLI before several accounts (≤1.x): one sign-in per server. Still written by an older CLI. */
interface LegacyHosts {
  default?: string;
  hosts: Record<string, { user?: { id?: string; name?: string; email?: string }; keychain?: boolean; credential?: StoredCredential }>;
}

export function configDir(): string {
  if (process.env.TAVYA_CONFIG_DIR) return process.env.TAVYA_CONFIG_DIR;
  const base = process.platform === 'win32'
    ? process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming')
    : process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config');
  return path.join(base, 'tavya');
}

export function cacheDir(): string {
  if (process.env.TAVYA_CACHE_DIR) return process.env.TAVYA_CACHE_DIR;
  const base = process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Caches')
    : process.platform === 'win32' ? process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local')
      : process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache');
  return path.join(base, 'tavya');
}

export function normalizeServer(url: string): string {
  const parsed = new URL(/^https?:\/\//.test(url) ? url : `https://${url}`);
  return parsed.origin;
}

/** Lowercase, accents and marks gone, NFC: `nisada` finds “Niṣāda”. */
export function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC').toLowerCase().trim();
}

/** How an account reads to its person: its name, with the email when another signed-in account has the same name. */
export function accountName(account: AccountUser, among: AccountUser[] = []): string {
  const name = account.name || account.email || account.id;
  const clash = among.some((other) => other.id !== account.id && fold(other.name || other.email || other.id) === fold(name));
  if (!clash) return name;
  const sameEmail = among.some((other) => other.id !== account.id && other.email && other.email === account.email);
  return `${name} (${account.email && !sameEmail ? account.email : account.id})`;
}

/**
 * The accounts a selector names: a user id, an email, or a name — whole, or a
 * unique start of a word — compared without case or accents. Several are
 * returned as they are, for the caller to refuse (never a silent pick).
 */
export function matchAccounts<T extends AccountUser>(accounts: T[], selector: string): T[] {
  const wanted = fold(selector);
  if (!wanted) return [];
  const exact = accounts.filter((a) => a.id === selector || fold(a.email ?? '') === wanted || fold(a.name ?? '') === wanted);
  if (exact.length) return exact;
  const words = (a: T) => [a.name ?? '', a.email ?? ''].flatMap((text) => fold(text).split(/[\s@._-]+/)).filter(Boolean);
  return accounts.filter((a) => fold(a.name ?? '').startsWith(wanted) || fold(a.email ?? '').startsWith(wanted)
    || words(a).some((word) => word.startsWith(wanted)));
}

const lockName = (...parts: string[]) => crypto.createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 16);

/** A lock older than this whose holder cannot be seen is taken over (its holder keeps it fresher than this while it runs). */
const lockStaleMs = () => Number(process.env.TAVYA_LOCK_STALE_MS) || 60_000;

/** A lock as it stands: its holder's token (`<pid> <random>`), and which file and write it is. */
function readLock(lock: string): { token: string; ino: number; mtimeMs: number } | undefined {
  try {
    const stat = fs.statSync(lock);
    return { token: fs.readFileSync(lock, 'utf8'), ino: stat.ino, mtimeMs: stat.mtimeMs };
  } catch { return undefined; }
}

/** Whether the process that holds a lock is gone (on this computer). An older tavya wrote only its pid. */
function holderGone(token: string): boolean {
  const pid = Number(token.trim().split(/\s+/)[0]);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

/**
 * Take over a lock judged stale (`seen`). It is moved aside (an atomic rename:
 * of two processes doing this, one moves it), and only if what was moved is
 * that very file, unchanged since it was judged, is it deleted. Anything else
 * is a live lock someone took meanwhile, and it is put back as it was (a link,
 * which never replaces a lock created since).
 */
function takeOver(lock: string, seen: { ino: number; mtimeMs: number }, token: string): void {
  const aside = `${lock}.${token.replace(/\s+/g, '-')}.stale`;
  try { fs.renameSync(lock, aside); } catch { return; }
  try {
    const moved = fs.statSync(aside);
    if (moved.ino !== seen.ino || moved.mtimeMs !== seen.mtimeMs) try { fs.linkSync(aside, lock); } catch { /* a lock was created since: that one stands */ }
  } finally { fs.rmSync(aside, { force: true }); }
}

/**
 * Keep a held lock fresh: a thread of its own touches it while `fn` runs, so
 * a holder whose own thread is blocked (a keychain asking for a password, a
 * slow disk) is never taken for dead. Only while the lock is still its own.
 */
function heartbeat(lock: string, token: string): () => void {
  const every = Math.max(50, Math.floor(lockStaleMs() / 6));
  const worker = new Worker(`const { workerData: { lock, token, every } } = require('node:worker_threads');
const fs = require('node:fs');
setInterval(() => { try { if (fs.readFileSync(lock, 'utf8') === token) { const now = new Date(); fs.utimesSync(lock, now, now); } } catch {} }, every);`,
  { eval: true, workerData: { lock, token, every } });
  worker.unref();
  return () => { void worker.terminate(); };
}

/**
 * Hold `lock` while `fn` runs. The file names its holder with a token of its
 * own (`<pid> <random>`); a lock whose holder died is taken over at once, one
 * not freshened for a minute too (a holder on another machine sharing the
 * folder, or a reused pid). `fresh` keeps it fresh from another thread while
 * held (locks held across a network call or a keychain prompt). Only this
 * holder's own lock is ever deleted.
 */
export async function holding<T>(lock: string, fn: () => Promise<T> | T, options: { fresh?: boolean } = {}): Promise<T> {
  fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
  const token = `${process.pid} ${crypto.randomBytes(8).toString('hex')}`;
  for (;;) {
    try { fs.writeFileSync(lock, token, { flag: 'wx', mode: 0o600 }); break; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const seen = readLock(lock);
      if (!seen) continue;
      if (Date.now() - seen.mtimeMs > lockStaleMs() || holderGone(seen.token)) { takeOver(lock, seen, token); continue; }
      await new Promise((resolve) => setTimeout(resolve, 40 + Math.random() * 40));
    }
  }
  const stop = options.fresh ? heartbeat(lock, token) : undefined;
  try { return await fn(); } finally {
    stop?.();
    if (readLock(lock)?.token === token) fs.rmSync(lock, { force: true });
  }
}

/**
 * Sign-ins: several accounts per server (wiki features/cli-multi-account), in
 * `accounts.json`, tokens in the OS keychain under server + user id where one
 * is usable (macOS Keychain, libsecret's `secret-tool`), else in that file,
 * which only its owner can read. `TAVYA_NO_KEYCHAIN=1` forces the file.
 *
 * `hosts.json` is the older CLI's single sign-in per server. Its sign-ins are
 * moved here (never copied: one refresh token kept in two places would be
 * presented twice, and the server revokes a sign-in whose refresh token comes
 * back). An older CLI that signs in again later writes there again, and that
 * sign-in is moved in at the next run.
 */
export class Credentials {
  readonly dir: string;
  readonly file: string;
  private legacyFile: string;

  /** The OS keychain, unless this store must never use it (the relay service's: locked while nobody is logged in). */
  private keychain: Keychain;

  constructor(dir = configDir(), options: { keychain?: boolean } = {}) {
    this.dir = dir;
    this.keychain = options.keychain === false ? NO_KEYCHAIN : keychain;
    this.file = path.join(dir, 'accounts.json');
    this.legacyFile = path.join(dir, 'hosts.json');
  }

  // ── the file ──

  private read(): AccountsFile {
    let raw: string;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch { return { version: 2, servers: {} }; }
    try {
      const parsed = JSON.parse(raw) as AccountsFile;
      return parsed && typeof parsed.servers === 'object' ? parsed : { version: 2, servers: {} };
    } catch { return { version: 2, servers: {} }; }
  }

  private write(value: AccountsFile): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, this.file);
  }

  /** Change the file under its lock (several tavya processes write it). */
  private change<T>(fn: (data: AccountsFile) => T): Promise<T> {
    return holding(path.join(this.dir, 'accounts.lock'), () => {
      const data = this.read();
      const result = fn(data);
      this.write(data);
      return result;
    });
  }

  /** The file's tokens are readable only by their owner: one found readable by others is fixed, and said. */
  checkPermissions(warn: (text: string) => void = () => undefined): void {
    if (process.platform === 'win32') return;
    for (const file of [this.file, this.legacyFile]) {
      let mode: number;
      try { mode = fs.statSync(file).mode & 0o777; } catch { continue; }
      if (mode & 0o077) { fs.chmodSync(file, 0o600); warn(`${file} was readable by others; it is now readable only by you`); }
    }
  }

  /** Something that changes whenever the accounts do (the relay watches it). */
  version(): string {
    try { const stat = fs.statSync(this.file); return `${stat.mtimeMs}:${stat.size}:${stat.ino}`; } catch { return 'none'; }
  }

  // ── accounts ──

  defaultServer(): string | undefined { return this.read().default; }

  servers(): string[] { return Object.keys(this.read().servers); }

  accounts(server?: string): Account[] {
    const data = this.read();
    return Object.entries(data.servers).filter(([s]) => !server || s === server).flatMap(([s, entry]) =>
      Object.values(entry.accounts).sort((a, b) => a.addedAt - b.addedAt).map((account) => ({ ...account.user, server: s,
        active: entry.active === account.user.id, ...(account.signedOut ? { signedOut: account.signedOut } : {}) })));
  }

  account(server: string, id: string): Account | undefined { return this.accounts(server).find((account) => account.id === id); }

  active(server: string): Account | undefined { return this.accounts(server).find((account) => account.active); }

  /** The accounts on a server whose sign-in still holds. */
  signedIn(server: string): Account[] { return this.accounts(server).filter((account) => !account.signedOut); }

  get(server: string, id: string): StoredCredential | undefined {
    const entry = this.read().servers[server]?.accounts[id];
    if (!entry || entry.signedOut) return undefined;
    if (entry.keychain) {
      const value = this.keychain.get(server, id);
      if (value) try { return JSON.parse(value) as StoredCredential; } catch { /* fall through */ }
    }
    return entry.credential;
  }

  /** Store a sign-in (a new account, or a renewed or replaced one). The first account of a server becomes active. */
  async save(server: string, user: AccountUser, credential: StoredCredential, options: { activate?: boolean } = {}): Promise<void> {
    const inKeychain = this.keychain.set(server, user.id, JSON.stringify(credential));
    await this.change((data) => {
      const entry = data.servers[server] ??= { accounts: {} };
      const previous = entry.accounts[user.id];
      entry.accounts[user.id] = { user: { ...previous?.user, ...stripUndefined(user) }, keychain: inKeychain,
        ...(inKeychain ? {} : { credential }), addedAt: previous?.addedAt ?? Date.now() };
      if (options.activate || !entry.active || !entry.accounts[entry.active]) entry.active = user.id;
      data.default ??= server;
    });
  }

  /** A renewal: only the token changes (never who is active). */
  async renewed(server: string, id: string, credential: StoredCredential): Promise<void> {
    const inKeychain = this.keychain.set(server, id, JSON.stringify(credential));
    await this.change((data) => {
      const entry = data.servers[server]?.accounts[id];
      if (!entry) return;
      entry.keychain = inKeychain;
      if (inKeychain) delete entry.credential; else entry.credential = credential;
      delete entry.signedOut;
    });
  }

  async updateUser(server: string, user: AccountUser): Promise<void> {
    await this.change((data) => {
      const entry = data.servers[server]?.accounts[user.id];
      if (entry) entry.user = { ...entry.user, ...stripUndefined(user) };
    });
  }

  async setActive(server: string, id: string): Promise<void> {
    await this.change((data) => {
      const entry = data.servers[server];
      if (!entry?.accounts[id]) return;
      entry.active = id;
      data.default = server;
    });
  }

  async setDefault(server: string): Promise<void> { await this.change((data) => { data.default = server; }); }

  /** The server refused this account's sign-in: its token goes, the account stays (signed out, and why). */
  async signOut(server: string, id: string, reason: string): Promise<void> {
    this.keychain.remove(server, id);
    await this.change((data) => {
      const entry = data.servers[server]?.accounts[id];
      if (!entry) return;
      delete entry.credential;
      entry.keychain = false;
      entry.signedOut = { at: Date.now(), reason };
    });
  }

  /** Forget an account here altogether. The next active is the only one left, else none (commands then ask to choose). */
  async remove(server: string, id: string): Promise<void> {
    this.keychain.remove(server, id);
    await this.change((data) => {
      const entry = data.servers[server];
      if (!entry) return;
      delete entry.accounts[id];
      for (const [org, route] of Object.entries(entry.routes ?? {})) if (route.account === id) delete entry.routes![org];
      if (entry.active === id) {
        const left = Object.values(entry.accounts).filter((account) => !account.signedOut);
        entry.active = left.length === 1 ? left[0]!.user.id : undefined;
        if (!entry.active) delete entry.active;
      }
      if (!Object.keys(entry.accounts).length) {
        delete data.servers[server];
        if (data.default === server) data.default = Object.keys(data.servers)[0];
      }
    });
  }

  // ── which account an organization goes to ──

  route(server: string, organization: { id?: string; slug?: string }): string | undefined {
    const routes = this.read().servers[server]?.routes ?? {};
    if (organization.id && routes[organization.id]) return routes[organization.id]!.account;
    return Object.values(routes).find((route) => organization.slug && route.slug === organization.slug)?.account;
  }

  async setRoute(server: string, organization: { id: string; slug?: string }, account: string): Promise<void> {
    await this.change((data) => {
      const entry = data.servers[server];
      if (!entry?.accounts[account]) return;
      (entry.routes ??= {})[organization.id] = { account, ...(organization.slug ? { slug: organization.slug } : {}) };
    });
  }

  /** That account no longer sees the organization: forget it went there. */
  async dropRoute(server: string, organization: { id?: string; slug?: string }, account: string): Promise<void> {
    await this.change((data) => {
      const routes = data.servers[server]?.routes;
      for (const [id, route] of Object.entries(routes ?? {}))
        if (route.account === account && (id === organization.id || (organization.slug && route.slug === organization.slug))) delete routes![id];
    });
  }

  // ── renewal ──

  /**
   * Run `fn` while no other tavya process (a command, `tavya relay`) is
   * renewing this account's sign-in. The server revokes a sign-in whose
   * refresh token is presented twice, so two processes must never renew from
   * the same token: the caller re-reads the store inside, and adopts a token
   * someone else already saved.
   */
  exclusive<T>(server: string, id: string, fn: () => Promise<T>): Promise<T> {
    return holding(path.join(this.dir, `renew-${lockName(server, id)}.lock`), fn, { fresh: true });
  }

  // ── sign-ins of an older CLI ──

  /**
   * Move `hosts.json`'s sign-ins (and their keychain items) in as accounts:
   * the first run after an upgrade, and again whenever an older CLI signed in
   * since. The same person already here takes the newer token (that one,
   * written after the last move); the replaced sign-in is handed to `revoke`.
   * `identify` answers who a sign-in is when the older CLI did not record it
   * (null: the server ended it; undefined: it cannot tell now); a token it
   * renews on the way is handed to `keep` before anything else, so it is never lost.
   * A sign-in is never dropped while it may still hold: one that cannot be
   * read here (its keychain is locked or absent in this session) or whose
   * person cannot be told now is left where it is, and said (`left`).
   */
  async migrate(identify: (server: string, credential: StoredCredential, keep: (renewed: StoredCredential) => Promise<void>)
    => Promise<{ user: AccountUser; credential: StoredCredential } | null | undefined>,
  revoke: (server: string, credential: StoredCredential) => Promise<void> = async () => undefined): Promise<{ moved: string[]; left: LeftSignIn[]; plaintext: string[] }> {
    const pending = this.readLegacy();
    const moved: string[] = [];
    const left: LeftSignIn[] = [];
    const plaintext: string[] = [];
    if (!pending || !Object.values(pending.hosts).some((entry) => entry.credential || entry.keychain)) return { moved, left, plaintext };
    for (const server of Object.keys(pending.hosts)) {
      // An older CLI renews under the server's lock, and so does every process moving it in: whoever is second
      // reads `hosts.json` again and finds nothing left to move (never a token another process already moved and renewed).
      await holding(path.join(this.dir, `renew-${lockName(server)}.lock`), async () => {
        const legacy = this.readLegacy();
        const entry = legacy?.hosts[server];
        if (!entry || (!entry.credential && !entry.keychain)) return;
        let credential: StoredCredential | undefined;
        if (entry.keychain) {
          const value = this.keychain.getLegacy(server);
          if (value) try { credential = JSON.parse(value) as StoredCredential; } catch { /* unreadable: the file's, if any */ }
        }
        const fromKeychain = Boolean(credential);
        credential ??= entry.credential;
        if (!credential) {
          // In a keychain this session cannot read (SSH, no session bus, a locked keyring): its sign-in may well
          // hold on the server, and only its token could end it. Left for a run that can read it; said, unless the
          // same person is signed in here already (then it is only an older sign-in of theirs).
          const here = entry.user?.id ? this.account(server, entry.user.id) : this.signedIn(server)[0];
          if (!here || here.signedOut) left.push({ server, why: 'keychain' });
          return;
        }
        let user: AccountUser | undefined = entry.user?.id ? { id: entry.user.id, ...stripUndefined({ name: entry.user.name, email: entry.user.email }) } : undefined;
        if (!user) {
          // Asking who it is may renew it (an expired access token): the renewed one is kept at once, in its old place,
          // so a failure after the renewal never leaves only the spent token behind (the server revokes a reused one).
          const keep = (renewed: StoredCredential) => this.keepLegacy(server, renewed, fromKeychain).then((where) => {
            credential = renewed;
            if (where === 'file' && fromKeychain) plaintext.push(server);
          });
          const known = await identify(server, credential, keep).catch(() => undefined);
          // The server ended it: nothing to move.
          if (known === null) { await this.dropLegacy(server); return; }
          if (known) { user = known.user; credential = known.credential; }
        }
        // Cannot tell who it is now (offline): left where it is, for the next run.
        if (!user?.id) { left.push({ server, why: 'offline' }); return; }
        await this.exclusive(server, user.id, async () => {
          const previous = this.get(server, user.id);
          await this.save(server, user, credential!, { activate: legacy!.default === server || !this.active(server) });
          await this.dropLegacy(server);
          if (previous?.refreshToken && previous.refreshToken !== credential!.refreshToken) await revoke(server, previous).catch(() => undefined);
        });
        moved.push(server);
      }, { fresh: true });
    }
    if (pending.default && this.read().servers[pending.default] && moved.includes(pending.default)) await this.setDefault(pending.default);
    // Only those still waiting are worth a word: one moved in since is in the keychain or accounts.json now.
    return { moved, left, plaintext: plaintext.filter((server) => !moved.includes(server)) };
  }

  /**
   * A sign-in of an older CLI renewed while moving it in, kept where it came from before anything else is tried:
   * its keychain item is replaced in place; only if the keychain refuses is it written into hosts.json (0600), and
   * the keychain's item, the spent token now, is removed only once that write is done. Where it went, if anywhere.
   */
  private async keepLegacy(server: string, credential: StoredCredential, fromKeychain: boolean): Promise<'keychain' | 'file' | undefined> {
    if (fromKeychain && this.keychain.setLegacy(server, JSON.stringify(credential))) return 'keychain';
    const written = await holding(path.join(this.dir, 'hosts.lock'), () => {
      let legacy: LegacyHosts;
      try { legacy = JSON.parse(fs.readFileSync(this.legacyFile, 'utf8')) as LegacyHosts; } catch { return false; }
      const entry = legacy.hosts?.[server];
      if (!entry) return false;
      legacy.hosts[server] = { ...(entry.user ? { user: entry.user } : {}), keychain: false, credential };
      const temporary = `${this.legacyFile}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, `${JSON.stringify(legacy, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temporary, this.legacyFile);
      return true;
    });
    if (!written) return undefined;
    if (fromKeychain) this.keychain.removeLegacy(server);
    return 'file';
  }

  private readLegacy(): LegacyHosts | undefined {
    try {
      const legacy = JSON.parse(fs.readFileSync(this.legacyFile, 'utf8')) as LegacyHosts;
      return legacy && typeof legacy.hosts === 'object' ? legacy : undefined;
    } catch { return undefined; }
  }

  /** Take a server's sign-in out of `hosts.json` (and the keychain), keeping the rest an older CLI wrote. */
  private async dropLegacy(server: string): Promise<void> {
    this.keychain.removeLegacy(server);
    await holding(path.join(this.dir, 'hosts.lock'), () => {
      let legacy: LegacyHosts;
      try { legacy = JSON.parse(fs.readFileSync(this.legacyFile, 'utf8')) as LegacyHosts; } catch { return; }
      const entry = legacy.hosts?.[server];
      if (!entry) return;
      // Who it was stays, so an older CLI still shows it; its token does not.
      legacy.hosts[server] = entry.user ? { user: entry.user } : {};
      const temporary = `${this.legacyFile}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, `${JSON.stringify(legacy, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temporary, this.legacyFile);
    });
  }
}

function stripUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== null)) as T;
}

/** The keychain's service names: the older CLI's item per server, and this one's per server and account. */
const LEGACY_SERVICE = 'tavya';
const SERVICE = 'tavya-account';

interface Keychain {
  get(server: string, id: string): string | undefined;
  set(server: string, id: string, value: string): boolean;
  remove(server: string, id: string): void;
  getLegacy(server: string): string | undefined;
  setLegacy(server: string, value: string): boolean;
  removeLegacy(server: string): void;
}
const NO_KEYCHAIN: Keychain = { get: () => undefined, set: () => false, remove: () => undefined, getLegacy: () => undefined, setLegacy: () => false,
  removeLegacy: () => undefined };

const keychain = {
  available(): 'security' | 'secret-tool' | undefined {
    if (process.env.TAVYA_NO_KEYCHAIN === '1') return undefined;
    if (process.platform === 'darwin') return 'security';
    if (process.platform === 'linux' && (process.env.DBUS_SESSION_BUS_ADDRESS || process.env.XDG_RUNTIME_DIR)
      && spawnSync('secret-tool', ['--version'], { stdio: 'ignore' }).status === 0) return 'secret-tool';
    return undefined;
  },
  account: (server: string, id: string) => `${server} ${id}`,
  get(server: string, id: string): string | undefined {
    const tool = this.available();
    const run = tool === 'security' ? spawnSync('security', ['find-generic-password', '-s', SERVICE, '-a', this.account(server, id), '-w'], { encoding: 'utf8' })
      : tool === 'secret-tool' ? spawnSync('secret-tool', ['lookup', 'service', SERVICE, 'server', server, 'user', id], { encoding: 'utf8' }) : undefined;
    return run?.status === 0 && run.stdout.trim() ? run.stdout.trim() : undefined;
  },
  set(server: string, id: string, value: string): boolean {
    const tool = this.available();
    if (tool === 'security')
      return spawnSync('security', ['add-generic-password', '-U', '-s', SERVICE, '-a', this.account(server, id), '-w', value], { stdio: 'ignore' }).status === 0;
    if (tool === 'secret-tool')
      return spawnSync('secret-tool', ['store', '--label', `tavya (${server}, ${id})`, 'service', SERVICE, 'server', server, 'user', id],
        { input: value, stdio: ['pipe', 'ignore', 'ignore'] }).status === 0;
    return false;
  },
  remove(server: string, id: string): void {
    const tool = this.available();
    if (tool === 'security') spawnSync('security', ['delete-generic-password', '-s', SERVICE, '-a', this.account(server, id)], { stdio: 'ignore' });
    if (tool === 'secret-tool') spawnSync('secret-tool', ['clear', 'service', SERVICE, 'server', server, 'user', id], { stdio: 'ignore' });
  },
  getLegacy(server: string): string | undefined {
    const tool = this.available();
    const run = tool === 'security' ? spawnSync('security', ['find-generic-password', '-s', LEGACY_SERVICE, '-a', server, '-w'], { encoding: 'utf8' })
      : tool === 'secret-tool' ? spawnSync('secret-tool', ['lookup', 'service', LEGACY_SERVICE, 'server', server], { encoding: 'utf8' }) : undefined;
    return run?.status === 0 && run.stdout.trim() ? run.stdout.trim() : undefined;
  },
  /** Replace the older CLI's item in place (a token renewed while moving it in). */
  setLegacy(server: string, value: string): boolean {
    const tool = this.available();
    if (tool === 'security')
      return spawnSync('security', ['add-generic-password', '-U', '-s', LEGACY_SERVICE, '-a', server, '-w', value], { stdio: 'ignore' }).status === 0;
    if (tool === 'secret-tool')
      return spawnSync('secret-tool', ['store', '--label', `tavya (${server})`, 'service', LEGACY_SERVICE, 'server', server],
        { input: value, stdio: ['pipe', 'ignore', 'ignore'] }).status === 0;
    return false;
  },
  removeLegacy(server: string): void {
    const tool = this.available();
    if (tool === 'security') spawnSync('security', ['delete-generic-password', '-s', LEGACY_SERVICE, '-a', server], { stdio: 'ignore' });
    if (tool === 'secret-tool') spawnSync('secret-tool', ['clear', 'service', LEGACY_SERVICE, 'server', server], { stdio: 'ignore' });
  },
};
