// The console's glossary helpers (web/app.js conceptText / conceptTip) for tests that
// run pieces of web/app.js outside a page: the real words of web/site.js, through the
// real functions, with the test's own policyTip.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const web = path.join(__dirname, '../../web');
const app = fs.readFileSync(path.join(web, 'app.js'), 'utf8');
const site = vm.runInNewContext(`${fs.readFileSync(path.join(web, 'site.js'), 'utf8')}\nKarmaxSite`, {});
const fn = (name) => {
  const start = app.search(new RegExp(`^function ${name}\\(`, 'm'));
  return app.slice(start, app.indexOf('\n}', start) + 2);
};

/** { CONCEPTS, conceptText, conceptTip } bound to `policyTip` (default: the console's own markup). */
module.exports = function consoleGlossary(policyTip = (text) => `<button type="button" class="info-dot" title="${text}" aria-label="${text}">ⓘ</button>`) {
  const context = vm.createContext({ policyTip, CONCEPTS: new Map(site.glossary.map((entry) => [entry.id, entry])) });
  vm.runInContext(`${fn('conceptText')}\n${fn('conceptTip')}`, context);
  return { CONCEPTS: context.CONCEPTS, conceptText: context.conceptText, conceptTip: context.conceptTip };
};
