// Where a file attached to a message goes (wiki features/message-attachments):
// one that fits the message's limits travels with it, as always; one over
// them (above 25 MB, the 9th file, or past 50 MB in all) is uploaded into the
// project's Files and the message carries a reference. Nobody meets a cap.
// Run: node web/message-attachment-route.test.cjs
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
const constant = (name) => eval(`(${src.match(new RegExp(`const ${name} = ([^;]*);`))[1]})`);

let passed = 0, failed = 0;
const ok = (condition, message) => { if (condition) passed++; else { failed++; console.error('FAIL:', message); } };

const MB = 1024 * 1024;
global.INLINE_FILE_LIMITS = constant('INLINE_FILE_LIMITS');
global.INLINE_IMAGES_MAX = constant('INLINE_IMAGES_MAX');
eval(`global.keptInFiles = ${extractFn('keptInFiles')}`);
eval(`global.attachmentRoute = ${extractFn('attachmentRoute')}`);

// The limits are the server's (src/store/attachments.ts).
const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'store', 'attachments.ts'), 'utf8');
const serverLimit = (name) => eval(server.match(new RegExp(`export const ${name} = ([^;]*);`))[1]);
ok(INLINE_FILE_LIMITS.bytes === serverLimit('MAX_FILE_BYTES'), 'the per-file limit is the server\'s');
ok(INLINE_FILE_LIMITS.files === serverLimit('MAX_FILES_PER_MESSAGE'), 'the file count is the server\'s');
ok(INLINE_FILE_LIMITS.total === serverLimit('MAX_FILES_BYTES_PER_MESSAGE'), 'the message total is the server\'s');
ok(INLINE_IMAGES_MAX === serverLimit('MAX_IMAGES_PER_MESSAGE'), 'the image count is the server\'s');

// attachmentRoute: size against what already travels with the message.
const refs = (...sizes) => sizes.map((bytes, i) => ({ id: `f${i}`, name: `f${i}`, bytes }));
ok(attachmentRoute(1, []) === 'inline', 'a small file travels with the message');
ok(attachmentRoute(25 * MB, []) === 'inline', 'exactly 25 MB still does');
ok(attachmentRoute(25 * MB + 1, []) === 'data', 'over 25 MB goes into Files');
ok(attachmentRoute(2 * 1024 * MB, []) === 'data', 'a 2 GB file goes into Files');
ok(attachmentRoute(20 * MB, refs(20 * MB, 10 * MB)) === 'inline', '50 MB in all still travels');
ok(attachmentRoute(20 * MB + 1, refs(20 * MB, 10 * MB)) === 'data', 'one pushing the message past 50 MB goes into Files');
ok(attachmentRoute(1, refs(1, 1, 1, 1, 1, 1, 1)) === 'inline', 'the 8th file travels');
ok(attachmentRoute(1, refs(1, 1, 1, 1, 1, 1, 1, 1)) === 'data', 'the 9th goes into Files');
ok(keptInFiles({ id: 'x', data: { path: 'Attachments/2026-12-23/a.bin' } }) && !keptInFiles({ id: 'x' }), 'a reference is told from a file by its data path');

// attachToPrompt end to end, with the uploads stubbed: which way each file goes.
const sent = [];
global.document = { querySelectorAll: () => [] };
global.URL = { createObjectURL: () => 'blob:x', revokeObjectURL() {} };
global.toast = (message) => sent.push({ toast: message });
global.IMAGE_LIMIT_BYTES = 5 * MB;
global.compactImage = async (file) => file.compactTo ? { ...file, size: file.compactTo } : file;
global.postAttachment = async (kind, body, projectId) => { sent.push({ kind, name: body.name, projectId }); return { id: `${kind}-${body.name}`, name: body.name, bytes: body.size }; };
global.postAttachmentToData = async (body, projectId, upload) => {
  sent.push({ kind: 'data', name: body.name, projectId, bytes: upload.bytes });
  return { id: `data-${body.name}`, name: body.name, bytes: body.size, data: { projectId, path: `Attachments/2026-12-23/${body.name}` } };
};
global.paintUploadProgress = (upload, fraction) => { upload.progress = fraction; };
global.attachmentUploads = new WeakMap();
global.uploadsInFlight = new Set();
global.thumbs = new Map();
global.thumbSources = new Map();
eval(`global.aliasThumb = ${extractFn('aliasThumb')}`);
eval(`global.forgetThumb = ${extractFn('forgetThumb')}`);
global.attachmentUploadSeq = 0;
global.attachmentsSettled = constant('attachmentsSettled');
global.pendingAttachments = constant('pendingAttachments');
eval(`global.attachToPrompt = ${extractFn('attachToPrompt')}`);

