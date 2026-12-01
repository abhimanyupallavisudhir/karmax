// A refusal with Retry-After is obeyed: nothing more is sent until then, and
// people read what is limited and for how long, never "HTTP 429".
// Run: node web/rate-limit-backoff.test.cjs
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
function extract(name) {
  const start = src.search(new RegExp(`(?:async )?function ${name}\\(`));
  if (start < 0) throw new Error(`${name} not found`);
  let depth = 0;
  for (let i = src.indexOf(') {', start) + 2; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}

(async () => {
  let now = 1_000_000;
  const timers = [];
  let sent = 0, answer, resumed = 0;
  const context = {
    S: {}, Date: { now: () => now, parse: Date.parse }, Math: Object.assign(Object.create(Math), { random: () => 0 }),
    setTimeout: (fn, ms) => { timers.push({ fn, at: now + ms }); return timers.length; }, clearTimeout: () => {},
    feedbackFetch: async () => { sent++; return answer(); },
    renderLogin: () => {}, refreshOnboarding: () => {}, queueMicrotask: () => {}, AbortSignal,
    resumeAfterLimit: () => { resumed++; }, document: { hidden: false },
  };
  const names = ['retryAfterMs', 'waitText', 'rateLimitError', 'holdRequests', 'automatic', 'failedResponse', 'fetchApi'];
  const { fetchApi, rateLimitError, automatic } = new Function(...Object.keys(context),
    `let requestsHeldUntil = 0; const heldReads = new Map(); const READS_WHILE_HIDDEN = new Set(['inbox']); let wsReplaying = false;\n${names.map(extract).join('\n')}\nreturn { fetchApi, rateLimitError, automatic };`)(...Object.values(context));
  const reply = (status, body, headers = {}) => new Response(body, { status, headers });
  const refused = async (p, opts) => { try { await fetchApi(p, opts); } catch (e) { return e; } assert.fail(`${p} was not refused`); };

  // The edge's answer before this fix: no body, only Retry-After.
  answer = () => reply(429, '', { 'retry-after': '56' });
  let error = await refused('/api/inbox');
  assert.equal(error.status, 429);
  assert.equal(error.message, 'Too many requests from this network. Try again in 56 seconds.');

  // Until then the page refreshes nothing by itself, however many updates come…
  let refreshes = 0;
  for (let i = 0; i < 20; i++) automatic('inbox', () => { refreshes++; });
  automatic('task', () => { refreshes++; });
  assert.equal(refreshes, 0, 'automatic reads wait');
  // …but what the person does is always sent, and a refusal says when to try again.
  assert.match((await refused('/api/tasks', { method: 'POST' })).message, /Try again in 56 seconds/);
  assert.equal(sent, 2, 'a save is sent during the pause');
  answer = () => reply(200, '{"saved":true}', { 'content-type': 'application/json' });
  assert.deepEqual(await fetchApi('/api/tasks', { method: 'POST' }), { saved: true });

  // Then the page catches up once and requests flow again.
  assert.equal(timers.length, 1, 'one catch-up, however many were refused');
  now = timers[0].at; timers.shift().fn();
  assert.equal(resumed, 1);
  assert.equal(refreshes, 2, 'each automatic read runs once when the limit lifts');
  automatic('inbox', () => { refreshes++; });
  assert.equal(refreshes, 3, 'and at once again afterwards');
  answer = () => reply(200, '{"ok":true}', { 'content-type': 'application/json' });
  assert.deepEqual(await fetchApi('/api/inbox'), { ok: true });

  // The edge's answer now; a limit of one feature never holds the others back.
  answer = () => reply(429, '{"error":"Too many requests from this network","code":"network_limit"}', { 'content-type': 'application/json', 'retry-after': '1' });
  assert.equal((await refused('/api/inbox')).message, 'Too many requests from this network. Try again in 1 second.');
  now += 5_000;
  answer = () => reply(429, '{"error":"Too much dictation at once"}', { 'content-type': 'application/json', 'retry-after': '90' });
  assert.equal((await refused('/api/speech/transcriptions', { method: 'POST' })).message, 'Too much dictation at once. Try again in 2 minutes.');
  answer = () => reply(200, '{}', { 'content-type': 'application/json' });
  await fetchApi('/api/inbox');

  // A limit that gives its own advice, and no time, keeps it: no made-up wait.
  const own = rateLimitError(reply(429, ''), { error: 'too many failed sign-in attempts; try again in a few minutes' });
  assert.equal(own.message, 'Too many failed sign-in attempts; try again in a few minutes');
  assert.equal(own.retryAfterMs, undefined);
  assert.equal(rateLimitError(reply(429, ''), { error: 'Too many uploads waiting: send the changes that use them first.' }).message,
    'Too many uploads waiting: send the changes that use them first.');

  // Without a usable Retry-After, still words and still a pause.
  assert.equal(rateLimitError(reply(429, ''), '').message, 'Too many requests from this network. Try again in 5 seconds.');
  console.log('Rate-limit backoff: ok');
})().catch((error) => { console.error(error); process.exit(1); });
