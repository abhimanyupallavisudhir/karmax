// Per-urgency notification behaviour: what an ask DOES when it arrives, the
// defaults it does it with, and the promise that opening the app is silent.
// Run: node web/notifications.test.cjs
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

function extractFn(name) {
  const start = src.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  if (start < 0) throw new Error(`${name} not found`);
  let parens = 0;
  let open = -1;
  for (let i = src.indexOf('(', start); i < src.length; i++) {
    if (src[i] === '(') parens++;
    else if (src[i] === ')') parens--;
    else if (src[i] === '{' && parens === 0) { open = i; break; }
  }
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}
function extractConst(name, terminator = '\n];') {
  const start = src.search(new RegExp(`^const ${name} = `, 'm'));
  if (start < 0) throw new Error(`${name} not found`);
  const end = src.indexOf(terminator, start);
  return src.slice(start, end + terminator.length);
}

// A tiny browser: localStorage that works, no Notification API, no AudioContext.
const store = new Map();
global.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
};
global.esc = (value) => String(value ?? '');
global.S = {};
global.NOTIFY_BEHAVIOURS = undefined;

eval(extractConst('URGENCY_LEVELS', ';').replace('const URGENCY_LEVELS =', 'global.URGENCY_LEVELS ='));
eval(extractConst('NOTIFY_BEHAVIOURS').replace('const NOTIFY_BEHAVIOURS =', 'global.NOTIFY_BEHAVIOURS ='));
eval(extractConst('NOTIFY_DEFAULTS', '\n};').replace('const NOTIFY_DEFAULTS =', 'global.NOTIFY_DEFAULTS ='));
eval(extractConst('SERVER_BEHAVIOURS', ';').replace('const SERVER_BEHAVIOURS =', 'global.SERVER_BEHAVIOURS ='));
// This browser can receive push when the test says so (navigator.serviceWorker + PushManager in a real one).
let pushHere = false;
global.pushSupported = () => pushHere;
// A browser, not the phone app (wiki features/phone-apps).
global.nativeApp = () => false;
global.storeApp = () => false;
// Not an iPhone Safari tab (push-and-voice.browser.test.ts covers that line).
global.homeScreenForPush = () => false;
for (const name of ['urgencyRank', 'notifyPrefs', 'setNotifyPref', 'inboxArrivals', 'inboxListedAt', 'arrivalGroup', 'announceInbox',
  'notificationSoundPrefs', 'siteName', 'showSystemNotification', 'unlockNotificationAudio', 'inboxEventChanges', 'playNotificationSound', 'inboxRowLabel', 'inboxTitle', 'policyTip', 'notificationsCard']) eval(extractFn(name));
Object.assign(global, require('../tests/helpers/console-glossary.cjs')(policyTip));

let pass = 0;
let fail = 0;
const ok = (condition, message) => condition ? pass++ : (fail++, console.error('FAIL:', message));

// ── defaults ────────────────────────────────────────────────────────────────
const defaults = notifyPrefs();
ok(defaults.critical.visual && URGENCY_LEVELS.filter((x) => x !== 'critical').every((x) => !defaults[x].visual), 'only critical shows in-app by default');
ok(defaults.critical.notify && defaults.critical.sound, 'critical both notifies and sounds by default');
ok(defaults.high.notify && !defaults.high.sound, 'high notifies quietly by default');
ok(!defaults.normal.notify && !defaults.normal.sound, 'normal is silent by default');
ok(!defaults.low.notify && !defaults.low.sound, 'low is silent by default');
ok(URGENCY_LEVELS.every((level) => defaults[level]), 'every urgency level has a behaviour');

// ── the person's choices survive, one level at a time ───────────────────────
setNotifyPref('normal', 'sound', true);
ok(notifyPrefs().normal.sound === true, 'a changed behaviour is remembered');
ok(notifyPrefs().normal.notify === false, 'the other behaviour of that level is untouched');
ok(notifyPrefs().critical.notify === true, 'and the other levels keep their defaults');
setNotifyPref('critical', 'notify', false);
ok(notifyPrefs().critical.notify === false, 'a default can be turned OFF, not just on');
setNotifyPref('critical', 'notify', true);
setNotifyPref('normal', 'sound', false);

