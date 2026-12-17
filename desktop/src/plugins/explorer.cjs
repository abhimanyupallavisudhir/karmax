// TavyaExplorer (wiki features/project-files § Desktop sync (Windows)): a project's Files in File Explorer, through
// Windows' Cloud Files API. Windows keeps the placeholders, downloads a file when it is opened, frees space and offers
// Always keep on this device; `tavya-files.exe` (desktop/sync/windows, beside the app in resources\) answers it from
// tavya's sync engine (desktop/sync). This plugin only runs its commands: add and remove a project (one sync root
// each), show its folder, signal a change, and say what stops a project syncing. Each project signs in with its own
// Files-only personal token the console minted (POST /api/user/tokens {files: true, projectIds}), handed to the helper
// on stdin and kept in the Windows Credential Manager; removing a project revokes it there.
//   status() → {available, reason?, place, domains: [{projectId, name, expiresAt, problem?}]}
//   add({projectId, name, token, expiresAt}) → {added}      remove({projectId}) → {removed, kept?}
//   show({projectId}) → opens its folder                     signal({projectId}) → reads tavya's log now
//   removeAll() → {kept: [path]} (sign-out)                  reveal({path}) → opens a folder of kept edits
// The same interface as TavyaFinder (src/plugins/finder.cjs), so the console offers one set of choices for both.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CHECK_EVERY_MS = 60_000;
const PLACE = 'File Explorer';

/** `tavya-files.exe` where this app has it (installed: resources\; from source: desktop/sync's release build). */
function helperPath({ platform = process.platform, resourcesPath = process.resourcesPath, exists = fs.existsSync } = {}) {
  if (platform !== 'win32') return null;
  const candidates = [path.join(resourcesPath || '', 'tavya-files.exe'), path.join(__dirname, '..', '..', 'sync', 'target', 'release', 'tavya-files.exe')];
  return candidates.find((candidate) => exists(candidate)) ?? null;
}

/** The helper's commands, each answering one JSON value; `start` runs its provider in the background. */
function helperAt(file, { spawn = require('node:child_process').spawn, execFile = require('node:child_process').execFile } = {}) {
  if (!file) return null;
  return {
    run: (args, input) => new Promise((resolve, reject) => {
      const child = execFile(file, args, { windowsHide: true, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
        try { resolve(JSON.parse(String(stdout).trim().split('\n').pop() || 'null')); } catch { reject(error || new Error('tavya-files answered nothing')); }
      });
      child.stdin?.end(input ?? '');
    }),
    start: () => {
      const child = spawn(file, ['run'], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
    },
  };
}

/**
 * @param {{ helper: {run: (args: string[], input?: string) => Promise<any>, start: () => void} | null, origin: string,
 *   shell: {openPath: (p: string) => Promise<string>}, device?: string, notify?: (title: string, body: string) => void,
 *   log?: Function, timers?: {setInterval: Function, clearInterval: Function} }} options
 * @returns the plugin, or null where File Explorer sync can't work (not Windows, a build without tavya-files.exe).
 */
function explorerPlugin({ helper, origin, shell, device = os.hostname(), notify = () => {}, log = () => {}, timers = globalThis }) {
  if (!helper) return null;
  const valid = (projectId) => typeof projectId === 'string' && /^[\w.-]{1,128}$/.test(projectId);
  const call = async (args, input) => {
    const answer = await helper.run(args, input);
    if (!answer || answer.error) throw { code: 'failed', message: answer?.error || 'File Explorer sync didn’t answer. Try again.' };
    return answer;
  };
  const read = () => helper.run(['status']).catch((error) => { log(`explorer: status failed: ${error.message}`); return null; });

  let started = false;
  const ensureStarted = () => { if (!started) { started = true; helper.start(); } };
  // The provider must run for files there to open: with the app, as soon as a project is in File Explorer (it also
  // starts at sign-in by itself).
  const ready = read().then((status) => { if (status?.available && status.roots?.length) ensureStarted(); });

  /** Problems already told, by project, so each is said once. */
  const told = new Map();
  async function check() {
    const status = await read();
    for (const root of status?.roots ?? []) {
      if (!root.problem) { told.delete(root.projectId); continue; }
      if (told.get(root.projectId) === root.problem) continue;
      told.set(root.projectId, root.problem);
      notify(`${root.name} isn’t syncing`, root.problem);
    }
  }
  const timer = timers.setInterval(() => check(), CHECK_EVERY_MS);
  timer?.unref?.();

  /** Folders of edits that removals kept (reveal opens only these). */
  const keptFolders = new Set();
  const unavailable = (status) => { throw { code: 'unavailable', message: status?.reason || 'File Explorer sync isn’t available here.' }; };

  async function remove(projectId) {
    const done = await call(['remove', '--project', projectId]);
    if (typeof done.kept === 'string' && done.kept) { keptFolders.add(done.kept); return done.kept; }
    return undefined;
  }

  return {
    ready: () => ready,
    methods: {
      status: async () => {
        const status = await read();
        if (!status) return { available: false, reason: 'File Explorer sync didn’t answer.', place: PLACE, domains: [] };
        const domains = status.available ? (status.roots ?? []).map(({ projectId, name, expiresAt, problem }) =>
          ({ projectId, name, expiresAt: expiresAt ?? null, ...(problem ? { problem } : {}) })) : [];
        return { available: !!status.available, ...(status.reason ? { reason: status.reason } : {}), place: PLACE, domains };
      },
      add: async ({ projectId, name, token, expiresAt }) => {
        if (!valid(projectId) || typeof token !== 'string' || !token.startsWith('tvp_')) throw { code: 'invalid', message: 'Needs a project and its Files token.' };
        const status = await read();
        if (!status?.available) unavailable(status);
        await call(['add', '--project', projectId, '--name', String(name || projectId).slice(0, 100), '--server', origin, '--device', device,
          ...(Number(expiresAt) ? ['--expires', String(Number(expiresAt))] : [])], token);
        ensureStarted();
        return { added: projectId };
      },
      remove: async ({ projectId }) => {
        if (!valid(projectId)) throw { code: 'invalid', message: 'Needs a project.' };
        const kept = await remove(projectId);
        told.delete(projectId);
        return { removed: projectId, ...(kept ? { kept } : {}) };
      },
      reveal: async ({ path: folder }) => {
        if (!keptFolders.has(folder)) throw { code: 'invalid', message: 'Not a folder of kept edits.' };
        const failed = await shell.openPath(folder);
        if (failed) throw { code: 'failed', message: failed };
        return { path: folder };
      },
      show: async ({ projectId }) => {
        if (!valid(projectId)) throw { code: 'invalid', message: 'Needs a project.' };
        const { folder } = await call(['folder', '--project', projectId]);
        const failed = await shell.openPath(folder);
        if (failed) throw { code: 'failed', message: failed };
        return { path: folder };
      },
      signal: async ({ projectId }) => {
        if (valid(projectId)) await helper.run(['signal']).catch(() => {});
        return {};
      },
      removeAll: async () => {
        const kept = [];
        for (const root of (await read())?.roots ?? []) {
          const folder = await remove(root.projectId).catch((error) => { log(`explorer: removing ${root.projectId} failed: ${error.message}`); return undefined; });
          if (folder) kept.push(folder);
        }
        told.clear();
        return { kept };
      },
    },
    stop: () => { if (timer) timers.clearInterval(timer); },
  };
}

module.exports = { explorerPlugin, helperPath, helperAt, PLACE };
