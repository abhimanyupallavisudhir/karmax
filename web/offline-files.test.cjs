const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const vm = require('node:vm');

// The apps' offline-files engine (web/offline-files.js; wiki
// features/offline-files) against a fake server and a fake native plugin:
// pins, shared bytes, refresh, staleness, the storage limit, access loss.

function load() {
  const ctx = vm.createContext({ globalThis: {}, Intl, URL, Blob, atob, btoa, Uint8Array, Map, Set, Promise, JSON, Math, Number, String, Error, Object, Array, setTimeout });
  ctx.globalThis = ctx;
  vm.runInContext(fs.readFileSync(`${__dirname}/offline-files.js`, 'utf8'), ctx);
  return ctx.KarmaxOffline;
}

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** A server with files per path (default view), and a plugin storing bytes by hash. */
function world({ free = Infinity, cacheShare = 0 } = {}) {
  const tree = new Map(); // path → content
  let revisionSalt = 0;
  const version = (content) => crypto.createHash('sha1').update(`v:${content}`).digest('hex');
  const filesUnder = (place) => [...tree].filter(([file]) => file === place || file.startsWith(`${place}/`) || place === '')
    .map(([file, content]) => ({ path: file === place ? '' : file.slice(place ? place.length + 1 : 0), size: Buffer.byteLength(content), version: version(content), ...(file.startsWith('data/') ? { data: true } : {}) }));
  const manifestOf = (place) => {
    const files = filesUnder(place);
    if (!files.length) throw Object.assign(new Error('Nothing there'), { status: 404 });
    const kind = files.length === 1 && files[0].path === '' ? 'file' : 'directory';
    const revision = kind === 'file' ? files[0].version : sha(JSON.stringify(files) + revisionSalt).slice(0, 40);
    return { path: place, kind, revision, files, bytes: files.reduce((sum, file) => sum + file.size, 0) };
  };
  const server = { forbidden: false, down: false, requests: [], writes: [], refuse: null, merge: null, during: null };
  const request = async (path, opts = {}) => {
    server.requests.push(path);
    if (server.down) throw new TypeError('Failed to fetch');
    if (/\/files\/changes/.test(path)) {
      const { changes } = JSON.parse(opts.body);
      server.writes.push({ path, change: changes[0] });
      if (server.during) { const during = server.during; server.during = null; await during(); }
      if (server.refuse) throw Object.assign(new Error(server.refuse.message), { status: server.refuse.status });
      return { commits: [], ...(changes[0].merge ? { merge: server.merge || { result: 'saved', path: changes[0].path } } : {}) };
    }
    if (path.startsWith('/api/offline-files/check')) {
      const { pins } = JSON.parse(opts.body);
      return { checkedAt: 1000, results: pins.map((pin) => {
        if (server.forbidden) return { status: 'forbidden' };
        try {
          const now = manifestOf(pin.path);
          return now.revision === pin.revision ? { status: 'current' } : { status: 'changed', kind: now.kind, revision: now.revision, ...(now.kind === 'file' ? { size: now.files[0].size } : {}) };
        } catch { return { status: 'missing' }; }
      }) };
    }
    const manifest = /files\/manifest\?path=([^&]*)/.exec(path);
    if (manifest) return manifestOf(decodeURIComponent(manifest[1]));
    throw new Error(`unexpected ${path}`);
  };
  const stored = new Map(); // hash → bytes
  const plugin = {
    downloads: [], failNext: null,
    async download({ url, version: wanted, size, blob }) {
      plugin.downloads.push({ url, blob });
      if (server.down) throw { code: 'network', message: 'offline' };
      if (plugin.failNext) { const code = plugin.failNext; plugin.failNext = null; throw { code, message: code }; }
      const place = decodeURIComponent(/path=([^&]*)/.exec(url)[1]);
      const content = tree.get(place);
      if (content === undefined) throw { code: 'missing' };
      if (version(content) !== wanted) throw { code: 'changed' };
      if (Buffer.byteLength(content) !== size) throw { code: 'mismatch' };
      const hash = sha(content);
      stored.set(hash, content);
      return { hash, size };
    },
    async list() { return { files: [...stored].map(([hash, content]) => ({ hash, size: Buffer.byteLength(content) })), bytes: [...stored.values()].reduce((sum, c) => sum + Buffer.byteLength(c), 0), free }; },
    async remove({ hashes }) { for (const hash of hashes) stored.delete(hash); },
    async wipe() { stored.clear(); },
    async url({ hash }) { return { url: stored.has(hash) ? `local://${hash}` : null }; },
    // The native copy of the outbox.
    nativeEdits: new Map(),
    async saveEdit({ id, entry }) { plugin.nativeEdits.set(id, entry); },
    async edits() { return { edits: [...plugin.nativeEdits.values()] }; },
    async dropEdit({ id }) { plugin.nativeEdits.delete(id); },
  };
  const told = [];
  let store = load().memoryStore();
  const make = () => load().create({ plugin, request, origin: 'https://tavya.test', store, now: () => w.time, kind: 'phone', device: () => 'Pixel 8',
    told: (result, edit) => told.push({ result, path: edit.path }), ...(cacheShare ? { cacheShare } : {}) });
  const w = { tree, stored, plugin, server, told, time: 500, bump: () => { revisionSalt++; },
    /** What Files' GET files says of a file, as the console passes it when the file is opened. */
    opened: (place, extra = {}) => { const [file] = filesUnder(place); return { projectId: 'p', path: place, version: file.version, size: file.size, ...(file.data ? { data: true } : {}), ...extra }; },
    // The app starts again; `wiped`: with its WebView's storage cleared.
    restart: (wiped = false) => { if (wiped) store = load().memoryStore(); w.engine = make(); return w.engine; } };
  w.engine = make();
  return w;
}

