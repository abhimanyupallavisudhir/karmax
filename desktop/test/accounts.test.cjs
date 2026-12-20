// Several accounts in the desktop app (wiki features/apps-multi-account): the list, slots, migration from one
// account, Add account, the same person twice, sign-out of one, and which account a link opens in. npm test.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { Accounts, DEFAULT } = require('../src/accounts.cjs');
const { routeLink } = require('../src/link-route.cjs');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-accounts-'));
let n = 0;
const random = () => `slot${String(++n).padStart(6, '0')}`;
const ada = { id: 'u_ada', name: 'Ada Lovelace', email: 'ada@acme.test' };
const nisada = { id: 'u_nisada', name: 'Niṣāda', email: 'nisada@studio.test' };

test('an update learns the one account it had from its page, in the default slot, with nothing moved', () => {
  const dir = tmp();
  // The one-account app's files: its token where it always was.
  fs.writeFileSync(path.join(dir, 'device-token.bin'), 'x');
  const accounts = new Accounts({ dir, random });
  assert.deepEqual(accounts.slots(), [DEFAULT]);
  assert.equal(accounts.shown(), DEFAULT);
  assert.equal(accounts.partition(DEFAULT), null);
  assert.equal(accounts.slotDir(DEFAULT), dir);
  assert.deepEqual(accounts.here(DEFAULT, ada), { drop: [] });
  assert.equal(accounts.state.active, 'u_ada');
  assert.deepEqual(accounts.list(DEFAULT), { here: 'u_ada', active: 'u_ada', adding: false, canAdd: true,
    accounts: [{ id: 'u_ada', name: 'Ada Lovelace', email: 'ada@acme.test', forMe: 0 }] });
  assert.ok(fs.existsSync(path.join(dir, 'device-token.bin')));
  // Kept across starts, with no secret in it.
  const again = new Accounts({ dir, random });
  assert.equal(again.slotOf('u_ada'), DEFAULT);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8'), /tvr_|token/);
});

test('Add account opens a new slot with its own partition; the same person again goes back to theirs', () => {
  const accounts = new Accounts({ dir: tmp(), random });
  accounts.here(DEFAULT, ada);
  const slot = accounts.add();
  assert.notEqual(slot, DEFAULT);
  assert.equal(accounts.add(), slot, 'one slot being added at a time');
  assert.equal(accounts.partition(slot), `persist:tavya-${slot}`);
  assert.equal(accounts.slotDir(slot), path.join(accounts.dir, 'accounts', slot));
  assert.equal(accounts.shown(), slot);
  assert.deepEqual(accounts.slots(), [DEFAULT, slot]);
  assert.equal(accounts.list(slot).adding, true);
  assert.equal(accounts.list(DEFAULT).adding, false);
  // Ada signs in there again: back to her slot, the new one is dropped.
  assert.deepEqual(accounts.here(slot, ada), { use: 'u_ada', drop: [slot] });
  assert.deepEqual(accounts.slots(), [DEFAULT]);
  // Niṣāda in a new slot: both kept, Niṣāda in front.
  const second = accounts.add();
  assert.deepEqual(accounts.here(second, nisada), { drop: [] });
  assert.equal(accounts.state.active, 'u_nisada');
  assert.equal(accounts.shown(), second);
  assert.deepEqual(accounts.signedIn().sort(), ['u_ada', 'u_nisada']);
  // Cancel: the slot being added goes.
  const third = accounts.add();
  assert.equal(accounts.cancelAdd(), third);
  assert.equal(accounts.shown(), second);
});

test('For me adds up the accounts signed in; a signed-out account counts nothing and says so', () => {
  const accounts = new Accounts({ dir: tmp(), random });
  accounts.here(DEFAULT, ada);
  const second = accounts.add();
  accounts.here(second, nisada);
  accounts.forMe.set(DEFAULT, 2);
  accounts.forMe.set(second, 3);
  assert.equal(accounts.total(), 5);
  accounts.signedOut(second);
  assert.equal(accounts.total(), 2);
  assert.deepEqual(accounts.list(second).accounts.find((entry) => entry.id === 'u_nisada'), { id: 'u_nisada', name: 'Niṣāda', email: 'nisada@studio.test', signedOut: true, forMe: 0 });
  // Signed in again there: the mark goes.
  accounts.here(second, nisada);
  assert.equal(accounts.list(second).accounts.find((entry) => entry.id === 'u_nisada').signedOut, undefined);
});