(async () => {
  const images = [], files = [];
  const attach = (file) => attachToPrompt(file, { images, files, onChange() {}, projectId: Promise.resolve('p1') });
  const file = (name, size, type = 'application/octet-stream', extra = {}) => ({ name, size, type, ...extra });
  attach(file('notes.txt', 2 * 1024, 'text/plain'));
  attach(file('clip.mov', 300 * MB, 'video/quicktime'));
  attach(file('half.bin', 24 * MB));
  attach(file('half2.bin', 24 * MB));
  attach(file('tip.bin', 3 * MB)); // 2 KB + 48 MB + 3 MB > 50 MB
  attach(file('photo.png', 200 * 1024, 'image/png'));
  attach(file('scan.png', 40 * MB, 'image/png', { compactTo: 30 * MB })); // still over the image limit: a file, and a big one
  await attachmentsSettled(images);
  const way = Object.fromEntries(sent.filter((entry) => entry.kind).map((entry) => [entry.name, entry.kind]));
  ok(way['notes.txt'] === 'files', 'a small file is an ordinary attachment');
  ok(way['clip.mov'] === 'data', 'a 300 MB video goes into Files');
  ok(way['half.bin'] === 'files' && way['half2.bin'] === 'files', 'two 24 MB files travel with the message');
  ok(way['tip.bin'] === 'data', 'the file pushing it past 50 MB goes into Files');
  ok(way['photo.png'] === 'attachments', 'a picture is a picture');
  ok(way['scan.png'] === 'data', 'a picture over the image limit goes as a file, its original bytes into Files');
  ok(sent.find((entry) => entry.name === 'scan.png').bytes === 40 * MB, 'with its original bytes');
  ok(files.map((ref) => ref.name).join() === 'notes.txt,clip.mov,half.bin,half2.bin,tip.bin,scan.png', `the message's files in the order given (${files.map((ref) => ref.name)})`);
  ok(files.filter(keptInFiles).map((ref) => ref.name).join() === 'clip.mov,tip.bin,scan.png', 'the big ones as references');
  ok(images.length === 1, 'one picture');
  ok(!sent.some((entry) => entry.toast), `nothing refused (${sent.filter((entry) => entry.toast).map((entry) => entry.toast)})`);
  ok(sent.every((entry) => !entry.projectId || entry.projectId === 'p1'), 'all into the message\'s project');

  // Nine pictures: the 9th goes as a file (no cap met).
  sent.length = 0;
  const pics = [], picFiles = [];
  for (let i = 0; i < 9; i++) attachToPrompt(file(`p${i}.png`, 1024, 'image/png'), { images: pics, files: picFiles, onChange() {}, projectId: 'p1' });
  await attachmentsSettled(pics);
  ok(pics.length === 8 && picFiles.length === 1 && picFiles[0].name === 'p8.png', 'the 9th picture goes as a file');

  // A failed upload says why and leaves the rest.
  sent.length = 0;
  global.postAttachmentToData = async () => { throw new Error('Not enough storage: the organization’s storage quota is used up.'); };
  const quotaImages = [], quotaFiles = [];
  attachToPrompt(file('big.iso', 4 * 1024 * MB), { images: quotaImages, files: quotaFiles, onChange() {}, projectId: 'p1' });
  attachToPrompt(file('small.txt', 10, 'text/plain'), { images: quotaImages, files: quotaFiles, onChange() {}, projectId: 'p1' });
  await attachmentsSettled(quotaImages);
  ok(sent.some((entry) => entry.toast === 'Not enough storage: the organization’s storage quota is used up.'), 'the plain reason shows');
  ok(quotaFiles.map((ref) => ref.name).join() === 'small.txt', 'small files still work');

  // No tip promises a cap any more.
  ok(!/25 MB each|50 MB per message|larger than the 25 MB/.test(src), 'no "25 MB each, 50 MB per message" left in the console');

  console.log(`message attachment routing: ${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})().catch((error) => { console.error(error); process.exit(1); });
