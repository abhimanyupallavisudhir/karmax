import fs from 'node:fs';
import path from 'node:path';
import type { BrowserContext, Page } from 'playwright';
import { DEMO_FILES } from './demo-organization.js';

// What screenshot tests of the demo organization share (tests/store-screens.browser.test.ts,
// tests/guide-screens.browser.test.ts): its Research files served in the page, a page waited
// on until it is painted and still, and a picture encoded as WebP.

// Page-side code below runs in the browser; the test project has no DOM types.
declare const document: any, Image: any, requestAnimationFrame: (run: () => void) => void;

// ── the Research project's files (Files has no repository in this harness: served here, invented)
const sha1 = async (text: string) => {
  const { createHash } = await import('node:crypto');
  const body = Buffer.from(text);
  return createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${body.length}\0`), body])).digest('hex');
};
export async function serveDemoFiles(context: BrowserContext, projectId: string) {
  const versions: Record<string, string> = {};
  for (const [file, text] of Object.entries(DEMO_FILES)) versions[file] = await sha1(text);
  const source = { kind: 'repository', name: 'research', role: 'development', branch: 'main', commit: 'c0ffee'.padEnd(40, '0') };
  const under = (folder: string) => Object.keys(DEMO_FILES).filter((file) => !folder || file.startsWith(`${folder}/`));
  const revision = (folder: string) => under(folder).map((file) => versions[file]).join('').slice(0, 40);
  const node = (relative: string) => {
    const inRepo = relative.replace(/^research\/?/, '');
    if (DEMO_FILES[inRepo] !== undefined) return { path: relative, kind: 'file', source, size: Buffer.byteLength(DEMO_FILES[inRepo]), version: versions[inRepo] };
    const files = under(inRepo);
    if (!files.length && inRepo) return null;
    const entries = new Map<string, { name: string; kind: string; size?: number; mount?: string }>();
    for (const file of files) {
      const rest = file.slice(inRepo ? inRepo.length + 1 : 0);
      const [head, ...tail] = rest.split('/');
      entries.set(head!, tail.length ? { name: head!, kind: 'directory' } : { name: head!, kind: 'file', size: Buffer.byteLength(DEMO_FILES[file]!) });
    }
    if (!relative) return { path: '', kind: 'directory', source: { kind: 'project' }, entries: [{ name: 'research', kind: 'directory', mount: 'repository' }] };
    const sorted = [...entries.values()].sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'directory' ? -1 : 1));
    return { path: relative, kind: 'directory', source, entries: sorted, version: revision(inRepo) };
  };
  await context.route(`**/api/projects/${projectId}/files**`, async (route) => {
    const url = new URL(route.request().url());
    const relative = (url.searchParams.get('path') ?? '').replace(/^\/+|\/+$/g, '');
    const inRepo = relative.replace(/^research\/?/, '');
    if (url.pathname.endsWith('/files/views')) return route.fulfill({ json: { tasks: [], branches: [] } });
    if (url.pathname.endsWith('/files/manifest')) {
      const single = DEMO_FILES[inRepo] !== undefined;
      const files = single ? [{ path: '', size: Buffer.byteLength(DEMO_FILES[inRepo]!), version: versions[inRepo]! }]
        : under(inRepo).map((file) => ({ path: file.slice(inRepo ? inRepo.length + 1 : 0), size: Buffer.byteLength(DEMO_FILES[file]!), version: versions[file]! }));
      return route.fulfill({ json: { path: relative, kind: single ? 'file' : 'directory', revision: single ? versions[inRepo] : revision(inRepo),
        files, bytes: files.reduce((sum, file) => sum + file.size, 0) } });
    }
    if (url.pathname.endsWith('/files/raw')) {
      if (DEMO_FILES[inRepo] === undefined) return route.fulfill({ status: 404, json: { error: 'Nothing there' } });
      return route.fulfill({ body: DEMO_FILES[inRepo], contentType: 'text/plain; charset=utf-8', headers: { etag: `"${versions[inRepo]}"` } });
    }
    if (url.pathname.endsWith('/files')) {
      const found = node(relative);
      return found ? route.fulfill({ json: found }) : route.fulfill({ status: 404, json: { error: `Nothing at ${relative}` } });
    }
    return route.continue();
  });
  await context.route('**/api/offline-files/check', async (route) => {
    const pins = (route.request().postDataJSON()?.pins ?? []) as unknown[];
    return route.fulfill({ json: { checkedAt: Date.now(), results: pins.map(() => ({ status: 'current' })) } });
  });
}


/** Two frames painted, then every finite animation and transition (dialogs' and forms' fade-in) finished. */
export const paintedAndStill = (page: Page) => page.evaluate(async () => {
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  type Running = { effect: { getComputedTiming(): { iterations?: number } } | null; finished: Promise<unknown>; timeline: object | null };
  const animations: Running[] = (document as unknown as { getAnimations(): Running[] }).getAnimations();
  // One driven by scrolling (a table's edge fade) never finishes: only time-driven ones end.
  const finite = animations.filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity
    && (!animation.timeline || animation.timeline.constructor.name === 'DocumentTimeline'));
  await Promise.all(finite.map((animation) => animation.finished.catch(() => undefined)));
});

/** A PNG as WebP `width` pixels wide, encoded by the browser (no image tools needed). */
export async function webp(page: Page, png: Buffer, width: number, out: string) {
  await page.setContent('<!doctype html><body></body>');
  const data = await page.evaluate(async ({ source, width }) => {
    const image = new Image();
    image.src = source;
    await image.decode();
    const canvas = Object.assign(document.createElement('canvas'), { width, height: Math.round(image.height * width / image.width) });
    const context = canvas.getContext('2d')!;
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/webp', 0.86).split(',')[1]!;
  }, { source: `data:image/png;base64,${png.toString('base64')}`, width });
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, Buffer.from(data, 'base64'));
}
