// Removing an account while offline (wiki features/apps-multi-account § Remove): its sign-in is kept, encrypted,
// only to end it on tavya, and tried again until tavya answered. npm test.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { PendingRevocations } = require('../src/pending-revocations.cjs');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-revocations-'));
// A keychain that encrypts (reversibly, visibly not plain text), or none (Linux without a keyring).
const keychain = (available = true) => ({
  isEncryptionAvailable: () => available,
  getSelectedStorageBackend: () => (available ? 'gnome_libsecret' : 'basic_text'),
  encryptString: (text) => Buffer.from(Buffer.from(text).toString('base64').split('').reverse().join('')),
  decryptString: (data) => Buffer.from(data.toString().split('').reverse().join(''), 'base64').toString(),
});
const REFRESH = 'tvr_grant_0123abcd.secretsecretsecret';
const COOKIE = 'better-auth.session_token=abc.def';

/** A tavya that is unreachable (`offline`), failing (`status` 5xx) or answering; it records what reached it. */
function server() {
  const state = { offline: false, status: 200, calls: [] };
  state.fetch = async (url, init) => {
    if (state.offline) throw new TypeError('fetch failed');
    state.calls.push({ path: new URL(url).pathname, body: String(init.body), cookie: init.headers.cookie, origin: init.headers.origin });
    return new Response('{}', { status: state.status });
  };
  return state;
}
const timers = () => {
  const set = [];
  return { set, setTimer: (run, ms) => { const timer = { run, ms }; set.push(timer); return timer; }, clearTimer: (timer) => { const i = set.indexOf(timer); if (i >= 0) set.splice(i, 1); } };
};

test('ends a sign-in at once when tavya is reached: the device token revoked and the session logged out', async () => {
  const tavya = server();
  const pending = new PendingRevocations({ dir: tmp(), safeStorage: keychain(), origin: 'https://tavya.test', fetch: tavya.fetch, ...timers() });
  assert.equal(await pending.add({ refresh: REFRESH, cookie: COOKIE }), 0);
  assert.deepEqual(tavya.calls.map((call) => call.path), ['/oauth/revoke', '/api/logout']);
  assert.match(tavya.calls[0].body, /token=tvr_grant_0123abcd\.secretsecretsecret/);
  assert.match(tavya.calls[0].body, /client_id=tavya-desktop/);
  assert.deepEqual([tavya.calls[1].cookie, tavya.calls[1].origin], [COOKIE, 'https://tavya.test']);
  assert.equal(pending.size, 0);
});

test('offline, keeps it encrypted across a restart and ends it once tavya answers', async () => {
  const dir = tmp(), tavya = server(), clock = timers();
  tavya.offline = true;
  const first = new PendingRevocations({ dir, safeStorage: keychain(), origin: 'https://tavya.test', fetch: tavya.fetch, ...clock });
  assert.equal(await first.add({ refresh: REFRESH, cookie: COOKIE }), 1);
  // Kept on disk, never in plain text.
  const stored = fs.readFileSync(path.join(dir, 'pending-revocations.bin')).toString();
  assert.ok(!stored.includes('tvr_') && !stored.includes('session_token'));
  // Retried later, with a growing wait.
  assert.equal(clock.set.length, 1);
  assert.equal(clock.set[0].ms, 30_000);
  clock.set[0].run();
  await first.flush();
  assert.equal(clock.set.at(-1).ms, 60_000);
  first.stop();

  // A server error is not an answer either.
  tavya.offline = false;
  tavya.status = 503;
  const next = new PendingRevocations({ dir, safeStorage: keychain(), origin: 'https://tavya.test', fetch: tavya.fetch, ...timers() });
  assert.equal(next.size, 1);
  assert.equal(await next.flush(), 1);
  // The next start, online: ended, and the file goes.
  tavya.status = 200;
  tavya.calls.length = 0;
  const again = new PendingRevocations({ dir, safeStorage: keychain(), origin: 'https://tavya.test', fetch: tavya.fetch, ...timers() });
  assert.equal(await again.flush(), 0);
  assert.deepEqual(tavya.calls.map((call) => call.path), ['/oauth/revoke', '/api/logout']);
  assert.equal(fs.existsSync(path.join(dir, 'pending-revocations.bin')), false);
});

test('a refusal is an answer: an unknown token or an ended session leaves the list', async () => {
  const tavya = server();
  tavya.status = 401;
  const pending = new PendingRevocations({ dir: tmp(), safeStorage: keychain(), origin: 'https://tavya.test', fetch: tavya.fetch, ...timers() });
  assert.equal(await pending.add({ cookie: COOKIE }), 0);
});

test('keeps only the part not yet reached', async () => {
  const tavya = server();
  let logoutDown = true;
  const fetcher = async (url, init) => { if (logoutDown && url.endsWith('/api/logout')) throw new TypeError('fetch failed'); return tavya.fetch(url, init); };
  const pending = new PendingRevocations({ dir: tmp(), safeStorage: keychain(), origin: 'https://tavya.test', fetch: fetcher, ...timers() });
  assert.equal(await pending.add({ refresh: REFRESH, cookie: COOKIE }), 1);
  assert.deepEqual(pending.entries, [{ cookie: COOKIE }]);
  logoutDown = false;
  tavya.calls.length = 0;
  assert.equal(await pending.flush(), 0);
  assert.deepEqual(tavya.calls.map((call) => call.path), ['/api/logout']);
});

test('without a keychain it keeps the sign-in in memory only, writing no secret', async () => {
  const dir = tmp(), tavya = server();
  tavya.offline = true;
  const pending = new PendingRevocations({ dir, safeStorage: keychain(false), origin: 'https://tavya.test', fetch: tavya.fetch, ...timers() });
  assert.equal(await pending.add({ cookie: COOKIE }), 1);
  assert.deepEqual(fs.readdirSync(dir), []);
  tavya.offline = false;
  assert.equal(await pending.flush(), 0);
});

test('an entry added while a try runs is tried right after it', async () => {
  const tavya = server();
  let release;
  let first = true;
  const slow = (url, init) => {
    if (!first) return tavya.fetch(url, init);
    first = false;
    return new Promise((resolve) => { release = () => resolve(tavya.fetch(url, init)); });
  };
  const pending = new PendingRevocations({ dir: tmp(), safeStorage: keychain(), origin: 'https://tavya.test', fetch: slow, ...timers() });
  const one = pending.add({ cookie: COOKIE });
  await new Promise((resolve) => setImmediate(resolve));
  const two = pending.add({ cookie: 'better-auth.session_token=second' });
  release();
  await one;
  assert.equal(await two, 0);
  assert.deepEqual(tavya.calls.map((call) => call.cookie), [COOKIE, 'better-auth.session_token=second']);
});
