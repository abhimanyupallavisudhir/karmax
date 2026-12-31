import { describe, expect, it } from 'vitest';
import { fromPhone, PAGE_PHASE_MAX_MS, readPageTimings } from '../src/domain/page-timings.js';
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

  it('counts a phone’s load apart, by the headers its browser sent', () => {
    expect(readPageTimings({ phases: { shell: 8_500, task: 9_300 }, left: 'task' }, { phone: true })).toEqual({ phases: [
      { route: 'load shell · phone', ms: 8_500, status: 200 }, { route: 'load task · phone', ms: 9_300, status: 499 }] });
    const phones = [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
      'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      'Mozilla/5.0 (Android 14; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0',
      // The Android app's WebView (mobile/): Chrome's, with `; wv`.
      'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36',
    ];
    const others = [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
      // An Android tablet, and an iPad's Safari (which says it is a Mac): with the laptops.
      'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15',
      '',
    ];
    for (const userAgent of phones) expect(fromPhone({ userAgent }), userAgent).toBe(true);
    for (const userAgent of others) expect(fromPhone({ userAgent }), userAgent).toBe(false);
    // Chromium's own hint wins over the User-Agent: "Request desktop site" on a phone says ?0.
    expect(fromPhone({ userAgent: others[0], uaMobile: '?1' })).toBe(true);
    expect(fromPhone({ userAgent: phones[1], uaMobile: '?0' })).toBe(false);
  });

  it('anyone signed in may send one', () => {
    expect(routeCapability('POST', '/api/console/timings')).toBe('none');
  });
});