test('a pinned folder downloads each file once, and two pins share what they have in common', async () => {
  const w = world();
  w.tree.set('site/a.txt', 'alpha').set('site/b/c.txt', 'gamma').set('site/b/same.txt', 'alpha').set('data/raw/x.csv', 'x,y');
  const pinned = await w.engine.pin({ projectId: 'p', path: 'site', info: { name: 'site' } });
  assert.equal(pinned.state, 'current');
  // a.txt and same.txt hold the same bytes: one download, one stored copy.
  assert.equal(w.plugin.downloads.length, 2);
  assert.equal(w.stored.size, 2);
  assert.ok(w.plugin.downloads.every((d) => d.url.startsWith('https://tavya.test/api/projects/p/files/raw?path=site%2F')));
  // Git files are checked against their blob id; data files (content identities) are not.
  assert.ok(w.plugin.downloads.every((d) => typeof d.blob === 'string'));
  await w.engine.pin({ projectId: 'p', path: 'data/raw/x.csv' });
  assert.equal(w.plugin.downloads.at(-1).blob, undefined);
  // A file inside the folder is held by the folder's pin.
  assert.equal(w.engine.covering('p', '', 'site/b/c.txt').pin.id, 'p||site');
  assert.equal(w.engine.covering('p', '', 'site/b/c.txt').sub, 'b/c.txt');
  assert.equal(w.engine.covering('p', 'branch:x', 'site/b/c.txt'), null);
  const listing = w.engine.node(pinned, 'b');
  assert.equal(JSON.stringify(listing.entries.map((e) => [e.name, e.kind])), JSON.stringify([['c.txt', 'file'], ['same.txt', 'file']]));
  assert.equal(w.engine.node(pinned, 'b/c.txt').hash, sha('gamma'));

  // A second pin of a file the folder already holds stores nothing new.
  const before = w.plugin.downloads.length;
  await w.engine.pin({ projectId: 'p', path: 'site/a.txt' });
  assert.equal(w.plugin.downloads.length, before);
  // Unpinning the folder keeps what the file pin still holds, and frees the rest at once.
  await w.engine.unpin('p||site');
  assert.deepEqual([...w.stored.keys()].sort(), [sha('alpha'), sha('x,y')].sort());
  await w.engine.unpin('p||site/a.txt');
  await w.engine.unpin('p||data/raw/x.csv');
  assert.equal(w.stored.size, 0);
});

