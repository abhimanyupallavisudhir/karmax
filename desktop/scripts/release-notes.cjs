#!/usr/bin/env node
// A release's notes: its "## <version>" section of desktop/CHANGELOG.md, then where to download it. desktop.yml checks
// them before building a release and publishes them with it (wiki features/desktop-apps § Build and release).
//   node scripts/release-notes.cjs            # this package.json's version
//   node scripts/release-notes.cjs 1.1.0 > notes.md
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const DOWNLOAD = 'Download: https://tavya.io/download — installed apps update themselves.';

/** The section of `changelog` headed "## <version>" (up to the next "## "), trimmed; null when it has none or it is empty. */
function releaseNotes(changelog, version) {
  const lines = changelog.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((line) => line.trim() === `## ${version}`);
  if (start === -1) return null;
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  const text = lines.slice(start + 1, end === -1 ? undefined : end).join('\n').trim();
  return text || null;
}

if (require.main === module) {
  const version = process.argv[2] || require('../package.json').version;
  const notes = releaseNotes(fs.readFileSync(path.join(__dirname, '..', 'CHANGELOG.md'), 'utf8'), version);
  if (!notes) {
    process.stderr.write(`desktop/CHANGELOG.md has no notes for ${version}: add a "## ${version}" section (what a person sees).\n`);
    process.exit(1);
  }
  process.stdout.write(`${notes}\n\n${DOWNLOAD}\n`);
}

module.exports = { releaseNotes, DOWNLOAD };
