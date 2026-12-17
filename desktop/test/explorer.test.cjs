// tavya in File Explorer, the app's side (src/plugins/explorer.cjs) and the packaging decision (scripts/explorer.cjs),
// against a fake of `tavya-files.exe` (desktop/sync/windows): adding with the token on stdin, removing (the helper
// revokes the token and keeps edits), sign-out, problems shown once, the provider started with the app.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { explorerPlugin, helperPath } = require('../src/plugins/explorer.cjs');
const { plan } = require('../scripts/explorer.cjs');

function fakeHelper({ available = true, reason } = {}) {
  const state = { roots: new Map(), calls: [], started: 0, problems: new Map(), dirty: new Set() };
  const run = async (args, input) => {
    state.calls.push([...args, ...(input ? [`stdin:${input}`] : [])]);
    const flag = (name) => args[args.indexOf(name) + 1];
    switch (args[0]) {
      case 'status': return { available, ...(reason ? { reason } : {}), running: state.started > 0,
        roots: [...state.roots.values()].map((r) => ({ ...r, problem: state.problems.get(r.projectId) ?? null })) };
      case 'add': {
        if (!available) return { error: reason };
        const projectId = flag('--project');
        const folder = `C:\\Users\\ana\\tavya\\${flag('--name')}`;
        state.roots.set(projectId, { projectId, name: flag('--name'), folder, expiresAt: Number(flag('--expires')) || null, token: input });
        return { added: projectId, folder };
      }
      case 'remove': {
        const projectId = flag('--project');
        state.roots.delete(projectId);
        return { removed: projectId, revoked: true, ...(state.dirty.has(projectId) ? { kept: `C:\\Users\\ana\\tavya (kept edits)\\${projectId}` } : {}) };
      }
      case 'folder': return state.roots.has(flag('--project')) ? { folder: state.roots.get(flag('--project')).folder } : { error: 'Not in File Explorer.' };
      case 'signal': return { signalled: true };
      default: return { error: `unknown ${args[0]}` };
    }
  };
  const start = () => { state.started += 1; };
  return { state, run, start };
}

function setup(options) {
  const helper = fakeHelper(options);
  const opened = [];
  const notes = [];
  const timers = { setInterval: (fn) => { timers.tick = fn; return { unref() {} }; }, clearInterval() {} };
  const plugin = explorerPlugin({ helper, shell: { openPath: async (p) => { opened.push(p); return ''; } }, origin: 'https://tavya.io',
    device: 'ANA-PC', timers, notify: (title, body) => notes.push([title, body]) });
  return { helper, plugin, opened, notes, timers };
}

test('no plugin off Windows or without tavya-files.exe', () => {
  assert.equal(explorerPlugin({ helper: null, shell: {}, origin: 'https://tavya.io' }), null);
  assert.equal(helperPath({ platform: 'darwin' }), null);
  assert.equal(helperPath({ platform: 'win32', resourcesPath: 'C:\\nowhere', exists: () => false }), null);
  assert.equal(helperPath({ platform: 'win32', resourcesPath: 'C:\\app\\resources', exists: (p) => p.endsWith('tavya-files.exe') && p.startsWith('C:\\app') }),
    require('node:path').join('C:\\app\\resources', 'tavya-files.exe'));
});

test('adds a project with its Files token on stdin, never on the command line', async () => {
  const { helper, plugin } = setup();
  assert.deepEqual(await plugin.methods.add({ projectId: 'proj_1', name: 'Holiday', token: 'tvp_first', expiresAt: 123 }), { added: 'proj_1' });
  const call = helper.state.calls.find((c) => c[0] === 'add');
  assert.deepEqual(call, ['add', '--project', 'proj_1', '--name', 'Holiday', '--server', 'https://tavya.io', '--device', 'ANA-PC', '--expires', '123', 'stdin:tvp_first']);
  const status = await plugin.methods.status();
  assert.equal(status.available, true);
  assert.equal(status.place, 'File Explorer');
  assert.deepEqual(status.domains, [{ projectId: 'proj_1', name: 'Holiday', expiresAt: 123 }]);
  await assert.rejects(plugin.methods.add({ projectId: 'proj 1', name: 'x', token: 'tvp_x' }), { code: 'invalid' });
  await assert.rejects(plugin.methods.add({ projectId: 'proj_2', name: 'x', token: 'not-a-files-token' }), { code: 'invalid' });
});

