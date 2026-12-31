// How long a task page takes to draw, from a cold load of its address to:
// first paint, the shell, the task's header and composer, and its conversation.
// The real console (web/, or --web <dir> for another build) is served over HTTP
// with brotli as the gateway serves it (no cache: the first visit after a deploy),
// against a fake API whose routes answer after production's measured times, with
// a task the size of pramana#335 (54 messages, ~200 KB of Markdown, a 300-step
// window of tool output, 10 Status items). Chromium's own network and CPU
// throttling make a phone.
//
// Run: node benchmarks/task-page-load.cjs [--web <dir>] [--profile laptop|phone] [--latency p50|p95|stall]
//        [--runs N] [--json out.json] [--shot out.png] [--theme light|dark]
// --latency stall: one boot read (the Status card's /api/tasks/:id/status) never answers within the run.
const fs = require('node:fs');
const http2 = require('node:http2');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const zlib = require('node:zlib');
const { chromium } = require('playwright');

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const WEB = path.resolve(arg('web', path.join(__dirname, '..', 'web')));
const PROFILE = arg('profile', 'laptop');
const LATENCY = arg('latency', 'p50');
const RUNS = Number(arg('runs', '3'));
const THEME = arg('theme', 'light');
const SHOT = arg('shot', '');
const TIMEOUT_MS = Number(arg('timeout', '60000'));

// Production's time to first byte per route, last 7 days to 2026-12-31 (route_latency):
// p50 and p95 as the histogram's bucket bounds, halved toward the bucket's middle.
const ROUTE_MS = {
  p50: { session: 10, meta: 10, launch: 25, installation: 50, organizations: 200, projects: 400, schema: 400, contributions: 400, worldProviders: 400,
    onboarding: 80, inbox: 200, collaboration: 100, avatars: 200, tasks: 50, search: 1500, task: 200, events: 200, widgets: 800, sessions: 800,
    attempts: 400, status: 400, connections: 80, explanations: 200, other: 100 },
  p95: { session: 200, meta: 80, launch: 800, installation: 4000, organizations: 800, projects: 2000, schema: 4000, contributions: 4000, worldProviders: 4000,
    onboarding: 200, inbox: 2000, collaboration: 500, avatars: 4000, tasks: 400, search: 4000, task: 800, events: 2000, widgets: 4000, sessions: 4000,
    attempts: 2000, status: 2000, connections: 400, explanations: 800, other: 400 },
};
const NETWORK = {
  laptop: null,
  // Chrome DevTools' "Slow 4G": 150 ms round trip, 1.6 Mbit/s down, 750 kbit/s up.
  phone: { offline: false, latency: 150, downloadThroughput: 1.6e6 / 8, uploadThroughput: 750e3 / 8 },
};
const CPU = { laptop: 1, phone: 4 };

// ── A task the size of pramana#335 ──
function words(n, seed) {
  const vocab = ['clock', 'term', 'corpus', 'dating', 'model', 'token', 'frequency', 'estimate', 'layer', 'Ṛgveda', 'iron', 'city', 'writing', 'god',
    'learn', 'feature', 'weight', 'prior', 'posterior', 'evidence', 'variance', 'sample', 'window', 'manuscript', 'recension', 'scribe'];
  let out = '', x = seed * 7919 + 1;
  for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; out += (i ? ' ' : '') + vocab[x % vocab.length]; }
  return out;
}
function markdownOf(size, seed) {
  const parts = [`## Result ${seed}\n\n${words(60, seed)}.\n`];
  let i = 0;
  while (parts.join('\n').length < size) {
    i++;
    const k = (seed + i) % 5;
    if (k === 0) parts.push(`- **${words(3, seed + i)}**: ${words(25, seed * 3 + i)}\n- \`${words(2, i)}\` ${words(18, i + 5)}\n- ${words(20, i + 9)} $p(t \\mid w) \\propto e^{-\\lambda t}$\n`);
    else if (k === 1) parts.push(`\`\`\`python\nfor term, count in counts.items():\n    weight[term] = math.log(count + 1) / total  # ${words(6, i)}\n    if weight[term] > threshold:\n        clocks.append(term)\n\`\`\`\n`);
    else if (k === 2) parts.push(`| Term | Count | Weight |\n| --- | ---: | ---: |\n${Array.from({ length: 6 }, (_, r) => `| ${words(1, i + r)} | ${100 + r * 37} | ${(0.1 * r).toFixed(2)} |`).join('\n')}\n`);
    else parts.push(`${words(80, seed * 5 + i)}. See [the notes](https://example.org/${seed}/${i}).\n`);
  }
  return parts.join('\n');
}
const T0 = Date.now() - 2 * 86400_000;
const MESSAGES = Array.from({ length: 54 }, (_, i) => i % 2
  ? { id: `a${i}`, role: 'agent', text: markdownOf(i === 41 ? 17_700 : 5_000, i), ts: T0 + i * 3_600_000 }
  : { id: `m${i}`, role: 'user', text: markdownOf(i === 20 ? 7_400 : 2_200, i), author: 'u', ts: T0 + i * 3_600_000 });
