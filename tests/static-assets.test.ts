import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { staticAssetHeaders, staticAssetRevision } from '../src/gateway/static-assets.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('console static assets', () => {
  it('revalidates unversioned JavaScript after a deploy', () => {
    expect(staticAssetHeaders('/srv/krmax/web/app.js')).toEqual({
      'content-type': 'text/javascript; charset=utf-8',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    });
  });

  it('lets the service worker fetch its own origin, whatever the proxy adds to answers without a policy', () => {
    const policy = staticAssetHeaders('/srv/krmax/web/service-worker.js')['content-security-policy'];
    expect(policy).toContain("connect-src 'self'");
    expect(policy).toContain("img-src 'self'");
    expect(policy).toContain("default-src 'none'");
  });

  it('lets pdf.js’s worker compile its image decoders and nothing more', () => {
    const policy = staticAssetHeaders('/srv/krmax/web/vendor/pdfjs/pdf.worker.min.mjs')['content-security-policy'];
    expect(policy).toBe("default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    // Only that file: the library and the viewer run under the console's policy.
    expect(staticAssetHeaders('/srv/krmax/web/vendor/pdfjs/pdf.min.mjs')['content-security-policy']).toBeUndefined();
    expect(staticAssetHeaders('/srv/krmax/web/pdf.worker.min.mjs')['content-security-policy']).toBeUndefined();
  });

  it('changes the console revision when a deploy replaces app.js', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-static-revision-'));
    dirs.push(dir);
    const file = path.join(dir, 'app.js');
    fs.writeFileSync(file, 'const revision = 1;');
    const first = staticAssetRevision(file);
    fs.writeFileSync(file, 'const revision = 200;');
    const second = staticAssetRevision(file);
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(second).not.toBe(first);
  });
});
