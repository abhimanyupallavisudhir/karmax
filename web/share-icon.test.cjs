// Share — every button that makes or shows a public link, and the selection
// menu's system share sheet — is ONE glyph, iOS's square and arrow up (an
// arrow leaving a box whose top stops short of it), defined once in
// web/file-view.js GLYPHS. A chain link is not Share. Files' Upload sits beside
// Share, so it must not be an arrow up to a bar (it read as Share): a cloud,
// also defined once there (the public drop box draws it without the console).
// Run: node web/share-icon.test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const ROOT = path.join(WEB, '..');
const read = (file) => fs.readFileSync(path.join(WEB, file), 'utf8');
const context = vm.createContext({});
context.globalThis = context;
vm.runInContext(read('file-view.js'), context);
vm.runInContext(read('selection-share.js'), context);
const FV = context.KarmaxFileView;
const paths = (markup) => [...String(markup).matchAll(/<path d="([^"]+)"/g)].map((m) => m[1]);
const app = read('app.js');

// The glyph: a shaft up the middle, its head, and a box open at the top.
const share = paths(FV.GLYPHS.share);
assert.equal(share.length, 3, 'Share is a shaft, a head and a box');
assert.match(share[0], /^M12 3v12$/, 'the arrow rises from inside the box');
assert.match(share[1], /^m8 7 4-4 4 4$/, 'with its head at the top');
assert.match(share[2], /^M8 10H7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7a2 2 0 0 0-2-2h-1$/,
  'the box has shoulders and an open top where the arrow leaves it');
assert.deepEqual(paths(FV.ICONS.share), share, 'Files\' Share is the glyph');
assert.match(FV.ICONS.share, /width="15"/, 'at the toolbar size');

// One definition: the selection menu draws the same paths, and the console takes Files' icon.
assert.deepEqual(paths(context.TavyaSelection.ICONS.share), share, 'the selection menu\'s Share is the same glyph');
assert.match(app, /^\s*share: globalThis\.KarmaxFileView\?\.ICONS\.share \?\? '',$/m, 'app.js ICON.share is web/file-view.js\'s');
for (const [label, pattern] of [
  ['Files toolbar Share', /id="files-share"[^\n]*\$\{FV\.ICONS\.share\}/],
  ['Review artifact Share', /data-share title="Share a public link">\$\{ICON\.share\}/],
  ['Share conversation', /id="share-task-conversation"[^\n]*\$\{ICON\.share\}/],
  ['Review app Share', /share\.innerHTML = `\$\{ICON\.share\}<span>Share<\/span>`/],
]) assert.match(app, pattern, `${label} uses ICON.share`);

// No chain link is drawn anywhere a person sees: the console, extension, desktop and phone shells.
const CHAIN = /a5 5 0 0 0 7\.5|a5 5 0 0 0-7\.1|7\.07 7\.07|7\.54\.54|M9 17H7A5 5 0 0 1 7 7h2/;
const sources = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []).flatMap((entry) => {
  const full = path.join(dir, entry.name);
  if (entry.isDirectory()) return ['node_modules', 'vendor', 'brand', 'build', 'dist'].includes(entry.name) ? [] : sources(full);
  return /\.(?:js|cjs|mjs|html|css|svg)$/.test(entry.name) && !entry.name.endsWith('.test.cjs') ? [full] : [];
});
for (const file of ['web', 'browser-extension', 'desktop/src', 'mobile/www'].flatMap((dir) => sources(path.join(ROOT, dir)))) {
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), CHAIN, `${path.relative(ROOT, file)} draws a chain link`);
}

// Upload beside Share: a cloud, sharing no stroke with Share and not an arrow up to a bar.
assert.match(app, /^\s*upload: svg\(FV\?\.GLYPHS\.upload \?\? ''\),$/m, 'Files\' Upload (FM_ICON.upload) is web/file-view.js\'s glyph');
const upload = paths(FV.GLYPHS.upload);
assert.ok(upload.length, 'GLYPHS.upload found');
assert.ok(upload.some((d) => /A7 7 0 1 1/.test(d)), 'Upload is a cloud');
for (const d of upload) assert.ok(!share.includes(d), `Upload shares a stroke with Share: ${d}`);
assert.ok(!upload.some((d) => /^M\d+ 21h\d+$/.test(d)), 'Upload is not an arrow up to a bar');

console.log('share-icon: ok');
