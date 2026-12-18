// Verifies the URL scheme in app.js: organization-owned pages live under their
// organization's slug, the user-owned profile is global, project/task permalinks
// nest beneath their organization, and pre-organization URLs still parse so they
// can be canonicalised to the current form.
// Run: node web/routing.test.cjs
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

// Pull a top-level `function`/`const` definition out of the browser script and eval
// it here; its free identifiers resolve to the globals defined below.
function extractFn(name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  let depth = 0, i = src.indexOf('{', start);
  for (let j = i; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(start, j + 1);
  }
  throw new Error(`unterminated ${name}`);
}
// Strip the `const` keyword so a direct sloppy-mode eval assigns the value to a
// global (block-scoped `const`/`let` would not leak out of the eval).
function extractConst(name) {
  const start = src.indexOf(`const ${name} =`);
  if (start < 0) throw new Error(`${name} not found`);
  const end = src.indexOf(';', start);
  return src.slice(start, end + 1).replace(/^const /, '');
}

// ── State the routing helpers close over ──────────────────────────────────────
const S = {
  organizations: [
    { id: 'org_acme', name: 'Acme Inc', slug: 'acme' },
    { id: 'org_globex', name: 'Globex', slug: 'globex' },
  ],
  projects: [
    { id: 'P1', name: 'Website Redesign', organizationId: 'org_acme' },
    { id: 'P2', name: 'Mobile App', organizationId: 'org_globex' },
    // A project whose slug collides with another org's project name, to prove
    // slug resolution is org-scoped.
    { id: 'P3', name: 'Mobile App', organizationId: 'org_acme' },
  ],
  organizationId: 'org_acme',
  projectId: 'P1',
  attemptGroup: { attempts: [] },
  tasks: [{ id: 'T9', projectId: 'P1', num: 42 }],
};
global.S = S;

// Bring the real declarations into scope.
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
eval(extractFn('slugify'));
eval(extractFn('projectSlug'));
eval(extractFn('projectById'));
eval(extractFn('firstProjectForOrganization'));
eval(extractFn('ordinaryProjectForOrganization'));
eval(extractFn('projectBySlug'));
eval(extractFn('orgSlug'));
eval(extractFn('organizationById'));
eval(extractFn('organizationBySlug'));
eval(extractFn('pathWithOrganization'));
eval(extractFn('renamedOrganizationPath'));
eval(extractFn('currentOrg'));
eval(extractFn('syncOrganizationSwitcher'));
eval(extractFn('orgBase'));
eval(extractFn('fileRouteTarget'));
eval(extractFn('attemptFromQuery'));
eval(extractFn('orgMemorySegment'));
eval(extractFn('orgView'));
eval(extractFn('memoryAddress'));
eval(extractFn('parseRoute'));
eval(extractFn('wikiViewFromQuery'));
eval(extractFn('wikiRoute'));
eval(extractFn('projectBase'));
eval(extractFn('projectRoute'));
eval(extractFn('listRoute'));
eval(extractFn('homeRoute'));
eval(extractFn('encodeQuery'));
eval(extractFn('globalRoute'));
eval(extractFn('organizationLandingRoute'));
eval(extractFn('installationRoute'));
eval(extractFn('profileRoute'));
eval(extractFn('taskRecord'));
eval(extractFn('taskAddress'));
eval(extractFn('taskUrlAttempt'));
eval(extractFn('taskUrl'));
global.location = { pathname: '/' };

let pass = 0, fail = 0;
const eq = (actual, expected, msg) => {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) pass++;
  else { fail++; console.error(`FAIL: ${msg}\n  expected ${e}\n  got      ${a}`); }
};

// ── URL builders produce the org-scoped scheme ────────────────────────────────
eq(projectRoute('P1'), '/acme/website-redesign', 'project tasks route omits the tasks segment');
eq(projectRoute('P1', 'queue'), '/acme/website-redesign/queue', 'a non-default project tab is appended');
eq(projectRoute('P1', 'settings'), '/acme/website-redesign/settings', 'project settings route');
eq(projectRoute('P2'), '/globex/mobile-app', 'project route uses the project’s OWN org, not the current one');
eq(firstProjectForOrganization('org_globex')?.id, 'P2', 'project fallback skips an earlier project from another organization');
eq(firstProjectForOrganization('org_missing'), undefined, 'project fallback does not borrow a project from another organization');
S.projects.unshift({ id: 'C1', name: 'CEO', organizationId: 'org_globex', coordinator: true });
eq(firstProjectForOrganization('org_globex')?.id, 'P2', 'project fallback prefers the organization’s own projects to its co-ordinator project');
eq(ordinaryProjectForOrganization('org_globex')?.id, 'P2', 'the co-ordinator project is not one of the organization’s own');
S.projects = S.projects.filter((project) => project.organizationId !== 'org_globex' || project.coordinator);
eq(firstProjectForOrganization('org_globex')?.id, 'C1', 'with nothing else, the co-ordinator project is where the organization lands');
eq(ordinaryProjectForOrganization('org_globex'), undefined, 'with nothing else, the organization has no project of its own');
S.projects = [S.projects.find((project) => project.id === 'P1'), { id: 'P2', name: 'Mobile App', organizationId: 'org_globex' },
  S.projects.find((project) => project.id === 'P3')];
