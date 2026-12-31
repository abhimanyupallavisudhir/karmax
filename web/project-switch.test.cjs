// Verifies that switching projects (applyRoute in app.js) drops the previous
// project's per-project view state — the working query, the last search result and
// the roving cursor — instead of bleeding it into the newly-opened project.
// Reproduces the reported bug: creating/opening another project still showed the
// old project's tasks/view because applyRoute re-ran the previous query against the
// new project and never cleared the stale state. Also pins the durable-URL contract:
// on the tasks list the query comes from the route (?q=), not from memory.
// Run: node web/project-switch.test.cjs
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

// Pull a top-level `async function` definition out of the browser script and eval
// it here; its free identifiers resolve to the globals defined below.
function extractFn(name) {
  const start = src.indexOf(`async function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  let depth = 0, i = src.indexOf('{', start);
  for (let j = i; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(start, j + 1);
  }
  throw new Error(`unterminated ${name}`);
}

// ── Mocks for everything applyRoute closes over ────────────────────────────────
let calls = [];
global.location = { pathname: '/projects/b/tasks', search: '' };
global.currentPath = () => location.pathname + location.search;
global.parseRoute = () => ({ name: 'project', slug: 'b', tab: 'tasks', taskKey: null, q: '' });
global.projectBySlug = (slug) => (slug === 'b' ? { id: 'B', name: 'B' } : null);
global.go = () => { calls.push('go'); };
global.dropStaleAutoTip = () => {};
global.toast = () => { calls.push('toast'); };
global.loadTasks = async () => { calls.push('loadTasks'); S.tasks = [{ id: 't_new', projectId: S.projectId }]; };
global.loadAvatars = async () => { calls.push('loadAvatars'); S.avatarProjectId = S.projectId; S.avatarAvailability = { effective: true }; };
global.loadOrg = async () => { calls.push(`loadOrg:${S.projectId}`); S.orgProjectId = S.projectId; S.views = [{ id: 'vB' }]; };
global.loadOrganizationRuntimeCatalog = async () => {};
global.syncLiveWatch = () => {};
global.loadCollaboration = async () => { calls.push(`loadCollaboration:${S.organizationId}`); };
global.runSearch = async () => { calls.push('runSearch'); S.searchResult = { tasks: S.tasks }; };
// With nothing read at boot, a route's search is runSearch.
global.routeSearch = () => runSearch();
global.renderRail = () => { calls.push('renderRail'); };
global.renderMain = () => { calls.push('renderMain'); };
global.renderOnboarding = () => { calls.push(`renderOnboarding:${S.organizationId}`); };
global.refreshOnboarding = () => { calls.push(`refreshOnboarding:${S.organizationId}`); };
global.renderRouteLoadingPage = (title, label) => { calls.push(`renderRouteLoadingPage:${title}:${label}`); };
global.seedActivity = () => {};
global.seedQueue = () => {};
global.renderDashboard = () => {};
global.resolveTaskAddress = async () => null;
global.openTask = async (id) => { calls.push(`openTask:${id}`); };
global.renderTaskPage = () => {};
global.taskRecord = (id) => S.tasks.find((task) => task.id === id) || null;
global.closeTaskDom = () => { calls.push('closeTaskDom'); };
global.DEFAULT_LIST_QUERY = 'for:me';
global.api = async () => [];
global.firstProjectForOrganization = () => null;
global.syncOrganizationSwitcher = () => { calls.push(`syncOrganizationSwitcher:${S.organizationId}`); };
global.renamedOrganizationPath = () => '';
global.memoryAddress = () => '';

// Previous project 'A' with a live query, a stale search result and a roving
// cursor — none of which belong to project 'B'.
global.S = {
  projectId: 'A',
  tasks: [{ id: 't_old', projectId: 'A' }],
  search: 'status:running assignee:me',
  searchScope: 'A',
  fields: [],
  searchResult: { tasks: [{ id: 't_old' }] },
  cursorId: 't_old',
  orgProjectId: 'A',
  views: [{ id: 'vA' }],
  tab: 'tasks',
  selected: null,
  avatars: [],
  avatarAvailability: null,
};

global.adoptOriginParam = () => {}; // a task page's ?back= (task-origin.browser.test.cjs)
global.adoptTabAddress = () => {}; // a #tab- address (show-tab.browser.test.cjs)
global.showTabFromAddress = () => {};
eval(extractFn('applyRoute'));
eval(extractFn('applyHomeRoute'));
eval(extractFn('applyListRoute'));
global.loadOrgViews = async () => { calls.push('loadOrgViews'); };

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; } else { fail++; console.error('FAIL:', msg); } };

(async () => {
  await applyRoute();

  // The switch actually happened and loaded the new project's data.
  ok(S.projectId === 'B', 'projectId switched to the opened project');
  ok(calls.includes('loadTasks'), 'new project tasks were loaded');
  ok(calls.indexOf('renderRouteLoadingPage:B:Loading project…') >= 0
    && calls.indexOf('renderRouteLoadingPage:B:Loading project…') < calls.indexOf('loadTasks'),
  'cross-project navigation paints a loading surface before fetching tasks');
  ok(calls.includes('loadOrg:B'), 'new project tags/views were loaded (not left stale)');
  ok(calls.includes('runSearch'), 'the task list was re-evaluated for the new project');

  // The previous project's view state is gone — this is the bug being fixed.
  ok(S.search === '', 'the previous project query was cleared');
  ok(S.cursorId === null, 'the previous project roving cursor was cleared');
  // searchResult must not survive as the OLD project's result. runSearch repopulates
  // it for the new project; what matters is it no longer references t_old.
  ok(!(S.searchResult?.tasks || []).some((t) => t.id === 't_old'), 'the previous project search result did not bleed through');

  // Same-project navigation must NOT reset the cursor, and the list query is
  // whatever the URL says — a link into a search paints that search.
  calls = [];
  S.search = 'stale'; S.cursorId = 't_new';
  global.parseRoute = () => ({ name: 'project', slug: 'b', tab: 'tasks', taskKey: null, q: 'tag:bug sort:priority-desc' });
  await applyRoute();
  ok(S.projectId === 'B', 'staying on the same project keeps it selected');
  ok(S.search === 'tag:bug sort:priority-desc', 'the list query comes from the URL, not from memory');
  ok(S.cursorId === 't_new', 'same-project navigation preserves the roving cursor');

  // Returning from a task must reveal the already-loaded same-project list before
  // a slow authoritative search finishes. This is the perceived-latency contract
  // for the `u` shortcut: navigation feedback is local, freshness follows async.
  calls = [];
  S.selected = 't_new';
  S.orgProjectId = 'B';
  let finishSearch;
  global.runSearch = () => { calls.push('runSearch:pending'); return new Promise((resolve) => { finishSearch = resolve; }); };
  const returning = applyRoute();
  await new Promise((resolve) => setImmediate(resolve));
  ok(calls.includes('closeTaskDom'), 'same-list return closes the task before the refresh finishes');
  ok(calls.indexOf('renderMain') >= 0 && calls.indexOf('renderMain') < calls.indexOf('runSearch:pending'),
    'same-list return paints cached results before awaiting search');
  finishSearch();
  await returning;
  S.selected = null;
  global.runSearch = async () => { calls.push('runSearch'); S.searchResult = { tasks: S.tasks }; };

  // Other same-project tabs have the same local-first contract. Metadata remains
  // fresh, but it cannot sit in front of the destination paint.
  calls = [];
  let finishMetadata;
  global.parseRoute = () => ({ name: 'project', slug: 'b', tab: 'queue', taskKey: null, q: '' });
  global.loadOrg = () => { calls.push('loadOrg:pending'); return new Promise((resolve) => { finishMetadata = resolve; }); };
  const openingQueue = applyRoute();
  await new Promise((resolve) => setImmediate(resolve));
  ok(calls.indexOf('renderMain') >= 0 && calls.indexOf('renderMain') < calls.indexOf('loadOrg:pending'),
    'same-project tabs paint before metadata refresh');
  finishMetadata();
  await openingQueue;

  // A task page reads nothing from tags or saved views that the list has not
  // already loaded, so opening one (or walking tasks with j/k) re-reads neither;
  // the list refreshes them when it is shown again (UI-6).
  calls = [];
  global.parseRoute = () => ({ name: 'project', slug: 'b', tab: 'tasks', taskKey: '7', q: '' });
  global.resolveTaskAddress = async () => ({ id: 't7', num: 7 });
  global.loadOrg = () => { calls.push('loadOrg:task'); return new Promise(() => {}); };
  await applyRoute();
  ok(calls.includes('openTask:t7'), 'task opening does not await a cached metadata refresh');
  ok(!calls.includes('loadOrg:task'), 'task opening does not re-read cached tags and views');
  global.loadOrg = async () => { calls.push(`loadOrg:${S.projectId}`); S.orgProjectId = S.projectId; };

  // A task permalink carries no ?q= (it is about the task): it must leave the
  // working query alone so closing the task returns to the same filtered list.
  global.parseRoute = () => ({ name: 'project', slug: 'b', tab: 'tasks', taskKey: '7', q: '' });
  global.resolveTaskAddress = async () => ({ id: 't7', num: 7 });
  await applyRoute();
  ok(S.search === 'tag:bug sort:priority-desc', 'opening a task does not wipe the list query');

  // A cross-organization project route owns the organization context. The
  // persistent top-left picker and collaboration catalog must follow it too;
  // neither is recreated as the SPA navigates.
  calls = [];
  location.pathname = '/globex/b';
  S.organizationId = 'org_acme';
  S.projectId = 'A';
  S.tasks = [];
  global.parseRoute = () => ({ name: 'project', org: 'globex', slug: 'b', tab: 'tasks', taskKey: null, q: '' });
  global.organizationBySlug = (slug) => slug === 'globex' ? { id: 'org_globex', slug } : null;
  global.projectBySlug = (slug, organizationId) => slug === 'b' && organizationId === 'org_globex'
    ? { id: 'B', name: 'B', organizationId: 'org_globex' }
    : null;
  global.resolveTaskAddress = async () => null;
  await applyRoute();
  ok(S.organizationId === 'org_globex', 'the project URL selects its owning organization');
  ok(calls.includes('syncOrganizationSwitcher:org_globex'), 'the top-left organization picker follows the project URL');
  ok(calls.includes('loadCollaboration:org_globex'), 'organization-scoped data reloads after cross-organization navigation');
  ok(calls.includes('renderOnboarding:org_globex'), 'cross-organization project navigation hides stale onboarding state immediately');
  ok(calls.includes('refreshOnboarding:org_globex'), 'cross-organization project navigation refreshes onboarding for the selected organization');

  // Organization-level routes use the same live onboarding contract even when
  // there is no project transition to cause it incidentally.
  calls = [];
  location.pathname = '/initech/dashboard';
  S.projects = [{ id: 'C', name: 'C', organizationId: 'org_initech' }];
  global.parseRoute = () => ({ name: 'global', org: 'initech', tab: 'dashboard' });
  global.organizationBySlug = (slug) => slug === 'initech' ? { id: 'org_initech', slug, name: 'Initech' } : null;
  await applyRoute();
  ok(S.organizationId === 'org_initech', 'the organization URL selects its organization');
  ok(calls.includes('renderOnboarding:org_initech'), 'organization navigation hides stale onboarding state immediately');
  ok(calls.includes('refreshOnboarding:org_initech'), 'organization navigation refreshes onboarding for the selected organization');

  // The bare organization path is its home: one list over every project, with
  // its own query (for:me unless the URL says otherwise).
  calls = [];
  location.pathname = '/initech';
  S.search = 'tag:bug';
  global.parseRoute = () => ({ name: 'global', org: 'initech', tab: 'home', q: 'for:me' });
  global.runSearch = async () => { calls.push(`runSearch:${S.tab}`); S.searchResult = { tasks: [] }; };
  await applyRoute();
  ok(S.tab === 'home', 'the organization path opens the home, not a project');
  ok(S.search === 'for:me' && S.searchScope === 'org:org_initech', 'the home owns its own for:me query');
  ok(calls.includes('runSearch:home') && calls.at(-1) === 'renderMain', 'the home searches, then paints the result');

  // Leaving the home for a project list never carries the home's query along.
  calls = [];
  location.pathname = '/initech/c';
  S.search = 'project:c status:waiting';
  global.parseRoute = () => ({ name: 'project', org: 'initech', slug: 'c', tab: 'tasks', taskKey: '3', q: 'for:me' });
  global.projectBySlug = (slug) => (slug === 'c' ? { id: 'C', name: 'C', organizationId: 'org_initech' } : null);
  global.resolveTaskAddress = async () => ({ id: 't3', num: 7 });
  S.projectId = 'C';
  await applyRoute();
  ok(S.searchScope === 'C' && S.search === 'for:me', 'a task opened from the home leaves its project list at the default view');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
