// Installation support without caching authenticated krmax data or stale app
// code. The browser owns normal HTTP caching (every console asset carries an
// ETag); offline task mutation would be misleading for a live control plane.
//
// The offline shell (wiki features/offline-files): an app that keeps files
// offline registers this worker as `/service-worker.js?shell=1`. Then, and only
// then, the console's own static files (the page, its scripts, styles, fonts
// and icons; never /api) are fetched network-first and the last good copy kept,
// so the app opens without a network into what it keeps offline. Online, the
// network always answers first, so a deploy is never hidden behind a stale console.
//
// A file is kept under its whole address, version and all (`/app.js?v=<hash>`):
// the kept page then opens with exactly the files it names, never with one
// from another release. Kept by path alone, a stylesheet that failed to load
// once was answered with whatever release last saved it, and the console ran
// its new script with a days-old stylesheet (task #1275).
const SHELL = new URL(self.location.href).searchParams.has('shell');
const SHELL_CACHE = 'tavya-shell-v2';
// The page itself is the same for every console route: kept once.
const SHELL_PAGE = '/__shell__';
const SHELL_ASSETS = /^\/(?:[\w.-]+\.(?:js|css|webmanifest)|(?:fonts|brand|vendor|media)\/.+)$/;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil((async () => {
  // A browser (no offline files) keeps nothing; nobody keeps an earlier layout.
  for (const name of await caches.keys()) if (name.startsWith('tavya-shell-') && (name !== SHELL_CACHE || !SHELL)) await caches.delete(name);
  await self.clients.claim();
})()));

function shellKey(request) {
  if (request.method !== 'GET') return null;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return null;
  if (request.mode === 'navigate') return /^\/(?:api|oauth|share|preview|git|ws|mcp|download|\.well-known|_capacitor)/.test(url.pathname) ? null : SHELL_PAGE;
  return SHELL_ASSETS.test(url.pathname) && !url.pathname.endsWith('.test.cjs') ? url.pathname + url.search : null;
}

// One copy per file: a new version replaces the ones before it.
async function keep(key, response) {
  const cache = await caches.open(SHELL_CACHE);
  await cache.put(key, response);
  if (key === SHELL_PAGE) return;
  const path = new URL(key, self.location.origin).pathname;
  for (const request of await cache.keys()) {
    const kept = new URL(request.url);
    if (kept.pathname === path && kept.pathname + kept.search !== key) await cache.delete(request);
  }
}

// Without the shell it deliberately never calls respondWith: proxying every
// request through the worker added a hop to each API call and asset load, and
// browsers skip an empty handler entirely.
self.addEventListener('fetch', (event) => {
  if (!SHELL) return;
  const key = shellKey(event.request);
  if (!key) return;
  event.respondWith((async () => {
    try {
      const response = await fetch(event.request);
      if (response.ok && response.type === 'basic') {
        const copy = response.clone();
        event.waitUntil(keep(key, copy).catch(() => {}));
      }
      return response;
    } catch (error) {
      // No network: the last good copy, if there is one.
      const kept = await caches.match(key, { cacheName: SHELL_CACHE });
      if (kept) return kept;
      throw error;
    }
  })());
});

// Web Push (wiki features/push-and-voice): the server sends {title, body, url,
// tag, urgency, renotify, id, ask, answers?, whole?, unlock?, item?}, encrypted for this browser. It is the only
// thing that puts up tavya's notifications here: pages post none (#1673). The
// tag is the task's (`tavya:<task id>`), so a task shows one notification,
// replaced by its next. `renotify` is the server's call (louder than the last,
// or critical); a replacement otherwise stays silent.
// After every push, and whenever a page reads its inbox, the shown
// notifications are checked against what is still unread (/api/push/open-tags),
// and the rest close. The server no longer sends silent {close: tag} pushes to
// browsers (#1673: once Chrome's budget for pushes that show nothing is spent,
// it posts "This site has been updated in the background" instead:
// tests/push-close-budget-live.browser.test.ts); one already queued is still honoured.
const TAG_PREFIX = 'tavya:';

