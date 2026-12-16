// Verifies that a search is a durable URL: the whole working query — free text,
// filters, grouping and sorting — round-trips through `?q=` on the tasks-list
// route, and the selected view chip is *derived* from that query rather than
// held as separate state (so a pasted/reloaded link lights the right chip).
// Run: node web/search-url.test.cjs
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

function extractFn(name) {
  let start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  if (src.slice(start - 6, start) === 'async ') start -= 6; // keep `async` so `await` inside parses
  let depth = 0;
  const body = src.indexOf('{', start);
  for (let i = body; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}
function extractConst(name) {
  const start = src.indexOf(`const ${name} =`);
  if (start < 0) throw new Error(`${name} not found`);
  const end = src.indexOf(';', start);
  return src.slice(start, end + 1).replace(/^const /, '');
}

// ── State the helpers close over ─────────────────────────────────────────────
const S = {
  organizations: [{ id: 'org_acme', name: 'Acme Inc', slug: 'acme' }, { id: 'org_globex', name: 'Globex', slug: 'globex' }],
  projects: [
    { id: 'P1', name: 'Website Redesign', organizationId: 'org_acme' },
    { id: 'P2', name: 'Mobile App', organizationId: 'org_globex' },
  ],
  organizationId: 'org_acme',
  projectId: 'P1',
  search: '',
  searchScope: 'P1',
  tasks: [{ id: 'T9', projectId: 'P1', num: 42 }],
  // The field registry the query parser consults (a trimmed copy of the server's).
  fields: [
    { key: 'is', type: 'facet' },
    { key: 'status', type: 'enum' },
    { key: 'tag', type: 'enum' },
    { key: 'priority', type: 'number' },
  ],
  views: [{ id: 'V1', name: 'Bugs', query: { filters: [{ field: 'tag', op: 'is', values: ['bug'] }] } }],
};
global.S = S;
Object.assign(global, require('../tests/helpers/console-glossary.cjs')());

eval(extractConst('TASK_TABS'));
eval(extractConst('TASK_TAB_ALIASES'));
eval(extractFn('taskTabOf'));
eval(extractConst('DEFAULT_LIST_QUERY'));
eval(extractConst('ORG_VIEWS'));
eval(extractConst('PROJECT_SCOPED_TABS'));
eval(extractConst('MEMORY_SEGMENT'));
eval(extractConst('FORMER_MEMORY_SEGMENT'));
eval(extractConst('projectTabOf'));
eval(extractConst('projectTabSegment'));
eval(extractConst('BUILTIN_VIEWS'));
eval(extractFn('slugify'));
eval(extractFn('projectSlug'));
eval(extractFn('projectById'));
eval(extractFn('orgSlug'));
eval(extractFn('organizationById'));
eval(extractFn('currentOrg'));
eval(extractFn('orgBase'));
eval(extractFn('attemptFromQuery'));
eval(extractFn('orgMemorySegment'));
eval(extractFn('orgView'));
eval(extractFn('parseRoute'));
// What parseRoute reads for Memory and Files pages, and what an origin's organization is checked by.
for (const fn of ['organizationBySlug', 'wikiViewFromQuery', 'filesViewFromQuery', 'decodeRoutePart', 'fileRouteTarget']) eval(extractFn(fn));
eval(extractFn('projectBase'));
eval(extractFn('projectRoute'));
eval(extractFn('listRoute'));
eval(extractFn('homeRoute'));
eval(extractFn('isTaskListTab'));
eval(extractFn('isCrossProjectList'));
eval(extractFn('savedViews'));
eval(extractFn('inboxRoute'));
eval(extractFn('globalRoute'));
eval(extractFn('encodeQuery'));
eval(extractFn('taskRecord'));
eval(extractFn('taskAddress'));
eval(extractFn('taskUrlAttempt'));
eval(extractFn('taskUrl'));
eval(extractFn('stringifyQuery'));
eval(extractFn('parseQueryClient'));
eval(extractFn('normalizeQuery'));
eval(extractConst('ACTIVE_VIEW_QUERY'));
eval(extractConst('ACTIVE_VIEW'));
eval(extractConst('FOR_ME_VIEW'));
eval(extractConst('DRAFTS_VIEW'));
global.listScope = () => 'tasks';
eval(extractConst('STORE_VIEW'));
eval(extractConst('STORE_VIEW_QUERY'));
eval(extractFn('isStoreQuery'));
eval(extractFn('viewIdForQuery'));
global.location = { pathname: '/', search: '' };

let pass = 0, fail = 0;
const eq = (actual, expected, msg) => {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) pass++;
  else { fail++; console.error(`FAIL: ${msg}\n  expected ${e}\n  got      ${a}`); }
};

