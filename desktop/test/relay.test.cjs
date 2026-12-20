// "Route agents' browsing through this computer" in the desktop app's main
// process (src/plugins/relay.cjs), against a stand-in tunnel module: how the
// switch starts and stops the relay at once, how it signs in (the device
// token, else the window's own session), and what the tray shows.
'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createRelay, createRelays, relayTrayItems, relayTooltip } = require('../src/plugins/relay.cjs');

function fixture({ token = 'tva_device', cookies = [], saved = {} } = {}) {
  const values = { ...saved };
  const settings = { get: (key, fallback) => (key in values ? values[key] : fallback), set: (key, value) => { values[key] = value; } };
  const started = [];
  const changes = [];
  const load = async () => ({
    startRelay: (options) => {
      const handle = { options, stopped: false, reconnected: 0, stop() { this.stopped = true; }, reconnect() { this.reconnected++; },
        status: () => ({ status: handle.stopped ? 'stopped' : 'online', detail: '', active: 1, tasks: [{ id: 't1', num: 12, title: 'Prices' }],
          recent: [{ task: { num: 12 }, host: 'shop.example', outcome: 'done', bytes: 10 }], caps: { maxConnections: 48, mbps: 20, dailyGb: 2 } }) };
      started.push(handle);
      return handle;
    },
  });
  const relay = createRelay({ origin: 'https://tavya.io', settings, version: '1.0.1', label: 'Laptop', load, onChange: (state) => changes.push(state),
    deviceToken: { has: () => !!token, accessToken: async () => token }, session: { cookies: { get: async () => cookies } } });
  return { relay, values, started, changes };
}

test('the switch starts the relay on /ws/relay and stopping it closes at once; the choice is kept for the next start', async () => {
  const { relay, values, started } = fixture();
  assert.equal((await relay.get()).enabled, false);
  const on = await relay.set({ enabled: true });
  assert.equal(on.enabled, true);
  assert.equal(started.length, 1);
  assert.equal(started[0].options.url, 'wss://tavya.io/ws/relay');
  assert.equal(started[0].options.label, 'Laptop');
  assert.equal(started[0].options.version, 'desktop 1.0.1');
  assert.deepEqual(await started[0].options.headers(), { authorization: 'Bearer tva_device' });
  assert.equal(values.relay.enabled, true);
  const off = await relay.set({ enabled: false });
  assert.equal(started[0].stopped, true);
  assert.equal(off.status, 'stopped');
  assert.equal(values.relay.enabled, false);
});

test('it comes back on at start only if it was on', async () => {
  const off = fixture();
  off.relay.resume();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(off.started.length, 0);
  const on = fixture({ saved: { relay: { enabled: true, lan: [], caps: {} } } });
  on.relay.resume();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(on.started.length, 1);
});

test('without a device token (no keychain) it signs in with the window’s session; signed out, it has nothing to send', async () => {
  const { relay, started } = fixture({ token: null, cookies: [{ name: 'better-auth.session_token', value: 'abc' }, { name: 'x', value: '1' }] });
  await relay.set({ enabled: true });
  assert.deepEqual(await started[0].options.headers(), { cookie: 'better-auth.session_token=abc; x=1' });
  const signedOut = fixture({ token: null });
  await signedOut.relay.set({ enabled: true });
  assert.equal(await signedOut.started[0].options.headers(), null);
});

test('LAN exceptions and limits are the relay’s own settings, and changing them reconnects with them', async () => {
  const { relay, started } = fixture();
  await relay.set({ enabled: true });
  await relay.set({ lan: [' printer.local ', '', '192.168.1.20:631'] });
  assert.equal(started[0].stopped, true);
  assert.equal(started.length, 2);
  assert.deepEqual(started[1].options.lan, ['printer.local', '192.168.1.20:631']);
});

