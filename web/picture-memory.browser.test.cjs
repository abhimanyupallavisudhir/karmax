// A console tab must not hold a phone photo at full size to show it small, nor
// copy and draw a whole conversation to make a Screenshot card of it (task
// #1878: "Aw, Snap!" on a phone attaching a camera photo, and on a laptop
// taking a screenshot of a selection). A browser decodes all of a picture to
// show it at any size: a 12 MP photo is ~48 MB of pixels per copy, in the
// renderer and again in the GPU process, and the old console made one for the
// chip, one for the sent message, one for every photo in the conversation and
// one to re-encode an over-limit photo at full size. The card copied every
// node of the selection with its computed style and rasterised all of it,
// for a card that shows its first 4000 px.
//
// What this checks, in the shipped console against the fake API:
//   · attaching a 12 MP photo over the image limit: no picture in the page is
//     ever decoded at more than a thumbnail's size, and the photo sent is at
//     most 3072 px on its longer side (and under the limit), not refused;
//   · a Screenshot of a long selection: what the library copies and draws is
//     the part the card shows, and each picture in it is no larger than it is
//     drawn.
// Memory itself (renderer and GPU resident set) is measured by
// benchmarks/console-memory.cjs; these are the causes it found, made checkable.
// Run: node web/picture-memory.browser.test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fakeConsole, launch, taskView, conversationWindowApi } = require('../tests/helpers/fake-console.cjs');

const ORIGIN = 'https://tavya.io';
const TABLE = `| | Search impressions/day | Search clicks/day | Mail impressions/day | Mail clicks/day |
|---|--:|--:|--:|--:|
| 2 Oct – 16 Oct (before the redesign) | ≈ 3,800 | ≈ 55 | ≈ 70 | ≈ 3 |
| 1–14 Nov | 42 | 5.1 | ≈ 210 | ≈ 9 |
| **15–21 Nov** | **58** | **6.2** | **243** | **≈ 12** |`;
const CODE = ['```ts', ...Array.from({ length: 30 }, (_, i) => `export function step${i}(input: Record<string, number>): number { return Object.values(input).reduce((a, b) => a + b * ${i}, 0); }`), '```'].join('\n');
const PROSE = 'Search still has not recovered, and the newsletter now brings more visitors than search does. I pulled these numbers from both dashboards just now. ';

/** A 4032×3024 JPEG (a 12 MP phone camera's size), 8 MB: over the 5 MB image limit, under it at 3072 px. */
async function cameraPhoto(browser) {
  const page = await browser.newPage();
  const base64 = await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(4032, 3024), context = canvas.getContext('2d');
    const image = context.createImageData(4032, 3024), d = image.data;
    let seed = 1;
    const noise = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296) * 48;
    for (let y = 0; y < 3024; y++) for (let x = 0; x < 4032; x++) {
      const o = (y * 4032 + x) * 4, n = noise();
      d[o] = (x / 16 + n) & 255; d[o + 1] = (y / 12 + n) & 255; d[o + 2] = ((x + y) / 28 + n) & 255; d[o + 3] = 255;
    }
    context.putImageData(image, 0, 0);
    const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.95 })).arrayBuffer());
    let text = '';
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(text);
  });
  await page.close();
  return Buffer.from(base64, 'base64');
}

/** A JPEG's width and height, from its frame header. */
function jpegSize(buffer) {
  for (let i = 2; i < buffer.length - 9;) {
    if (buffer[i] !== 0xFF) return null;
    const marker = buffer[i + 1], length = buffer.readUInt16BE(i + 2);
    if (marker >= 0xC0 && marker <= 0xC3) return { width: buffer.readUInt16BE(i + 7), height: buffer.readUInt16BE(i + 5) };
    i += 2 + length;
  }
  return null;
}