test('a change downloads only what changed; the old copy stays readable until the new one is whole', async () => {
  const w = world();
  w.tree.set('site/a.txt', 'alpha').set('site/b.txt', 'beta');
  await w.engine.pin({ projectId: 'p', path: 'site' });
  const first = w.plugin.downloads.length;
  w.tree.set('site/b.txt', 'beta 2');
  // The download fails half-way: still the old copy, marked out of date.
  w.plugin.failNext = 'network';
  await w.engine.sync();
  let pin = w.engine.get('p||site');
  assert.equal(pin.state, 'stale');
  assert.equal(w.engine.node(pin, 'b.txt').hash, sha('beta'));
  assert.ok(w.stored.has(sha('beta')));
  // Next time it completes: only b.txt was fetched, and the old bytes are gone.
  await w.engine.sync();
  pin = w.engine.get('p||site');
  assert.equal(pin.state, 'current');
  assert.equal(w.plugin.downloads.length - first, 2);
  assert.ok(w.plugin.downloads.slice(first).every((d) => d.url.endsWith('site%2Fb.txt')));
  assert.equal(w.engine.node(pin, 'b.txt').hash, sha('beta 2'));
  assert.ok(!w.stored.has(sha('beta')));
  assert.equal(pin.checkedAt, 1000);
});

test('offline, nothing is lost: the check fails quietly and what waits for bytes shows as out of date', async () => {
  const w = world();
  w.tree.set('site/a.txt', 'alpha');
  await w.engine.pin({ projectId: 'p', path: 'site' });
  w.server.down = true;
  await w.engine.sync();
  assert.equal(w.engine.status().offline, true);
  assert.equal(w.engine.get('p||site').state, 'current');
  assert.ok(w.stored.has(sha('alpha')));
  w.server.down = false;
  w.tree.set('site/a.txt', 'alpha 2');
  await w.engine.sync();
  assert.equal(w.engine.node(w.engine.get('p||site'), 'a.txt').hash, sha('alpha 2'));
  assert.equal(w.engine.status().offline, false);
});

test('a folder past the limit is refused with what it needs; a refresh past it stays out of date', async () => {
  const w = world();
  w.tree.set('big/a.bin', 'x'.repeat(3000)).set('small/a.txt', 'tiny');
  await w.engine.setLimit(2048);
  const prepared = await w.engine.prepare({ projectId: 'p', path: 'big' });
  assert.equal(prepared.fits, false);
  assert.equal(prepared.message, 'Needs 2.9 KB · 2 KB free');
  await assert.rejects(w.engine.pin({ projectId: 'p', path: 'big' }), /Needs 2.9 KB/);
  await w.engine.pin({ projectId: 'p', path: 'small' });
  w.tree.set('small/a.txt', 'y'.repeat(2500));
  await w.engine.sync();
  const small = w.engine.get('p||small');
  assert.equal(small.state, 'stale');
  assert.equal(small.reason, 'limit');
  assert.equal(w.engine.node(small, 'a.txt').hash, sha('tiny'));
  assert.equal(JSON.stringify(await w.engine.usage()), JSON.stringify({ used: 4, pinned: 4, cached: 0, limit: 2048 }));
});

test('a path gone from tavya is kept and marked; access lost removes the copy', async () => {
  const w = world();
  w.tree.set('site/a.txt', 'alpha').set('other/b.txt', 'beta');
  await w.engine.pin({ projectId: 'p', path: 'site' });
  await w.engine.pin({ projectId: 'p', path: 'other' });
  w.tree.delete('site/a.txt');
  await w.engine.sync();
  assert.equal(w.engine.get('p||site').state, 'gone');
  assert.ok(w.stored.has(sha('alpha')));
  w.server.forbidden = true;
  await w.engine.sync();
  assert.equal(w.engine.pins().length, 0);
  assert.equal(w.stored.size, 0);
});

test('the copies are one person’s: another account starts empty', async () => {
  const w = world();
  w.tree.set('site/a.txt', 'alpha');
  await w.engine.ensureOwner('u1');
  await w.engine.pin({ projectId: 'p', path: 'site' });
  await w.engine.ensureOwner('u1');
  assert.equal(w.engine.pins().length, 1);
  await w.engine.ensureOwner('u2');
  assert.equal(w.engine.pins().length, 0);
  assert.equal(w.stored.size, 0);
});

test('a file the device lost is fetched again', async () => {
  const w = world();
  w.tree.set('site/a.txt', 'alpha');
  await w.engine.pin({ projectId: 'p', path: 'site' });
  w.stored.clear();
  await w.engine.sync();
  assert.ok(w.stored.has(sha('alpha')));
  assert.equal(w.engine.get('p||site').state, 'current');
});

