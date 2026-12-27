// The shipped console shell (web/) in Chromium against deterministic /api and
// WebSocket fakes, for browser tests that need the whole shell but not a
// gateway (tests/helpers/browser.ts drives a real one). A test supplies its
// fixtures and answers the requests it is about; everything else gets what a
// signed-in console with one project needs to boot. It lives outside web/ so
// the gateway never serves it.
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const WEB = path.join(__dirname, '..', '..', 'web');
const ASSETS = new Set(['/app.js', '/release-check.js', '/styles.css', '/markdown.js', '/file-view.js', '/offline-files.js', '/resumable-upload.js', '/site.js', '/task-title.js', '/recipients.js', '/totp-qr.js', '/register-service-worker.js', '/vendor/highlight.min.js', '/selection-share.js', '/vendor/modern-screenshot.min.js']);
// Binary files the gateway serves beside the console (the brand mark is the default look's).
const BINARY = { '/brand/icon-192.png': ['brand/diamond/icon-192.png', 'image/png'], '/fonts/inter/InterVariable.woff2': ['fonts/inter/InterVariable.woff2', 'font/woff2'],
  '/fonts/inter/InterVariable-Italic.woff2': ['fonts/inter/InterVariable-Italic.woff2', 'font/woff2'] };
const REPLY = Symbol('reply');

// `{ newTabs: true }` runs Chromium's new headless mode instead of the headless shell, for a test whose
// Ctrl/middle-click or Shift+Enter opens a tab: under load the shell creates such a tab and attaches it,
// yet Playwright never reports it (no context 'page' event; 9 of 75 under load on 1.63, 0 of 75 in new headless).
// `args`: more Chromium switches (a fake microphone: --use-fake-device-for-media-stream). They
// need the full Chromium too: the headless shell ignores --unsafely-treat-insecure-origin-as-secure.
const launch = ({ newTabs = false, args = [] } = {}) => chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined,
  ...((newTabs || args.length) && !process.env.CHROMIUM_PATH ? { channel: 'chromium' } : {}), args: ['--no-sandbox', ...args] });

/** Where a message form may save: the server's own list (src/domain/message-forms.ts), as /api/meta serves it. */
let formPolicy;
const messageFormPolicy = () => formPolicy ??= JSON.parse(require('node:child_process').execFileSync(process.execPath,
  ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e',
    `const m = await import(${JSON.stringify(path.join(__dirname, '..', '..', 'src', 'domain', 'message-forms.ts'))}); process.stdout.write(JSON.stringify(m.messageFormPolicy()))`],
  { encoding: 'utf8' }));

/** An answer other than 200 JSON, e.g. `reply(503, { error: 'Search temporarily unavailable' })`. */
const reply = (status, json, headers) => ({ [REPLY]: true, status, json, headers });

/** `events` as `GET /api/tasks/:id/events?steps=N` answers them when they all fit. */
const wholeStepWindow = (events) => ({ events, turns: [], from: 0, seq: Math.max(0, ...events.map((event) => event.seq || 0)) });

/** A task's detail view as the gateway returns it. */
const taskView = (task, fields = {}) => ({ taskId: task.id, projectId: task.projectId, title: task.title, workflow: task.workflow,
  stage: task.lastView?.stage, status: task.lastView?.status, messages: [], actions: [], state: {}, ...fields });

/**
 * Serves the console at `origin` in `context`. `api(pathname, request, url)`
 * answers first; returning undefined falls through to the defaults. Returns
 * the requests seen ("GET /api/…") and the console's sockets, newest last.
 * `replay(after)`: the events a socket resuming after that seq missed (else it
 * is told to read its page again). `hello()`: more of what each `hello` says
 * (e.g. the server's `consoleRevision`).
 */
