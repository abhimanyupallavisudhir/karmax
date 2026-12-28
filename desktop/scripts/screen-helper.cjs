// electron-builder afterPack (Mac): puts tavya-screen, the helper agents use the person's screen through (wiki
// features/person-computer-use § Mac; built by desktop/macos/Screen/build.sh), next to the app's executable
// (Contents/MacOS), where electron-builder signs it with the app and its hardened runtime. Without it the app's
// "Let agents use this screen" says it is not in this build.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const BUILT = path.join(__dirname, '..', 'macos', 'build', 'tavya-screen');

module.exports = async function screenHelper(context, built = BUILT) {
  // Into the universal app only, after its two halves are merged (the helper is universal already), as tavya in Finder.
  const { Arch } = require('builder-util');
  if (context.electronPlatformName !== 'darwin' || context.arch !== Arch.universal) return;
  if (!fs.existsSync(built)) { console.log('  • tavya-screen is not built (desktop/macos/Screen/build.sh): the app cannot lend its screen to agents.'); return; }
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const target = path.join(app, 'Contents', 'MacOS', 'tavya-screen');
  fs.copyFileSync(built, target);
  fs.chmodSync(target, 0o755);
  console.log('  • tavya-screen embedded');
};
