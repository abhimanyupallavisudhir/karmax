import { describe, expect, it } from 'vitest';
import { readStylesheetReport } from '../src/platform/console-reports.js';
import { routeCapability } from '../src/gateway/server.js';
import { PLATFORM_API_CATALOG } from '../src/platform/catalog.js';

// What a console page that ran without its own stylesheet sends (web/app.js
// `// ── One build`, task #1312); tests/stylesheet-heal.browser.test.ts sends it for real.
describe('console stylesheet reports', () => {
  const report = { kind: 'stylesheet', cause: 'stale-page', outcome: 'reloading', client: 'desktop', expected: '0123456789abcdef', found: null,
    href: '/styles.css', navigation: 'back_forward', fromCache: true, serviceWorker: true };

  it('reads what the console sends, and only that', () => {
    expect(readStylesheetReport(report)).toEqual({ cause: 'stale-page', outcome: 'reloading', client: 'desktop', expected: '0123456789abcdef',
      found: null, href: '/styles.css', navigation: 'back_forward', fromCache: true, serviceWorker: true });
    // Anything it cannot vouch for is left out rather than stored.
    expect(readStylesheetReport({ ...report, found: '<script>', href: 'https://elsewhere/x.css', navigation: 'teleport', extra: 'x' }))
      .toEqual(expect.objectContaining({ found: null, href: null, navigation: null }));
    expect(readStylesheetReport({ ...report, found: 'fedcba9876543210', href: '/styles.css?v=fedcba9876543210&heal' }))
      .toEqual(expect.objectContaining({ found: 'fedcba9876543210', href: null }));
    for (const wrong of [{ kind: 'script' }, { cause: 'gremlins' }, { outcome: 'maybe' }, { client: 'fridge' }, { expected: 'x' }])
      expect(readStylesheetReport({ ...report, ...wrong }), JSON.stringify(wrong)).toEqual(expect.any(String));
  });

  it('anyone signed in may send one or clear their own cache; agents find both', () => {
    expect(routeCapability('POST', '/api/console-reports')).toBe('none');
    expect(routeCapability('POST', '/api/console/cache-reset')).toBe('none');
    const entries = JSON.stringify(PLATFORM_API_CATALOG);
    expect(entries).toContain('POST /api/console-reports {kind');
    expect(entries).toContain('POST /api/console/cache-reset (anyone signed in');
  });
});
