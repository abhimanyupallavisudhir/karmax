// A long Review PDF opens from its first byte ranges, before the whole file
// has arrived: pdf.js (web/vendor/pdfjs, with web/pdf-view.js's options) on a
// console page reads it cross-origin from the artifact edge Worker running in
// workerd (tests/helpers/artifact-edge-workerd.ts). Reading the whole file is
// slowed, ranges are not, so a viewer that waits for the whole file shows page
// 1 only after it, and one that reads ranges shows it long before. On tavya.io
// pdf.js read 43 MB before page 1 until the Worker kept the whole answer's
// Content-Length (task #1319, 2026-12-08); a Node fixture server, as in
// tests/pdf-viewer.browser.test.ts, keeps it and could not tell.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { signArtifactEdgeToken } from '../src/edge/artifact-edge-token.js';
import { staticAssetHeaders } from '../src/gateway/static-assets.js';
import { largePdf, startArtifactEdge, type ArtifactEdgeServer } from './helpers/artifact-edge-workerd.js';

const web = path.join(import.meta.dirname, '..', 'web');
const KEY = Buffer.from(crypto.randomBytes(32)).toString('base64url');
const PAGES = 24;
const PDF = largePdf(PAGES); // ≈ 8.6 MB
const OBJECT = 'artifacts/o/p/t/review-1/long';
// 132 chunks of 64 KiB: the whole file takes ≈ 8 s, a range a few milliseconds.
const WHOLE_CHUNK_DELAY_MS = 60;

// As web/pdf-view.js opens a signed URL: page 1 drawn, and when.
const OPEN_PDF = `
const BASE = '/vendor/pdfjs/';
globalThis.openPdf = async (url) => {
  const pdfjs = await import(BASE + 'pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = BASE + 'pdf.worker.min.mjs';
  const doc = await pdfjs.getDocument({ url, cMapUrl: BASE + 'cmaps/', cMapPacked: true, standardFontDataUrl: BASE + 'standard_fonts/',
    wasmUrl: BASE + 'wasm/', iccUrl: BASE + 'iccs/', useWorkerFetch: false, enableXfa: false }).promise;
  const first = await doc.getPage(1);
  const viewport = first.getViewport({ scale: 1 });
  const canvas = document.createElement('canvas');
  canvas.width = viewport.width; canvas.height = viewport.height;
  document.body.append(canvas);
  await first.render({ canvasContext: canvas.getContext('2d'), viewport, canvas }).promise;
  return { at: Date.now(), pages: doc.numPages, length: (await doc.getDownloadInfo()).length };
};`;

let edge: ArtifactEdgeServer;
let browser: Awaited<ReturnType<typeof chromium.launch>>;
beforeAll(async () => {
  edge = await startArtifactEdge({ objects: { [OBJECT]: PDF }, key: KEY, origin: 'http://console.test', wholeChunkDelayMs: WHOLE_CHUNK_DELAY_MS });
  // The edge is on 127.0.0.1 here, the console page a routed public origin: Chrome's
  // private/local network checks would refuse that pairing, which tavya.io (both public) never makes.
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-features=BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights,LocalNetworkAccessChecks'] });
}, 60_000);
afterAll(async () => { await browser?.close(); edge?.close(); });

it('shows page 1 of a long PDF from byte ranges, before the whole file arrives', async () => {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  // The console's origin: a page and pdf.js's files with their real headers (the worker's own policy).
  await context.route('http://console.test/**', (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === '/') return route.fulfill({ headers: { 'content-type': 'text/html; charset=utf-8',
      'content-security-policy': `default-src 'self'; connect-src 'self' ${edge.url}; worker-src 'self'; img-src 'self' blob: data:` },
      body: '<!doctype html><title>console</title><script type="module" src="/open-pdf.mjs"></script>' });
    if (p === '/open-pdf.mjs') return route.fulfill({ headers: { 'content-type': 'text/javascript' }, body: OPEN_PDF });
    const file = path.join(web, p);
    if (!p.startsWith('/vendor/pdfjs/') || !fs.existsSync(file)) return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ headers: staticAssetHeaders(file, 'console.test'), body: fs.readFileSync(file) });
  });
  const page = await context.newPage();
  const answers: Array<{ status: number; range?: string }> = [];
  let wholeArrivedAt = Infinity;
  page.on('response', (response) => {
    if (!response.url().startsWith(edge.url)) return;
    answers.push({ status: response.status(), range: response.request().headers().range });
  });
  page.on('requestfinished', (request) => {
    if (request.url().startsWith(edge.url) && !request.headers().range) wholeArrivedAt = Math.min(wholeArrivedAt, Date.now());
  });
  await page.goto('http://console.test/');
  const url = `${edge.url}/${await signArtifactEdgeToken({ key: OBJECT, bytes: PDF.length, sha256: crypto.createHash('sha256').update(PDF).digest('hex'),
    type: 'application/pdf', disposition: 'inline', csp: "sandbox; default-src 'none'", name: 'long.pdf', expiresAt: Date.now() + 3_600_000 }, KEY)}/long.pdf`;

  const shown = await page.evaluate((source: string) => (globalThis as any).openPdf(source), url) as { at: number; pages: number; length: number };

  expect(shown.pages).toBe(PAGES);
  expect(shown.length).toBe(PDF.length);
  // pdf.js asked for ranges (the cross-reference table at the end first), and the edge answered them.
  expect(answers.filter((answer) => answer.range).length).toBeGreaterThan(0);
  expect(answers.filter((answer) => answer.range).every((answer) => answer.status === 206)).toBe(true);
  // Page 1 was on screen seconds before the whole file had arrived (if it ever did).
  expect(wholeArrivedAt - shown.at).toBeGreaterThan(2_000);
  await context.close();
}, 60_000);