test('says why it is unavailable (Windows before 1809)', async () => {
  const { plugin } = setup({ available: false, reason: 'Needs Windows 10 (version 1809) or later.' });
  assert.deepEqual(await plugin.methods.status(), { available: false, reason: 'Needs Windows 10 (version 1809) or later.', place: 'File Explorer', domains: [] });
  await assert.rejects(plugin.methods.add({ projectId: 'proj_1', name: 'x', token: 'tvp_x' }), { code: 'unavailable' });
});

test('shows a project in File Explorer, removes it, and opens only folders a removal kept', async () => {
  const { helper, plugin, opened } = setup();
  await plugin.methods.add({ projectId: 'proj_1', name: 'Holiday', token: 'tvp_a' });
  assert.deepEqual(await plugin.methods.show({ projectId: 'proj_1' }), { path: 'C:\\Users\\ana\\tavya\\Holiday' });
  assert.deepEqual(opened, ['C:\\Users\\ana\\tavya\\Holiday']);
  await assert.rejects(plugin.methods.reveal({ path: 'C:\\Windows' }), { code: 'invalid' });
  helper.state.dirty.add('proj_1');
  const removed = await plugin.methods.remove({ projectId: 'proj_1' });
  assert.deepEqual(removed, { removed: 'proj_1', kept: 'C:\\Users\\ana\\tavya (kept edits)\\proj_1' });
  assert.deepEqual(await plugin.methods.reveal({ path: removed.kept }), { path: removed.kept });
  assert.deepEqual((await plugin.methods.status()).domains, []);
});

test('sign-out takes every project out and says where kept edits are', async () => {
  const { helper, plugin } = setup();
  await plugin.methods.add({ projectId: 'proj_1', name: 'A', token: 'tvp_a' });
  await plugin.methods.add({ projectId: 'proj_2', name: 'B', token: 'tvp_b' });
  helper.state.dirty.add('proj_2');
  assert.deepEqual(await plugin.methods.removeAll(), { kept: ['C:\\Users\\ana\\tavya (kept edits)\\proj_2'] });
  assert.deepEqual(helper.state.roots.size, 0);
});

test('starts the provider with the app when a project is in File Explorer, and signals it on a change', async () => {
  const { helper, plugin } = setup();
  assert.equal(helper.state.started, 0, 'nothing to keep in sync yet');
  await plugin.methods.add({ projectId: 'proj_1', name: 'A', token: 'tvp_a' });
  await plugin.ready();
  assert.equal(helper.state.started, 1);
  await plugin.methods.signal({ projectId: 'proj_1' });
  assert.ok(helper.state.calls.some((c) => c[0] === 'signal'));
});

test('a problem (full storage, lost write access) is told once, in words', async () => {
  const { helper, plugin, notes, timers } = setup();
  await plugin.methods.add({ projectId: 'proj_1', name: 'Holiday', token: 'tvp_a' });
  helper.state.problems.set('proj_1', 'Your organization’s tavya storage is full.');
  await timers.tick();
  await timers.tick();
  assert.deepEqual(notes, [['Holiday isn’t syncing', 'Your organization’s tavya storage is full.']]);
  assert.equal((await plugin.methods.status()).domains[0].problem, 'Your organization’s tavya storage is full.');
  helper.state.problems.delete('proj_1');
  await timers.tick();
  helper.state.problems.set('proj_1', 'You can’t change files here any more.');
  await timers.tick();
  assert.equal(notes.length, 2);
});

test('packaging embeds tavya-files.exe on Windows only, and says when it is missing', () => {
  assert.deepEqual(plan({ platform: 'linux', built: true }), { embed: false });
  assert.deepEqual(plan({ platform: 'win32', built: true }), { embed: true });
  assert.match(plan({ platform: 'win32', built: false }).notice, /no Add to File Explorer/);
});