// ── the query is in the URL ──────────────────────────────────────────────────
eq(parseRoute('/acme/website-redesign').q, 'for:me -is:archived', 'a bare list URL is the default view: what waits on you');
eq(parseRoute('/acme/website-redesign?q=').q, '', 'an empty ?q= is every task, archived included');
eq(parseRoute('/acme/website-redesign?q=status:active+tag:bug').q, 'status:active tag:bug',
  'the ?q= param is the working query ("+" decodes back to a space)');
eq(parseRoute('/acme/website-redesign?q=group%3Atag-type').q, 'group:tag-type', 'percent-encoded queries decode too');
eq(parseRoute('/acme/website-redesign?q=x').tab, 'tasks', 'a query does not disturb tab parsing');
eq(parseRoute('/acme/website-redesign/queue?q=x').tab, 'queue', 'nor a non-default tab');
eq(parseRoute('/acme/website-redesign/tasks/42?q=x').taskKey, '42', 'nor a task permalink');

// ── URL builders carry it ────────────────────────────────────────────────────
eq(projectRoute('P1', 'tasks', 'status:active tag:bug'), '/acme/website-redesign?q=status:active+tag:bug',
  'an explicit query is appended, readably');
eq(projectRoute('P1', 'tasks', 'for:me -is:archived'), '/acme/website-redesign', 'the default query adds no param');
eq(projectRoute('P1', 'tasks', '-is:archived'), '/acme/website-redesign?q=-is:archived', '"Active" is spelled out in the URL');
eq(projectRoute('P1', 'tasks', ''), '/acme/website-redesign?q=', 'every task is a bookmarkable, empty ?q=');
eq(projectRoute('P1', 'queue', 'status:active'), '/acme/website-redesign/queue',
  'only the tasks list is query-driven; other tabs stay clean');
S.search = 'group:tag-type';
eq(projectRoute('P1'), '/acme/website-redesign?q=group:tag-type',
  'links to the current project keep the working query, so navigating around never loses it');
eq(projectRoute('P2'), '/globex/mobile-app', 'another project does not inherit this one’s query');
eq(taskUrl('T9'), '/acme/website-redesign/tasks/42', 'a task permalink stays clean and shareable');
S.search = '';

// ── round trip, including characters that need escaping ──────────────────────
for (const q of [
  'status:active tag:bug',
  'group:tag-type sort:priority-desc',
  'is:scheduled sort:nextRun-asc "merge conflict" priority:>=2',
  'tag:a,b #42 100% & done?',
]) {
  eq(parseRoute(projectRoute('P1', 'tasks', q)).q, q, `round-trips through the URL: ${q}`);
}

// ── the selected view chip is derived from the query ─────────────────────────
eq(viewIdForQuery('-is:archived'), '__active__', '-is:archived is the “Active” view');
eq(viewIdForQuery(' -is:archived  '), '__active__', 'whitespace does not matter');
eq(viewIdForQuery(''), null, 'the empty query (archived included) is not a view');
eq(viewIdForQuery('for:me -is:archived'), '__for_me__', 'for:me -is:archived is the “For me” view');
eq(viewIdForQuery('is:store'), '__store__', 'is:store is the Task store view');
eq(viewIdForQuery('is:store wiki'), '__store__', 'words filter the Task store view');
eq(viewIdForQuery('for:me'), null, 'for:me alone includes archived tasks, so it is not “For me”');
eq(viewIdForQuery('is:archived'), 'builtin:archived', 'a built-in view is recognised from its query');
eq(viewIdForQuery('-is:archived group:tag-type'), null, 'grouping is the Group menu’s job, not a view');
eq(viewIdForQuery('is:archived'), 'builtin:archived', 'and so is Archived');
eq(viewIdForQuery('sort:nextRun-asc is:scheduled -is:archived'), 'builtin:scheduled', 'token order does not matter');
eq(viewIdForQuery('tag:bug'), 'V1', 'a saved view is recognised from its stringified query');
eq(viewIdForQuery('tag:bug priority:>=2'), null, 'an edited query no longer matches the view it came from');
eq(viewIdForQuery('status:active'), null, 'an ad-hoc query matches no view');

