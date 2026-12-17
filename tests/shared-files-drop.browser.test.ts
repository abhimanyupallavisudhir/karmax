import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Browser } from 'playwright';
import { launchChromium } from './helpers/browser.js';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';

// An upload-only link's drop page (wiki features/project-files § Sharing,
// planned/files-drive C3b), signed out: a big file goes in resumable parts,
// on through a dropped connection; the page reloaded mid-upload shows what
// didn't finish, and choosing the same file again goes on from what the
// server has, to ✓ Uploaded — every byte in the link's folder. Real
// Chromium, real gateway, real restic data. Screens land in design/files/
// when SHOTS=1.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'files') : '';
const MiB = 1024 * 1024;
const within = <T>(promise: Promise<T>, what: string, ms = 30_000) => Promise.race([promise,
  new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what}: not within ${ms} ms`)), ms))]);

it('drops a big file through an upload link: interrupted, reloaded, resumed, done', async () => {
  const f = await projectFilesFixture(cleanups);
  const organizationId = f.project.organizationId!;
  await f.store.setOrganizationMembership(organizationId, 'alice', 'owner');
  const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
  const admin = (await f.tokens.mintPrincipal('user:alice', capsOf('administrator') as string[], undefined, undefined, organizationId)).token;
  const call = (method: string, route: string, token: string, body: unknown) => fetch(`${f.server.url}${route}`,
    { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((response) => response.json() as Promise<any>);
  await call('PUT', `/api/organizations/${organizationId}/conversation-sharing`, admin, { enabled: true });
  const made = await call('POST', `/api/projects/${f.project.id}/file-shares?path=site/data/raw/pages`, maintainer, { kind: 'upload' });
  const url = made.links.find((link: any) => link.kind === 'upload').url as string;

  const local = fs.mkdtempSync(path.join(os.tmpdir(), 'drop-page-'));
  cleanups.push(() => fs.rmSync(local, { recursive: true, force: true }));
  const source = path.join(local, 'a.txt');
  fs.writeFileSync(source, crypto.randomBytes(36 * MiB + 321));
  const small = path.join(local, 'note.txt');
  fs.writeFileSync(small, 'hello\n');
  const sha = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');

  // A guest: no sign-in, a browser of its own.
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 900, height: 700 } });
  cleanups.push(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const shoot = async (name: string) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `${name}.png`) }); } };
  const parts: number[] = [];
  const posts: string[] = [];
  page.on('request', (request) => { if (request.method() === 'POST' && request.url().includes('/uploads')) posts.push(request.url()); });
  let dropped = false, reached!: () => void;
  const hanging = new Promise<void>((resolve) => { reached = resolve; });
  await page.route('**/api/shared-files/*/uploads/*', async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    parts.push(Number(route.request().headers()['upload-offset']));
    // The second part's connection drops (the page goes on by itself); the third never gets an answer (the page goes away).
    if (parts.length === 2 && !dropped) { dropped = true; return route.abort('connectionreset'); }
    if (parts.length === 3) { reached(); return; }
    return route.continue();
  });

  await page.goto(`${f.server.url}${url}`);
  await page.locator('.shared-drop-title', { hasText: 'pages' }).waitFor();
  const input = page.locator('.shared-drop-zone input[type="file"]');
  await input.setInputFiles([source, small]);
  // The small one goes in one request, beside a name already there: it gets its own.
  await page.locator('.shared-drop-file.done', { hasText: 'note.txt' }).waitFor();
  // The big one: through the dropped connection, on to the part that never answers.
  await within(hanging, 'the part after the dropped one');
  const row = page.locator('.shared-drop-file', { hasText: 'a.txt' });
  expect(await row.locator('progress').evaluate((bar) => (bar as unknown as { value: number }).value)).toBeGreaterThan(0);
  await shoot('share-drop-progress');
  expect(parts.slice(0, 3)).toEqual([0, 8 * MiB, parts[2]]);
  expect(parts[2]).toBeGreaterThanOrEqual(8 * MiB); // after the drop, from what the server kept

  // Reloaded mid-upload: the page says what didn't finish; choosing it again goes on from the server's offset.
  await page.unroute('**/api/shared-files/*/uploads/*');
  const resumed: number[] = [];
  page.on('request', (request) => { if (request.method() === 'PATCH') resumed.push(Number(request.headers()['upload-offset'])); });
  await page.reload();
  const waiting = page.locator('.shared-drop-file.waiting', { hasText: 'a.txt' });
  await waiting.waitFor();
  expect(await waiting.locator('.shared-drop-state').innerText()).toBe('Didn’t finish · choose it again to go on');
  await shoot('share-drop-resume');
  const before = posts.length;
  await page.locator('.shared-drop-zone input[type="file"]').setInputFiles(source);
  const done = page.locator('.shared-drop-file.done', { hasText: 'a.txt' });
  await done.waitFor({ timeout: 60_000 });
  // a.txt is taken in that folder (the guest can't see it): never replaced, and the page never says what it was saved as.
  expect(await done.locator('.shared-drop-state').innerText()).toBe('Uploaded');
  expect(await page.locator('body').innerText()).not.toContain('(1)');
  await shoot('share-drop-done');
  expect(posts.length).toBe(before); // the same upload, not a new one
  expect(resumed[0]).toBeGreaterThanOrEqual(parts[2]!);
  expect(await page.evaluate(() => localStorage.getItem('tavya.dropUploads.v1'))).toBeNull();

  const read = async (where: string) => Buffer.from(await (await f.get(where, maintainer, true)).arrayBuffer());
  expect(sha(await read('site/data/raw/pages/a (1).txt'))).toBe(sha(fs.readFileSync(source)));
  expect((await read('site/data/raw/pages/a.txt')).toString()).toBe('alpha\n');
  expect((await read('site/data/raw/pages/note.txt')).toString()).toBe('hello\n');
  // Reloaded again, nothing is left to resume.
  await page.reload();
  await page.locator('.shared-drop-title').waitFor();
  await page.waitForTimeout(300);
  expect(await page.locator('.shared-drop-file').count()).toBe(0);
  expect(errors).toEqual([]);
}, 180_000);
