// electron-builder afterPack: each platform's own additions — tavya in Finder on a Mac (scripts/finder.cjs), tavya in
// File Explorer on Windows (scripts/explorer.cjs). Each does nothing on the other platforms.
'use strict';
const finder = require('./finder.cjs');
const explorer = require('./explorer.cjs');

module.exports = async function afterPack(context) {
  await finder(context);
  await explorer(context);
};
