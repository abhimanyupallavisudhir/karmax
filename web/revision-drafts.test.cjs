const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const src = fs.readFileSync(`${__dirname}/app.js`, 'utf8');
const fn = (name) => { const start = src.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm')); return src.slice(start, src.indexOf('\n}', start) + 2); };
// #1623: the offer is the Outdated chip, which stays until reload (web/outdated-console.browser.test.cjs), not a passing toast.
// #1691: it reloads by itself only where nobody would notice (reloadWhenSafe, web/outdated-reload.browser.test.cjs).
test('UI-11: a new deployment offers a reload without destroying edits', async () => {
  let reloads = 0, offers = 0, toasts = 0, reads = 0, safeChecks = 0;
  const ctx = vm.createContext({ S: { meta: { consoleRevision: 'old' } }, document: { hidden: false },
    api: async () => { reads++; return { consoleRevision: 'new' }; }, location: { reload: () => reloads++ },
    toast: () => toasts++, showConsoleOutdated: () => offers++, applyTimingSetting: () => {}, reloadWhenSafe: () => safeChecks++ });
  vm.runInContext('let outdatedRevision = "", outdatedReloadAt = 0; const OUTDATED_SPREAD_MS = 120000;\n' + fn('consoleRevisionChanged') + '\n' + fn('noteConsoleRevision') + '\n' + fn('checkConsoleRevision'), ctx);
  await ctx.checkConsoleRevision(); await ctx.checkConsoleRevision();
  assert.equal(reloads, 0); assert.equal(offers, 1); assert.equal(toasts, 0); assert.equal(ctx.S.consoleOutdated, true);
  assert.equal(safeChecks, 2, 'each time it asks whether a reload would go unnoticed');
  ctx.document.hidden = true; await ctx.checkConsoleRevision(); assert.equal(reads, 2);
});

// #1895: every open tab hears a deploy in the same second; those out of sight reload each at a moment of their own within the spread.
test('an outdated page out of sight reloads at its own moment in the spread, not at once', () => {
  let now = 1_000_000, reloads = 0;
  const timers = [];
  const ctx = vm.createContext({ S: { meta: { consoleRevision: 'old' }, wsOnline: true }, document: { hidden: true }, navigator: { onLine: true },
    Date: { now: () => now }, Math: { ...Math, random: () => 0.25 }, location: { reload: () => reloads++, pathname: '/t', search: '', hash: '' },
    sessionStorage: { store: {}, getItem(k) { return this.store[k] ?? null; }, setItem(k, v) { this.store[k] = v; } },
    setTimeout: (f, ms) => { timers.push({ f, at: now + ms }); return timers.length; }, clearTimeout: () => {},
    showConsoleOutdated: () => {}, unsentWork: () => '', conversationScrollToKeep: () => null, CONSOLE_BUILD: 'b1' });
  vm.runInContext(['let outdatedRevision = "", outdatedRetry = 0, outdatedReloadAt = 0, appPaused = false, pageLeaving = false;',
    'const OUTDATED_RETRY_MS = 30000, OUTDATED_SPREAD_MS = 120000, OUTDATED_RELOAD_KEY = "k";',
    'const outOfSight = () => (document.hidden || appPaused) && !pageLeaving;', fn('outdatedReload'),
    fn('consoleRevisionChanged'), fn('noteConsoleRevision'), fn('reloadWhenSafe')].join('\n'), ctx);
  ctx.noteConsoleRevision('new');
  assert.equal(reloads, 0, 'not at once');
  assert.equal(timers.at(-1).at, now + 30_000, 'its moment: a quarter into the two minutes');
  now += 29_000; ctx.reloadWhenSafe();
  assert.equal(reloads, 0, 'not before its moment, however often it is asked');
  now = timers.at(-1).at; timers.at(-1).f();
  assert.equal(reloads, 1, 'at its moment');
  // The same console heard again (a reconnect) keeps its moment: no new draw.
  ctx.noteConsoleRevision('new');
  assert.equal(reloads, 1);
});