eq(taskUrl('T9'), '/acme/website-redesign/tasks/42', 'task permalink nests under /<org>/<project>/tasks/:num');
eq(taskUrl('A2', { id: 'A2', projectId: 'P1', num: 42, otherAttempt: true, attemptNumber: 2 }), '/acme/website-redesign/tasks/42?attempt=2',
  'a search row standing in through another attempt opens that attempt, not the principal behind #42');
eq(globalRoute('insights'), '/acme/insights', 'insights route is org-prefixed');
eq(globalRoute('organization'), '/acme/settings', 'internal tab "organization" → URL segment "settings"');
eq(installationRoute(), '/installation', 'installation route is global, not org-prefixed');
eq(profileRoute(), '/profile', 'profile route is user-scoped, not org-prefixed');
eq(globalRoute('organization', organizationById('org_globex')), '/globex/settings', 'globalRoute honours an explicit org');
eq(organizationLandingRoute('org_globex'), '/globex', 'switching organizations lands on the selected organization\'s home');
eq(homeRoute(), '/acme', 'the organization home is the bare organization path (its default view is for:me)');
eq(homeRoute(organizationById('org_globex'), ''), '/globex?q=', '"All" on the home is spelled out as an empty query');
eq(homeRoute(organizationById('org_globex'), 'project:mobile-app'), '/globex?q=project:mobile-app', 'a home query rides in ?q=');
eq(projectRoute('P1', 'tasks', ''), '/acme/website-redesign?q=', '"All" on a project list is bookmarkable');
eq(projectRoute('P1', 'tasks', 'for:me -is:archived'), '/acme/website-redesign', 'the default for:me list is the bare path');
S.organizationId = 'org_globex';
eq(profileRoute(), '/profile', 'profile route is stable when a different organization is selected');
const organizationSwitcher = { value: 'org_acme', _sync() { this.value = currentOrg().id; } };
global.$ = (selector) => selector === '#org-switcher' ? organizationSwitcher : null;
syncOrganizationSwitcher();
eq(organizationSwitcher.value, 'org_globex', 'the persistent top-left picker follows the active organization');
S.organizationId = 'org_acme';

// ── parseRoute round-trips the new scheme ─────────────────────────────────────
eq(parseRoute('/acme/insights'), { name: 'global', org: 'acme', tab: 'insights' }, 'parse /<org>/insights');
eq(parseRoute('/acme/dashboard'), { name: 'global', org: 'acme', tab: 'insights', legacy: true }, 'old /<org>/dashboard bookmarks land on insights');
eq(parseRoute('/acme/settings'), { name: 'global', org: 'acme', tab: 'organization' }, 'parse /<org>/settings');
eq(parseRoute('/acme/inbox'), { name: 'global', tab: 'inbox', q: 'for:me -is:archived', legacy: true }, 'an organization\'s inbox is now the bell\'s page');
eq(parseRoute('/acme/inbox/review-requested'), { name: 'global', tab: 'inbox', q: 'for:me -is:archived', legacy: true },
  'so are its old per-kind tabs');
eq(parseRoute('/profile'), { name: 'profile' }, 'parse the global user profile');
eq(parseRoute('/installation'), { name: 'installation' }, 'parse the operator-owned installation page');
eq(parseRoute('/globex/profile'), { name: 'profile', legacy: true },
  'an old org-prefixed profile URL canonicalises without selecting that organization');
eq(parseRoute('/acme'), { name: 'global', org: 'acme', tab: 'home', q: 'for:me -is:archived' }, 'parse bare /<org> as the organization home, for:me by default');
eq(parseRoute('/acme?q='), { name: 'global', org: 'acme', tab: 'home', q: '' }, 'an empty ?q= is the home\'s "All" view');
eq(parseRoute('/acme?q=project:app+status:waiting').q, 'project:app status:waiting', 'the home carries its query');
eq(parseRoute('/acme/website-redesign'),
  { name: 'project', org: 'acme', slug: 'website-redesign', tab: 'tasks', taskKey: null, taskTab: null, q: 'for:me -is:archived' },
  'parse /<org>/<project> as the tasks tab');
