// Big files into data go as resumable uploads (tus 1.0): parts sized to the
// connection, resumed from what the server has after a drop, a pause or a
// reload (wiki features/project-files § Resumable uploads).
// Run: node web/files-resumable-upload.test.cjs
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

function extractFn(name) {
  const start = src.search(new RegExp(`(?:async )?function ${name}\\(`));
  if (start < 0) throw new Error(`${name} not found`);
  const body = src.indexOf(') {', start) + 2;
  let depth = 0;
  for (let index = body; index < src.length; index++) {
    if (src[index] === '{') depth++;
    else if (src[index] === '}' && --depth === 0) return src.slice(start, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

let passed = 0, failed = 0;
const ok = (condition, message) => { if (condition) passed++; else { failed++; console.error('FAIL:', message); } };

const storage = new Map();
global.localStorage = { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) };
global.window = { addEventListener() {}, removeEventListener() {} };
global.navigator = { onLine: true };
global.btoa = (s) => Buffer.from(s, 'binary').toString('base64');
global.performance = { now: () => clock };
let clock = 0;
global.filesViewQuery = (view, lead = '&') => (view ? `${lead}branch=${view.split(':')[1]}` : '');
global.encodeURIComponent = encodeURIComponent;
global.fileReadable = async () => true;
// The engine (web/resumable-upload.js), then the console's use of it (web/app.js).
require('vm').runInThisContext(fs.readFileSync(path.join(__dirname, 'resumable-upload.js'), 'utf8'));
global.RESUMABLE = globalThis.KarmaxResumable;
for (const constant of ['RESUMABLE_MIN', 'RESUMABLE_STORE', 'resumableRecords', 'rememberResumable', 'forgetResumable'])
  eval(src.match(new RegExp(`const ${constant} = [^;]*;`))[0].replace('const ', 'global.'));
for (const name of ['resumableWanted', 'resumableKey', 'sendResumable']) eval(`global.${name} = ${extractFn(name)}`);
const { PART: RESUMABLE_PART, metadataHeader: uploadMetadataHeader, nextPartSize, retryable: resumableRetryable } = RESUMABLE;

const MiB = 1024 * 1024;
const fileOf = (size, name = 'clip.mp4') => ({ size, name, lastModified: 7, slice: (a, b) => ({ start: a, end: b, size: b - a }) });

// Which uploads are resumable: big ones going into data; never a task's world, never Git.
ok(resumableWanted({ file: fileOf(RESUMABLE_MIN), plan: { keep: 'data', fixed: true }, keep: 'git' }, ''), 'a big file inside data');
ok(resumableWanted({ file: fileOf(RESUMABLE_MIN), plan: { keep: 'data' }, keep: 'data' }, 'branch:x'), 'a big file kept as data');
ok(!resumableWanted({ file: fileOf(RESUMABLE_MIN - 1), plan: { keep: 'data', fixed: true } }, ''), 'a small one goes in one request');
ok(!resumableWanted({ file: fileOf(RESUMABLE_MIN), plan: { keep: 'git' }, keep: 'git' }, ''), 'Git keeps its one-request path');
ok(!resumableWanted({ file: fileOf(RESUMABLE_MIN), plan: { keep: 'data', fixed: true } }, 'task:12'), 'a task’s world keeps its one-request path');

// Metadata as tus encodes it (UTF-8 names too).
ok(uploadMetadataHeader({ path: 'a/b.mp4', filename: 'é.mp4' }) === `path ${Buffer.from('a/b.mp4').toString('base64')},filename ${Buffer.from('é.mp4').toString('base64')}`, 'Upload-Metadata is key base64 pairs');

// Parts last about RESUMABLE_PART.seconds at the rate just seen, within bounds.
ok(nextPartSize(8 * MiB, 1000) === RESUMABLE_PART.max || nextPartSize(8 * MiB, 1000) === Math.min(RESUMABLE_PART.max, 8 * MiB * RESUMABLE_PART.seconds), 'a fast part makes the next bigger');
ok(nextPartSize(8 * MiB, 200_000) === RESUMABLE_PART.min, 'a slow one never goes below the least');
ok(nextPartSize(1024 * MiB, 100) === RESUMABLE_PART.max, 'nor above the most');
ok(nextPartSize(8 * MiB, 4000) % MiB === 0, 'whole MiB');

ok([0, 408, 423, 429, 500, 502, 503, 504].every(resumableRetryable) && ![400, 403, 404, 409, 410, 413, 415, 507].some(resumableRetryable), 'which failures retry');

// A fake server: offsets, drops, a busy answer, 409 on a stale offset.
function server({ dropAt = [], busyOnce = false } = {}) {
  const uploads = new Map();
  const log = [];
  let busy = busyOnce;
  const request = async (method, url, { headers = {}, body, onProgress } = {}) => {
    log.push(`${method} ${headers['upload-offset'] ?? ''}`.trim());
    const header = (values) => (name) => values[name.toLowerCase()] ?? null;
    if (method === 'POST') {
      const id = `u${uploads.size + 1}`;
      uploads.set(id, { size: Number(headers['upload-length']), offset: 0, metadata: headers['upload-metadata'] });
      return { status: 201, header: header({ location: `/api/projects/p/files/uploads/${id}` }) };
    }
    const upload = uploads.get(url.split('/').pop());
    if (!upload) return { status: 404, header: header({}) };
    if (method === 'HEAD') return { status: 200, header: header({ 'upload-offset': String(upload.offset), 'upload-length': String(upload.size) }) };
    if (method === 'PATCH') {
      if (busy) { busy = false; return { status: 423, header: header({}) }; }
      if (Number(headers['upload-offset']) !== upload.offset) return { status: 409, header: header({ 'upload-offset': String(upload.offset) }) };
      const drop = dropAt.find((at) => at > upload.offset && at < upload.offset + body.size);
      clock += 1000;
      if (drop !== undefined) {
        dropAt.splice(dropAt.indexOf(drop), 1);
        onProgress?.(drop - upload.offset);
        upload.offset = drop; // what arrived is kept
        return { status: 0, header: header({}) };
      }
      onProgress?.(body.size);
      upload.offset += body.size;
      return { status: 204, header: header({ 'upload-offset': String(upload.offset) }) };
    }
    return { status: 405, header: header({}) };
  };
  return { request, uploads, log };
}

(async () => {
  // Through two drops and a busy answer, from where the server is each time.
  const fake = server({ dropAt: [3 * MiB, 20 * MiB], busyOnce: true });
  const item = { file: fileOf(40 * MiB), plan: { keep: 'data', fixed: true } };
  const seen = [];
  const id = await sendResumable('p', '', item, 'site/data/clip.mp4', { request: fake.request, onProgress: (at) => seen.push(at), retryMs: 1 });
  ok(id === 'u1', 'the upload completes');
  ok(fake.uploads.get('u1').offset === 40 * MiB, 'every byte arrived');
  ok(fake.log.filter((line) => line.startsWith('POST')).length === 1, 'made once');
  ok(fake.log.filter((line) => line === 'HEAD').length >= 2, 'after each drop it asks where the server is');
  ok(seen.every((at, i) => i === 0 || at >= seen[i - 1] || at === seen.filter((x) => x <= at).pop()), 'progress never runs past what is sent');
  ok(Math.max(...seen) === 40 * MiB, 'progress reaches the end');
  const sent = fake.log.filter((line) => line.startsWith('PATCH')).map((line) => Number(line.split(' ')[1]));
  ok(sent.includes(3 * MiB) && sent.includes(20 * MiB), 'parts resume at the offsets the server kept');
  ok(fake.uploads.get('u1').metadata.includes(`path ${Buffer.from('site/data/clip.mp4').toString('base64')}`), 'it says where the file goes');
  ok(resumableRecords().length === 1, 'a finished upload is remembered until a change writes it');
  ok((await sendResumable('p', '', item, 'site/data/clip.mp4', { request: fake.request, retryMs: 1 })) === 'u1'
    && fake.log.filter((line) => line.startsWith('POST')).length === 1, 'sent again, it is the same finished upload');
  forgetResumable(resumableKey('p', '', 'site/data/clip.mp4', item.file));

  // A reload: the same file into the same place resumes the upload the page started.
  const again = server({ dropAt: [5 * MiB] });
  let failedOnce = false;
  try { await sendResumable('p', '', item, 'site/data/clip.mp4', { request: async (...args) => { const answer = await again.request(...args); if (answer.status === 0) throw Object.assign(new Error('gone'), { reload: true }); return answer; }, retryMs: 1 }); }
  catch (error) { failedOnce = error.reload === true; }
  ok(failedOnce, 'the page went away mid-upload');
  ok(resumableRecords().length === 1 && resumableRecords()[0].location.endsWith('/u1'), 'what it started is remembered');
  await sendResumable('p', '', item, 'site/data/clip.mp4', { request: again.request, retryMs: 1 });
  ok(again.log.filter((line) => line.startsWith('POST')).length === 1 && again.log.includes(`PATCH ${5 * MiB}`), 'the next page resumes it from the server’s offset');
  ok(again.uploads.get('u1').offset === 40 * MiB, 'and finishes it');

  // Paused: no part is sent until resumed; then it goes on from where it was.
  const paused = server();
  const control = { paused: true };
  let done = false;
  const going = sendResumable('p', '', { ...item, file: fileOf(20 * MiB, 'b.bin') }, 'site/data/b.bin', { request: paused.request, control, retryMs: 1 }).then(() => { done = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  ok(!done && !paused.log.some((line) => line.startsWith('PATCH')), 'nothing is sent while paused');
  control.paused = false; control.resume?.();
  await going;
  ok(done && paused.uploads.get('u1').offset === 20 * MiB, 'resumed, it finishes');

  // Refused (no room, no permission): it stops, saying why.
  const refusing = async (method) => method === 'POST' ? { status: 507, header: () => null, json: { error: 'Not enough storage' } } : { status: 404, header: () => null };
  let refused;
  try { await sendResumable('p', '', { ...item, file: fileOf(20 * MiB, 'c.bin') }, 'site/data/c.bin', { request: refusing, retryMs: 1 }); }
  catch (error) { refused = error; }
  ok(refused?.status === 507 && /storage/.test(refused.message), 'a refusal stops it with the server’s reason');

  // Cancelled: it stops at once.
  const cancelling = server();
  const abort = new AbortController();
  abort.abort();
  let cancelled;
  try { await sendResumable('p', '', { ...item, file: fileOf(20 * MiB, 'd.bin') }, 'site/data/d.bin', { request: cancelling.request, signal: abort.signal, retryMs: 1 }); }
  catch (error) { cancelled = error; }
  ok(cancelled?.cancelled === true, 'a cancel stops it');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
