import { afterEach, expect, it } from 'vitest';
import { peopleFilesFixture } from './helpers/people-files-fixture.js';
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
it('activity after first top-level write', async () => {
  const f = await peopleFilesFixture(cleanups);
  await f.call('grace','GET',`/api/projects/${f.shared.id}/files/activity?path=`); await f.list('grace', f.shared.id);
  expect((await f.change('grace', f.shared.id, [{ op: 'mkdir', path: 'Reports' }])).status).toBe(200);
  expect((await f.change('grace', f.shared.id, [{ op: 'write', path: 'Reports/q3.md', text: 'x', expect: null }])).status).toBe(200);
  const a = await f.call('grace', 'GET', `/api/projects/${f.shared.id}/files/activity?path=Reports/q3.md`);
  process.stderr.write('\n'+'ACT1 '+JSON.stringify(a.body));
  const b = await f.call('grace', 'GET', `/api/projects/${f.shared.id}/files/activity`);
  process.stderr.write('\n'+'ACT2 '+JSON.stringify(b.body).slice(0, 600));
}, 60000);