eq(parseRoute('/acme/website-redesign/queue'),
  { name: 'project', org: 'acme', slug: 'website-redesign', tab: 'queue', taskKey: null, taskTab: null, q: 'for:me -is:archived' },
  'parse a project tab');
eq(parseRoute('/acme/website-redesign/activity'),
  { name: 'project', org: 'acme', slug: 'website-redesign', tab: 'activity', taskKey: null, taskTab: null, q: 'for:me -is:archived' },
  'the hidden Activity debugger remains reachable by direct URL');
eq(parseRoute('/acme/website-redesign/tasks/42'),
  { name: 'project', org: 'acme', slug: 'website-redesign', tab: 'tasks', taskKey: '42', taskTab: null, q: 'for:me -is:archived' },
  'parse a task permalink');
eq(parseRoute('/acme/website-redesign/tasks/42/file?path=%2Fworkspace%2Fapp%2Fmain.ts&line=17'),
  { name: 'project', org: 'acme', slug: 'website-redesign', tab: 'tasks', taskKey: '42', taskTab: null, q: 'for:me -is:archived',
    taskFile: { path: '/workspace/app/main.ts', line: 17 } },
  'parse a task-scoped file handoff permalink');
eq(parseRoute('/acme/website-redesign/tasks/42/checkin'),
  { name: 'project', org: 'acme', slug: 'website-redesign', tab: 'tasks', taskKey: '42', taskTab: 'checkin', q: 'for:me -is:archived' },
  'parse a task permalink pinned to a tab');
// The former Overview and Approval Requests tabs live on the Chat view now; their links still land.
for (const old of ['overview', 'approvals']) eq(parseRoute(`/acme/website-redesign/tasks/42/${old}`).taskTab, 'checkin', `/${old} opens the conversation`);
eq(parseRoute('/acme/website-redesign/tasks/42/nonsense').taskTab, null, 'an unknown view pins nothing');

// ── Memory routes (org-level bottom-left link + project tab) ──────────────────
// The page is called Memory (it was the wiki): its internal tab key stays `wiki`/`orgwiki`,
// its address says `memory`.
eq(globalRoute('orgwiki'), '/acme/memory', 'internal tab "orgwiki" → URL segment "memory"');
eq(parseRoute('/acme/memory'), { name: 'global', org: 'acme', tab: 'orgwiki' }, 'parse /<org>/memory as the organization Memory');
eq(parseRoute('/acme/wiki'), { name: 'global', org: 'acme', tab: 'orgwiki' }, 'an old /<org>/wiki still parses');
eq(projectRoute('P1', 'wiki'), '/acme/website-redesign/memory', 'project Memory route');
// Memory's branch view is part of its URL (task 367: it had none).
eq(wikiRoute('P1', 'task:367', 'reviews/2026-09-26'), '/acme/website-redesign/memory?task=367#reviews%2F2026-09-26', 'a task view with an open entry');
eq(wikiRoute('P1', 'branch:feature/x'), '/acme/website-redesign/memory?branch=feature%2Fx', 'a branch view');
eq(wikiRoute('P1', ''), '/acme/website-redesign/memory', 'the default branch has the plain Memory URL');
eq(parseRoute('/acme/website-redesign/memory?task=367').wikiView, 'task:367', 'a task view parses back');
eq(parseRoute('/acme/website-redesign/memory?branch=feature%2Fx').wikiView, 'branch:feature/x', 'a branch view parses back');
eq(parseRoute('/acme/website-redesign/memory').wikiView, undefined, 'the default view carries no selector');
eq(parseRoute('/acme/website-redesign/queue?task=367').wikiView, undefined, 'only Memory reads a view');
eq(parseRoute('/acme/website-redesign/memory'),
  { name: 'project', org: 'acme', slug: 'website-redesign', tab: 'wiki', taskKey: null, taskTab: null, q: 'for:me -is:archived' },
  'parse a project Memory tab');
eq(parseRoute('/acme/website-redesign/wiki?task=367').wikiView, 'task:367', 'an old project /wiki address still parses');