test('an edit saved offline waits in both homes, survives a restart and a wiped WebView, and uploads with its base', async () => {
  const w = world();
  await w.engine.ensureOwner('u1');
  w.server.down = true;
  const edit = await w.engine.saveEdit({ projectId: 'p', path: 'site/notes.md', base: 'v1', content: 'mine\n', name: 'notes.md' });
  assert.equal(edit.device, 'Pixel 8');
  await w.engine.sync();
  assert.equal(w.engine.edits().length, 1);
  assert.equal(w.plugin.nativeEdits.size, 1);
  // Started again, and again with IndexedDB gone: the native copy brings it back.
  await w.restart().ensureOwner('u1');
  assert.equal(w.engine.editFor('p', '', 'site/notes.md').content, 'mine\n');
  await w.restart(true).ensureOwner('u1');
  assert.equal(w.engine.editFor('p', '', 'site/notes.md').content, 'mine\n');
  // Edited again offline: one entry, the first base kept.
  await w.engine.saveEdit({ projectId: 'p', path: 'site/notes.md', base: 'v-other', content: 'mine, more\n' });
  assert.equal(w.engine.edits().length, 1);
  assert.equal(w.engine.edits()[0].base, 'v1');
  // Back online: one write with expect = base and merge; then gone from both homes, told once.
  w.server.down = false;
  w.server.merge = { result: 'merged', path: 'site/notes.md' };
  await w.engine.sync();
  assert.equal(w.server.writes.length, 1);
  const { change } = w.server.writes[0];
  assert.equal(change.text, 'mine, more\n');
  assert.equal(change.expect, 'v1');
  assert.equal(change.merge.device, 'Pixel 8');
  assert.equal(change.merge.at, 500);
  assert.equal(w.engine.edits().length, 0);
  assert.equal(w.plugin.nativeEdits.size, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(w.told)), [{ result: { result: 'merged', path: 'site/notes.md' }, path: 'site/notes.md' }]);
  await w.engine.sync();
  assert.equal(w.told.length, 1);
});

test('an edit tavya refuses stays until it is saved as a copy or discarded', async () => {
  const w = world();
  await w.engine.ensureOwner('u1');
  w.server.refuse = { status: 403, message: 'Changing main needs permission to land work on it (merge-into:main).' };
  await w.engine.saveEdit({ projectId: 'p', view: 'branch:dev', path: 'site/a.md', base: 'v1', content: 'a' });
  await w.engine.saveEdit({ projectId: 'p', path: 'site/b.md', base: 'v1', content: 'b' });
  await w.engine.sync();
  assert.equal(w.engine.edits().map((edit) => edit.state).join(), 'refused,refused');
  assert.match(w.server.writes[0].path, /files\/changes\?branch=dev$/);
  // Tried again at every sync (a right may be granted meanwhile), never dropped.
  await w.restart().ensureOwner('u1');
  await w.engine.sync();
  assert.equal(w.engine.edits().length, 2);
  assert.equal(w.engine.edits()[0].state, 'refused');
  // Save a copy: a new file where one may write.
  w.server.refuse = null;
  w.server.writes.length = 0;
  await w.engine.saveEditCopy('p|branch:dev|site/a.md', 'mine/a.md');
  assert.deepEqual(JSON.parse(JSON.stringify(w.server.writes[0].change)), { op: 'write', path: 'mine/a.md', text: 'a', expect: null });
  await w.engine.discardEdit('p||site/b.md');
  assert.equal(w.engine.edits().length, 0);
  assert.equal(w.plugin.nativeEdits.size, 0);
});

test('edits are their owner’s: kept through sign-out and another account, uploaded only as them', async () => {
  const w = world();
  await w.engine.ensureOwner('u1');
  w.server.down = true;
  await w.engine.saveEdit({ projectId: 'p', path: 'site/a.md', base: 'v1', content: 'a' });
  await w.engine.wipe();
  assert.equal(w.engine.edits().length, 0);
  w.server.down = false;
  await w.engine.ensureOwner('u2');
  await w.engine.sync();
  assert.equal(w.server.writes.length, 0);
  assert.equal(w.engine.edits().length, 0);
  await w.engine.ensureOwner('u1');
  assert.equal(w.engine.edits().length, 1);
  await w.engine.sync();
  assert.equal(w.server.writes.length, 1);
  assert.equal(w.engine.edits().length, 0);
});

