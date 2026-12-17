// electron-builder afterPack (Windows): puts tavya in File Explorer into the app — `tavya-files.exe`, the Cloud Files
// provider built from desktop/sync/windows (`cargo build --release -p tavya-cloud-files`), as resources\tavya-files.exe.
// The installer (NSIS) and the MSIX both carry it from there. Without it the app is built anyway, with a notice, and
// offers no Add to File Explorer. Wiki features/project-files § Desktop sync (Windows).
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const BUILT = path.join(__dirname, '..', 'sync', 'target', 'release', 'tavya-files.exe');

/** What to do for this pack: nothing (not Windows), embed, or a notice that it isn't built. */
function plan({ platform, built }) {
  if (platform !== 'win32') return { embed: false };
  if (!built) return { embed: false, notice: 'tavya-files.exe is not built (cargo build --release -p tavya-cloud-files in desktop/sync): the app has no Add to File Explorer.' };
  return { embed: true };
}

module.exports = async function afterPack(context) {
  const decided = plan({ platform: context.electronPlatformName, built: fs.existsSync(BUILT) });
  if (decided.notice) console.log(`  • ${decided.notice}`);
  if (!decided.embed) return;
  fs.copyFileSync(BUILT, path.join(context.appOutDir, 'resources', 'tavya-files.exe'));
  console.log('  • tavya in File Explorer embedded (resources\\tavya-files.exe)');
};

module.exports.plan = plan;
module.exports.BUILT = BUILT;
