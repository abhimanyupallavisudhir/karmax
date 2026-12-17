// TavyaFinder (wiki features/project-files § Desktop sync (macOS)): a project's Files in Finder, through the
// File Provider extension inside this app (desktop/macos). macOS keeps the placeholders, downloads on open,
// frees space and offers Keep Downloaded; the extension answers it from tavya's sync engine (desktop/sync).
// This plugin only adds and removes the domains (one per project) and hands each its sign-in: a Files-only
// personal token of that project the console minted (POST /api/user/tokens {files: true, projectIds}), kept in
// the keychain group the extension reads — never the app's own device token, whose refresh token rotates on
// every use (two processes refreshing it would revoke it).
//   status() → {available, reason?, domains: [{projectId, name, expiresAt}]}
//   add({projectId, name, token, expiresAt}) → {added}      remove({projectId}) → {removed, kept?}
//   show({projectId}) → opens it in Finder                  signal({projectId}) → asks it to read tavya's log now
//   removeAll() → {kept: [path]}: every domain gone, every token revoked (sign-out)
//   reveal({path}) → opens a folder of kept edits (only one a removal named)
// Removing a domain never loses an edit not yet in tavya: macOS moves such files to a folder (`kept`) instead.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SIGNAL_EVERY_MS = 60_000;

/** The native module (desktop/macos/Native/finder.mm), where this app has it. */
function loadNative({ resourcesPath = process.resourcesPath, platform = process.platform, load = (file) => require(file) } = {}) {
  if (platform !== 'darwin') return null;
  const file = [path.join(resourcesPath || '', 'tavya-finder.node'), path.join(__dirname, '..', '..', 'macos', 'build', 'tavya-finder.node')]
    .find((candidate) => fs.existsSync(candidate));
  if (!file) return null;
  try { return load(file); } catch { return null; }
}

/**
 * @param {{ native: object | null, origin: string, shell: {openPath: (p: string) => Promise<string>},
 *   fetch?: typeof fetch, device?: string, log?: Function, timers?: {setInterval: Function, clearInterval: Function} }} options
 * @returns the plugin, or null where Finder sync can't work (not a Mac, macOS 12, a build without the extension).
 */
function finderPlugin({ native, origin, shell, fetch: fetcher = globalThis.fetch, device = deviceName(), log = () => {}, timers = globalThis }) {
  if (!native) return null;
  const availability = native.available();
  const valid = (projectId) => typeof projectId === 'string' && /^[\w.-]{1,128}$/.test(projectId);
  const config = (projectId) => { try { return JSON.parse(native.keychainGet(projectId) || 'null'); } catch { return null; } };

  async function domains() {
    if (!availability.ok) return [];
    return (await native.domains()).map(({ id, name }) => ({ projectId: id, name, expiresAt: config(id)?.expiresAt ?? null }));
  }

  /** The token is revoked at tavya (RFC 7009) before it is forgotten here, so no copy of it stays usable. */
  async function revoke(token) {
    if (!token) return;
    await fetcher(`${origin}/oauth/revoke`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }).toString() }).catch((error) => log(`finder: revoking a token failed: ${error.message}`));
  }

  /** Folders of edits that removals kept (reveal opens only these). */
  const keptFolders = new Set();

  /** Takes a domain out of Finder; the folder its edits not yet uploaded were moved to, if any. If macOS refuses, nothing
   * changes and it throws, unless `signingOut`: then the token is still revoked and forgotten (no copy stays usable),
   * and the engine's state stays with the domain (it still holds what Finder shows). */
  async function remove(projectId, { signingOut = false } = {}) {
    const signIn = config(projectId);
    let kept, failed;
    try { kept = await native.remove(projectId); } catch (error) { failed = error; log(`finder: removing ${projectId} failed: ${error.message}`); }
    if (failed && !signingOut) throw { code: 'failed', message: 'Couldn’t remove it from Finder. Try again.' };
    await revoke(signIn?.token);
    native.keychainDelete(projectId);
    if (failed) return undefined;
    const state = native.stateDirectory(projectId);
    if (state) fs.rmSync(state, { recursive: true, force: true });
    if (typeof kept === 'string' && kept) { keptFolders.add(kept); return kept; }
    return undefined;
  }

  const unavailable = () => { throw { code: 'unavailable', message: availability.reason || 'Finder isn’t available here.' }; };
  const known = async (projectId) => (await domains()).some((domain) => domain.projectId === projectId);

  // While the app runs, every domain reads tavya's log every minute (one small request each), and at once
  // when the console hears that Files changed (signal).
  const timer = availability.ok ? timers.setInterval(async () => {
    for (const domain of await domains().catch(() => [])) native.signal(domain.projectId).catch(() => {});
  }, SIGNAL_EVERY_MS) : null;
  timer?.unref?.();

  return {
    methods: {
      status: async () => ({ available: availability.ok, ...(availability.reason ? { reason: availability.reason } : {}), domains: await domains() }),
      add: async ({ projectId, name, token, expiresAt }) => {
        if (!availability.ok) unavailable();
        if (!valid(projectId) || typeof token !== 'string' || !token.startsWith('tvp_')) throw { code: 'invalid', message: 'Needs a project and its Files token.' };
        const previous = config(projectId);
        native.keychainSet(projectId, JSON.stringify({ server: origin, projectId, token, device, expiresAt: Number(expiresAt) || null }));
        // A renewed token replaces the old one, which is revoked.
        if (previous?.token && previous.token !== token) await revoke(previous.token);
        if (!(await known(projectId))) await native.add(projectId, String(name || projectId).slice(0, 100));
        else await native.signal(projectId).catch(() => {});
        return { added: projectId };
      },
      remove: async ({ projectId }) => {
        if (!valid(projectId)) throw { code: 'invalid', message: 'Needs a project.' };
        const kept = await remove(projectId);
        return { removed: projectId, ...(kept ? { kept } : {}) };
      },
      reveal: async ({ path: folder }) => {
        if (!keptFolders.has(folder)) throw { code: 'invalid', message: 'Not a folder of kept edits.' };
        const failed = await shell.openPath(folder);
        if (failed) throw { code: 'failed', message: failed };
        return { path: folder };
      },
      show: async ({ projectId }) => {
        if (!availability.ok) unavailable();
        const folder = await native.folder(projectId);
        const failed = await shell.openPath(folder);
        if (failed) throw { code: 'failed', message: failed };
        return { path: folder };
      },
      signal: async ({ projectId }) => {
        if (availability.ok && valid(projectId)) await native.signal(projectId).catch(() => {});
        return {};
      },
      removeAll: async () => {
        const kept = [];
        for (const domain of await domains().catch(() => [])) { const folder = await remove(domain.projectId, { signingOut: true }); if (folder) kept.push(folder); }
        if (availability.ok) for (const folder of await native.removeAll().catch(() => [])) if (folder) { keptFolders.add(folder); kept.push(folder); }
        return { kept };
      },
    },
    stop: () => { if (timer) timers.clearInterval(timer); },
  };
}

/** This Mac's name, as conflict copies say it ("report (conflict, Ana’s MacBook).pdf"). */
function deviceName() {
  try {
    const name = require('node:child_process').execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2_000 }).trim();
    if (name) return name;
  } catch { /* not a Mac, or no name set */ }
  return os.hostname().replace(/\.local$/, '');
}

module.exports = { finderPlugin, loadNative, deviceName, SIGNAL_EVERY_MS };
