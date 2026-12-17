// Which recognizer dictation uses (wiki features/push-and-voice § Which
// recognizer): on Android (Chrome, any browser or WebView, the phone app)
// tavya's own transcription, since Android's recognizer plays its start tone at
// every restart; elsewhere the platform's (Web Speech, the iOS app's plugin),
// and the server's only where there is none (Firefox, the desktop app). When
// the server's cannot be used (no credit, not set up, down past retries) the
// next one takes over for the session, and the server's recognizer says so
// before it sends anything when it can.
// Run: node web/dictation-engine.test.cjs
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
/** The source from `head` to the brace that closes the block it opens. */
function extract(head) {
  const start = src.indexOf(head);
  if (start < 0) throw new Error(`${head} not found`);
  let depth = 0;
  const open = head.startsWith('function') ? src.indexOf(') {', start) + 2 : src.indexOf('{', start);
  for (let j = open; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(start, j + 1);
  }
  throw new Error(`unterminated ${head}`);
}
for (const fn of ['dictationEngineOrder', 'androidDevice', 'dictationHandoverText']) eval(extract(`function ${fn}(`).replace(/^function (\w+)/, 'global.$1 = function $1'));
global.SERVER_SPEECH = eval(`(${extract('const SERVER_SPEECH =').replace(/^const SERVER_SPEECH = /, '')})`);
global.ServerSpeechRecognition = eval(`(${extract('class ServerSpeechRecognition {')})`);
global.retryAfterMs = () => undefined;

let pass = 0, fail = 0;
const eq = (actual, expected, msg) => {
  if (JSON.stringify(actual) === JSON.stringify(expected)) pass++;
  else { fail++; console.error(`FAIL: ${msg}\n  expected ${JSON.stringify(expected)}\n  got      ${JSON.stringify(actual)}`); }
};

// ── Android, by the client hints first, else the user agent
const UA = {
  androidChrome: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36',
  androidDesktopSite: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
  androidWebView: 'Mozilla/5.0 (Linux; Android 15; Pixel 9 Build/AP4A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/158.0.0.0 Mobile Safari/537.36',
  androidFirefox: 'Mozilla/5.0 (Android 15; Mobile; rv:146.0) Gecko/146.0 Firefox/146.0',
  desktopChrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
  desktopFirefox: 'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0',
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Mobile/15E148 Safari/604.1',
};
eq(androidDevice({ userAgent: UA.androidChrome, userAgentData: { platform: 'Android', mobile: true } }), true, 'Chrome on Android');
eq(androidDevice({ userAgent: UA.androidDesktopSite, userAgentData: { platform: 'Android', mobile: false } }), true, 'Chrome on Android asking for desktop sites: the hints still say Android');
eq(androidDevice({ userAgent: UA.androidWebView }), true, 'a WebView without client hints: the user agent');
eq(androidDevice({ userAgent: UA.androidFirefox }), true, 'Firefox on Android has no client hints');
eq(androidDevice({ userAgent: UA.androidChrome, userAgentData: { platform: '' } }), true, 'empty hints fall back to the user agent');
eq(androidDevice({ userAgent: UA.desktopChrome, userAgentData: { platform: 'Windows', mobile: false } }), false, 'desktop Chrome');
eq(androidDevice({ userAgent: UA.desktopFirefox }), false, 'desktop Firefox');
eq(androidDevice({ userAgent: UA.iphone }), false, 'an iPhone');
eq(androidDevice({ userAgent: UA.androidChrome, userAgentData: { platform: 'Linux' } }), false, 'the hints win over the user agent');
eq(androidDevice(null), false, 'no navigator (a worker, node)');

// ── The order of preference (strings stand in for the recognizer classes)
const order = (env) => dictationEngineOrder({ native: null, browser: null, server: null, serverDown: false, ...env });
eq(order({ android: true, browser: 'web-speech', server: 'server' }), ['server', 'web-speech'], 'Chrome on Android: tavya\'s transcription, Web Speech behind it');
eq(order({ android: false, browser: 'web-speech', server: 'server' }), ['web-speech', 'server'], 'desktop Chrome: Web Speech');
eq(order({ android: false, server: 'server' }), ['server'], 'Firefox and the desktop app: the server\'s, the only one');
eq(order({ android: true, server: 'server' }), ['server'], 'Firefox on Android: the server\'s');
eq(order({ android: true, native: 'android-plugin', server: 'server' }), ['server', 'android-plugin'], 'the Android app: tavya\'s, Android\'s recognizer behind it');
eq(order({ android: false, native: 'ios-plugin', server: 'server' }), ['ios-plugin', 'server'], 'the iPhone app: Apple\'s recognizer (no tones)');
eq(order({ android: true, browser: 'web-speech' }), ['web-speech'], 'an installation without server dictation: Web Speech, as before');
eq(order({ android: true, browser: 'web-speech', server: 'server', serverDown: true }), ['web-speech', 'server'], 'transcription was down: Web Speech first for a while');
eq(order({ android: false }), [], 'nothing to dictate with: no mic');