/** The console on a task whose conversation has `count` messages: tables, code, and a person's photo every 6th; `markdownPhoto`: agents show it in their text too. */
async function consoleWith(browser, { photo, count, profile, markdownPhoto = false }) {
  const context = await browser.newContext({ serviceWorkers: 'block', locale: 'en-US', timezoneId: 'UTC', ...profile });
  const project = { id: 'p', organizationId: 'o', name: 'Research', config: {} };
  const task = { id: 't', projectId: 'p', num: 1878, title: 'Weekly traffic report', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'waiting' } };
  const stored = new Map([['photo0', { body: photo, type: 'image/jpeg' }]]);
  const messages = [];
  for (let i = 0; i < count; i++) {
    const ts = Date.parse('2026-12-29T09:00:00Z') + i * 60_000;
    if (i % 6 === 0) messages.push({ id: `u${i}`, role: 'user', author: 'user:u', text: `Can you check these numbers (${i})?`, ts, images: [{ id: 'photo0', mediaType: 'image/jpeg', bytes: photo.length }] });
    else if (i % 6 === 1) messages.push({ id: `a${i}`, role: 'agent', text: `${PROSE.repeat(3)}\n\n${TABLE}\n\n${PROSE}`, ts });
    else if (i % 6 === 2) messages.push({ id: `a${i}`, role: 'agent', text: `The change:\n\n${CODE}${markdownPhoto ? '\n\n![the site after](screens/after.jpg)' : ''}`, ts });
    else messages.push({ id: `a${i}`, role: 'agent', text: `${PROSE.repeat(4)}\n\n- one point\n- another point with \`code\``, ts });
  }
  const followUp = { name: 'followUp', kind: 'signal', label: 'Send', enabled: true, args: [{ name: 'text' }] };
  const windowed = conversationWindowApi('t', () => taskView(task, { num: 1878, messages, stage: 'do', status: 'waiting', waitingFor: { kind: 'human', summary: 'Needs input' }, actions: [followUp] }));
  const uploads = [];
  await fakeConsole(context, { origin: ORIGIN, project, tasks: [task], api(p, request, url) {
    if (p === '/api/meta') return { siteName: 'tavya', hosted: true, consoleRevision: 'one', agent: { provider: 'mock' }, worldProviders: [] };
    if (p === '/api/tasks/t/events') return { events: [], turns: [], from: 0, seq: 0 };
    if (request.method() === 'POST' && p === '/api/attachments') {
      const id = `up${uploads.length + 1}`;
      // A File the page sends as it is reaches the route without its bytes: they are the photo's.
      const body = request.postDataBuffer() || photo;
      uploads.push({ id, body, type: request.headers()['content-type'], name: request.headers()['x-filename'] });
      stored.set(id, { body, type: request.headers()['content-type'] });
      return { id, mediaType: request.headers()['content-type'], bytes: body.length };
    }
    if (p.endsWith('/signal')) {
      const body = JSON.parse(request.postData());
      const message = { id: `m${messages.length}`, role: 'user', author: 'user:u', text: body.text, ts: Date.now(), images: body.images, files: body.files };
      messages.push(message);
      return { ok: true, message, role: 'do' };
    }
    return windowed(p, url);
  } });
  await context.route('https://cdn.jsdelivr.net/**', (route) => route.abort());
  const page = await context.newPage();
  // Every picture the page decodes, at the size it decoded it; and what the
  // Screenshot library is given to copy and draw, as it is given it.
  await page.addInitScript(() => {
    window.__drawn = [];
    let lib;
    Object.defineProperty(globalThis, 'modernScreenshot', { configurable: true, get: () => lib && new Proxy(lib, { get(target, key) {
      if (key !== 'domToBlob') return target[key];
      return (frame, options) => {
        const content = frame.querySelector('.shot-content');
        window.__drawn.push({ scale: options.scale, nodes: frame.querySelectorAll('*').length, laidOut: content.scrollHeight,
          pictures: [...frame.querySelectorAll('.shot-content img')].map((img) => {
            const box = img.getBoundingClientRect();
            return { width: img.naturalWidth, height: img.naturalHeight, drawn: Math.max(box.width, box.height) };
          }) });
        return target.domToBlob(frame, options);
      };
    } }), set: (value) => { lib = value; } });
    window.__decoded = [];
    document.addEventListener('load', (event) => {
      const img = event.target;
      if (img?.tagName === 'IMG' && img.naturalWidth) window.__decoded.push({ where: img.closest('[class]')?.className || '', width: img.naturalWidth, height: img.naturalHeight });
    }, true);
  });
  // A picture an agent cites (Markdown), read from its task's files: the photo.
  await page.route(`${ORIGIN}/api/projects/p/files/raw?*`, (route) => route.fulfill({ body: photo, contentType: 'image/jpeg' }));
  await page.route(`${ORIGIN}/api/attachments/*`, (route) => {
    const got = stored.get(decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop()));
    return got ? route.fulfill({ body: got.body, contentType: got.type }) : route.fulfill({ status: 404, body: '' });
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('crash', () => errors.push('the tab crashed'));
  context.setDefaultTimeout(60_000);
  await page.goto(`${ORIGIN}/org/research/tasks/1878`);
  await page.locator('#ck-thread .msg').first().waitFor();
  return { context, page, uploads, errors };
}

