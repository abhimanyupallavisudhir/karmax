// tavya in Finder, the app's side (src/plugins/finder.cjs) and the packaging decision (scripts/finder.cjs),
// against a fake of the native module: domains, the keychain, revocation at tavya, sign-out.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { finderPlugin, loadNative } = require('../src/plugins/finder.cjs');
const { plan, signedEntitlements } = require('../scripts/finder.cjs');

function fakeNative({ available = { ok: true } } = {}) {
  const state = { domains: new Map(), keychain: new Map(), signals: [], calls: [], dirty: new Set(), stuck: new Set() };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finder-state-'));
  return {
    state, dir,
    available: () => available,
    domains: async () => [...state.domains].map(([id, name]) => ({ id, name })),
    add: async (id, name) => { state.calls.push(['add', id, name]); state.domains.set(id, name); },
    // A domain holding an edit not yet uploaded: the system keeps it in a folder of its own (removeDomain's preserve mode).
    remove: async (id) => {
      state.calls.push(['remove', id]);
      if (state.stuck.has(id)) throw new Error('NSFileProviderErrorDomain -2001');
      state.domains.delete(id);
      return state.dirty.has(id) ? `/Users/ana/Kept/${id}` : undefined;
    },
    removeAll: async () => { state.calls.push(['removeAll']); state.domains.clear(); return []; },
    signal: async (id) => { state.signals.push(id); },
    folder: async (id) => `/Users/ana/Library/CloudStorage/tavya-${id}`,
    keychainSet: (id, json) => { state.keychain.set(id, json); return true; },
    keychainGet: (id) => state.keychain.get(id) ?? null,
    keychainDelete: (id) => { state.keychain.delete(id); return true; },
    stateDirectory: (id) => { const at = path.join(dir, id); fs.mkdirSync(at, { recursive: true }); return at; },
  };
}

function setup(options) {
  const native = fakeNative(options);
  const revoked = [];
  const opened = [];
  const fetch = async (url, init) => { revoked.push([url, new URLSearchParams(init.body).get('token')]); return { ok: true }; };
  const timers = { setInterval: () => ({ unref() {} }), clearInterval() {} };
  const plugin = finderPlugin({ native, origin: 'https://tavya.io', shell: { openPath: async (p) => { opened.push(p); return ''; } }, fetch, device: 'Ana’s Mac', timers });
  return { native, plugin, revoked, opened };
}

test('there is no plugin without the native module (Linux, an app built without the extension)', () => {
  assert.equal(finderPlugin({ native: null, origin: 'https://tavya.io', shell: {} }), null);
  assert.equal(loadNative({ platform: 'linux' }), null);
  assert.equal(loadNative({ platform: 'darwin', resourcesPath: '/nowhere', load: () => { throw new Error('no'); } }), null);
});

test('adds a project to Finder with its own Files token in the shared keychain', async () => {
  const { native, plugin, revoked } = setup();
  assert.deepEqual(await plugin.methods.add({ projectId: 'proj_1', name: 'Holiday', token: 'tvp_first', expiresAt: 123 }), { added: 'proj_1' });
  assert.deepEqual(JSON.parse(native.state.keychain.get('proj_1')),
    { server: 'https://tavya.io', projectId: 'proj_1', token: 'tvp_first', device: 'Ana’s Mac', expiresAt: 123 });
  assert.deepEqual(native.state.calls, [['add', 'proj_1', 'Holiday']]);
  assert.deepEqual((await plugin.methods.status()).domains, [{ projectId: 'proj_1', name: 'Holiday', expiresAt: 123 }]);
  // A renewed token replaces the old one (revoked at tavya); the domain stays and reads the log again.
  await plugin.methods.add({ projectId: 'proj_1', name: 'Holiday', token: 'tvp_second', expiresAt: 456 });
  assert.equal(JSON.parse(native.state.keychain.get('proj_1')).token, 'tvp_second');
  assert.deepEqual(revoked, [['https://tavya.io/oauth/revoke', 'tvp_first']]);
  assert.equal(native.state.calls.filter(([op]) => op === 'add').length, 1);
  assert.deepEqual(native.state.signals, ['proj_1']);
  // Only a project id and a Files token are taken.
  await assert.rejects(plugin.methods.add({ projectId: '../x', token: 'tvp_x' }), { code: 'invalid' });
  await assert.rejects(plugin.methods.add({ projectId: 'proj_2', token: 'tva_access' }), { code: 'invalid' });
});

test('removing a project revokes its token, forgets it and deletes the engine’s state; sign-out removes them all', async () => {
  const { native, plugin, revoked } = setup();
  await plugin.methods.add({ projectId: 'proj_1', name: 'A', token: 'tvp_a' });
  await plugin.methods.add({ projectId: 'proj_2', name: 'B', token: 'tvp_b' });
  const state = native.stateDirectory('proj_1');
  assert.deepEqual(await plugin.methods.remove({ projectId: 'proj_1' }), { removed: 'proj_1' });
  assert.equal(native.state.keychain.has('proj_1'), false);
  assert.equal(fs.existsSync(state), false);
  assert.deepEqual(revoked, [['https://tavya.io/oauth/revoke', 'tvp_a']]);
  await plugin.methods.removeAll();
  assert.equal(native.state.domains.size, 0);
  assert.equal(native.state.keychain.size, 0);
  assert.deepEqual(revoked.map(([, token]) => token), ['tvp_a', 'tvp_b']);
});