const KINDS = [['command', 780], ['file', 670], ['tool', 420], ['reasoning', 1120], ['search', 490]];
const EVENTS = [];
let seq = 0;
for (let turn = 0; turn < 29; turn++) {
  for (let s = 0; s < 137; s++) {
    const [kind, detail] = KINDS[(turn + s) % KINDS.length];
    EVENTS.push({ seq: ++seq, type: 'agent.activity', taskId: 't', ts: T0 + turn * 3_600_000 + s * 10_000,
      payload: { role: 'do', participant: 'do', turnId: `turn-${turn}`, attempt: 1, id: `s${s}`, kind, phase: 'completed',
        title: kind === 'command' ? `python analyse.py --term ${words(1, s)}` : `${kind} ${words(4, s)}`, detail: words(Math.round(detail / 7), turn * 1000 + s) } });
  }
}
const STEP_WINDOW = EVENTS.slice(-300);
const TODOS = Array.from({ length: 10 }, (_, i) => ({ id: `w${i}`, section: i < 6 ? 'work' : 'info', title: words(6, i), body: markdownOf(2_100, 100 + i),
  status: i < 3 ? 'done' : 'working', createdAt: T0, changedAt: T0 + i }));

const project = { id: 'p', organizationId: 'o', name: 'pramana', config: {} };
const organization = { id: 'o', name: 'Family', slug: 'family' };
const task = { id: 't', projectId: 'p', num: 335, title: 'The clock we introduced for some specific terms', workflow: 'software-dev', params: { prompt: MESSAGES[0].text },
  tags: [], lastView: { stage: 'do', status: 'waiting' } };
const tasks = [task, ...Array.from({ length: 8 }, (_, i) => ({ ...task, id: `o${i}`, num: 300 + i, title: words(8, i), params: { prompt: words(300, i) } }))];
const schema = [{ name: 'software-dev', params: [{ name: 'prompt', type: 'text', label: 'Prompt', scopes: ['task'], bind: 'prompt' }],
  stages: [{ key: 'do', label: 'Working' }, { key: 'review', label: 'Review' }] }];
// As the gateway windows it (src/platform/conversation-window.ts): the newest `messages`, and of
// those as many as fit in `chars` characters, at least one.
function windowFrom(end, limit, chars) {
  let from = Math.max(0, end - limit);
  if (chars) {
    let used = 0, start = end;
    while (start > from && (start === end || used + MESSAGES[start - 1].text.length <= chars)) used += MESSAGES[--start].text.length;
    from = start;
  }
  return from;
}
function view(url) {
  const size = Number(url.searchParams.get('messages')) || MESSAGES.length;
  const from = windowFrom(MESSAGES.length, size, Number(url.searchParams.get('chars')) || 0);
  return { taskId: 't', projectId: 'p', title: task.title, workflow: 'software-dev', stage: 'do', status: 'waiting', num: 335,
    messages: MESSAGES.slice(from), transcripts: [{ role: 'do', label: 'Do agent', sameAsMessages: true }],
    conversationWindow: { revision: `${size}:${MESSAGES.length}`, roles: { do: { from, total: MESSAGES.length } } },
    waitingFor: { kind: 'human' }, actions: [{ name: 'followUp', enabled: true }], state: {}, todos: TODOS, updatedAt: 1 };
}

