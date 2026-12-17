// What a Mac release publishes (no Electron or Mac needed): npm test.
// desktop-v1.0.1 went out Linux-only because the DMG carried no notarization
// ticket and the release job published Linux alone after the Mac job failed.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const config = require('../electron-builder.config.cjs');
// A Windows checkout has CRLF line endings.
const workflow = fs.readFileSync(path.join(__dirname, '..', '..', '.github', 'workflows', 'desktop.yml'), 'utf8').replace(/\r\n/g, '\n');
const step = (name) => {
  const start = workflow.indexOf(`- name: ${name}\n`);
  assert.notEqual(start, -1, `desktop.yml has a step "${name}"`);
  const next = workflow.indexOf('\n      - ', start + 1);
  return { at: start, text: workflow.slice(start, next === -1 ? undefined : next) };
};

test('the DMG is signed, and kept out of latest-mac.yml (stapling changes it after its checksum)', () => {
  assert.equal(config.dmg.sign, true);
  assert.equal(config.dmg.writeUpdateInfo, false);
  // Squirrel.Mac updates from the zip, which stays in the update feed.
  assert.ok(config.mac.target.some((t) => t.target === 'zip'));
});

test('desktop.yml notarizes and staples the DMG before verifying it', () => {
  const notarize = step('Notarize and staple the DMG');
  const verify = step('Verify signature and notarization');
  assert.ok(notarize.at < verify.at);
  assert.match(notarize.text, /if: steps\.notarize\.outputs\.notarized == 'true'/);
  assert.match(notarize.text, /xcrun notarytool submit "\$\{dmg\[0\]\}"[^\n]*--wait/);
  assert.match(notarize.text, /\[ "\$status" != Accepted \]/);
  assert.match(notarize.text, /xcrun stapler staple "\$\{dmg\[0\]\}"/);
  assert.match(verify.text, /codesign --verify --strict --verbose=2 dist\/\*\.dmg/);
  assert.match(verify.text, /xcrun stapler validate dist\/\*\.dmg/);
});

test('a failed signed Mac build stops the release instead of publishing Linux alone', () => {
  const release = workflow.slice(workflow.indexOf('\n  release:\n'));
  assert.match(release, /\n    if: \$\{\{[^\n]*needs\.mac\.result != 'failure'[^\n]*\}\}\n/);
});