test('removing a project or signing out never loses an edit not yet in tavya: it says where the system kept it', async () => {
  const { native, plugin, opened } = setup();
  await plugin.methods.add({ projectId: 'proj_1', name: 'A', token: 'tvp_a' });
  await plugin.methods.add({ projectId: 'proj_2', name: 'B', token: 'tvp_b' });
  await plugin.methods.add({ projectId: 'proj_3', name: 'C', token: 'tvp_c' });
  native.state.dirty.add('proj_1');
  native.state.dirty.add('proj_3');
  assert.deepEqual(await plugin.methods.remove({ projectId: 'proj_1' }), { removed: 'proj_1', kept: '/Users/ana/Kept/proj_1' });
  assert.deepEqual(await plugin.methods.reveal({ path: '/Users/ana/Kept/proj_1' }), { path: '/Users/ana/Kept/proj_1' });
  assert.deepEqual(opened, ['/Users/ana/Kept/proj_1']);
  // Only a folder a removal named opens.
  await assert.rejects(plugin.methods.reveal({ path: '/etc' }), { code: 'invalid' });
  assert.deepEqual(await plugin.methods.removeAll(), { kept: ['/Users/ana/Kept/proj_3'] });
  assert.equal(native.state.domains.size, 0);
});

test('shows a project in Finder and signals it on request', async () => {
  const { native, plugin, opened } = setup();
  await plugin.methods.add({ projectId: 'proj_1', name: 'A', token: 'tvp_a' });
  assert.deepEqual(await plugin.methods.show({ projectId: 'proj_1' }), { path: '/Users/ana/Library/CloudStorage/tavya-proj_1' });
  assert.deepEqual(opened, ['/Users/ana/Library/CloudStorage/tavya-proj_1']);
  await plugin.methods.signal({ projectId: 'proj_1' });
  assert.ok(native.state.signals.includes('proj_1'));
});

test('a build that can’t sync says why and adds nothing', async () => {
  const { native, plugin } = setup({ available: { ok: false, reason: 'This build of the app isn’t signed for Finder.' } });
  assert.deepEqual(await plugin.methods.status(), { available: false, reason: 'This build of the app isn’t signed for Finder.', domains: [] });
  await assert.rejects(plugin.methods.add({ projectId: 'proj_1', token: 'tvp_a' }), { code: 'unavailable' });
  assert.equal(native.state.domains.size, 0);
});

test('packaging: the extension goes in unsigned for pull requests, signed only with both profiles', () => {
  const base = { platform: 'darwin', universal: true, built: true };
  assert.deepEqual(plan({ ...base, identity: null, profiles: {} }), { embed: true, sign: 'ad-hoc' });
  assert.deepEqual(plan({ ...base, identity: { hash: 'X' }, profiles: { app: '/a', extension: '/b', team: 'T' } }), { embed: true, sign: 'developer-id' });
  const missing = plan({ ...base, identity: { hash: 'X' }, profiles: { app: '/a' } });
  assert.equal(missing.embed, false);
  assert.match(missing.notice, /MAC_FINDER_PROVISIONING_PROFILE_BASE64, APPLE_TEAM_ID/);
  assert.deepEqual(plan({ ...base, universal: false, identity: null, profiles: {} }), { embed: false });
  assert.deepEqual(plan({ ...base, platform: 'linux', identity: null, profiles: {} }), { embed: false });
  assert.match(plan({ ...base, built: false, identity: null, profiles: {} }).notice, /not built/);
  const entitlements = signedEntitlements('44ZRFP3FWD');
  assert.match(entitlements, /<string>44ZRFP3FWD\.io\.tavya\.app\.finder<\/string>/);
  assert.match(entitlements, /<string>group\.io\.tavya\.sync<\/string>/);
  assert.match(entitlements, /com\.apple\.security\.app-sandbox/);
});

test('a removal macOS refuses changes nothing (the console says so); at sign-out the token still goes, the edits stay', async () => {
  const { native, plugin, revoked } = setup();
  await plugin.methods.add({ projectId: 'proj_1', name: 'A', token: 'tvp_a' });
  const state = native.stateDirectory('proj_1');
  fs.writeFileSync(path.join(state, 'state.sqlite'), 'ids');
  native.state.stuck.add('proj_1');
  // Removing one project: refused as a whole: still in Finder, still signed in, its state kept.
  await assert.rejects(plugin.methods.remove({ projectId: 'proj_1' }), { code: 'failed' });
  assert.equal(native.state.domains.has('proj_1'), true);
  assert.equal(native.state.keychain.has('proj_1'), true);
  assert.equal(fs.existsSync(path.join(state, 'state.sqlite')), true);
  assert.deepEqual(revoked, []);
  // Signing out: no token of it may stay usable, but the engine's state (and so edits Finder still holds) stays.
  await plugin.methods.removeAll();
  assert.deepEqual(revoked.map(([, token]) => token), ['tvp_a']);
  assert.equal(native.state.keychain.has('proj_1'), false);
  assert.equal(fs.existsSync(path.join(state, 'state.sqlite')), true);
});