function ok(condition, message) {
  if (condition) pass++;
  else { fail++; console.error('FAIL:', message); }
}

// ── the chips read the query, so a pasted URL paints the right one ───────────
// viewIdForQuery is exercised above; this pins that viewsBar() actually consumes
// it, which is what makes deleting the separate S.activeView state safe.
global.esc = (s) => String(s ?? ''); // escaping is not what this test is about
eval(extractFn('listViewChips'));
eval(extractFn('queryView'));
eval(extractFn('canSaveViews'));
eval(extractFn('viewsBar'));
eval(extractFn('viewQuery'));
eval(extractFn('listQueryRoute'));
S.tab = 'tasks';
const activeChips = (q) => {
  S.search = q;
  return (viewsBar().match(/<a class="view-chip[^"]*active[^"]*"[^>]*>/g) || [])
    .map((c) => (c.match(/data-view="([^"]+)"/) || [])[1]);
};
eq(activeChips('tag:bug'), ['V1'], 'a URL naming a saved view’s query lights that chip');
eq(activeChips('sort:nextRun-asc is:scheduled -is:archived'), ['builtin:scheduled'], 'and a built-in view’s, whatever the token order');
eq(activeChips('-is:archived'), ['__active__'], '-is:archived lights “Active”');
eq(activeChips(''), [], 'an empty query (archived included) lights nothing');
eq(activeChips('for:me -is:archived'), ['__for_me__'], 'the default query lights “For me”');
ok(viewsBar().indexOf('__for_me__') < viewsBar().indexOf('__active__'), '“For me” comes first, then “Active”');
// Drafts ask nothing, so they are not For me (#1495): their own chip sits beside it, with how many you have.
ok(viewsBar().indexOf('__for_me__') < viewsBar().indexOf('builtin:drafts') && viewsBar().indexOf('builtin:drafts') < viewsBar().indexOf('__active__'),
  '“Drafts” sits between “For me” and “Active”');
eq(activeChips('is:my-draft -is:archived'), ['builtin:drafts'], 'its query lights it');
ok(/data-view="builtin:drafts"[^>]*>Drafts</.test(viewsBar()), 'no count while none is known');
S.draftCounts = { tasks: 3 };
ok(/data-view="builtin:drafts"[^>]*>Drafts <span class="view-count">3<\/span></.test(viewsBar()), 'the count For me returned shows on the chip');
S.draftCounts = { other: 5 };
ok(!viewsBar().includes('view-count'), 'another list’s count is not this one’s');
delete S.draftCounts;
ok(/data-view="__active__"[^>]*title="-is:archived"[^>]*>Active</.test(viewsBar()), 'the chip is called “Active” and shows its query on hover');
ok(!/>≡ All</.test(viewsBar()), 'there is no “All” chip');
eq(activeChips('tag:bug priority:>=2'), ['V1'], 'a query narrowing a view keeps that view lit');
eq(activeChips('priority:>=2'), [], 'an ad-hoc query lights nothing');

// ── every chip is a link to its view's URL, so it opens in a new tab ─────────
const chipHref = (id) => (viewsBar().match(new RegExp(`<a [^>]*data-view="${id}" href="([^"]+)"`)) || [])[1];
eq(chipHref('__for_me__'), '/acme/website-redesign', '“For me” links to the bare list (the default query)');
eq(chipHref('__active__'), '/acme/website-redesign?q=-is:archived', '“Active” links to its query');
eq(chipHref('builtin:archived'), '/acme/website-redesign?q=is:archived', 'a built-in view links to its query');
eq(chipHref('V1'), '/acme/website-redesign?q=tag:bug', 'a saved view links to its query');
eq(activeChips('is:store'), ['__store__'], '“Task store” lights for its query');
eq(chipHref('__store__'), '/acme/website-redesign?q=is:store', '“Task store” links to its query');
ok(viewsBar().indexOf('builtin:archived') < viewsBar().indexOf('__store__') && viewsBar().indexOf('__store__') < viewsBar().indexOf('"V1"'),
  '“Task store” follows the built-in views, before the saved ones');

eq(parseRoute(chipHref('builtin:scheduled')).q, 'is:scheduled -is:archived sort:nextRun-asc', 'a chip’s URL round-trips to its query');
S.tab = 'home'; S.searchScope = 'org:org_acme';
eq(chipHref('builtin:archived'), '/acme?q=is:archived', 'on the organization home a chip links to the home list');
S.tab = 'inbox';
eq(chipHref('__active__'), '/inbox?q=-is:archived', 'and on the inbox, to the inbox');
eq(chipHref('__store__'), undefined, 'the inbox spans organizations: no task store there');
S.tab = 'tasks'; S.searchScope = 'P1';
S.search = '';

// ── the address bar follows the query (the write direction) ──────────────────
// The read direction (URL → list query, via applyRoute) is executed for real in
// project-switch.test.cjs; here we execute the other half — editing a search must
// actually rewrite the address bar, or none of the above URLs ever come to exist.
const nav = []; // every history entry written, in order, as `push|replace path`
global.history = {
  replaceState: (_s, _t, p) => { nav.push(`replace ${p}`); setLocation(p); },
  pushState: (_s, _t, p) => { nav.push(`push ${p}`); setLocation(p); },
};
function setLocation(p) {
  const [pathname, search = ''] = String(p).split('?');
  location.pathname = pathname;
  location.search = search ? `?${search}` : '';
}
setLocation('/acme/website-redesign');

let rendered = 0, searched = 0;
const box = { value: '' }; // the topbar search input
global.$ = (sel) => (sel === '#task-search' ? box : null);
global.runSearch = async () => { searched++; };
global.renderMain = () => { rendered++; };
global.currentPath = () => location.pathname + location.search;
eval(extractFn('syncQueryUrl'));
eval(extractFn('searchBoxText'));
eval(extractFn('setQuery'));

(async () => {
  S.tab = 'tasks'; S.selected = null; S.projectId = 'P1'; S.search = '';

  const settingQuery = setQuery('status:active tag:bug');
  ok(rendered === 1, 'picking a filter paints pending feedback before search resolves');
  await settingQuery;
  eq(currentPath(), '/acme/website-redesign?q=status:active+tag:bug', 'picking a filter puts the search in the address bar');
  eq(box.value, 'status:active tag:bug', 'and in the search box');
  ok(searched === 1 && rendered === 2, 'the list paints once pending and once with authoritative results');
  eq(nav, ['replace /acme/website-redesign?q=status:active+tag:bug'],
    'refining a search replaces the entry rather than burying the page behind one per keystroke');

  await setQuery('status:active tag:bug group:tag-type sort:priority-desc');
  eq(currentPath(), '/acme/website-redesign?q=status:active+tag:bug+group:tag-type+sort:priority-desc',
    'grouping and sorting live in the same durable query');

  // Re-issuing the identical query must not churn history.
  const before = nav.length;
  await setQuery('status:active tag:bug group:tag-type sort:priority-desc');
  eq(nav.length, before, 'an unchanged query writes no new history entry');

  await setQuery('');
  eq(currentPath(), '/acme/website-redesign?q=', 'clearing the search shows every task — kept in the URL so it survives a reload');
  await setQuery('for:me -is:archived');
  eq(currentPath(), '/acme/website-redesign', 'the default view needs no param');
  // The box always shows the whole query: it is how people learn to write one.
  eq(box.value, 'for:me -is:archived', "a view's own query shows in the search box, with its chip lit");
  await setQuery('-is:archived');
  eq(box.value, '-is:archived', 'and so does Active’s');
  await setQuery('for:me -is:archived tag:bug');
  eq(box.value, 'for:me -is:archived tag:bug', 'a search narrowing a view shows in full; the view stays lit');
  await setQuery('status:active tag:bug');
  eq(box.value, 'status:active tag:bug', 'a search of your own shows in full');
  await setQuery('for:me -is:archived');

  // The organization home owns its own query in the same way.
  Object.assign(S, { tab: 'home', searchScope: 'org:org_acme' });
  await setQuery('project:website-redesign');
  eq(currentPath(), '/acme?q=project:website-redesign', 'a home search is the home URL');
  eq(projectRoute('P1'), '/acme/website-redesign', 'and does not leak into the project\'s links');
  await setQuery('for:me -is:archived');
  eq(currentPath(), '/acme', 'the home\'s default view is the bare organization path');
  // So does the bell's page, above every organization.
  Object.assign(S, { tab: 'inbox', searchScope: 'all' });
  await setQuery('');
  eq(currentPath(), '/inbox?q=', 'a search on the bell\'s page is its URL');
  await setQuery('for:me -is:archived');
  eq(currentPath(), '/inbox', 'and its default view is the bare /inbox');
  Object.assign(S, { tab: 'tasks', searchScope: 'P1' });

  // Only the tasks list is query-driven: nothing else may hijack the URL.
  S.search = 'tag:bug';
  for (const [label, patch] of [
    ['an open task', { selected: 'T9' }],
    ['another tab', { tab: 'queue' }],
    ['no project', { projectId: null }],
  ]) {
    setLocation('/acme/website-redesign/queue');
    Object.assign(S, { tab: 'tasks', selected: null, projectId: 'P1' }, patch);
    syncQueryUrl();
    eq(currentPath(), '/acme/website-redesign/queue', `the query does not rewrite the URL from ${label}`);
  }

  // ── list → task → back lands on the same search ────────────────────────────
  // The origin rides in the task page's history entry (history.state.from).
  let entry = null;
  global.history = {
    get state() { return entry; },
    replaceState: (state, _t, p) => { entry = state; nav.push(`replace ${p}`); setLocation(p); },
    pushState: (state, _t, p) => { entry = state; nav.push(`push ${p}`); setLocation(p); },
  };
  Object.defineProperty(location, 'origin', { value: 'http://acme.test', configurable: true });
  Object.defineProperty(location, 'href', { get: () => `http://acme.test${location.pathname}${location.search}`, configurable: true });
  Object.assign(S, { tab: 'tasks', selected: null, projectId: 'P1', search: '', view: null });
  global.applyRoute = async () => {};
  global.closeTaskFormPage = () => {};
  global.publicRouteAllowed = () => true;
  eval(extractConst('ORIGIN_PARAM'));
  for (const fn of ['taskLikeRoute', 'originPath', 'taskOrigin', 'pageScroller', 'hereOrigin', 'linkOrigin', 'originHref',
    'adoptOriginParam', 'taskBackRoute', 'closeTask', 'spaNavigate']) eval(extractFn(fn));
  { const start = src.indexOf('function go(path'); eval(src.slice(start, src.indexOf('\n}\n', start) + 2)); } // its `opts = {}` defeats extractFn

  await setQuery('tag:bug sort:priority-desc');
  const listUrl = currentPath();
  await spaNavigate(taskUrl('T9'), { from: hereOrigin() });
  eq(currentPath(), '/acme/website-redesign/tasks/42', 'opening a task navigates to its clean permalink');
  eq(history.state.from?.path, listUrl, 'the search we came from is in the task page\'s own history entry');
  S.selected = 'T9';
  await go('/acme/website-redesign/tasks/43');
  eq(history.state.from?.path, listUrl, 'a step to another task from the page carries the origin on');
  await go('/acme/website-redesign/tasks/43/status', { replace: true });
  eq(history.state.from?.path, listUrl, 'a redirect of the page keeps it');
  await closeTask();
  eq(currentPath(), listUrl, 'closing the task returns to the very same filtered, sorted list');
  eq(history.state.from, undefined, 'the list\'s own entry carries no origin');

  // No origin (a pasted URL, Ask tavya, a notification): the organization home,
  // never a guess from the task's project — whatever was last searched.
  S.selected = null;
  await spaNavigate(taskUrl('T9'), { from: null });
  S.selected = 'T9'; S.search = 'is:archived';
  eq(taskBackRoute(), '/acme', 'no origin → the organization home');
  await closeTask();
  eq(currentPath(), '/acme', 'and closing goes there');

  // Any console page is an origin: a list (the organization home, the Inbox) with
  // its query, Insights, Files, a settings section, a Memory entry with its #entry.
  Object.assign(S, { tab: 'home', selected: null });
  setLocation('/acme?q=-is:archived');
  eq(hereOrigin()?.path, '/acme?q=-is:archived', 'the organization home is an origin, with its query');
  Object.assign(S, { tab: 'insights' });
  setLocation('/acme/insights');
  eq(hereOrigin()?.path, '/acme/insights', 'so is Insights');
  location.hash = '#features/task-page';
  setLocation('/acme/website-redesign/memory');
  eq(hereOrigin()?.path, '/acme/website-redesign/memory#features/task-page', 'a Memory page keeps the entry it shows');
  location.hash = '';
  eq(originPath('/inbox?q='), '/inbox?q=', 'the Inbox is one');
  eq(originPath('/acme/settings#members'), '/acme/settings#members', 'a settings section is one');
  eq(originPath('/acme/website-redesign/files/src'), '/acme/website-redesign/files/src', 'a Files folder is one');
  eq(originPath('/profile'), '/profile', 'the profile is one');
  eq(originPath('//evil.test/acme'), null, 'another site never is');
  eq(originPath('/\\evil.test/acme'), null, 'nor one spelled with a backslash');
  eq(originPath('/docs/getting-started'), null, 'nor a public page (docs)');
  eq(originPath('/login'), null, 'nor sign-in');
  eq(originPath('/share/abc123'), null, 'nor a shared conversation');
  eq(originPath('/acme/website-redesign/tasks/42'), null, 'nor a task');
  eq(originPath('/acme/website-redesign/store/7'), null, 'nor a store entry');

  // A new tab or window is handed the origin once, in ?back=, and keeps it in its entry.
  eq(originHref('http://acme.test/acme/website-redesign/tasks/42', { path: '/acme?q=tag:bug' }),
    'http://acme.test/acme/website-redesign/tasks/42?back=%2Facme%3Fq%3Dtag%3Abug', 'a task link for a new tab carries ?back=');
  eq(originHref('http://acme.test/acme/settings', { path: '/acme' }), 'http://acme.test/acme/settings', 'a link to anything but a task does not');
  entry = null; setLocation('/acme/website-redesign/tasks/42?back=%2Facme%3Fq%3Dtag%3Abug');
  adoptOriginParam();
  eq([currentPath(), history.state.from?.path], ['/acme/website-redesign/tasks/42', '/acme?q=tag:bug'], 'arriving, ?back= moves into the entry');
  entry = null; setLocation('/acme/website-redesign/tasks/42?back=%2Facme%2Finsights');
  adoptOriginParam();
  eq(history.state.from?.path, '/acme/insights', '?back= naming Insights is accepted');
  entry = null; setLocation('/acme/website-redesign/tasks/42?back=%2Flogin');
  adoptOriginParam();
  eq([currentPath(), history.state.from], ['/acme/website-redesign/tasks/42', undefined], 'a ?back= naming a public page is dropped');
  entry = null; setLocation('/acme/website-redesign/tasks/42?attempt=2&back=%2F%2Fevil.test');
  adoptOriginParam();
  eq([currentPath(), history.state.from], ['/acme/website-redesign/tasks/42?attempt=2', undefined], 'a ?back= naming another site is dropped');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