test('the tray: the switch, what it carries for which tasks, recent sites; the tooltip names the tasks', () => {
  const state = { enabled: true, status: 'online', tasks: [{ num: 12 }, { num: 40 }], recent: [{ host: 'shop.example', task: { num: 12 }, outcome: 'done' },
    { host: '192.168.1.1', task: { num: 12 }, outcome: 'refused' }] };
  const items = relayTrayItems(state, () => {});
  assert.equal(items[0].label, 'Route agents’ browsing through this computer');
  assert.equal(items[0].checked, true);
  assert.equal(items[1].label, 'Browsing for #12, #40');
  assert.deepEqual(items[2].submenu.map((item) => item.label), ['shop.example · #12', '192.168.1.1 · #12 · refused']);
  assert.equal(relayTooltip(state), ' · browsing for #12, #40');
  assert.deepEqual(relayTrayItems({ enabled: false }, () => {}).map((item) => item.label), ['Route agents’ browsing through this computer']);
  assert.equal(relayTrayItems({ enabled: true, status: 'online', tasks: [] }, () => {})[1].label, 'Ready for your agents’ browsing');
  assert.equal(relayTooltip({ enabled: true, status: 'offline', tasks: [] }), '');
});

test('the shipped relay module loads from the app’s own folder', async () => {
  const path = require('node:path');
  const { pathToFileURL } = require('node:url');
  const tunnel = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'relay', 'tunnel.mjs')).href);
  assert.equal(typeof tunnel.startRelay, 'function');
  assert.equal(tunnel.isPublicAddress('192.168.1.1'), false);
});

// Several accounts (wiki features/apps-multi-account § Relay): a connection each, one switch each, this computer's limits shared.
test('each account signed in has its own connection and switch, and they share one budget', async () => {
  const values = { relay: { enabled: true, lan: ['printer.local'], caps: { mbps: 5 } } };
  const settings = { get: (key, fallback) => (key in values ? values[key] : fallback), set: (key, value) => { values[key] = value; } };
  const started = [];
  const budgets = [];
  const load = async () => ({
    createBudget: (caps) => { const made = { caps }; budgets.push(made); return made; },
    startRelay: (options) => { const handle = { options, stopped: false, stop() { this.stopped = true; }, reconnect() {}, status: () => ({ status: handle.stopped ? 'stopped' : 'online' }) };
      started.push(handle); return handle; },
  });
  const changes = [];
  const relays = createRelays({ origin: 'https://tavya.io', settings, version: '1.1.0', label: 'Laptop', load, onChange: (slot, state) => changes.push([slot, state.status]) });
  const tokenOf = (token) => ({ has: () => true, accessToken: async () => token });
  const ada = relays.ensure('default', { deviceToken: tokenOf('tva_ada'), session: {} });
  const nisada = relays.ensure('slotniṣ0001', { deviceToken: tokenOf('tva_nisada'), session: {} });
  assert.equal(relays.ensure('default', { deviceToken: tokenOf('x'), session: {} }), ada, 'one per account');
  // The default account's switch is the one the one-account app kept; another account's is off until turned on.
  assert.equal((await ada.get()).enabled, true);
  assert.equal((await nisada.get()).enabled, false);
  ada.resume();
  nisada.resume();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(started.length, 1);
  await nisada.set({ enabled: true });
  assert.equal(started.length, 2);
  assert.deepEqual(await started[0].options.headers(), { authorization: 'Bearer tva_ada' });
  assert.deepEqual(await started[1].options.headers(), { authorization: 'Bearer tva_nisada' });
  assert.equal(started[0].options.budget, started[1].options.budget, 'one budget for both');
  assert.deepEqual(budgets.map((budget) => budget.caps), [{ mbps: 5 }]);
  assert.deepEqual(values.relay, { enabled: true, lan: ['printer.local'], caps: { mbps: 5 }, accounts: { slotniṣ0001: { enabled: true } } });
  // The computer's limits changed from one account: both reconnect, with a new budget.
  await nisada.set({ caps: { mbps: 10 } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(started.filter((handle) => !handle.stopped).length, 2);
  assert.equal(started.length, 4);
  assert.deepEqual(budgets.map((budget) => budget.caps), [{ mbps: 5 }, { mbps: 10 }]);
  const live = started.filter((handle) => !handle.stopped);
  assert.equal(live[0].options.budget, live[1].options.budget);
  // Signing out of one: its connection closes and its switch is forgotten; the other keeps serving.
  relays.drop('slotniṣ0001');
  assert.equal(started.filter((handle) => !handle.stopped).length, 1);
  assert.equal(values.relay.accounts['slotniṣ0001'], undefined);
  assert.equal(relays.get('slotniṣ0001'), null);
  assert.deepEqual(changes.filter(([slot]) => slot === 'default').at(-1), ['default', 'online']);
});