(async () => {
  const browser = await launch();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-picture-memory-'));
  try {
    const photo = await cameraPhoto(browser);
    assert.ok(photo.length > 5 * 1024 * 1024, `the photo is over the image limit (${photo.length})`);
    const file = path.join(dir, 'IMG_1878.jpg');
    fs.writeFileSync(file, photo);

    // ── A phone attaches a camera photo to a message, in a conversation with photos.
    {
      const phone = { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true };
      const { context, page, uploads, errors } = await consoleWith(browser, { photo, count: 36, profile: phone });
      // The conversation's own photos, as they come into view.
      await page.evaluate(() => [...document.querySelectorAll('#ck-thread .msg-images img')].at(-1).scrollIntoView({ block: 'center' }));
      await page.waitForFunction(() => [...document.querySelectorAll('#ck-thread .msg-images img')].some((img) => img.complete && img.naturalWidth));
      const box = page.locator('.followup-box');
      await box.locator('input[type=file]').setInputFiles(file);
      await page.waitForFunction(() => document.querySelector('.followup-box .img-chip, .followup-box .file-chip') && !document.querySelector('.followup-box [data-upload]'));
      await box.scrollIntoViewIfNeeded();
      await page.waitForFunction(() => [...document.querySelectorAll('.followup-box img')].every((img) => img.complete && img.naturalWidth));
      await box.locator('.followup-input').fill('Here it is');
      await box.locator('.followup-send').click();
      await page.waitForFunction(() => [...document.querySelectorAll('#ck-thread .msg')].some((msg) => msg.textContent.includes('Here it is')
        && [...msg.querySelectorAll('.msg-images img')].some((img) => img.complete && img.naturalWidth)));
      await page.waitForTimeout(300);

      // Sent as a picture, at most 3072 px and under the limit: not a 4032 px re-encode, not refused as too big.
      assert.equal(uploads.length, 1, 'one upload');
      const sent = jpegSize(uploads[0].body);
      assert.ok(uploads[0].type === 'image/jpeg' && sent, `a photo is sent as a JPEG (${uploads[0].type})`);
      assert.ok(Math.max(sent.width, sent.height) <= 3072 && sent.width / sent.height === 4032 / 3024, `sent at most 3072 px, its shape kept (${sent.width}×${sent.height})`);
      assert.ok(uploads[0].body.length <= 5 * 1024 * 1024, `and under the image limit (${uploads[0].body.length})`);
      const message = await page.evaluate(() => [...document.querySelectorAll('#ck-thread .msg')].find((msg) => msg.textContent.includes('Here it is')).querySelector('.msg-images a')?.getAttribute('href') || '');
      assert.match(message, /\/api\/attachments\/up1/, 'the message shows the picture, linking to it whole');

      // No picture in the page was decoded at more than a thumbnail's size: the chip, the sent message and the conversation's photos.
      const decoded = await page.evaluate(() => window.__decoded);
      assert.ok(decoded.length >= 3, `pictures were shown (${JSON.stringify(decoded)})`);
      const big = decoded.filter((img) => Math.max(img.width, img.height) > 480);
      assert.deepEqual(big, [], 'no picture decoded larger than a thumbnail (480 px)');
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── A laptop takes a Screenshot of a long selection, with tables, code and photos.
    {
      const laptop = { viewport: { width: 1536, height: 864 }, deviceScaleFactor: 1.25 };
      const { context, page, errors } = await consoleWith(browser, { photo, count: 60, profile: laptop, markdownPhoto: true });
      await page.evaluate(() => {
        const texts = [...document.querySelectorAll('#ck-thread .msg .msg-text')];
        const range = document.createRange();
        range.setStartBefore(texts[0].firstChild);
        range.setEndAfter(texts.at(-1).lastChild);
        texts[0].scrollIntoView({ block: 'start' });
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
      });
      await page.locator('.sel-menu:not([hidden]) [data-sel="shot"]').waitFor();
      const started = Date.now();
      await page.locator('.sel-menu [data-sel="shot"]').click();
      await page.locator('.shot-overlay .shot-view img').waitFor();
      const took = Date.now() - started;
      const [drawn] = await page.evaluate(() => window.__drawn);
      assert.ok(drawn, 'the card was drawn');
      // A card shows 4000 px of a selection: the rest is neither copied nor drawn.
      assert.ok(drawn.laidOut <= 6000, `what is drawn is what the card shows (${drawn.laidOut} px laid out)`);
      assert.ok(drawn.nodes < 2500, `…a bounded number of nodes copied with their styles (${drawn.nodes})`);
      // Each picture no larger than it is drawn (the 12 MP photo is drawn ~600 px wide).
      assert.ok(drawn.pictures.length >= 1, `the card shows pictures (${JSON.stringify(drawn.pictures)})`);
      for (const picture of drawn.pictures)
        assert.ok(Math.max(picture.width, picture.height) <= Math.ceil(picture.drawn * drawn.scale * 1.25) + 1, `a picture drawn at its drawn size (${JSON.stringify(picture)}, scale ${drawn.scale})`);
      assert.ok(took < 30_000, `the card took ${took} ms`);
      assert.deepEqual(errors, []);
      await context.close();
    }
    console.log('picture memory: ok');
  } finally {
    await browser.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exit(1); });