// ── arrivals ────────────────────────────────────────────────────────────────
const item = (id, urgency, unread = true) => ({ id, urgency, unread, kind: 'escalated', createdAt: 1,
  task: { num: 7, title: `Task ${id}` } });
const list = [item('a', 'critical'), item('b', 'normal')];
ok(inboxArrivals(null, list).length === 0, 'the FIRST load announces nothing — it only seeds the seen set');
ok(inboxArrivals(new Set(['a']), list).map((x) => x.id).join(',') === 'b', 'only genuinely new asks are announced');
ok(inboxArrivals(new Set(), [item('c', 'high', false)]).length === 0, 'an already-read ask is not announced');

// A restatement remains quiet, but increasing the same ask's priority alerts.
const priorities = new Map([['a', urgencyRank('normal')]]);
ok(inboxArrivals(priorities, [item('a', 'high')]).length === 1, 'priority promotion announces an existing ask');
ok(inboxArrivals(priorities, [item('a', 'normal')]).length === 0, 'unchanged asks stay quiet');
// #1494: asked anew (a newer createdAt) at the same level announces again; the same row unchanged does not.
const seenAt = new Map([['a', { rank: urgencyRank('critical'), at: 1 }]]);
ok(inboxArrivals(seenAt, [item('a', 'critical')]).length === 0, 'the same ask, unchanged, stays quiet');
ok(inboxArrivals(seenAt, [{ ...item('a', 'critical'), createdAt: 2 }]).length === 1, 'a new ask on the same row announces again');
ok(inboxArrivals(seenAt, [{ ...item('a', 'critical', false), createdAt: 2 }]).length === 0, 'unless it is already read');
// #1673: a row the page had not seen is new only if listed after the newest row it had read of that inbox:
// an old row the newest-200 window lets back in (another left it) is old news.
const HOUR = 3_600_000, NOW = 1_800_000_000_000;
const row = (id, createdAt, extra = {}) => ({ ...item(id, 'low'), organizationId: 'org', createdAt, ...extra });
const read = new Map([['n', { rank: 0, at: NOW, group: 'org' }], ['m', { rank: 0, at: NOW - HOUR, group: 'org' }]]);
ok(inboxArrivals(read, [row('old', NOW - 30 * 24 * HOUR)]).length === 0, 'an old row sliding into the window is not announced');
ok(inboxArrivals(read, [row('new', NOW + 1)]).length === 1, 'a row listed after what the page read is announced');
ok(inboxArrivals(read, [row('late', NOW - 60_000)]).length === 1, 'a row committed a moment after a newer one still arrives');
ok(inboxArrivals(read, [row('held', NOW - 6 * 60_000, { listedAt: NOW + 1 })]).length === 1, 'a row held for an Authorizer arrives when it is listed');
ok(inboxArrivals(read, [row('other', NOW - 30 * 24 * HOUR, { organizationId: 'other' })]).length === 1, 'each organization is measured against its own inbox');
for (const type of ['task.escalated', 'credential.approval-resolved', 'review.requested', 'task.assigned'])
  ok(inboxEventChanges({ type }), `${type} refreshes delivery`);
ok(!inboxEventChanges({ type: 'agent.output' }), 'streaming tokens do not reload the inbox');

