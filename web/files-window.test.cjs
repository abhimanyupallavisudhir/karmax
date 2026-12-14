// A big folder's geometry (wiki features/project-files § Big folders):
// web/file-view.js's layoutOf, which places rows that are not drawn and moves
// the focus by arithmetic: where each row is, which rows a screen covers, the
// spacers' heights, and every key's target in List, Grid and Photos.
const assert = require('node:assert/strict');
require('./file-view.js');
const FV = globalThis.KarmaxFileView;

// A list: 36 px rows, each but the first with a 1 px border above it.
const list = FV.layoutOf([{ start: 0, count: 100_000 }], { pitch: 36, b: 1 });
assert.equal(list.n, 100_000);
assert.equal(list.top(0), 0);
assert.equal(list.bottom(0), 35, 'the first row has no border');
assert.equal(list.top(1), 35);
assert.equal(list.top(50_000), 50_000 * 36 - 1);
assert.equal(list.total, 100_000 * 36 - 1, 'the whole list, as drawn whole');
assert.equal(list.at(-500), 0);
assert.equal(list.at(36 * 1000 + 10), 1000);
assert.equal(list.at(1e12), 99_999);
assert.deepEqual(list.span(0, 820), [0, 23]);
// A spacer for rows 0..10 is their height less the first row's missing border; later ones are whole rows.
assert.equal(list.gapHeight(0, 10), 359);
assert.equal(list.gapHeight(10, 20), 360);
// Keys.
assert.equal(list.move(5, 'down'), 6);
assert.equal(list.move(5, 'up'), 4);
assert.equal(list.move(0, 'up'), 0, 'at the top: stays');
assert.equal(list.move(99_999, 'down'), 99_999, 'at the end: stays');
assert.equal(list.move(5, 'home'), 0);
assert.equal(list.move(5, 'end'), 99_999);
assert.equal(list.move(-1, 'down'), 0, 'from nothing: the first');
assert.equal(list.move(-1, 'up'), 99_999, 'from nothing, upwards: the last');
assert.equal(list.move(0, 'pageDown', 600), 15, 'the farthest row within a screen (600 px, less a row)');
assert.equal(list.move(15, 'pageUp', 600), 0);
assert.equal(list.move(99_990, 'pageDown', 600), 99_999);
assert.equal(list.move(3, 'pageDown', 20), 4, 'a screen smaller than a row: one row');

// A grid: 6 per row, 154.5 px tiles plus 10 px gaps.
const grid = FV.layoutOf([{ start: 0, count: 100 }], { cols: 6, pitch: 164.5, gap: 10 });
assert.equal(grid.total, 17 * 164.5 - 10);
assert.equal(grid.top(7), 164.5);
assert.equal(grid.bottom(7), 164.5 * 2 - 10);
assert.deepEqual(grid.span(170, 300), [6, 12], 'whole rows');
assert.equal(grid.gapHeight(2, 5), 3 * 164.5 - 10, 'a spacer gets the grid gap after it');
assert.equal(grid.move(7, 'down'), 13);
assert.equal(grid.move(7, 'up'), 1);
assert.equal(grid.move(7, 'next'), 8);
assert.equal(grid.move(7, 'prev'), 6);
assert.equal(grid.move(91, 'down'), 97, 'into the short last row, same column');
assert.equal(grid.move(95, 'down'), 99, 'past the short last row: its last tile');
assert.equal(grid.move(98, 'down'), 99, 'the last row: the last tile');
assert.equal(grid.move(2, 'up'), 0, 'the first row: the first tile');
assert.equal(grid.move(2, 'pageDown', 600), 14, 'two rows down fit in 600 px less a tile');
assert.equal(grid.rowEnd(97), 100);

// Photos: days of 10, 3 and 8, 4 per row, a 35.5 px heading each.
const photos = FV.layoutOf([{ start: 0, count: 10 }, { start: 10, count: 3 }, { start: 13, count: 8 }], { cols: 4, pitch: 100, gap: 4, chrome: 35.5 });
assert.deepEqual(photos.tops, [0, 35.5 + 300 - 4, 2 * 35.5 + 400 - 8]);
assert.equal(photos.top(0), 35.5);
assert.equal(photos.top(9), 35.5 + 200);
assert.equal(photos.top(10), photos.tops[1] + 35.5);
assert.equal(photos.total, 3 * 35.5 + 600 - 12);
assert.equal(photos.at(photos.tops[1] + 40), 10, 'the second day');
assert.equal(photos.at(photos.tops[1] + 1), 10, 'its heading belongs to its first row');
assert.deepEqual(photos.where(15), { g: 2, r: 0, c: 2 });
assert.equal(photos.move(5, 'down'), 9, 'the short row below: its last tile');
assert.equal(photos.move(9, 'down'), 11, 'the next day, same column');
assert.equal(photos.move(3, 'down'), 7);
assert.equal(photos.move(7, 'down'), 9, 'last row of the day is short');
assert.equal(photos.move(11, 'up'), 9, 'the day above: its last row, same column (short: its last)');
assert.equal(photos.move(10, 'up'), 8);
assert.equal(photos.move(12, 'down'), 15);
assert.equal(photos.move(13, 'up'), 10, 'the day above: one short row');
assert.equal(photos.move(20, 'down'), 20, 'the end');
assert.equal(photos.move(0, 'pageDown', 500), 10, 'farthest within the screen, across a heading, same column');

// Nothing shown.
const none = FV.layoutOf([], { pitch: 36 });
assert.equal(none.n, 0);
assert.equal(none.move(-1, 'down'), -1);
assert.deepEqual(none.span(0, 100), [0, 0]);

console.log('files-window ok');