self.addEventListener('push', (event) => {
  let message = {};
  try { message = event.data ? event.data.json() : {}; } catch { message = { body: event.data?.text() }; }
  event.waitUntil((async () => {
    if (typeof message.close === 'string') {
      await closeTag(message.close);
      await resync();
      return;
    }
    const shown = await show(message);
    // With how many answer buttons it put up (#1883): 0 where none fit, a phone's grant, or the push carried none.
    if (shown.ask) await receipt({ inboxId: shown.ask, surface: 'push', outcome: 'shown', buttons: shown.buttons, ...await pageState() });
    await resync(message.tag);
  })());
});

// A push's notification, with the ask's answers as its buttons where they fit (`renotify` false: in another's place, silently).
async function show(message, renotify = message.renotify === true) {
  const ask = typeof message.ask === 'string' ? message.ask : undefined;
  const answers = ask ? buttons(message) : [];
  await self.registration.showNotification(message.title || 'tavya', {
    body: message.body || '',
    tag: message.tag || undefined,
    data: { url: sameOrigin(message.url), id: typeof message.id === 'string' ? message.id : undefined, ask, surface: 'push', shownAt: Date.now(),
      title: message.title || 'tavya', body: message.body || '', ...(answers.length && typeof message.item === 'string' ? { item: message.item } : {}) },
    icon: '/brand/icon-192.png',
    // The question's picture (a signed URL on the user-content origin), where the platform shows one.
    ...(typeof message.image === 'string' && message.image.startsWith('https://') ? { image: message.image } : {}),
    ...(answers.length ? { actions: answers.map((answer) => ({ action: answer.id, title: answer.label })) } : {}),
    requireInteraction: message.urgency === 'critical',
    renotify: !!message.tag && renotify,
  });
  return { ask, buttons: answers.length };
}

// Answers in a notification (wiki features/push-and-voice § Answers in a notification; src/domain/ask-answers.ts):
// the server sends them best first; this browser shows the first that fit (Notification.maxActions, usually 2).
// One that grants something (`unlock`: money, an identity, access, landing work) only where a press needs the
// device unlocked first: a phone's browser runs a notification's button on the lock screen, so there the
// notification only opens the task. A quick question's options (`whole`) show all or none.
const PHONE = /Android|iPhone|iPad|Mobile/i.test(self.navigator?.userAgent || '') || self.navigator?.userAgentData?.mobile === true;
function buttons(message) {
  const answers = (Array.isArray(message.answers) ? message.answers : [])
    .filter((answer) => answer && typeof answer.id === 'string' && typeof answer.label === 'string' && answer.label.length <= 40);
  const fit = (typeof Notification !== 'undefined' && Notification.maxActions) || 0;
  if (!answers.length || !fit || (message.unlock && PHONE) || (message.whole && answers.length > fit)) return [];
  return answers.slice(0, fit);
}

// A button pressed: the answer, as this person (their session), through the same call their task-list row makes.
// Answered: the notification goes (or the task's next ask takes its place); answered elsewhere already: it says so;
// anything else: it says it didn't go through, and a tap opens the task.
async function answer(notification, answerId) {
  const data = notification.data || {};
  notification.close();
  let outcome = 'failed';
  let next;
  try {
    const response = await fetch(`/api/inbox/${encodeURIComponent(data.ask)}/answer`, { method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ answer: answerId, ...(data.item ? { item: data.item } : {}), surface: data.surface === 'popup' ? 'popup' : 'push' }) });
    const result = await response.json().catch(() => ({}));
    if (response.ok && (result.outcome === 'answered' || result.outcome === 'already')) { outcome = result.outcome; next = result.next; }
  } catch { /* offline or signed out */ }
  if (outcome === 'answered') {
    if (next && typeof next === 'object') await show(next, false);
    return;
  }
  await self.registration.showNotification(outcome === 'already' ? 'Already answered' : 'Didn\u2019t go through', {
    body: data.body || '', tag: notification.tag || undefined, icon: '/brand/icon-192.png', renotify: false, silent: true,
    data: { url: data.url, id: data.id },
  });
}