test('an edit saved again while the last one uploads is kept for the next upload', async () => {
  const w = world();
  await w.engine.ensureOwner('u1');
  w.server.down = true;
  await w.engine.saveEdit({ projectId: 'p', path: 'site/a.md', base: 'v1', content: 'first' });
  w.server.down = false;
  w.server.during = () => w.engine.saveEdit({ projectId: 'p', path: 'site/a.md', base: 'v1', content: 'second' });
  await w.engine.sync();
  assert.equal(w.engine.edits().length, 1);
  assert.equal(w.engine.edits()[0].content, 'second');
  await w.engine.sync();
  assert.equal(w.server.writes.at(-1).change.text, 'second');
  assert.equal(w.engine.edits().length, 0);
});

// ── the cache of opened files (Keep on this device's other half) ───────────
// (The engine runs in its own realm: its arrays are compared as JSON.)
const paths = (list) => JSON.parse(JSON.stringify(list.map((entry) => entry.path)));

test('a file opened is cached in the same store, once, and reuses bytes already on the device', async () => {
  const w = world();
  w.tree.set('site/a.txt', 'alpha').set('site/b.txt', 'beta').set('site/same.txt', 'alpha').set('data/x.csv', 'x,y');
  await w.engine.cacheOpened(w.opened('site/a.txt', { info: { name: 'a.txt', projectName: 'Site' } }));
  assert.equal(w.plugin.downloads.length, 1);
  assert.ok(w.plugin.downloads[0].url.endsWith('files/raw?path=site%2Fa.txt'));
  assert.equal(w.plugin.downloads[0].blob, w.opened('site/a.txt').version);
  const [entry] = w.engine.cached();
  assert.equal(entry.path, 'site/a.txt');
  assert.equal(entry.name, 'a.txt');
  assert.equal(entry.projectName, 'Site');
  assert.equal(entry.files[0].hash, sha('alpha'));
  assert.equal(entry.lastUsed, 500);
  assert.equal(w.engine.node(entry, '').hash, sha('alpha'));
  // Opened again at the same version: nothing downloads, it is just used later.
  w.time = 600;
  await w.engine.cacheOpened(w.opened('site/a.txt'));
  assert.equal(w.plugin.downloads.length, 1);
  assert.equal(w.engine.cached()[0].lastUsed, 600);
  // Another path with the same bytes: no download, one stored copy.
  w.time = 700;
  await w.engine.cacheOpened(w.opened('site/same.txt'));
  assert.equal(w.plugin.downloads.length, 1);
  assert.equal(w.stored.size, 1);
  // Data files have no Git blob id to check against.
  w.time = 800;
  await w.engine.cacheOpened(w.opened('data/x.csv'));
  assert.equal(w.plugin.downloads.at(-1).blob, undefined);
  // A file a pin keeps is not cached twice.
  await w.engine.pin({ projectId: 'p', path: 'site/b.txt' });
  const before = w.plugin.downloads.length;
  await w.engine.cacheOpened(w.opened('site/b.txt'));
  assert.equal(w.plugin.downloads.length, before);
  assert.equal(w.engine.cachedFor('p', '', 'site/b.txt'), null);
  // Newest first; the meter tells kept from cached.
  assert.deepEqual(paths(w.engine.cached()), ['data/x.csv', 'site/same.txt', 'site/a.txt']);
  assert.equal(JSON.stringify(await w.engine.usage()), JSON.stringify({ used: 12, pinned: 4, cached: 8, limit: 2 * 1024 ** 3 }));
  // A new version of a cached file replaces its copy; the old bytes go.
  w.tree.set('site/a.txt', 'alpha 2');
  await w.engine.cacheOpened(w.opened('site/a.txt'));
  assert.equal(w.engine.cachedFor('p', '', 'site/a.txt').files[0].hash, sha('alpha 2'));
  assert.ok(w.stored.has(sha('alpha')), 'same.txt still holds the old bytes');
  // The cache outlives a restart.
  await w.restart().load();
  assert.equal(w.engine.cached().length, 3);
});

