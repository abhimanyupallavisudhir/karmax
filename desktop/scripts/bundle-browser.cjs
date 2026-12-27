// tavya's browser for the desktop app (src/plugins/tavya-browser.cjs): the repository's own launcher,
// src/relay/local-browser.mjs, with the extension's command code it runs (browser-extension/driver.js,
// lib/commands.js, policy.js, classify.js, keep-masked.js, sites.json), bundled into one dependency-free module inside the
// package, as scripts/build-cli.mjs bundles it into the tavya CLI. One source for both, never a copy:
// the output is ignored by Git and made again before every dist:* build (and the unit tests).
'use strict';
const path = require('node:path');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..', '..');
const out = path.join(__dirname, '..', 'src', 'relay', 'local-browser.bundle.mjs');
buildSync({
  entryPoints: [path.join(root, 'src', 'relay', 'local-browser.mjs')], outfile: out, bundle: true, platform: 'node', format: 'esm',
  target: 'node22', legalComments: 'none', logLevel: 'warning', absWorkingDir: root,
  banner: { js: '// Built by desktop/scripts/bundle-browser.cjs from src/relay/local-browser.mjs: edit that, not this.' },
});
console.log(`${path.relative(root, out)}: built`);
