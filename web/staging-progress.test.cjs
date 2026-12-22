const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(`${__dirname}/app.js`, 'utf8');
const fn = name => source.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n}`))[0];
const esc = source.match(/const esc = [^]*?\n\n/)[0];

test('saving resources shows how far the save has got, and only while that is current', () => {
  const S = { taskEvents: [] };
  const context = vm.createContext({ S });
  vm.runInContext([esc, fn('formatBytes'), fn('liveOnlyEvent'), fn('stagingProgress'), fn('biggerDiskButton'), fn('taskActions')].join('\n'), context);
  const view = { taskId: 'task', status: 'active', state: { stagingResources: true } };
  const label = () => context.taskActions(view).match(/<button[^>]*>([^<]*)<\/button>/)[1];
  assert.equal(label(), 'Saving resources…');
  const GiB = 1024 ** 3;
  S.taskEvents.push({ type: 'staging.progress', ts: Date.now() - 5_000,
    payload: { path: 'raw_data', index: 0, count: 2, files: 900, totalFiles: 70751, bytes: 1.5 * GiB, totalBytes: 6 * GiB } });
  S.taskEvents.push({ type: 'agent.activity', ts: Date.now(), payload: {} });
  assert.equal(label(), 'Saving raw_data · 1.5 GB of 6 GB');
  assert.match(context.taskActions(view), /title="Resource 1 of 2"/);
  // Figures a minute old may no longer be true.
  S.taskEvents[0].ts = Date.now() - 61_000;
  assert.equal(label(), 'Saving resources…');
  // Progress is shown in place, never listed as activity.
  assert.equal(context.liveOnlyEvent('staging.progress'), true);
  assert.equal(context.liveOnlyEvent('view.updated'), false);
});

test('applying resources shows the same progress, so a long publication never looks stuck', () => {
  const S = { taskEvents: [] };
  const context = vm.createContext({ S });
  vm.runInContext([esc, fn('formatBytes'), fn('liveOnlyEvent'), fn('stagingProgress'), fn('biggerDiskButton'), fn('taskActions')].join('\n'), context);
  const view = { taskId: 'task', status: 'active', state: { applyingResources: true } };
  const label = () => context.taskActions(view).match(/<button[^>]*>([^<]*)<\/button>/)[1];
  assert.equal(label(), 'Applying resources…');
  S.taskEvents.push({ type: 'staging.progress', ts: Date.now(),
    payload: { path: 'raw_data', index: 1, count: 2, files: 900, totalFiles: 70451, bytes: 2 * 1024 ** 3, totalBytes: 5.4 * 1024 ** 3 } });
  assert.equal(label(), 'Saving raw_data · 2 GB of 5.4 GB');
  assert.match(context.taskActions(view), /title="Resource 2 of 2"/);
});

test('bringing in sub-tasks\' data says so beside the actions, so a follow-up sent meanwhile is not a mystery', () => {
  const S = { taskEvents: [] };
  const context = vm.createContext({ S });
  vm.runInContext([esc, fn('formatBytes'), fn('liveOnlyEvent'), fn('stagingProgress'), fn('taskActionLabel'), fn('taskActionTip'), fn('stuckProviderStop'), fn('hasOpenPullRequest'), fn('biggerDiskButton'), fn('taskActions')].join('\n'), context);
  const cancel = { name: 'cancel', label: 'Cancel', enabled: true, danger: true };
  const html = context.taskActions({ taskId: 'task', status: 'active', state: { refreshingResources: true }, actions: [cancel] });
  assert.match(html, /aria-busy="true"[^>]*>Bringing in sub-tasks’ data…<\/button>/);
  assert.match(html, /data-act="cancel"/); // still cancellable
  assert.doesNotMatch(context.taskActions({ taskId: 'task', status: 'active', state: {}, actions: [cancel] }), /Bringing in|aria-live/);
  // With no other action it still shows, rather than "Nothing to do here".
  assert.match(context.taskActions({ taskId: 'task', status: 'active', state: { refreshingResources: true }, actions: [] }), /Bringing in/);
});

test('saving the task\'s data for a sub-task shows how far it got, and Cancel stays', () => {
  const S = { taskEvents: [] };
  const context = vm.createContext({ S });
  vm.runInContext([esc, fn('formatBytes'), fn('liveOnlyEvent'), fn('stagingProgress'), fn('taskActionLabel'), fn('taskActionTip'), fn('stuckProviderStop'), fn('hasOpenPullRequest'), fn('biggerDiskButton'), fn('taskActions')].join('\n'), context);
  const cancel = { name: 'cancel', label: 'Cancel', enabled: true, danger: true };
  const view = { taskId: 'task', status: 'active', state: { preparingSubTask: true }, actions: [cancel] };
  assert.match(context.taskActions(view), /aria-busy="true"[^>]*>Saving data for a sub-task…<\/button>/);
  S.taskEvents.push({ type: 'staging.progress', ts: Date.now(),
    payload: { path: 'raw_data', files: 900, totalFiles: 114000, bytes: 2 * 1024 ** 3, totalBytes: 9.6 * 1024 ** 3 } });
  assert.match(context.taskActions(view), />Saving raw_data · 2 GB of 9.6 GB<\/button>/);
  assert.match(context.taskActions(view), /data-act="cancel"/);
});

test('bringing data in shows what comes in, and how far, never a bare line for minutes', () => {
  const S = { taskEvents: [] };
  const context = vm.createContext({ S });
  vm.runInContext([esc, fn('formatBytes'), fn('liveOnlyEvent'), fn('stagingProgress'), fn('taskActionLabel'), fn('taskActionTip'), fn('stuckProviderStop'), fn('hasOpenPullRequest'), fn('biggerDiskButton'), fn('taskActions')].join('\n'), context);
  const label = (state) => context.taskActions({ taskId: 'task', status: 'active', state, actions: [] }).match(/<button[^>]*>([^<]*)<\/button>/)[1];
  assert.equal(label({ integratingResources: true }), 'Bringing in newer data…');
  S.taskEvents.push({ type: 'staging.progress', ts: Date.now(),
    payload: { path: 'raw_data', phase: 'restore', files: 40, totalFiles: 8109, bytes: 300 * 1024 ** 2, totalBytes: 1.2 * 1024 ** 3 } });
  assert.equal(label({ refreshingResources: true }), 'Bringing in raw_data · 300 MB of 1.2 GB');
  assert.equal(label({ integratingResources: true }), 'Bringing in raw_data · 300 MB of 1.2 GB');
  // Only deletions, or empty files: counted in files.
  S.taskEvents.push({ type: 'staging.progress', ts: Date.now(), payload: { path: 'data', phase: 'restore', files: 3, totalFiles: 1200, bytes: 0, totalBytes: 0 } });
  assert.equal(label({ refreshingResources: true }), 'Bringing in data · 3 of 1,200 files');
  // Comparing contents saves the copy first.
  S.taskEvents.push({ type: 'staging.progress', ts: Date.now(), payload: { path: 'raw_data', phase: 'save', files: 9, totalFiles: 9, bytes: 1024 ** 3, totalBytes: 2 * 1024 ** 3 } });
  assert.equal(label({ refreshingResources: true }), 'Saving raw_data · 1 GB of 2 GB');
  S.taskEvents.forEach((event) => { event.ts = Date.now() - 61_000; });
  assert.equal(label({ refreshingResources: true }), 'Bringing in sub-tasks’ data…');
});

// pramana#231 (2026-12-22): Review read a bare "Bringing in newer data…" for
// an hour while newer published data was merged in part by part.
test('merging newer data into a copy saved in parts says how far it has got', () => {
  const S = { taskEvents: [] };
  const context = vm.createContext({ S });
  vm.runInContext([esc, fn('formatBytes'), fn('liveOnlyEvent'), fn('stagingProgress'), fn('taskActionLabel'), fn('taskActionTip'), fn('stuckProviderStop'), fn('hasOpenPullRequest'), fn('biggerDiskButton'), fn('taskActions')].join('\n'), context);
  const label = (state) => context.taskActions({ taskId: 'task', status: 'active', state, actions: [] }).match(/<button[^>]*>([^<]*)<\/button>/)[1];
  S.taskEvents.push({ type: 'staging.progress', ts: Date.now(),
    payload: { path: 'raw_data', phase: 'merge', files: 2, totalFiles: 5, bytes: 3 * 1024 ** 3, totalBytes: 9.5 * 1024 ** 3 } });
  assert.equal(label({ integratingResources: true }), 'Merging raw_data · 3 GB of 9.5 GB');
  assert.equal(label({ refreshingResources: true }), 'Merging raw_data · 3 GB of 9.5 GB');
});
