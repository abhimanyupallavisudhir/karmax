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

// Windows' package family name: the identity's name, '_', then the first 8 bytes of SHA-256 over the publisher
// (UTF-16LE) in Crockford base32, as Windows derives it.
const familyName = (name, publisher) => {
  const hash = require('node:crypto').createHash('sha256').update(Buffer.from(publisher, 'utf16le')).digest().subarray(0, 8);
  const bits = [...hash].map((byte) => byte.toString(2).padStart(8, '0')).join('') + '0';
  const alphabet = '0123456789abcdefghjkmnpqrstvwxyz';
  return `${name}_${bits.match(/.{5}/g).map((five) => alphabet[parseInt(five, 2)]).join('')}`;
};

test('the MSIX carries the identity Partner Center reserved, and CI installs that identity', () => {
  assert.equal(familyName(config.appx.identityName, config.appx.publisher), 'tavya.tavya_2jxewnp7h4kfp');
  assert.equal(config.appx.publisherDisplayName, 'tavya');
  const msix = step('The MSIX installs, and syncs with package identity').text;
  assert.ok(msix.includes(`-Subject '${config.appx.publisher}'`), 'the throwaway certificate has the publisher as its subject');
  assert.ok(msix.includes(`Get-AppxPackage -Name '${config.appx.identityName}'`));
  assert.ok(msix.includes("'tavya.tavya_2jxewnp7h4kfp'"));
});

// Release notes (CHANGELOG.md, one "## <version>" section each): what the GitHub release says above its download line.
const { releaseNotes } = require('../scripts/release-notes.cjs');
const pkg = require('../package.json');

test('a version\'s notes are its CHANGELOG section, and a version without one has none', () => {
  const changelog = '# What\'s new\n\nIntro.\n\n## 2.0.0\n\n- **Two**: words.\n\n## 1.10.0\n\nTen.\n\n## 1.1.0\n\nOne.\n';
  assert.equal(releaseNotes(changelog, '2.0.0'), '- **Two**: words.');
  assert.equal(releaseNotes(changelog, '1.1.0'), 'One.');
  // "1.1.0" is not a prefix match of "1.10.0", nor the reverse.
  assert.equal(releaseNotes(changelog, '1.10.0'), 'Ten.');
  assert.equal(releaseNotes(changelog, '1.1'), null);
  assert.equal(releaseNotes(changelog, '3.0.0'), null);
  assert.equal(releaseNotes('## 4.0.0\n\n\n', '4.0.0'), null, 'an empty section is no notes');
  assert.equal(releaseNotes(changelog.replace(/\n/g, '\r\n'), '1.1.0'), 'One.', 'a Windows checkout');
});

test('this version has notes, and desktop.yml publishes them (refusing a release without, before building)', () => {
  const changelog = fs.readFileSync(path.join(__dirname, '..', 'CHANGELOG.md'), 'utf8');
  assert.ok(releaseNotes(changelog, pkg.version), `CHANGELOG.md has a "## ${pkg.version}" section`);
  const linux = workflow.slice(workflow.indexOf('\n  linux:\n'), workflow.indexOf('\n  mac:\n'));
  const notes = step('Release notes');
  assert.ok(notes.at < workflow.indexOf('\n  mac:\n') && notes.at > workflow.indexOf('\n  linux:\n'), 'checked in the linux job');
  assert.ok(linux.indexOf('- name: Release notes') < linux.indexOf('- name: Install the app'), 'before anything is built');
  assert.match(notes.text, /node scripts\/release-notes\.cjs/);
  const release = workflow.slice(workflow.indexOf('\n  release:\n'));
  assert.match(release, /--notes-file /);
  assert.doesNotMatch(release, /--notes "/);
});