async function fakeConsole(context, { origin = 'http://console.test', project, tasks = [], schema = [], api = () => undefined, replay, hello }) {
  const requests = [], sockets = [];
  const organization = { id: project.organizationId, name: 'Organization', slug: 'org' };
  const byId = (p, suffix = '') => tasks.find((task) => p === `/api/tasks/${task.id}${suffix}`);
  const defaults = (p, url) => {
    if (p === '/api/meta') return { siteName: 'Fixture', hostLocal: true, consoleRevision: 'one', agent: { provider: 'mock' }, worldProviders: [], messageForms: messageFormPolicy() };
    if (p === '/api/launch') return {};
    if (p === '/api/session') return { authenticated: true, user: { id: 'u', name: 'Tester' } };
    if (p === '/api/settings/installation') return { canManage: false };
    if (p === '/api/organizations') return [organization];
    if (p === '/api/user/default-organization') return { organizationId: organization.id };
    if (p === '/api/projects') return [project];
    if (p === `/api/projects/${project.id}`) return project;
    if (p === '/api/schema') return schema;
    if (p === '/api/contributions') return { slots: [], commands: [], events: [] };
    if (p === '/api/models') return { providers: [] };
    // Organization settings panes read objects, not lists.
    if (p === `/api/organizations/${organization.id}/roles`) return { profiles: [], canCreate: false };
    if (p === `/api/organizations/${organization.id}/payments/providers`) return { providers: [] };
    if (p.endsWith('/defaults')) return { effective: {}, inherited: {} };
    if (p === `/api/projects/${project.id}/tasks`) return tasks;
    if (p === `/api/projects/${project.id}/search`) return { tasks, total: tasks.length };
    // For me's count-only search over every organization (refreshForMeCounts): nothing waits unless a test says so.
    if (p === '/api/search' && url?.searchParams.get('countBy') === 'project') return { total: 0, counts: {}, organizations: {} };
    if (p === '/api/search') return { tasks, total: tasks.length, offset: 0, limit: 200, tags: [], projects: [{ id: project.id, name: project.name, organizationId: project.organizationId }] };
    if (byId(p)) return taskView(byId(p));
    if (p.endsWith('/sessions')) return {};
    const attempts = tasks.find((task) => p === `/api/tasks/${task.id}/attempts`);
    if (attempts) return { principalAttemptId: attempts.id, attempts: [attempts] };
    return [];
  };
  // Like the gateway's /ws, it greets each connection with where its stream
  // starts. It keeps no log: a page resuming from a cursor is told to read
  // again (wiki features/live-updates § Catching up), unless the test replays.
  await context.routeWebSocket('**/ws*', (ws) => {
    sockets.push(ws);
    const after = new URL(ws.url()).searchParams.get('after');
    const missed = after === null ? [] : replay?.(Number(after));
    for (const event of missed || []) ws.send(JSON.stringify(event));
    ws.send(JSON.stringify({ type: 'hello', seq: 0, cursor: 'fake:0', ...(missed ? {} : { resync: true }), ...hello?.() }));
  });
  await context.route(`${origin}/**`, async (route) => {
    const request = route.request(), url = new URL(request.url()), p = url.pathname;
    if (BINARY[p]) return route.fulfill({ contentType: BINARY[p][1], body: fs.readFileSync(path.join(WEB, BINARY[p][0])) });
    if (!p.startsWith('/api/')) {
      // The shipped font and the default mark (the gateway serves /brand/ from the chosen icon's directory),
      // so a screenshot or a measured width is the real one.
      const binary = p.startsWith('/fonts/') ? path.join(WEB, p) : p.startsWith('/brand/') ? path.join(WEB, 'brand', 'diamond', path.basename(p)) : null;
      if (binary) return fs.existsSync(binary) ? route.fulfill({ path: binary }) : route.fulfill({ status: 404, body: 'not found' });
      // The public pages fetch their Markdown from files beside the console (docs, comparisons, About, the changelog).
      const doc = /^\/(?:(?:docs|compare)\/)?[a-z-]+\.md$/.test(p) && fs.existsSync(path.join(WEB, p)) ? p.slice(1) : null;
      const file = doc || (ASSETS.has(p) ? p.slice(1) : 'index.html');
      if (p.endsWith('.md') && !doc) return route.fulfill({ status: 404, body: 'not found' });
      return route.fulfill({ contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.md') ? 'text/markdown' : 'text/html',
        // CONSOLE_APP_JS measures another console build (e.g. the base revision) on the same fixture.
        body: fs.readFileSync(file === 'app.js' && process.env.CONSOLE_APP_JS || path.join(WEB, file), 'utf8') });
    }
    requests.push(`${request.method()} ${p}`);
    let data = await api(p, request, url);
    if (data === undefined) data = defaults(p, url);
    // A fixture's events are few: the page reads them as a window with none left out.
    if (url.searchParams.has('steps') && Array.isArray(data)) data = wholeStepWindow(data);
    return data?.[REPLY] ? route.fulfill({ status: data.status, json: data.json, ...(data.headers ? { headers: { 'content-type': 'application/json', ...data.headers } } : {}) }) : route.fulfill({ json: data });
  });
  return { requests, sockets };
}

/**
 * Answers `GET /api/tasks/<taskId>` and `/transcript` as the gateway does for
 * a page that reads a window of a conversation (src/platform/conversation-window.ts):
 * the newest ?messages=N, nothing of them while &known names the current
 * revision, earlier ones by index (?before=, ?after=). `current()` returns the task's full view.
 * Undefined for any other request.
 */
function conversationWindowApi(taskId, current) {
  return (p, url) => {
    const view = current();
    const messages = view.messages || [];
    if (p === `/api/tasks/${taskId}`) {
      const size = Number(url.searchParams.get('messages'));
      if (!size) return view;
      const from = Math.max(0, messages.length - size);
      const window = messages.slice(from);
      const revision = `${size}:${messages.length}:${JSON.stringify(window).length}`;
      const { messages: _messages, transcripts, ...status } = view;
      const conversationWindow = { revision, roles: { do: { from, total: messages.length } } };
      if (url.searchParams.get('known') === revision) return { ...status, conversationWindow: { ...conversationWindow, unchanged: true } };
      return { ...status, messages: window, ...(transcripts ? { transcripts: transcripts.map(({ role, label }) => ({ role, label, sameAsMessages: true })) } : {}), conversationWindow };
    }
    if (p === `/api/tasks/${taskId}/transcript`) {
      const limit = Number(url.searchParams.get('limit'));
      // ?after=N reads on from message N, ?before=N back from it.
      if (url.searchParams.has('after')) {
        const from = Math.min(Number(url.searchParams.get('after')), messages.length);
        return { role: 'do', from, total: messages.length, messages: messages.slice(from, from + limit) };
      }
      const before = Math.min(Number(url.searchParams.get('before')), messages.length);
      const from = Math.max(0, before - limit);
      return { role: 'do', from, total: messages.length, messages: messages.slice(from, before) };
    }
    return undefined;
  };
}

module.exports = { messageFormPolicy, wholeStepWindow, conversationWindowApi, fakeConsole, launch, reply, taskView };