function answer(p, url) {
  const L = (key) => [ROUTE_MS[LATENCY === 'stall' ? 'p50' : LATENCY][key] ?? 100, key];
  if (p === '/api/meta') return [{ siteName: 'tavya', consoleRevision: 'one', agent: { provider: 'mock' }, worldProviders: [], hosted: true, hostLocal: false }, L('meta')];
  if (p === '/api/launch') return [{}, L('launch')];
  if (p === '/api/session') return [{ authenticated: true, user: { id: 'u', name: 'Owner' }, preferences: { dismissed: [] } }, L('session')];
  if (p === '/api/settings/installation') return [{ canManage: false }, L('installation')];
  if (p === '/api/organizations') return [[organization], L('organizations')];
  if (p === '/api/user/default-organization') return [{ organizationId: 'o' }, L('other')];
  if (p === '/api/projects') return [[project], L('projects')];
  if (p === '/api/projects/p') return [project, L('other')];
  if (p === '/api/schema') return [schema, L('schema')];
  if (p === '/api/contributions') return [{ slots: [], commands: [], events: [] }, L('contributions')];
  if (p === '/api/organizations/o/world-providers') return [[], L('worldProviders')];
  if (p === '/api/user/onboarding') return [{ display: 'hidden', steps: [] }, L('onboarding')];
  if (p === '/api/inbox') return [[], L('inbox')];
  if (p === '/api/collaboration' || p.startsWith('/api/collaboration')) return [{}, L('collaboration')];
  if (p === '/api/projects/p/avatars') return [{ avatars: [], availability: { enabled: false } }, L('avatars')];
  if (p === '/api/projects/p/tasks') return [{ tasks, total: tasks.length, offset: 0 }, L('tasks')];
  if (p === '/api/search' && url.searchParams.get('countBy')) return [{ total: 0, counts: {}, organizations: {} }, L('search')];
  if (p === '/api/search' || p.endsWith('/search')) return [{ tasks, total: tasks.length, offset: 0, limit: 200, tags: [], projects: [project] }, L('search')];
  if (p === '/api/projects/p/tasks/by-num/335') return [{ id: 't', num: 335, projectId: 'p' }, L('tasks')];
  if (p === '/api/tasks/t') return [view(url), L('task')];
  if (p === '/api/tasks/t/transcript') {
    const before = Number(url.searchParams.get('before')), from = windowFrom(before, Number(url.searchParams.get('limit')), Number(url.searchParams.get('chars')) || 0);
    return [{ role: 'do', from, total: MESSAGES.length, messages: MESSAGES.slice(from, before) }, L('task')];
  }
  if (p === '/api/tasks/t/events') return [{ events: STEP_WINDOW, from: STEP_WINDOW[0].seq, seq, turns: [], turnsFrom: STEP_WINDOW[0].ts }, L('events')];
  if (p === '/api/tasks/t/widgets') return [[], L('widgets')];
  if (p === '/api/tasks/t/sessions') return [{}, L('sessions')];
  if (p === '/api/tasks/t/attempts') return [{ principalAttemptId: 't', attempts: [task] }, L('attempts')];
  if (p === '/api/tasks/t/status' || p === '/api/tasks/t/todos') return [{ items: TODOS, todos: TODOS }, LATENCY === 'stall' ? [10 * 60_000, 'status'] : L('status')];
  if (p.startsWith('/api/connections')) return [[], L('connections')];
  if (p.endsWith('/explanations')) return [[], L('explanations')];
  if (p.endsWith('/explanation-settings')) return [{ effective: {} }, L('other')];
  if (p === '/api/models') return [{ providers: [] }, L('other')];
  if (p.endsWith('/defaults') || p.startsWith('/api/defaults/')) return [{ effective: {}, inherited: {} }, L('other')];
  return [[], L('other')];
}

const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
const compressed = new Map();
function staticFile(p) {
  let file = path.join(WEB, p);
  if (p.startsWith('/brand/')) file = path.join(WEB, 'brand', 'diamond', path.basename(p));
  if (!file.startsWith(WEB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(WEB, 'index.html');
  return file;
}
function serve() {
  const log = [];
  // HTTP/2 over TLS, as production serves it (Caddy): every read of the page in
  // flight at once, not six at a time as HTTP/1.1 would queue them.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-page-load-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')], { stdio: 'ignore' });
  const server = http2.createSecureServer({ key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem')), allowHTTP1: true },
    async (req, res) => {
    const url = new URL(req.url, 'http://x'), p = url.pathname;
    if (p === '/ws') { res.writeHead(404); return res.end(); }
    if (!p.startsWith('/api/')) {
      const file = staticFile(p), ext = path.extname(file);
      let body = fs.readFileSync(file);
      const br = /\.(js|css|html|svg|json|webmanifest)$/.test(file) && /\bbr\b/.test(req.headers['accept-encoding'] || '');
      if (br) {
        if (!compressed.has(file)) compressed.set(file, zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } }));
        body = compressed.get(file);
      }
      res.writeHead(200, { 'content-type': TYPES[ext] || 'application/octet-stream', 'cache-control': 'no-store', ...(br ? { 'content-encoding': 'br' } : {}) });
      return res.end(body);
    }
    const [data, [ms, key]] = answer(p, url);
    const entry = { key, path: p, at: Date.now() };
    log.push(entry);
    await new Promise((resolve) => setTimeout(resolve, ms));
    const body = Buffer.from(JSON.stringify(data));
    entry.bytes = body.length;
    if (!res.destroyed) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(body); }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, log, origin: `https://127.0.0.1:${server.address().port}` })));
}