test('least recently used cached files make room for a new one and for a pin; pinned bytes never go', async () => {
  const w = world({ cacheShare: 0.5 });
  const ten = (c) => c.repeat(30);
  w.tree.set('a', ten('a')).set('b', ten('b')).set('c', ten('c')).set('d', ten('d')).set('e', 'e'.repeat(40)).set('f', ten('f'));
  await w.engine.setLimit(100);
  for (const [name, at] of [['a', 1], ['b', 2], ['c', 3]]) { w.time = at; await w.engine.cacheOpened(w.opened(name)); }
  w.time = 4; await w.engine.cacheOpened(w.opened('a')); // used again: now the newest
  w.time = 5; await w.engine.cacheOpened(w.opened('d'));
  // 90 + 30 > 100: b, the least recently used, went (and its bytes).
  assert.deepEqual(paths(w.engine.cached()), ['d', 'a', 'c']);
  assert.ok(!w.stored.has(sha(ten('b'))));
  // A pin needing 40: c goes, a and d stay (they fit).
  const prepared = await w.engine.prepare({ projectId: 'p', path: 'e' });
  assert.equal(prepared.fits, true, 'cached bytes are room for a pin');
  w.time = 6; await w.engine.pin({ projectId: 'p', path: 'e' });
  assert.equal(w.engine.get('p||e').state, 'current');
  assert.deepEqual(paths(w.engine.cached()), ['d', 'a']);
  // A new cached file evicts cached files only, oldest first.
  w.time = 7; await w.engine.cacheOpened(w.opened('f'));
  assert.deepEqual(paths(w.engine.cached()), ['f', 'd']);
  assert.ok(w.stored.has(sha('e'.repeat(40))));
  assert.equal((await w.engine.usage()).used, 100);
});

test('lowering the limit evicts cached files, oldest first, and never a pin', async () => {
  const w = world({ cacheShare: 0.5 });
  w.tree.set('k', 'k'.repeat(50)).set('a', 'a'.repeat(20)).set('b', 'b'.repeat(20));
  await w.engine.setLimit(200);
  await w.engine.pin({ projectId: 'p', path: 'k' });
  w.time = 1; await w.engine.cacheOpened(w.opened('a'));
  w.time = 2; await w.engine.cacheOpened(w.opened('b'));
  await w.engine.setLimit(75);
  assert.deepEqual(paths(w.engine.cached()), ['b']);
  await w.engine.setLimit(10);
  assert.equal(w.engine.cached().length, 0);
  assert.equal(w.engine.get('p||k').state, 'current');
  assert.ok(w.stored.has(sha('k'.repeat(50))));
  assert.equal(w.stored.size, 1);
});

test('a file over the per-file bound, of a task view, or that won’t fit, is not cached', async () => {
  const w = world();
  w.tree.set('big', 'x'.repeat(300)).set('small', 'y'.repeat(100));
  await w.engine.setLimit(2000);
  // 10% of the limit: 200 bytes.
  assert.equal((await w.engine.cacheOpened(w.opened('big'))).skipped, 'large');
  assert.equal((await w.engine.cacheOpened(w.opened('small', { view: 'task:12' }))).skipped, 'view');
  // However big the limit, no more than 25 MiB: an opened file is downloaded twice (the viewer's bytes, then the cache's).
  await w.engine.setLimit(10 * 1024 ** 3);
  assert.equal(load().CACHE_MAX_FILE, 25 * 1024 ** 2);
  assert.equal((await w.engine.cacheOpened({ projectId: 'p', path: 'video.mp4', version: 'v-video', size: 30 * 1024 ** 2 })).skipped, 'large');
  assert.equal((await w.engine.cacheOpened({ projectId: 'p', path: 'video.mp4', version: 'v-video', size: 25 * 1024 ** 2 + 1 })).skipped, 'large');
  assert.equal(w.plugin.downloads.length, 0);
  // Exactly 25 MiB is within the bound: it goes to the plugin (which finds no such file here).
  assert.equal((await w.engine.cacheOpened({ projectId: 'p', path: 'video.mp4', version: 'v-video', size: 25 * 1024 ** 2 })).failed, 'missing');
  w.plugin.downloads.length = 0;
  await w.engine.setLimit(2000);
  // Branch views are cached (as they are kept).
  await w.engine.cacheOpened(w.opened('small', { view: 'branch:dev' }));
  assert.equal(w.engine.cachedFor('p', 'branch:dev', 'small').files[0].hash, sha('y'.repeat(100)));
  assert.match(w.plugin.downloads[0].url, /&branch=dev$/);
  // A failed download records nothing.
  w.tree.set('other', 'z');
  w.plugin.failNext = 'network';
  assert.equal((await w.engine.cacheOpened(w.opened('other'))).failed, 'network');
  assert.equal(w.engine.cachedFor('p', '', 'other'), null);
});

