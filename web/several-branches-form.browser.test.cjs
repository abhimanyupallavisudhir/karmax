// "Allow several branches per task" on the task form (task #1351): a task
// without repositories has no branch to split — software-dev ignores the
// switch there — so the form leaves it out; a project with repositories shows
// it. Run: node web/several-branches-form.browser.test.cjs
const assert = require('node:assert/strict');
const { fakeConsole, launch } = require('../tests/helpers/fake-console.cjs');

const schema = [{ name: 'software-dev', params: [
  { name: 'prompt', type: 'text', label: 'Prompt', scopes: ['task'], bind: 'prompt' },
  { name: 'target', type: 'branch', label: 'Target branch', scopes: ['task'], bind: 'top' },
  { name: 'multiPr', type: 'boolean', label: 'Allow several branches per task', scopes: ['task'], bind: 'project', default: true },
], stages: [{ key: 'do', label: 'Working' }] }];

async function formRows(browser, config) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } });
  const errors = [];
  const project = { id: 'p', organizationId: 'o', name: 'Workspace', config };
  await fakeConsole(context, { project, tasks: [], schema, async api(p) {
    if (p === '/api/projects/p/avatars') return { availability: { organization: true, project: 'inherit', effective: true }, avatars: [] };
  } });
  context.setDefaultTimeout(8000);
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('http://console.test/org/workspace');
  await page.locator('.task-list, .empty, #main').first().waitFor();
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press('Shift+N');
  await page.locator('#tf-page [data-row="target"]').waitFor();
  const rows = await page.evaluate(() => [...document.querySelectorAll('#tf-page [data-row]')].map((row) => row.dataset.row));
  await context.close();
  assert.deepEqual(errors, []);
  return rows;
}

(async () => {
  const browser = await launch();
  try {
    assert.ok(!(await formRows(browser, {})).includes('multiPr'), 'no repositories: no several-branches switch');
    assert.ok((await formRows(browser, { repos: ['git@github.com:acme/app.git'] })).includes('multiPr'), 'with a repository: shown');
    console.log('several-branches form: ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