// ── what announcing does ────────────────────────────────────────────────────
(async () => {
// The page's popup resolves once shown (through the service worker where there is one: none here).
const settle = () => new Promise((resolve) => setImmediate(resolve));
global.desktopShell = () => false;
global.inboxItemRoute = () => null;
global.pageAlertState = () => ({ visible: true, focused: true });
global.systemNotifications = new Map();
const receipts = [];
global.alertReceipts = (list) => receipts.push(...list);
global.showVisualNotification = () => {};
const shown = [];
const blips = [];                                   // one entry per tone actually started
global.Notification = function (title, options) {
  shown.push({ title, ...options });
  this.close = () => {};
};
global.Notification.permission = 'granted';
const audioContext = () => ({
  currentTime: 0,
  resume() {},
  destination: {},
  createGain: () => ({ gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect: (node) => node }),
  createOscillator: () => {
    const oscillator = { frequency: { value: 0 }, connect: (node) => node, stop() {},
      start() { blips.push(oscillator.frequency.value); } };
    return oscillator;
  },
});
global.window = { focus: () => {}, AudioContext: function () { return audioContext(); } };

announceInbox([item('a', 'critical'), item('b', 'high'), item('c', 'low')]);
await settle();
ok(shown.map((n) => n.title).join(',') === 'Task a,Task b', 'critical and high pop up; low does not');
ok(shown[0].requireInteraction === true && shown[1].requireInteraction === false,
  'only a critical popup waits to be dismissed');
ok(shown[0].silent === true, 'native sound cannot override the sound preference');
// #1546: no shouted level ("CRITICAL ·" reads like a scam); the popup says what its push says, under the task's tag.
ok(!/CRITICAL|HIGH/.test(shown[0].body), 'a popup does not shout its level');
ok(shown[0].tag === 'a', 'without the server\'s words a popup is tagged with its ask');
shown.length = 0;
await showSystemNotification({ ...item('w', 'high'), alert: { title: 'Approve SSH key use for #9', body: 'Deploy the site', tag: 'tavya:task_9' } });
ok(shown[0].title === 'Approve SSH key use for #9' && shown[0].body === 'Deploy the site' && shown[0].tag === 'tavya:task_9',
  'a popup says what its push says, one per task');
shown.length = 0;
await showSystemNotification({ id: 'z', urgency: 'critical', kind: 'escalated' });
ok(shown[0].title === 'tavya', 'an ask with no task title falls back to the product name, spelled right');
ok(blips.length === 2 && blips.every((tone) => tone === 880),
  `one sound per batch, at the loudest level that arrived (got ${blips.join(',')})`);
shown.length = 0;
blips.length = 0;
// pramana#231: a reply that asked nothing is news, listed in the bell and For me, never announced.
announceInbox([{ ...item('n', 'critical'), kind: 'mentioned', actionable: false }]);
await settle();
ok(shown.length === 0 && blips.length === 0, 'news neither pops up nor sounds, whatever its urgency');
announceInbox([{ ...item('m', 'critical'), kind: 'mentioned', actionable: true }]);
await settle();
ok(shown.map((n) => n.title).join(',') === 'Task m', 'a mention that asks still pops up');

// A quieter batch is a quieter sound, and only if that level asked for one.
blips.length = 0;
announceInbox([item('d', 'high')]);
ok(blips.length === 0, 'high is silent until the person turns its sound on');
setNotifyPref('high', 'sound', true);
announceInbox([item('e', 'high')]);
ok(blips.join(',') === '660', 'a high ask plays one lower blip');
setNotifyPref('high', 'sound', false);

await settle();
shown.length = 0;
blips.length = 0;
global.Notification.permission = 'denied';
ok(await showSystemNotification(item('a', 'critical')) === false, 'without permission nothing is shown');
ok(shown.length === 0, 'and no popup is constructed');

// A browser with no Notification API at all must not throw on the way past.
delete global.Notification;
announceInbox([item('a', 'critical')]);
ok(blips.length === 2, 'the sound still plays where popups are unsupported');

// Sound selection changes the generated tone and caps the playback schedule.
store.set('karmax-notify-sound', JSON.stringify({ tone: 'soft', duration: 3 }));
blips.length = 0;
playNotificationSound('critical');
ok(blips.length === 8 && blips.every((tone) => tone === 440), 'soft sound repeats for the selected three-second duration');
store.set('karmax-notify-sound', JSON.stringify({ tone: 'invalid', duration: 999999 }));
ok(notificationSoundPrefs().tone === 'bell' && notificationSoundPrefs().duration === 0.35, 'invalid sound settings fall back to a bounded brief alert');
store.delete('karmax-notify-sound');

// ── the settings card ───────────────────────────────────────────────────────
const card = notificationsCard();
for (const level of URGENCY_LEVELS) {
  ok(card.includes(`data-notify="${level}:notify"`) && card.includes(`data-notify="${level}:sound"`),
    `${level} has both behaviour switches`);
  ok(card.includes(`data-notify="${level}:visual"`) && card.includes(`data-notify="${level}:email"`), `${level} has visual and email controls`);
  ok(card.includes(`data-notify-test="${level}"`), `${level} can be tested`);
}
ok(card.indexOf('>Critical<') < card.indexOf('>Low<'), 'levels are listed loudest first, in sentence case');
ok(card.includes('id="notifications"'), 'the card is linkable from the inbox');

// Push: a column beside Email where the installation sends it, the person's levels
// from the server; the device switch only where this browser can receive it.
ok(!card.includes(':push"') && !card.includes('id="push-devices"'), 'no Push column where the installation does not send push');
S.meta = { deliveryChannels: ['browser', 'push'] };
S.organizationId = 'org';
S.deliveryPreferences = { organizationId: 'org', pushUrgencies: { low: false, normal: false, high: true, critical: true } };
const withPush = notificationsCard();
ok(withPush.indexOf('data-notify="critical:email"') < withPush.indexOf('data-notify="critical:push"'), 'Push sits beside Email');
ok(/data-notify="critical:push"[^>]*checked/.test(withPush) && !/data-notify="normal:push"[^>]*checked/.test(withPush), 'push levels come from the server');
ok(withPush.includes('--notify-columns:5'), 'the grid makes room for the extra column');
ok(!withPush.includes('id="push-devices"'), 'no device switch in a browser that cannot receive push');
pushHere = true;
ok(notificationsCard().includes('id="push-devices"'), 'a device switch where it can');
S.meta = {}; S.deliveryPreferences = undefined; pushHere = false;
ok(!card.includes('>Delivery<') && !card.includes('data-delivery='),
  'unimplemented delivery preferences are not shown as notification behaviour');
ok(!card.includes('Outcome updates for tasks I follow'),
  'outcome updates are not presented as a delivery destination');

// ── layout regressions ──────────────────────────────────────────────────────
// Two rules the markup above silently depends on. Both were real: `.task-sub` is
// a flex row built for a strip of metadata, and reusing it for a sentence made
// every inline <a> its own gapped flex item — the inbox's "set in your profile"
// link wrapped away from the words around it. In the settings table the chip is
// a grid item, so it stretched across the whole column instead of hugging a word.
const css = fs.readFileSync(path.join(__dirname, 'styles.css'), 'utf8');
ok(/p\.task-sub\s*\{[^}]*display:\s*block/.test(css), 'a prose paragraph flows as prose, not as a flex row');
ok(/\.notify-row\s+\.urgency-chip\s*\{[^}]*justify-self:\s*start/.test(css), 'the chip hugs its word in the settings grid');
ok(!/^\.urgency-chip\s*\{[^}]*margin-left/m.test(css), 'the base chip carries no leading margin of its own');

// A Claude sign-in only a person can renew names the login and what to do.
const lapsing = { kind: 'escalated', subject: { kind: 'credential', provider: 'claude', account: 'personal',
  reason: 'expiring', expiresAt: Date.now() + 2 * 86_400_000 - 60_000 } };
ok(inboxTitle(lapsing, 'karmax') === 'claude:personal', 'a login notice is titled with the login');
ok(inboxRowLabel(lapsing) === 'Sign-in expires in 2 days — renew it', 'an expiring sign-in says when and what to do');
ok(inboxRowLabel({ ...lapsing, subject: { ...lapsing.subject, reason: 'signed-out' } }) === 'Signed out — sign in again',
  'a lapsed sign-in says to sign in again');

// What the page reports (#1596): the box, the sound and each popup it put up, never a test-local id.
ok(receipts.some((r) => r.inboxId === 'a' && r.surface === 'popup' && r.outcome === 'shown'), 'a popup it put up is reported');
ok(receipts.some((r) => r.surface === 'sound' && r.outcome === 'shown') && receipts.some((r) => r.surface === 'in-app'), 'and the sound and the box');
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})().catch((error) => { console.error(error); process.exit(1); });
