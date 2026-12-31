const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// #1852 (wiki features/push-and-voice § Answers in a notification): a push for an ask carries its one-tap answers,
// best first; the browser shows those that fit as the notification's buttons (Notification.maxActions), never a
// grant on a phone (its browser runs a button on the lock screen), and a quick question's options all or none.
// A press answers as the person's session (POST /api/inbox/:ask/answer {answer, item}); answered, the notification
// goes or the task's next ask takes its place; answered elsewhere, it says so; failed, it says so and opens the task.

function worker({ userAgent = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/131', maxActions = 2, answer = async () => ({ status: 200, body: { outcome: 'answered' } }) } = {}) {
  const handlers = {};
  const shown = [];
  const calls = [];
  const notification = (title, options) => ({ title, ...options, close() { this.closed = true; } });
  const ctx = vm.createContext({
    URL, Response, Request, JSON, Promise, Date, Number, Array,
    Notification: { maxActions },
    self: { location: new URL('https://tavya.test/service-worker.js'), navigator: { userAgent }, addEventListener: (type, run) => { handlers[type] = run; },
      skipWaiting() {}, clients: { claim: async () => {}, matchAll: async () => [] },
      registration: { showNotification: async (title, options) => { shown.push(notification(title, options)); }, getNotifications: async () => [] } },
    caches: { open: async () => ({}), match: async () => undefined, keys: async () => [], delete: async () => true },
    fetch: async (url, init = {}) => {
      calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : undefined });
      if (String(url).endsWith('/answer')) {
        const made = await answer(JSON.parse(init.body));
        if (made === 'offline') throw new TypeError('Failed to fetch');
        return new Response(JSON.stringify(made.body), { status: made.status });
      }
      return new Response('{}', { status: 200 });
    },
  });
  vm.runInContext(fs.readFileSync(`${__dirname}/service-worker.js`, 'utf8'), ctx);
  const run = async (type, event) => { const waits = []; handlers[type]({ ...event, waitUntil: (p) => waits.push(p) }); await Promise.all(waits); };
  const push = (message) => run('push', { data: { json: () => message } });
  const press = (n, action) => run('notificationclick', { notification: n, action });
  return { shown, calls, push, press };
}

const ASK = { title: 'Approve SSH key use for #12', body: 'Deploy', url: '/acme/site/tasks/12/status?item=vreq_1', tag: 'tavya:t1', urgency: 'critical',
  ask: 'inbox_1', item: 'credential:vreq_1', unlock: true,
  answers: [{ id: 'allow', label: 'Allow', primary: true, unlock: true }, { id: 'deny', label: 'Deny', negative: true }, { id: 'always', label: 'Always', unlock: true }] };
const buttons = (n) => (n.actions || []).map((a) => `${a.action}:${a.title}`);

test('a desktop browser shows the answers that fit, best first', async () => {
  const w = worker({ maxActions: 2 });
  await w.push(ASK);
  assert.deepEqual(buttons(w.shown[0]), ['allow:Allow', 'deny:Deny']);
  assert.equal(w.shown[0].data.item, 'credential:vreq_1');
  // Its shown receipt says how many buttons it put up (#1883).
  assert.equal(w.calls.find((call) => call.url === '/api/inbox/receipts').body.receipts[0].buttons, 2);
  const wide = worker({ maxActions: 4 });
  await wide.push(ASK);
  assert.deepEqual(buttons(wide.shown[0]), ['allow:Allow', 'deny:Deny', 'always:Always']);
});

test('a phone\'s browser shows no grant (no unlock before a button), a refusal-only ask\'s answers still', async () => {
  const phone = worker({ userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) Chrome/131 Mobile' });
  await phone.push(ASK);
  assert.deepEqual(buttons(phone.shown[0]), []);
  assert.equal(phone.calls.find((call) => call.url === '/api/inbox/receipts').body.receipts[0].buttons, 0);
  await phone.push({ ...ASK, unlock: undefined, answers: [{ id: 'done', label: 'Done', primary: true }] });
  assert.deepEqual(buttons(phone.shown[1]), ['done:Done']);
});

test('no buttons where the browser has none, and a quick question\'s options only all together', async () => {
  const none = worker({ maxActions: 0 });
  await none.push(ASK);
  assert.deepEqual(buttons(none.shown[0]), []);
  const w = worker({ maxActions: 2 });
  const options = (n) => ({ ...ASK, unlock: undefined, whole: true, answers: Array.from({ length: n }, (_, i) => ({ id: `o${i}`, label: ['EU', 'US', 'Asia'][i] })) });
  await w.push(options(3));
  assert.deepEqual(buttons(w.shown[0]), []);
  await w.push(options(2));
  assert.deepEqual(buttons(w.shown[1]), ['o0:EU', 'o1:US']);
});

test('a press answers as the session, naming the ask; answered, the next ask takes its place silently', async () => {
  const next = { ...ASK, ask: 'inbox_1', item: 'credential:vreq_2', renotify: true };
  const w = worker({ answer: async () => ({ status: 200, body: { outcome: 'answered', label: 'Deny', next } }) });
  await w.push(ASK);
  await w.press(w.shown[0], 'deny');
  const call = w.calls.find((c) => c.url.endsWith('/answer'));
  assert.equal(call.url, '/api/inbox/inbox_1/answer');
  assert.deepEqual(call.body, { answer: 'deny', item: 'credential:vreq_1', surface: 'push' });
  assert.equal(w.shown[0].closed, true);
  assert.equal(w.shown.length, 2);
  assert.equal(w.shown[1].data.item, 'credential:vreq_2');
  assert.equal(w.shown[1].renotify, false);
});

test('answered and nothing next: it just goes', async () => {
  const w = worker();
  await w.push(ASK);
  await w.press(w.shown[0], 'allow');
  assert.equal(w.shown.length, 1);
  assert.equal(w.shown[0].closed, true);
});

test('answered elsewhere: "Already answered"; refused or offline: "Didn’t go through", which opens the task', async () => {
  for (const [made, title] of [[{ status: 200, body: { outcome: 'already' } }, 'Already answered'],
    [{ status: 409, body: { outcome: 'changed', error: 'This ask changed' } }, 'Didn\u2019t go through'], ['offline', 'Didn\u2019t go through']]) {
    const w = worker({ answer: async () => made });
    await w.push(ASK);
    await w.press(w.shown[0], 'allow');
    const said = w.shown[1];
    assert.equal(said.title, title);
    assert.equal(said.tag, 'tavya:t1');
    assert.equal(said.silent, true);
    assert.deepEqual(buttons(said), []);
    assert.equal(said.data.url, 'https://tavya.test/acme/site/tasks/12/status?item=vreq_1');
  }
});
