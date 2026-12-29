# tavya for Mac, Windows and Linux

An [Electron](https://www.electronjs.org) shell (`io.tavya.app`) whose window loads the hosted console; nothing from `web/` is bundled, so a console deploy changes the app without a release. It adds what a browser tab can't do (wiki `features/desktop-apps`):

- **Tray / menu bar** with the For-me count (Mac: next to the icon and on the Dock; Linux and Windows: a dot on the icon, the count in its tooltip and on launchers that show badges). Menu: Open, Ask tavya, For me, Launch at login, Check for updates, Quit. Closing the window keeps tavya running there.
- **Ask from anywhere**: ⌥⌘Space (Mac) / Ctrl+Alt+Space (Linux, Windows), changed in Profile. On Wayland it goes through the desktop's GlobalShortcuts portal; where there is none, bind a system shortcut to `xdg-open io.tavya.app://ask`.
- **Links**: `io.tavya.app://open?path=/<console path>` and `io.tavya.app://ask`; on a signed Mac build with a provisioning profile, https links to the console too (universal links).
- **Sign-in in the system browser** (client `tavya-desktop`, a one-shot loopback redirect on `127.0.0.1`), so Google, GitHub and passkeys work.
- **Launch at login** (off until turned on; the Store copy can't use the Run key: its one startup task starts `tavya-files.exe` at sign-in, which then opens the app hidden when `tavya-files startup --enable` asked for it), **notifications** (the console's `Notification`s, shown natively), **updates** (Mac, AppImage and the Windows installer update themselves; a `.deb` shows the new version and links it; the Microsoft Store updates its own copy).

The console finds the app through `window.Capacitor` (`getPlatform() === 'electron'`), the same bridge the phone apps use: `src/preload.cjs` exposes the plugins `src/main.cjs` registers (`TavyaSignIn`, `TavyaDesktop`, later `TavyaOfflineFiles` from `src/plugins/offline-files.cjs`), and main answers only the console's own origin.

## tavya in Finder (Mac)

A project's Files in Finder, under Locations: folders whose files download only when opened (macOS 13+). The OS keeps the placeholders, downloads, eviction and *Keep Downloaded*; tavya supplies items, contents and changes. In the app, a project's view picker (Files) offers **Add to Finder**, then **Show in Finder** / **Remove from Finder**. Wiki: `features/project-files` § Desktop sync (macOS); design and the engine's boundary: `planned/files-drive` § Phase 4 design, P4-2.

| Piece | Where |
| --- | --- |
| The sync engine (Rust, portable: Windows' Cloud Files app will use it too): items with stable ids, the activity log from a cursor, range reads, uploads with `expect`, conflict copies, its state in SQLite | `sync/engine` (`cargo test -p tavya-sync`), `sync/cli` (`tavya-sync`, for tests and benchmarks) |
| The File Provider extension (Swift): only translates `NSFileProviderReplicatedExtension` calls to and from the engine (UniFFI) | `macos/Sources/FinderCore`, `macos/Sources/TavyaFinder` (entry), `macos/Tests` (XCTest), `macos/Finder/` (Info.plist, entitlements) |
| The app's native module: File Provider domains (one per project) and the shared keychain | `macos/Native/finder.mm` → `tavya-finder.node` |
| The app's plugin `TavyaFinder` (status, add, remove, show, signal, removeAll at sign-out, reveal a folder of kept edits) | `src/plugins/finder.cjs` |
| Build: `macos/build.sh [test]` (on a Mac: Rust, Xcode); electron-builder's `afterPack` (`scripts/finder.cjs`) embeds and signs the extension | `macos/build.sh`, `scripts/finder.cjs` |

Each project signs in with its own **Files-only personal token** (366 days, minted by the console, renewed a month before it ends; it opens Files' routes of that project only), kept in the keychain group the extension reads; Remove from Finder and sign-out revoke it. Removing a project (or signing out) never loses an edit not yet uploaded: macOS moves such files to a folder of its own, and the app says where (a toast's **Show**, a notification at sign-out). Not the app's device token: its refresh token rotates on every use, and two processes refreshing it would revoke it.

**Signing.** macOS honours an App Group of a Developer ID app only when a provisioning profile authorises it; without that, the shared keychain and the group container (macOS 15) refuse, and Finder sync can't work. So a signed build embeds the extension only when both profiles below exist (otherwise it is left out, with a notice, and the release goes on without Add to Finder). Unsigned builds (pull requests) embed it ad-hoc signed, so the bundle is built and checked. Set up once (done 2026-12-27, team 44ZRFP3FWD):

1. Apple Developer → Identifiers (portal only: the API can neither make an App Group nor assign one): **App Groups → +** `group.io.tavya.sync` ("tavya sync"); App ID `io.tavya.app` → App Groups → tick `group.io.tavya.sync` (keep `group.io.tavya.app`, the phone app's share extension uses it), Associated Domains on (a build with the app's profile claims universal links too: an entitlement its profile doesn't authorise stops the app from opening); App ID `io.tavya.app.finder` (explicit, made through the API) → App Groups → `group.io.tavya.sync`.
2. The two **Developer ID** profiles, "tavya Developer ID" (`io.tavya.app`) and "tavya Finder Developer ID" (`io.tavya.app.finder`), on the Developer ID Application certificate: `node desktop/scripts/mac-profiles.cjs create <certificate id>` with the App Store Connect key (`ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_KEY_PATH`). Run it again after changing either App ID's capabilities (that invalidates its profiles) or renewing the certificate.

desktop.yml downloads both profiles at build time with the same key (`mac-profiles.cjs install`, the `APPSTORE_API_*` secrets), so nothing else is stored; the secrets `MAC_PROVISIONING_PROFILE_BASE64` / `MAC_FINDER_PROVISIONING_PROFILE_BASE64`, if set, override them. The app's profile also turns on universal links (below).

## tavya in File Explorer (Windows)

A project's Files in File Explorer's navigation pane (Windows 10 1809 and later): placeholders whose files download only when opened, through Windows' Cloud Files API. Windows owns the placeholders, downloads, *Free up space* and *Always keep on this device* (that **is** Keep on this device on Windows); tavya supplies items, contents and changes. In the app, a project's view picker (Files) offers **Add to File Explorer**, then **Show in File Explorer** / **Remove from File Explorer** — the console's Finder code with the plugin's words. Wiki: `features/project-files` § Desktop sync (Windows).

| Piece | Where |
| --- | --- |
| The sync engine — the Mac's, unchanged in what it decides (one engine) | `sync/engine` |
| The Cloud Files layer (Rust, crate `tavya-cloud-files`): only translates callbacks to and from the engine — `FETCH_PLACEHOLDERS` → `enumerate`, `FETCH_DATA` → `read_range` streamed to Windows, `NOTIFY_RENAME`/`NOTIFY_DELETE` → `modify`/`delete`; a folder watcher for edits and new files; pins; tavya's changes from the engine's anchor | `sync/windows/src` (`identity`, `names`, `window`, `index`, `plan`, `saves`: plain Rust, tested everywhere; `win/`: the Windows glue) |
| `tavya-files.exe`: the provider process (`run`, at sign-in and with the app; one per user) and the app's commands (`add` with the token on stdin, `remove`, `status`, `signal`, `folder`, `uninstall`, `state <path>`, `selftest`) | `sync/windows/src/main.rs`, `win/service.rs` |
| The app's plugin `TavyaExplorer` (the same calls as `TavyaFinder`) | `src/plugins/explorer.cjs` |
| Packaging: electron-builder's `afterPack` puts `tavya-files.exe` in `resources\`; the installer stops the provider before an update and takes every project out of File Explorer on uninstall | `scripts/explorer.cjs`, `build/installer.nsh`, `build/appx-extensions.xml` (the MSIX starts the provider at sign-in) |

Each project signs in with its own **Files-only personal token** (366 days, minted by the console, renewed a month before it ends), kept in the Windows Credential Manager (`tavya-files:<project>`) and read at every request; Remove and sign-out revoke it. Removing a project (or signing out, or uninstalling) never loses an edit not yet uploaded: such files are copied to `%USERPROFILE%\tavya (kept edits)\<project>` first, and the app says where.

Test it: `cargo test -p tavya-cloud-files` (on Windows it registers a real sync root and runs the self-test: list, hydrate whole and by range, pin and unpin, edit, an app overwriting a file in place, rename, delete, a Word-style save, tavya's changes, a conflict, a full storage, lost write access); `npx vitest run tests/files-explorer.test.ts` from the root (Windows, after `cargo build --release -p tavya-cloud-files`: the same against a real gateway); `tavya-files bench` (on Windows: a 100,000-file folder opened, 10,000 log rows applied, a 5 GiB file read by range; over the engine's in-memory tavya, so it measures what Windows and this layer add — the server's share is `benchmarks/files-sync-engine.ts`; results in `benchmarks/results/files-explorer-windows-2026-12-17.json`).

## Which server

The app opens `https://tavya.io` unless told otherwise. `TAVYA_URL` (https, or plain http only for a server on this machine or the local network) chooses another, at build time (baked into `app-config.json`) or at run time:

```sh
TAVYA_URL=https://tavya.example.com npm run dist:linux   # a build for your own server
TAVYA_URL=http://127.0.0.1:4173 npm start                # this source against a local gateway
```

## Develop and test

```sh
cd desktop
npm ci
npm start            # Electron on this source
npm test             # unit tests of the main-process modules (node --test)
npm run icons        # re-render the icons from web/brand/royal-gold-arrow/icon.svg
```

The app itself is driven end to end by `tests/desktop-app.electron.test.ts` at the repository root (Playwright's Electron support against a local hosted gateway). It needs `desktop/node_modules` and a display, so on Linux: `xvfb-run -a npx vitest run tests/desktop-app.electron.test.ts` (from the root, after the root `npm ci`). Elsewhere it skips.

## Build

```sh
npm run dist:linux   # dist/tavya-<v>-{x86_64,arm64}.AppImage, dist/tavya_<v>_{amd64,arm64}.deb, latest-linux*.yml
npm run dist:mac     # on a Mac: dist/tavya-<v>-universal.dmg, the zip Squirrel.Mac updates from, latest-mac.yml
npm run dist:win     # on Windows: dist/tavya-<v>-setup-x64.exe (NSIS) + latest.yml, and dist/tavya-<v>-x64.appx (the Store's MSIX)
```

On Windows build the provider first: `cd sync && cargo build --release -p tavya-cloud-files` (without it the app is built without Add to File Explorer, with a notice).

**Why NSIS for the download, MSIX for the Store.** The download is an NSIS installer: per user, no administrator, and electron-updater updates it from the same feed as the Mac and Linux builds (`latest.yml`, differential through blockmaps). An MSIX outside the Store installs only when signed by a certificate the PC trusts, so an unsigned one could be neither tested by people nor installed; the Store re-signs the MSIX and updates it itself (the app's own updater is off there: `process.windowsStore`).

Packaged builds flip Electron's fuses (no `ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS` or `--inspect`, app code only from `app.asar`, encrypted cookies); that is why the end-to-end test drives this source rather than a package.

## Releasing

`.github/workflows/desktop.yml` tests and builds the Linux packages and the Windows installer and MSIX on every change under `desktop/` (the Windows job runs the engine's tests on Windows, the Cloud Files layer on a real sync root, the installer installed silently, the MSIX installed with a test certificate and the same end-to-end run inside it, and `tests/files-explorer.test.ts` against a real gateway; `benchmark` on a manual run, or "[bench]" in a pull request's title, runs `tavya-files bench`; `store_screens` on a manual run, or "[store]" in a pull request's title, shoots the Store's File Explorer picture) (with the sync engine's `cargo test` when `desktop/sync` changed; its run against a real gateway, `tests/files-sync-engine.test.ts`, is in CI on every change, since the server's routes are its contract), and the Mac app when Mac-specific files change (macOS minutes cost the most; tavya in Finder's engine, extension and native module count as Mac-specific: the job builds them and runs the extension's XCTest suite). To release: raise `version` in `package.json`, merge, then Actions → Desktop → Run workflow with **release** ticked. It creates GitHub release `desktop-v<version>` (never marked "latest", which stays the CLI's). `https://tavya.io/download/desktop/` serves it: stable download names (`tavya-mac.dmg`, `tavya-linux-{x64,arm64}.{AppImage,deb}`), the update feeds and `latest.json` for https://tavya.io/download. The Windows installer and `latest.yml` publish with every release (the stable name `tavya-windows-x64.exe`); unsigned until a certificate exists (below), so SmartScreen warns on it. The release also carries the MSIX (`tavya-<version>-x64.appx`, unsigned: it installs only through the Store, and /download links the Store listing, never this file), the package for a Store submission, which the CEO approves each time. Mac files publish only when signed **and** notarized: electron-builder notarizes and staples the app, then desktop.yml notarizes and staples the signed DMG around it. Linux files publish alone when the Mac app could not be signed (missing secrets), but a signed Mac build that fails or runs out of time stops the whole release, since a published version cannot take its Mac files later. A team's first notarization can take Apple many hours (the first took about 20): check `GET https://appstoreconnect.apple.com/notary/v2/submissions` before releasing. Each signing step checks its secrets and skips with a notice naming the missing ones. A manual run with **mac_signed** (and not release) signs and notarizes the Mac app exactly as a release would, profiles and Finder extension included, and publishes nothing: the dry run after adding or renewing a certificate or profile. Its Verify step says in a notice whether tavya in Finder is embedded.

| Secret | What it is and where it comes from |
| --- | --- |
| `MAC_CERT_P12_BASE64` | base64 of a **Developer ID Application** certificate with its private key, exported from Keychain Access as .p12. Apple Developer → Certificates → + → Developer ID Application (the Account Holder creates it). |
| `MAC_CERT_PASSWORD` | The password chosen when exporting the .p12. |
| `APPSTORE_API_KEY_ID`, `APPSTORE_API_ISSUER_ID`, `APPSTORE_API_KEY_P8` | Notarization with notarytool through an App Store Connect API key: the same secrets as `mobile.yml`'s TestFlight upload (see `mobile/README.md`). |
| `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | The alternative to the API key: an Apple ID with an app-specific password (appleid.apple.com → Sign-In and Security → App-Specific Passwords). Used only when the API key secrets are missing. |
| `MAC_PROVISIONING_PROFILE_BASE64` | Optional override (desktop.yml otherwise downloads it with the App Store Connect key, § tavya in Finder): base64 of a **Developer ID** provisioning profile for App ID `io.tavya.app` with the Associated Domains and App Groups (`group.io.tavya.sync`) capabilities (Apple Developer → Profiles → + → Developer ID). Needs `APPLE_TEAM_ID`. Without it, https links stay in the browser (`io.tavya.app://` links still open the app) and the app has no Add to Finder. |
| `MAC_FINDER_PROVISIONING_PROFILE_BASE64` | Optional override, as above: base64 of a **Developer ID** provisioning profile for App ID `io.tavya.app.finder` with App Groups (`group.io.tavya.sync`). Steps: § tavya in Finder. |
| `APPLE_TEAM_ID` | Apple Developer → Membership details → Team ID (shared with `mobile.yml`). |

### Windows signing

The CEO chose the Microsoft Store for Windows (2026-12-17, $0): the Store signs the MSIX, so a Store install shows no SmartScreen warning. No certificate route avoids SmartScreen on a new file since 2024 (EV lost its bypass): Azure Artifact Signing (≈ $120/yr; individuals in the US or Canada only, organizations need a registered business), an OV certificate ($150–300/yr plus a hardware token or cloud HSM), Certum's open-source certificate (≈ €69/yr, the first choice if the direct download is ever signed). Comparison: wiki `planned/files-drive` § P4-2 (Windows).

The direct download is signed only when both secrets exist (none today; desktop.yml says so with a notice):

| Secret | What it is |
| --- | --- |
| `WIN_CSC_LINK` | base64 of a code-signing certificate with its private key (.pfx), as electron-builder takes it. A certificate whose key lives only in a token or a cloud HSM (every OV and EV since June 2023, Certum's SimplySign) can't be exported: signing with one needs its vendor's tool in `win.signtoolOptions.sign`, a change to this build. |
| `WIN_CSC_KEY_PASSWORD` | The .pfx's password. |

**Rotating it**: a code-signing certificate lasts at most 459 days (CA/Browser Forum, 2026-02-27); a month before it ends, the certificate's owner renews it with the same CA (the same legal name keeps SmartScreen's reputation, which follows the publisher), exports the new .pfx, and replaces both secrets (Settings → Secrets and variables → Actions). Releases signed before keep working (timestamped). A leaked key: revoke the certificate at the CA at once, then rotate.

The Store's identity is public and lives in `desktop/electron-builder.config.cjs` (`STORE_IDENTITY`; Partner Center → tavya → Product identity, reserved 2026-12-18): `tavya.tavya`, publisher `CN=5939345C-CF2A-419A-829D-A05F53AFA114`, family `tavya.tavya_2jxewnp7h4kfp`, Store ID `9N2M2T8X46HM` ([listing](https://apps.microsoft.com/detail/9N2M2T8X46HM)). CI installs the MSIX with a throwaway certificate of that subject and checks the family name. Microsoft drops the name unless a first submission is made by about 2027-03-18; a submission needs the CEO's yes. What Partner Center asks (listing, screenshots, logos, capabilities and their justification, age rating, notes for certification, checklist): [`store/microsoft-store.md`](store/microsoft-store.md).

Universal links also need the console to list the app: Installation → Phone apps → Apple Team ID (served in `/.well-known/apple-app-site-association`).
