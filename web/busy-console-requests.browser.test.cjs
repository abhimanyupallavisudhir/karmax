// What an open console costs the request budget its whole network shares at
// the edge (deploy/Caddyfile, zone api) while several agents work, for a person
// in eight organizations: an open task, and a tab in the background. Each
// update once read every organization's inbox, up to five times a second, so
// one tab passed the whole network's budget and people saw "HTTP 429" (#1104).
// Run: node web/busy-console-requests.browser.test.cjs
const assert = require('node:assert/strict');
const { fakeConsole, launch } = require('../tests/helpers/fake-console.cjs');

const SECONDS = 5;
const PER_SECOND = 5;

(async () => {
  const browser = await launch();
  try {
    const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
    const tasks = [{ id: 't1', projectId: 'p', num: 1, title: 'Task 1', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'active' } }];
    const organizations = [{ id: 'o', name: 'Organization', slug: 'org' },
      ...Array.from({ length: 7 }, (_, i) => ({ id: `x${i}`, name: `Extra ${i}`, slug: `extra-${i}` }))];
    const measure = async (hidden) => {
      const context = await browser.newContext({ serviceWorkers: 'block' });
      const log = [];
      const { sockets } = await fakeConsole(context, { project, tasks, schema: [{ name: 'software-dev', params: [], stages: [{ key: 'do', label: 'Working' }] }],
        api: (p, _request, url) => {
          log.push({ p, organizationId: url.searchParams.get('organizationId'), at: Date.now() });
          if (p === '/api/organizations') return organizations;
          if (p === '/api/inbox') return url.searchParams.get('organizationId') === 'o'
            ? [{ id: 'i1', taskId: 't1', projectId: 'p', organizationId: 'o', urgency: 'normal', unread: false }] : [];
          if (/^\/api\/organizations\/\w+\/search$/.test(p)) return { counts: {}, tasks: [], total: 0 };
        } });
      if (hidden) await context.addInitScript(() => {
        Object.defineProperty(document, 'hidden', { get: () => true });
        Object.defineProperty(document, 'visibilityState', { get: () => 'hidden' });
      });
      const page = await context.newPage();
      await page.goto('http://console.test/org/workspace/tasks/1');
      await page.locator('#tp-body').waitFor();
      await page.waitForTimeout(800);
      log.length = 0;
      let lastSent = 0;
      for (let i = 0; i < SECONDS * PER_SECOND; i++) {
        lastSent = Date.now();
        sockets.at(-1).send(JSON.stringify({ type: 'view.updated', taskId: 't1', projectId: 'p', payload: { stage: 'do', status: 'active' } }));
        await page.waitForTimeout(1000 / PER_SECOND);
      }
      const perMinute = log.length * 60 / SECONDS;
      const unaffected = log.filter((read) => read.p === '/api/inbox' && read.organizationId !== 'o').length;
      await page.waitForTimeout(hidden ? 5300 : 2300); // the longest gap between background reads
      const trailing = log.filter((read) => read.at >= lastSent).map((read) => read.p);
      await context.close();
      return { perMinute, unaffected, trailing };
    };
    const [open, background] = await Promise.all([measure(false), measure(true)]);
    console.log(`open task: ${open.perMinute}/min, background tab: ${background.perMinute}/min; unaffected inboxes read: ${open.unaffected + background.unaffected}`);
    for (const { unaffected, trailing } of [open, background]) {
      assert.equal(unaffected, 0, 'an update reads only the inbox of its own organization');
      assert.ok(trailing.includes('/api/inbox'), 'the last update of a burst is always read');
    }
    assert.ok(open.trailing.includes('/api/tasks/t1'), 'the open task too');
    // The edge allows 1,800 a minute: six busy windows on screen, or a couple with every tab of a working day behind them.
    assert.ok(open.perMinute <= 300, `an open task sends at most 300 requests a minute, not ${open.perMinute}`);
    assert.ok(background.perMinute <= 60, `a background tab sends at most 60 requests a minute, not ${background.perMinute}`);
    console.log('Busy console requests: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
