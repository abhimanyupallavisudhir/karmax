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
  vm.runInContext('let outdatedRevision = "";\n' + fn('consoleRevisionChanged') + '\n' + fn('noteConsoleRevision') + '\n' + fn('checkConsoleRevision'), ctx);
  await ctx.checkConsoleRevision(); await ctx.checkConsoleRevision();
  assert.equal(reloads, 0); assert.equal(offers, 1); assert.equal(toasts, 0); assert.equal(ctx.S.consoleOutdated, true);
  assert.equal(safeChecks, 2, 'each time it asks whether a reload would go unnoticed');
  ctx.document.hidden = true; await ctx.checkConsoleRevision(); assert.equal(reads, 2);
});