// ── Old /wiki addresses are rewritten to /memory, query and #entry kept ───────
eq(memoryAddress('/acme/website-redesign/wiki?branch=x#features%2Ffoo'), '/acme/website-redesign/memory?branch=x#features%2Ffoo', 'a project /wiki link keeps its query and hash');
eq(memoryAddress('/acme/website-redesign/wiki#features/foo'), '/acme/website-redesign/memory#features/foo', 'an unencoded hash is kept as is');
eq(memoryAddress('/acme/wiki#memories/signup'), '/acme/memory#memories/signup', 'the organization /wiki keeps its hash');
eq(memoryAddress('/acme/wiki'), '/acme/memory', 'a bare organization /wiki');
eq(memoryAddress('/projects/website-redesign/wiki#a'), '/projects/website-redesign/memory#a', 'a pre-organization project link');
eq(memoryAddress('/acme/website-redesign/memory#a'), '', 'a new address is left alone');
eq(memoryAddress('/acme/website-redesign/tasks/42'), '', 'other pages are left alone');
eq(memoryAddress('/acme/settings/wiki'), '', 'an organization view segment is not a project');
// A project named "Memory" (made before the word was reserved) keeps /<org>/memory,
// so that organization's Memory stays at /<org>/wiki.
S.projects.push({ id: 'PM', name: 'Memory', organizationId: 'org_globex' });
eq(globalRoute('orgwiki', organizationById('org_globex')), '/globex/wiki', 'a project called Memory keeps /<org>/memory');
eq(parseRoute('/globex/memory').name, 'project', '/<org>/memory then opens that project');
eq(parseRoute('/globex/wiki'), { name: 'global', org: 'globex', tab: 'orgwiki' }, 'and /<org>/wiki its organization\'s Memory');
eq(memoryAddress('/globex/wiki#x'), '', 'no rewrite where /memory is a project');
S.projects.pop();

// ── Round-trip: build → parse → resolve ───────────────────────────────────────
const r = parseRoute(projectRoute('P2'));
eq(organizationBySlug(r.org)?.id, 'org_globex', 'built project route resolves back to its org');
eq(projectBySlug(r.slug, organizationBySlug(r.org).id)?.id, 'P2', 'and back to the project within that org');

// ── Org-scoped slug resolution (collision across orgs) ────────────────────────
eq(projectBySlug('mobile-app', 'org_acme')?.id, 'P3', 'same slug resolves per-org (acme)');
eq(projectBySlug('mobile-app', 'org_globex')?.id, 'P2', 'same slug resolves per-org (globex)');
eq(projectBySlug('P2', 'org_acme'), undefined, 'a raw project id cannot escape the organization named in the URL');

// ── A renamed organization's old slug resolves, and its URLs move to the new one ──
S.organizations.push({ id: 'org_initech', name: 'Initech Labs', slug: 'initech-labs', previousSlugs: ['initech', 'initrode'] });
global.location = { pathname: '/initech/payroll/tasks/7', search: '?q=', hash: '#x' };
eq(organizationBySlug('initrode')?.id, 'org_initech', 'an older slug still names the organization');
eq(renamedOrganizationPath(parseRoute('/initech/payroll/tasks/7?q=')), '/initech-labs/payroll/tasks/7?q=#x',
  'an old URL moves to the current slug, keeping the rest of it');
global.location = { pathname: '/initech-labs/payroll', search: '', hash: '' };
eq(renamedOrganizationPath(parseRoute('/initech-labs/payroll')), '', 'a current URL stays put');
eq(renamedOrganizationPath(parseRoute('/org_initech/payroll')), '', 'an organization id in the URL is left alone');
eq(renamedOrganizationPath(parseRoute('/nowhere/payroll')), '', 'an unknown organization is not redirected');
eq(organizationBySlug('acme')?.id, 'org_acme', 'a current slug wins');

// ── Legacy URLs still parse and are flagged for canonicalisation ──────────────
eq(parseRoute('/dashboard'), { name: 'global', tab: 'insights', legacy: true }, 'legacy /dashboard');
eq(parseRoute('/organization'), { name: 'global', tab: 'organization', legacy: true }, 'legacy /organization');
eq(parseRoute('/settings'), { name: 'global', tab: 'organization', legacy: true }, 'legacy /settings alias');
eq(parseRoute('/inbox'), { name: 'global', tab: 'inbox', q: 'for:me -is:archived' }, 'the bell\'s page, above every organization, opens on for:me');
eq(parseRoute('/inbox?q='), { name: 'global', tab: 'inbox', q: '' }, 'its query rides in ?q= like any list');
eq(parseRoute('/inbox/mentioned'), { name: 'global', tab: 'inbox', q: 'for:me -is:archived', legacy: true }, 'old per-kind tabs land on it');
eq(parseRoute('/projects/website-redesign/tasks/42'),
  { name: 'project', slug: 'website-redesign', tab: 'tasks', taskKey: '42', taskTab: null, q: 'for:me -is:archived', legacy: true },
  'legacy /projects/:name/tasks/:num');
eq(parseRoute('/invite'), { name: 'invite' }, 'invite stays a top-level route');
eq(parseRoute('/'), { name: 'home' }, 'root is home');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
