// Files' sort and dates (wiki features/project-files § Columns, sort and views):
// web/file-view.js's sortEntries, firstDir, photoEntries, formatModified and dayLabel.
const assert = require('node:assert/strict');
require('./file-view.js');
const FV = globalThis.KarmaxFileView;

const entries = [
  { name: 'b', kind: 'directory', modified: 5 },
  { name: 'file10.txt', kind: 'file', size: 10, modified: 3 },
  { name: 'file2.txt', kind: 'file', size: 300, modified: 9 },
  { name: 'link', kind: 'symlink' },
  { name: 'my-files', kind: 'directory', pinned: true },
  { name: 'a', kind: 'directory', modified: 7 },
];
const order = (sort) => FV.sortEntries(entries, sort).map((entry) => entry.name);
// Pinned first, then folders, then natural name order (file2 before file10).
assert.deepEqual(order(undefined), ['my-files', 'a', 'b', 'file2.txt', 'file10.txt', 'link']);
assert.deepEqual(order({ key: 'name', dir: -1 }), ['my-files', 'b', 'a', 'link', 'file10.txt', 'file2.txt']);
// What has no size or date goes last either way.
assert.deepEqual(order({ key: 'size', dir: -1 }), ['my-files', 'a', 'b', 'file2.txt', 'file10.txt', 'link']);
assert.deepEqual(order({ key: 'size', dir: 1 }), ['my-files', 'a', 'b', 'file10.txt', 'file2.txt', 'link']);
assert.deepEqual(order({ key: 'modified', dir: -1 }), ['my-files', 'a', 'b', 'file2.txt', 'file10.txt', 'link']);
assert.deepEqual(order({ key: 'modified', dir: 1 }), ['my-files', 'b', 'a', 'file10.txt', 'file2.txt', 'link']);
assert.deepEqual(entries.map((entry) => entry.name)[0], 'b', 'sorting copies, never reorders its input');
// A column first chosen: names A→Z, the newest and largest first.
assert.equal(FV.firstDir('name'), 1);
assert.equal(FV.firstDir('modified'), -1);
assert.equal(FV.firstDir('size'), -1);

// Photos: images and videos only, newest first, undated last.
const photos = FV.photoEntries([
  { name: 'old.jpg', kind: 'file', modified: 1 }, { name: 'clip.mp4', kind: 'file', modified: 5 },
  { name: 'notes.txt', kind: 'file', modified: 9 }, { name: 'undated.png', kind: 'file' }, { name: 'pics', kind: 'directory', modified: 9 }]);
assert.deepEqual(photos.map((entry) => entry.name), ['clip.mp4', 'old.jpg', 'undated.png']);

// Dates: today's time, Yesterday, a day; a Photos group per day.
const now = new Date(2026, 11, 9, 15, 0).getTime();
assert.match(FV.formatModified(new Date(2026, 11, 9, 9, 12).getTime(), now), /^Today /);
assert.equal(FV.formatModified(new Date(2026, 11, 8, 23, 59).getTime(), now), 'Yesterday');
assert.doesNotMatch(FV.formatModified(new Date(2026, 10, 2).getTime(), now), /2026/);
assert.match(FV.formatModified(new Date(2025, 10, 2).getTime(), now), /2025/);
assert.equal(FV.formatModified(undefined, now), '');
assert.equal(FV.dayLabel(new Date(2026, 11, 9, 1).getTime(), now), 'Today');
assert.equal(FV.dayLabel(new Date(2026, 11, 8, 1).getTime(), now), 'Yesterday');
assert.notEqual(FV.dayLabel(new Date(2026, 11, 6, 1).getTime(), now), FV.dayLabel(new Date(2026, 11, 5, 23).getTime(), now));
assert.equal(FV.dayLabel(undefined, now), 'Undated');
console.log('files-sort ok');
