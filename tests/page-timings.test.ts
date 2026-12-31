import { describe, expect, it } from 'vitest';
import { PAGE_PHASE_MAX_MS, readPageTimings } from '../src/domain/page-timings.js';
import { routeCapability } from '../src/gateway/server.js';

// How long a console page took to draw in a browser, as it reports it once per
// load (pramana#335: a task page blank for minutes while every request of it
// answered within two seconds, which the gateway's own timings could not see).

describe('page load timings', () => {
  it('reads each phase as a route of its own, with its status: drawn, failed or left', () => {
    expect(readPageTimings({ phases: { shell: 180, task: 640.4, conversation: 655 } })).toEqual({ phases: [
      { route: 'load shell', ms: 180, status: 200 }, { route: 'load task', ms: 640.4, status: 200 },
      { route: 'load task conversation', ms: 655, status: 200 }] });
    expect(readPageTimings({ phases: { shell: 300, task: 9000 }, failed: 'task' })).toEqual({ phases: [
      { route: 'load shell', ms: 300, status: 200 }, { route: 'load task', ms: 9000, status: 500 }] });
    expect(readPageTimings({ phases: { shell: 45_000 }, left: 'shell' })).toEqual({ phases: [{ route: 'load shell', ms: 45_000, status: 499 }] });
  });

  it('refuses what is not a report, and keeps nothing a page could choose as text', () => {
    for (const wrong of [null, 'shell', { phases: [] }, { phases: { shell: -1 } }, { phases: { shell: '5' } }, { phases: { shell: Infinity } },
      { phases: { '/api/tasks/task_x': 5 } }, { phases: { shell: 5 }, failed: 'task' }, { phases: { shell: 5 }, left: true },
      { phases: { shell: 5, task: 6 }, failed: 'task', left: 'shell' }, { phases: {} }])
      expect(readPageTimings(wrong), JSON.stringify(wrong)).toEqual(expect.any(String));
  });

  it('drops a time no load takes: a tab put to sleep mid-load', () => {
    expect(readPageTimings({ phases: { shell: 200, task: PAGE_PHASE_MAX_MS + 1 } })).toEqual({ phases: [{ route: 'load shell', ms: 200, status: 200 }] });
    expect(readPageTimings({ phases: { shell: PAGE_PHASE_MAX_MS + 1 } })).toEqual(expect.any(String));
  });

  it('anyone signed in may send one', () => {
    expect(routeCapability('POST', '/api/console/timings')).toBe('none');
  });
});