// Alert receipts (#1596, src/domain/alert-receipts.ts): each notification this
// browser showed for an ask, and how it ended (a page's own popup, before #1673, too).
// On Linux, Chrome reports any close by the desktop as the person's, so how long
// it stood is what tells them apart.
function receipt(entry) {
  return fetch('/api/inbox/receipts', { method: 'POST', credentials: 'same-origin', keepalive: true,
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ receipts: [entry] }) }).catch(() => {});
}
async function pageState() {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true }).catch(() => []);
  return { visible: windows.some((client) => client.visibilityState === 'visible'), focused: windows.some((client) => client.focused) };
}
// A swipe's receipt, with how long it stood. A tap's (`opened`) is written by the server
// with the push log's own record of it (POST /api/push/events), whoever reports it first.
function closed(notification) {
  const data = notification.data || {};
  if (typeof data.ask !== 'string') return Promise.resolve();
  return receipt({ inboxId: data.ask, surface: data.surface === 'popup' ? 'popup' : 'push', outcome: 'closed',
    ...(Number.isFinite(data.shownAt) ? { closeMs: Math.max(0, Date.now() - data.shownAt) } : {}) });
}

async function closeTag(tag) {
  for (const notification of await self.registration.getNotifications({ tag })) notification.close();
}

// Closes what is no longer unread anywhere; `keep` is the one just shown.
async function resync(keep) {
  try {
    const shown = (await self.registration.getNotifications()).filter((n) => n.tag?.startsWith(TAG_PREFIX) && n.tag !== keep);
    if (!shown.length) return;
    const response = await fetch('/api/push/open-tags', { credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) return;
    const open = new Set((await response.json()).tags || []);
    for (const notification of shown) if (!open.has(notification.tag)) notification.close();
  } catch { /* offline or signed out: they stay until the next push or page */ }
}

// The console asks for a resync when it reads something (message `push-resync`).
self.addEventListener('message', (event) => {
  if (event.data?.type === 'push-resync') event.waitUntil(resync());
});

// Taps and swipes are kept on the push log (Chrome weighs engagement; so do we).
function report(notification, kind) {
  const id = notification.data?.id;
  if (!id) return Promise.resolve();
  return fetch('/api/push/events', { method: 'POST', credentials: 'same-origin', keepalive: true,
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, event: kind, via: 'worker' }) }).catch(() => {});
}

self.addEventListener('notificationclose', (event) => event.waitUntil(Promise.all([report(event.notification, 'dismissed'), closed(event.notification)])));

// Opens only this console's own pages, whatever a payload says.
function sameOrigin(url) {
  try {
    const target = new URL(url || '/inbox', self.location.origin);
    return target.origin === self.location.origin ? target.href : `${self.location.origin}/inbox`;
  } catch { return `${self.location.origin}/inbox`; }
}

// A tap focuses an open console and routes it there in place; with none open, opens one.
// The page it opens records the tap too (its address names the push: `?push=`), so the
// report here never holds the window back: a slow network once delayed it past the
// moment the browser still lets a tap open one.
self.addEventListener('notificationclick', (event) => {
  if (event.action && event.notification.data?.ask) {
    event.waitUntil(answer(event.notification, event.action));
    return;
  }
  event.notification.close();
  const url = sameOrigin(event.notification.data?.url);
  event.waitUntil(Promise.all([report(event.notification, 'opened'), (async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = windows.find((client) => new URL(client.url).origin === self.location.origin);
    if (open) {
      await open.focus();
      open.postMessage({ type: 'push-open', url });
      return;
    }
    await self.clients.openWindow(url);
  })()]));
});