test('the same person in two slots: the one kept also keeps the other’s Finder / File Explorer projects', () => {
  const accounts = new Accounts({ dir: tmp(), random });
  accounts.here(DEFAULT, ada);
  const second = accounts.add();
  accounts.here(second, nisada);
  accounts.setSyncOwner('p_ada', DEFAULT);
  accounts.setSyncOwner('p_nis', second);
  // The second slot's page now says Ada (signed out and in as her there): the default slot goes, its projects come along.
  assert.deepEqual(accounts.here(second, ada), { drop: [DEFAULT], orphans: ['p_nis'] });
  assert.deepEqual(accounts.state.sync, { p_ada: second });
  assert.equal(accounts.syncOwner('p_ada'), second);
  // So a new account in the freed default slot inherits nothing.
  assert.equal(accounts.add(), DEFAULT);
  accounts.here(DEFAULT, nisada);
  assert.deepEqual(accounts.syncedBy(DEFAULT), []);
  assert.deepEqual(accounts.syncedBy(second), ['p_ada']);

  // Adding the same person again: whatever the new slot set up goes back with them.
  const third = accounts.add();
  accounts.setSyncOwner('p_new', third);
  assert.deepEqual(accounts.here(third, ada), { use: 'u_ada', drop: [third] });
  assert.equal(accounts.syncOwner('p_new'), second);
});

test('removing one account leaves the others; the default slot is reused by the next Add (what an older app opens)', () => {
  const accounts = new Accounts({ dir: tmp(), random });
  accounts.here(DEFAULT, ada);
  const second = accounts.add();
  accounts.here(second, nisada);
  accounts.setSyncOwner('proj_1', DEFAULT);
  accounts.setSyncOwner('proj_2', second);
  accounts.use('u_ada');
  assert.equal(accounts.remove('u_ada'), DEFAULT);
  assert.equal(accounts.state.active, 'u_nisada');
  assert.deepEqual(accounts.slots(), [second]);
  assert.equal(accounts.syncOwner('proj_2'), second);
  assert.equal(accounts.state.sync.proj_1, undefined);
  assert.equal(accounts.add(), DEFAULT);
  assert.equal(accounts.remove('u_nobody'), null);
  assert.throws(() => accounts.use('u_nobody'), { code: 'invalid', message: 'That account isn’t signed in here.' });
  // Nothing left: the default slot shows Sign in.
  accounts.cancelAdd();
  accounts.remove('u_nisada');
  assert.deepEqual(accounts.slots(), [DEFAULT]);
  assert.equal(accounts.state.active, null);
});

test('a slot whose session now says someone another slot holds keeps them; the other copy is dropped', () => {
  const accounts = new Accounts({ dir: tmp(), random });
  accounts.here(DEFAULT, ada);
  const second = accounts.add();
  accounts.here(second, nisada);
  // An older app ran meanwhile, was signed out of Ada and in as Niṣāda in the default slot.
  assert.deepEqual(accounts.here(DEFAULT, nisada), { drop: [second] });
  assert.equal(accounts.slotOf('u_nisada'), DEFAULT);
  assert.equal(accounts.slotOf('u_ada'), null);
  // A slot that held Ada now says Niṣāda: Ada is no longer here.
  const dir = tmp();
  const other = new Accounts({ dir, random });
  other.here(DEFAULT, ada);
  other.here(DEFAULT, nisada);
  assert.deepEqual(Object.keys(other.state.accounts), ['u_nisada']);
  assert.throws(() => other.here(DEFAULT, { id: 'not an id' }), { code: 'invalid' });
});

test('a damaged list is read as far as it is valid', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({ active: 'u_gone', adding: '../x',
    accounts: { u_ada: { slot: 'default', name: 'Ada' }, 'bad id': { slot: 'default' }, u_eve: { slot: '../../etc' } }, sync: { p: '../x' } }));
  const accounts = new Accounts({ dir, random });
  assert.deepEqual(Object.keys(accounts.state.accounts), ['u_ada']);
  assert.equal(accounts.state.active, 'u_ada');
  assert.equal(accounts.state.adding, null);
  assert.deepEqual(accounts.state.sync, {});
  fs.writeFileSync(path.join(dir, 'accounts.json'), '{not json');
  assert.deepEqual(new Accounts({ dir, random }).slots(), [DEFAULT]);
});

