// Verifies draft deletion (deleteDraft + loadTasks in app.js) is not resurrected
// by a stale, in-flight task-list refresh. Reproduces the reported bug: deleting a
// draft made it disappear and instantly re-appear (a list GET issued before the
// DELETE landed clobbered the optimistic removal), and a second delete then hit an
// already-gone row and surfaced "no such task".
// Run: node web/draft-delete.test.cjs
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

// Pull a top-level function definition out of the browser script and eval it in
// this Node context. Its free identifiers (S, api, renderMain, toast) resolve to
// the globals we define below.
function extractFn(name) {
  const asyncStart = src.indexOf(`async function ${name}(`);
  const start = asyncStart >= 0 ? asyncStart : src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  let depth = 0, i = src.indexOf('{', start);
  for (let j = i; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(start, j + 1);
  }
  throw new Error(`unterminated ${name}`);
}

// ── Mock server + client globals the two functions close over ──────────────────
let serverList = [];           // authoritative task rows (as the store would hold them)
let pendingGets = [];          // resolvers for in-flight list GETs (to control ordering)
let toasts = [];

global.S = { projectId: 'proj', tasks: [], deleted: new Set(), cancelling: new Set(), searchResult: null, forkPool: null };
global.renderMain = () => {};
global.toast = (msg, err) => { toasts.push({ msg, err: !!err }); };
global.api = (p, opts = {}) => {
  const method = (opts.method || 'GET').toUpperCase();
  if (method === 'DELETE') {
    const id = p.split('/').pop();
    const existed = serverList.some((t) => t.id === id);
    serverList = serverList.filter((t) => t.id !== id);
    return existed ? Promise.resolve({ ok: true }) : Promise.reject(new Error('no such task'));
  }
  // GET list: snapshot the server state *now*, but only resolve when released — so a
  // test can issue a GET, mutate the server, then deliver the stale snapshot late.
  const snapshot = serverList.slice();
  return new Promise((resolve) => pendingGets.push(() => resolve(snapshot)));
};
const releaseGet = () => pendingGets.shift()();

global.LIST_READ_TIMEOUT_MS = 20_000;
eval(extractFn('pendingCancellationView'));
eval(extractFn('pendingCancellationTask'));
eval(extractFn('loadTasks'));
eval(extractFn('filterDeletedFromSearchResult'));
eval(extractFn('removeDeletedTaskLocally'));
eval(extractFn('deleteDraft'));

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; } else { fail++; console.error('FAIL:', msg); } };
const has = (id) => S.tasks.some((t) => t.id === id);

(async () => {
  const d1 = { id: 'task_d1', title: 'draft one', params: { draft: true } };
  const t2 = { id: 'task_t2', title: 'running', params: {} };
  serverList = [d1, t2];
  S.tasks = [d1, t2];
  S.searchResult = {
    tasks: [d1, t2],
    groups: [{
      key: 'drafts', label: 'Drafts', count: 2, tasks: [d1],
      children: [{ key: 'nested', label: 'Nested', count: 2, tasks: [d1, t2] }],
    }],
    total: 2,
  };

  // 1. A background refresh fires first (ws debounce / auto-save) and snapshots the
  //    list *including* the draft — but its response hasn't arrived yet.
  const stale = loadTasks();

  // 2. User deletes the draft. It vanishes from the list and is tombstoned.
  await deleteDraft('task_d1');
  ok(!has('task_d1'), 'draft removed from the list after delete');
  ok(has('task_t2'), 'the unrelated running task is untouched');
  ok(S.deleted.has('task_d1'), 'deleted draft id is tombstoned');
  ok(!S.searchResult.tasks.some((t) => t.id === 'task_d1'), 'draft removed from the visible search result');
  ok(!S.searchResult.groups[0].tasks.some((t) => t.id === 'task_d1'), 'draft removed from a grouped search result');
  ok(!S.searchResult.groups[0].children[0].tasks.some((t) => t.id === 'task_d1'), 'draft removed from a nested search group');
  ok(S.searchResult.total === 1, 'visible search result total updated after delete');
  ok(S.searchResult.groups[0].count === 1 && S.searchResult.groups[0].children[0].count === 1,
    'search group counts updated after delete');

  // 3. The stale GET now resolves with the pre-delete list. THE BUG: without the
  //    tombstone this overwrites S.tasks and the draft re-appears.
  releaseGet();
  await stale;
  ok(!has('task_d1'), 'stale in-flight refresh does NOT resurrect the deleted draft');

  // 4. A fresh refresh (server has caught up, list no longer contains it) retires
  //    the tombstone so the set can't grow without bound.
  const fresh = loadTasks();
  releaseGet();
  await fresh;
  ok(!S.deleted.has('task_d1'), 'tombstone retired once the server confirms deletion');
  ok(!has('task_d1'), 'draft stays gone after a clean refresh');

  // 5. Deleting an already-gone draft is a no-op success, not a scary error toast.
  toasts = [];
  serverList = [t2];
  S.tasks = [{ id: 'task_d3', title: 'gone', params: { draft: true } }, t2]; // stale client copy
  await deleteDraft('task_d3');
  ok(!toasts.some((t) => t.err), 'deleting an already-removed draft surfaces no error toast');
  ok(!has('task_d3'), 'the stale draft is dropped locally too');

  // Fetch every bounded page, but abandon an old project's in-flight refresh.
  const calls = [];
  global.api = async (url) => {
    calls.push(url);
    const offset = Number(new URL(url, 'http://fixture').searchParams.get('offset'));
    return { total: 205, tasks: Array.from({ length: offset ? 5 : 200 }, (_, i) =>
      ({ id: `paged_${offset + i}`, params: {} })) };
  };
  await loadTasks();
  ok(S.tasks.length === 205, 'all bounded pages loaded');
  ok(calls.length === 2 && calls[1].includes('offset=200'), 'requests advance by the page size');
  let release;
  global.api = () => new Promise(resolve => { release = resolve; });
  const previous = S.tasks;
  const obsolete = loadTasks();
  S.projectId = 'different';
  release({ total: 1000, tasks: [d1] });
  ok(await obsolete === false, 'old project refresh stops after its current page');
  ok(S.tasks === previous, 'old project page cannot overwrite new project state');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