test('cached copies are checked by version: changed is out of date (not fetched), gone is marked, lost access removes it', async () => {
  const w = world();
  w.tree.set('a.txt', 'alpha').set('b.txt', 'beta').set('c.txt', 'gamma');
  for (const name of ['a.txt', 'b.txt', 'c.txt']) await w.engine.cacheOpened(w.opened(name));
  const downloads = w.plugin.downloads.length;
  w.tree.set('a.txt', 'alpha 2');
  w.tree.delete('b.txt');
  // A sync with no pins still checks the cache, in the same call.
  await w.engine.sync();
  assert.equal(w.engine.cachedFor('p', '', 'a.txt').state, 'stale');
  assert.equal(w.engine.cachedFor('p', '', 'b.txt').state, 'gone');
  assert.equal(w.engine.cachedFor('p', '', 'c.txt').state, 'current');
  assert.equal(w.engine.cachedFor('p', '', 'c.txt').checkedAt, 1000);
  assert.equal(w.plugin.downloads.length, downloads, 'a cache is not kept current');
  assert.equal(w.engine.node(w.engine.cachedFor('p', '', 'a.txt'), '').hash, sha('alpha'), 'the older copy stays readable');
  // Checked one at a time before it is shown online.
  w.tree.set('a.txt', 'alpha');
  assert.equal((await w.engine.checkCached('p||a.txt')).status, 'current');
  assert.equal(w.engine.cachedFor('p', '', 'a.txt').state, 'current');
  w.server.down = true;
  assert.equal((await w.engine.checkCached('p||a.txt')).offline, true);
  assert.equal(w.engine.cachedFor('p', '', 'a.txt').state, 'current');
  w.server.down = false;
  // Bytes the OS cleared: the entry goes (a cache is not fetched again).
  w.stored.delete(sha('gamma'));
  await w.engine.sync();
  assert.equal(w.engine.cachedFor('p', '', 'c.txt'), null);
  w.server.forbidden = true;
  await w.engine.sync();
  assert.equal(w.engine.cached().length, 0);
  assert.equal(w.stored.size, 0);
});

test('pinning what is cached reuses its bytes and the cached entry gives way; Clear cache keeps pins', async () => {
  const w = world();
  w.tree.set('site/a.txt', 'alpha').set('site/b.txt', 'beta').set('other.txt', 'other');
  await w.engine.cacheOpened(w.opened('site/a.txt'));
  await w.engine.cacheOpened(w.opened('other.txt'));
  const downloads = w.plugin.downloads.length;
  await w.engine.pin({ projectId: 'p', path: 'site' });
  assert.equal(w.plugin.downloads.length - downloads, 1, 'only b.txt downloads');
  assert.equal(w.engine.cachedFor('p', '', 'site/a.txt'), null);
  assert.deepEqual(paths(w.engine.cached()), ['other.txt']);
  await w.engine.clearCache();
  assert.equal(w.engine.cached().length, 0);
  assert.ok(!w.stored.has(sha('other')));
  assert.deepEqual([...w.stored.keys()].sort(), [sha('alpha'), sha('beta')].sort());
  assert.equal(w.engine.get('p||site').state, 'current');
});

test('the cache is one person’s too: another account or a wipe clears it', async () => {
  const w = world();
  w.tree.set('a.txt', 'alpha');
  await w.engine.ensureOwner('u1');
  await w.engine.cacheOpened(w.opened('a.txt'));
  assert.equal(w.engine.cached().length, 1);
  await w.engine.ensureOwner('u2');
  assert.equal(w.engine.cached().length, 0);
  assert.equal(w.stored.size, 0);
  await w.engine.cacheOpened(w.opened('a.txt'));
  await w.engine.wipe();
  assert.equal(w.engine.cached().length, 0);
  await w.restart().load();
  assert.equal(w.engine.cached().length, 0);
});