// Marks the page records itself, in ms since navigation started.
const MARKS = () => {
  const marks = window.__marks = {};
  const mark = (name) => { if (marks[name] == null) marks[name] = Math.round(performance.now()); };
  window.__longTasks = [];
  new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (e.name === 'first-contentful-paint') marks.fcp = Math.round(e.startTime); } }).observe({ type: 'paint', buffered: true });
  new PerformanceObserver((list) => { for (const e of list.getEntries()) window.__longTasks.push([Math.round(e.startTime), Math.round(e.duration)]); }).observe({ type: 'longtask', buffered: true });
  const visible = (sel) => { const el = document.querySelector(sel); return !!el && el.getClientRects().length > 0; };
  const check = () => {
    const app = document.getElementById('app');
    if (app && app.innerText.trim()) mark('appText');
    if (visible('#boot-shell')) mark('bootShell');
    if (visible('.rail, .sidebar, #main')) mark('shell');
    if (visible('.task-page .tp-head')) mark('taskHead');
    if (visible('.task-page .followup-box')) mark('composer');
    if (visible('#ck-thread [data-conversation-key^="message:"]')) mark('conversation');
    if (document.querySelectorAll('#ck-thread [data-conversation-key^="message:"]').length >= 54) mark('conversationAll');
    if (visible('.boot-failed, .boot-slow, .task-load-error')) mark('errorShown');
  };
  // After each frame paints: what the person could see then.
  const frame = () => { check(); requestAnimationFrame(() => setTimeout(frame, 0)); };
  document.addEventListener('DOMContentLoaded', frame);
  new MutationObserver(check).observe(document, { childList: true, subtree: true });
};

async function once(browser, origin, run) {
  const phone = PROFILE === 'phone';
  const context = await browser.newContext({ serviceWorkers: 'block', colorScheme: THEME, ignoreHTTPSErrors: true,
    viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 }, ...(phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 3 } : {}) });
  await context.addInitScript(MARKS);
  await context.addInitScript((theme) => { try { localStorage.setItem('karmax-theme', theme); } catch {} }, THEME);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  if (NETWORK[PROFILE]) { await cdp.send('Network.enable'); await cdp.send('Network.emulateNetworkConditions', NETWORK[PROFILE]); }
  if (CPU[PROFILE] > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU[PROFILE] });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const started = Date.now();
  await page.goto(`${origin}/family/pramana/tasks/335`, { waitUntil: 'commit' });
  const until = Date.now() + TIMEOUT_MS;
  let marks = {};
  while (Date.now() < until) {
    marks = await page.evaluate(() => window.__marks || {}).catch(() => marks);
    if (marks.conversation != null && marks.composer != null) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  marks = await page.evaluate(() => window.__marks || {}).catch(() => marks);
  const longTasks = await page.evaluate(() => window.__longTasks).catch(() => []);
  if (SHOT && run === 0) await page.screenshot({ path: SHOT });
  await context.close();
  return { ...marks, longestTaskMs: Math.max(0, ...longTasks.map(([, d]) => d)), blockingMs: longTasks.reduce((sum, [, d]) => sum + Math.max(0, d - 50), 0),
    wallMs: Date.now() - started, errors };
}

(async () => {
  // Compressed before the clock starts, as the gateway keeps each release's files compressed.
  for (const f of fs.readdirSync(WEB)) if (/\.(js|css|html)$/.test(f) && !f.includes('.test.')) {
    const file = path.join(WEB, f);
    compressed.set(file, zlib.brotliCompressSync(fs.readFileSync(file), { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } }));
  }
  const { server, log, origin } = await serve();
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox', '--ignore-certificate-errors'] });
  const results = [];
  try {
    for (let run = 0; run < RUNS; run++) results.push(await once(browser, origin, run));
  } finally { await browser.close(); server.close(); }
  if (process.env.TRACE) { const t0 = log[0]?.at; for (const e of log) console.error(String(e.at - t0).padStart(6), e.key.padEnd(14), e.path); }
  const keys = ['fcp', 'appText', 'bootShell', 'shell', 'taskHead', 'composer', 'conversation', 'conversationAll', 'errorShown', 'longestTaskMs', 'blockingMs'];
  const median = (k) => { const v = results.map((r) => r[k]).filter((x) => x != null).sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : null; };
  const summary = { web: WEB, profile: PROFILE, latency: LATENCY, theme: THEME, runs: RUNS, median: Object.fromEntries(keys.map((k) => [k, median(k)])), results,
    bytes: { taskView: log.find((e) => e.path === '/api/tasks/t')?.bytes, events: log.find((e) => e.path === '/api/tasks/t/events')?.bytes } };
  const out = arg('json', '');
  if (out) fs.writeFileSync(out, JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({ profile: PROFILE, latency: LATENCY, web: path.basename(path.dirname(WEB)) + '/' + path.basename(WEB), median: summary.median, bytes: summary.bytes, errors: [...new Set(results.flatMap((r) => r.errors))].slice(0, 3) }));
})().catch((e) => { console.error(e); process.exit(1); });
