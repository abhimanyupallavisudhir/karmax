// electron-builder afterPack (Mac): puts tavya in Finder into the app — the File Provider extension
// (Contents/PlugIns/TavyaFinder.appex) and the app's native module for it (Contents/Resources/tavya-finder.node),
// both built by desktop/macos/build.sh — and signs the extension, which electron-builder never signs
// (it skips Contents/PlugIns). Wiki features/project-files § Desktop sync (macOS).
//
// - Unsigned builds (pull requests): the extension goes in ad-hoc signed, so the bundle is built and checked.
// - Developer ID builds: the extension needs its provisioning profile (MAC_FINDER_PROVISIONING_PROFILE, a path), and
//   the app its own (MAC_PROVISIONING_PROFILE), both authorising the app group group.io.tavya.sync: macOS ignores an
//   app group a profile doesn't authorise, and then neither the shared keychain nor the group container works. Without
//   them the extension is left out (the app offers no Add to Finder) and the release goes on.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const BUILT = path.join(__dirname, '..', 'macos', 'build');
const GROUP = 'group.io.tavya.sync';
const EXTENSION_ID = 'io.tavya.app.finder';

/** The entitlements a Developer ID extension is signed with (its profile authorises them). */
function signedEntitlements(team) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.app-sandbox</key><true/>
  <key>com.apple.security.network.client</key><true/>
  <key>com.apple.security.application-groups</key>
  <array><string>${GROUP}</string></array>
  <key>com.apple.application-identifier</key><string>${team}.${EXTENSION_ID}</string>
  <key>com.apple.developer.team-identifier</key><string>${team}</string>
</dict>
</plist>
`;
}

/** What to do for this pack: nothing, embed unsigned (ad-hoc), or embed and sign with Developer ID. */
function plan({ platform, universal, built, identity, profiles }) {
  if (platform !== 'darwin' || !universal) return { embed: false };
  if (!built) return { embed: false, notice: 'The Finder extension is not built (desktop/macos/build.sh): the app has no Add to Finder.' };
  if (!identity) return { embed: true, sign: 'ad-hoc' };
  if (!profiles.app || !profiles.extension || !profiles.team) {
    const missing = [!profiles.app && 'MAC_PROVISIONING_PROFILE_BASE64', !profiles.extension && 'MAC_FINDER_PROVISIONING_PROFILE_BASE64',
      !profiles.team && 'APPLE_TEAM_ID'].filter(Boolean);
    return { embed: false, notice: `Finder extension left out: missing ${missing.join(', ')} (see desktop/README.md § tavya in Finder).` };
  }
  return { embed: true, sign: 'developer-id' };
}

async function identityOf(context) {
  try {
    const { findIdentity, isSignAllowed } = require('app-builder-lib/out/codeSign/macCodeSign');
    if (!isSignAllowed()) return null;
    const { keychainFile } = await context.packager.codeSigningInfo.value;
    const identity = await findIdentity('Developer ID Application', context.packager.platformSpecificBuildOptions.identity, keychainFile);
    return identity ? { hash: identity.hash || identity.name, keychainFile } : null;
  } catch { return null; }
}

module.exports = async function afterPack(context) {
  const { Arch } = require('builder-util');
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const appex = path.join(BUILT, 'TavyaFinder.appex');
  const identity = context.electronPlatformName === 'darwin' ? await identityOf(context) : null;
  const decided = plan({
    platform: context.electronPlatformName,
    universal: context.arch === Arch.universal,
    built: fs.existsSync(appex) && fs.existsSync(path.join(BUILT, 'tavya-finder.node')),
    identity,
    profiles: { app: process.env.MAC_PROVISIONING_PROFILE, extension: process.env.MAC_FINDER_PROVISIONING_PROFILE, team: process.env.APPLE_TEAM_ID },
  });
  if (decided.notice) console.log(`  • ${decided.notice}`);
  if (!decided.embed) return;
  const target = path.join(app, 'Contents', 'PlugIns', 'TavyaFinder.appex');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(appex, target, { recursive: true, verbatimSymlinks: true });
  fs.copyFileSync(path.join(BUILT, 'tavya-finder.node'), path.join(app, 'Contents', 'Resources', 'tavya-finder.node'));
  if (decided.sign === 'developer-id') {
    fs.copyFileSync(process.env.MAC_FINDER_PROVISIONING_PROFILE, path.join(target, 'Contents', 'embedded.provisionprofile'));
    const entitlements = path.join(os.tmpdir(), 'tavya-finder.entitlements.plist');
    fs.writeFileSync(entitlements, signedEntitlements(process.env.APPLE_TEAM_ID));
    execFileSync('codesign', ['--force', '--sign', identity.hash, ...(identity.keychainFile ? ['--keychain', identity.keychainFile] : []),
      '--options', 'runtime', '--timestamp', '--entitlements', entitlements, target], { stdio: 'inherit' });
  } else {
    execFileSync('codesign', ['--force', '--sign', '-', '--options', 'runtime', '--entitlements',
      path.join(__dirname, '..', 'macos', 'Finder', 'Finder.entitlements'), target], { stdio: 'inherit' });
  }
  console.log(`  • tavya in Finder embedded (${decided.sign})`);
};

module.exports.plan = plan;
module.exports.signedEntitlements = signedEntitlements;
module.exports.GROUP = GROUP;