test('a link opens in the account that can see it, read first', async () => {
  const seen = { u_ada: ['/acme/site/tasks/1', '/shared'], u_nisada: ['/studio/launch/tasks/12', '/shared'], u_grace: [] };
  const acts = { '/acme/site/tasks/1': 'u_nisada' };
  const calls = [];
  const check = async (id, path) => {
    calls.push(id);
    if (id === 'u_offline') throw new Error('offline');
    return seen[id]?.includes(path) ? (acts[path] ? { actsFor: acts[path] } : {}) : null;
  };
  const route = (path, current, as, accounts = ['u_ada', 'u_nisada', 'u_grace']) => { calls.length = 0; return routeLink({ path, as, current, accounts, check }); };
  // This account sees it: here, asking nobody else.
  assert.deepEqual(await route('/studio/launch/tasks/12', 'u_nisada'), { id: 'u_nisada' });
  assert.deepEqual(calls, ['u_nisada']);
  // Another sees it: there.
  assert.deepEqual(await route('/studio/launch/tasks/12', 'u_ada'), { id: 'u_nisada' });
  // The link names its account (a push for Niṣāda): that one, if it can see it.
  assert.deepEqual(await route('/shared', 'u_ada', 'u_nisada'), { id: 'u_nisada' });
  // A task acting for another account here opens as that account.
  assert.deepEqual(await route('/acme/site/tasks/1', 'u_ada'), { id: 'u_ada' }, 'Niṣāda cannot see it, so Ada');
  seen.u_nisada.push('/acme/site/tasks/1');
  assert.deepEqual(await route('/acme/site/tasks/1', 'u_ada'), { id: 'u_nisada' });
  // Several others can: the page asks.
  assert.deepEqual(await route('/shared', 'u_grace'), { choose: ['u_ada', 'u_nisada'] });
  // None: said so.
  assert.deepEqual(await route('/nowhere', 'u_ada'), { none: true });
  assert.deepEqual(calls.sort(), ['u_ada', 'u_grace', 'u_nisada'], 'each asked once');
  // One that couldn't be asked might see it: open where the person is.
  assert.deepEqual(await route('/nowhere', 'u_ada', undefined, ['u_ada', 'u_offline']), { id: 'u_ada' });
  // An `as` not signed in here is ignored.
  assert.deepEqual(await route('/shared', 'u_ada', 'u_stranger'), { id: 'u_ada' });
});

test('Finder / File Explorer: a project belongs to the account that added it; signing out takes only its own', async () => {
  const { ownedSync } = require('../src/plugins/owned-sync.cjs');
  const domains = new Map();
  const removed = [];
  let removedAll = 0;
  const plugin = { methods: {
    status: async () => ({ available: true, domains: [...domains.keys()].map((projectId) => ({ projectId, name: projectId })) }),
    add: async ({ projectId }) => { domains.set(projectId, true); return { added: projectId }; },
    remove: async ({ projectId }) => { domains.delete(projectId); removed.push(projectId); return { removed: projectId, ...(projectId === 'p_kept' ? { kept: '/kept' } : {}) }; },
    show: async ({ projectId }) => ({ path: `/f/${projectId}` }),
    signal: async () => ({}),
    removeAll: async () => { removedAll++; domains.clear(); return { kept: [] }; },
  } };
  const owners = {};
  let held = ['default', 'slotb000001'];
  const sync = ownedSync(plugin, { owner: (p) => owners[p] ?? 'default', setOwner: (p, s) => { if (s) owners[p] = s; else delete owners[p]; }, held: () => held });
  assert.deepEqual(Object.keys(sync.methods).sort(), ['add', 'remove', 'removeAll', 'show', 'signal', 'status'], 'only what the plugin has');
  await sync.methods.add({ projectId: 'p_ada' }, 'default');
  await sync.methods.add({ projectId: 'p_kept' }, 'slotb000001');
  await sync.methods.add({ projectId: 'p_nis' }, 'slotb000001');
  assert.deepEqual((await sync.methods.status({}, 'default')).domains.map((d) => d.projectId), ['p_ada']);
  assert.deepEqual((await sync.methods.status({}, 'slotb000001')).domains.map((d) => d.projectId), ['p_kept', 'p_nis']);
  // Another account's: not listed, not removable, not shown, not taken over.
  await assert.rejects(sync.methods.remove({ projectId: 'p_ada' }, 'slotb000001'), { code: 'invalid' });
  await assert.rejects(sync.methods.show({ projectId: 'p_ada' }, 'slotb000001'), { code: 'invalid' });
  await assert.rejects(sync.methods.add({ projectId: 'p_ada' }, 'slotb000001'), { code: 'invalid' });
  // Signing out of the second account: only its projects go, its kept edits named.
  assert.deepEqual(await sync.methods.removeAll({}, 'slotb000001'), { kept: ['/kept'] });
  assert.deepEqual(removed.sort(), ['p_kept', 'p_nis']);
  assert.deepEqual([...domains.keys()], ['p_ada']);
  assert.equal(removedAll, 0);
  // The last account's sign-out clears everything left over.
  held = ['default'];
  await sync.methods.removeAll({}, 'default');
  assert.equal(removedAll, 1);
});