// ── The one notice when it hands over
eq(dictationHandoverText('credit', 0, false), 'Out of credits: using your browser’s dictation.', 'no credit, nothing lost');
eq(dictationHandoverText('down', 1, false), 'Using your browser’s dictation for now. Say your last words again.', 'down, a phrase lost: said');
eq(dictationHandoverText('setup', 0, true), 'Using your phone’s dictation for now.', 'the app hands over to the phone\'s');

// ── The server's recognizer hands over instead of failing, only where it may
const listeners = new Set();
global.window = { addEventListener: (type, fn) => listeners.add(fn), removeEventListener: (type, fn) => listeners.delete(fn), MediaRecorder: function () {} };
global.S = { organizationId: 'org_1', token: 't' };
global.navigator = { onLine: true, mediaDevices: { getUserMedia: () => new Promise(() => {}) } }; // the mic never opens: only the decisions are under test
SERVER_SPEECH.retryMs = 1; SERVER_SPEECH.maxRetryMs = 4;
let answers = [];
const requests = [];
global.fetch = async (url, init) => { requests.push({ url, method: init.method }); const status = answers.shift() ?? 200; return { ok: status < 300, status, headers: { get: () => '' }, json: async () => (status < 300 ? { text: 'Fine.' } : { error: 'no' }) }; };
const blob = () => new Blob(['x'], { type: 'audio/webm' });
function recognizer({ fallback, ready }) {
  const recognition = new ServerSpeechRecognition();
  recognition.continuous = true;
  recognition.fallback = fallback;
  recognition.ready = ready ?? null;
  const seen = { errors: [], results: [], ended: false };
  recognition.onerror = (event) => seen.errors.push(event);
  recognition.onresult = (event) => seen.results.push(event.results.at(-1)[0].transcript);
  recognition.onend = () => { seen.ended = true; };
  return { recognition, seen };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

(async () => {
  {
    // No credit, said by the readiness check as the mic starts: handed over before anything is said or sent.
    const { recognition, seen } = recognizer({ fallback: true, ready: Promise.resolve('credit') });
    recognition.start();
    await tick();
    eq(seen.errors, [{ error: 'unusable', message: '', reason: 'credit', lost: 0 }], 'no credit before a word: hand over, nothing lost');
    eq(requests.length, 0, 'nothing sent');
    eq(seen.ended, true, 'the server\'s recognizer ends');
  }
  {
    // A phrase waits for the readiness check; once it says yes, the phrase is sent.
    let say;
    const { recognition, seen } = recognizer({ fallback: true, ready: new Promise((resolve) => { say = resolve; }) });
    const sending = recognition.send(blob());
    await tick();
    eq(requests.length, 0, 'not sent before the readiness check answers');
    say(null);
    await sending;
    eq([requests.length, requests[0]?.method], [1, 'POST'], 'sent once it is ready');
    eq(seen.results, ['Fine.'], 'its words land');
    eq(seen.errors, [], 'no error');
    requests.length = 0;
  }
  {
    // Credit spent mid-dictation: the refused phrase is counted as lost, so the notice asks for it again.
    answers = [402];
    const { recognition, seen } = recognizer({ fallback: true });
    await recognition.send(blob());
    eq(seen.errors, [{ error: 'unusable', message: '', reason: 'credit', lost: 1 }], '402 with another recognizer: hand over, one phrase to say again');
    eq(seen.results, [], 'no words from a refusal');
  }
  {
    answers = [409];
    const { recognition, seen } = recognizer({ fallback: true });
    await recognition.send(blob());
    eq(seen.errors.map((event) => [event.error, event.reason]), [['unusable', 'setup']], '409 (not set up): hand over');
  }
  {
    // The provider down past the retries: hand over; a 429 is busy, not down, and waited out.
    answers = [429, 502, 503, 500, 502];
    requests.length = 0;
    const { recognition, seen } = recognizer({ fallback: true });
    await recognition.send(blob());
    eq(seen.errors.map((event) => [event.error, event.reason, event.lost]), [['unusable', 'down', 1]], 'four 5xx in a row: transcription is down');
    eq(requests.length, 5, 'after the retries (a 429 does not count)');
  }
  {
    // A 5xx or two is a blip: the words still land, nothing handed over.
    answers = [502, 503];
    const { recognition, seen } = recognizer({ fallback: true });
    await recognition.send(blob());
    eq([seen.errors, seen.results], [[], ['Fine.']], 'a blip only delays the words');
  }
  {
    // Firefox, the desktop app: nothing to hand over to, so a refusal ends dictation with its message, as before…
    answers = [402];
    const { recognition, seen } = recognizer({ fallback: false });
    await recognition.send(blob());
    eq(seen.errors, [{ error: 'service', message: 'Out of credits to dictate.' }], 'no other recognizer: the refusal\'s message');
  }
  {
    // …and a provider failing is waited out for ever: its words are never given up.
    answers = [502, 502, 502, 502, 502, 502];
    const { recognition, seen } = recognizer({ fallback: false });
    await recognition.send(blob());
    eq([seen.errors, seen.results], [[], ['Fine.']], 'no other recognizer: 5xx retried until the words come');
  }
  console.log(`dictation-engine: ${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
})().catch((error) => { console.error(error); process.exit(1); });
