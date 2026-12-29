// tavya for Mac and Linux (wiki features/desktop-apps): the hosted console in
// its own window, plus what a browser tab can't do — a tray with what's for
// you, a global Ask shortcut, io.tavya.app:// links, launch at login, sign-in
// through the system browser and updates. No console code lives here:
// web/app.js finds the native side through window.Capacitor (src/preload.cjs).
//
// Several accounts at once (wiki features/apps-multi-account): the window holds
// one live view per account signed in, each in its own browser partition with
// its own device token, offline files and relay connection; the one in front
// is the account shown. src/accounts.cjs keeps who is in which slot.
'use strict';
const path = require('node:path');
const fs = require('node:fs');
const {
  app, BaseWindow, BrowserWindow, WebContentsView, Menu, Notification, dialog, Tray, globalShortcut, ipcMain, nativeImage, nativeTheme, net, powerMonitor, protocol,
  safeStorage, session, shell, systemPreferences,
} = require('electron');
const { SCHEME, serverFromEnvironment } = require('./config.cjs');
const { argvTarget, linkTarget } = require('./links.cjs');
const { loopbackSignIn } = require('./loopback.cjs');
const { Hotkey, defaultAccelerator } = require('./hotkey.cjs');
const { Settings } = require('./settings.cjs');
const { createLaunchAtLogin } = require('./autostart.cjs');
const { Updates, updateKind } = require('./updates.cjs');
const { DeviceToken } = require('./device-token.cjs');
const { Bridge } = require('./bridge.cjs');
const { offlineFilesPlugin, registerOfflineScheme, SCHEME: OFFLINE_SCHEME } = require('./plugins/offline-files.cjs');
const { createRelays, relayTrayItems, relayTooltip } = require('./plugins/relay.cjs');
const { createBrowsers, browserTrayItem } = require('./plugins/tavya-browser.cjs');
const { createScreens, createSharedScreen, screenTrayItems } = require('./plugins/screen.cjs');
const { openScreen, screenUnavailable, SCREEN_ELSEWHERE } = require('./screen/open.cjs');
const { createOverlay } = require('./screen/overlay.cjs');
const { ownedSync } = require('./plugins/owned-sync.cjs');
const { Accounts } = require('./accounts.cjs');
const { routeLink } = require('./link-route.cjs');
const { finderPlugin, loadNative: loadFinder } = require('./plugins/finder.cjs');
const { PendingRevocations } = require('./pending-revocations.cjs');
const { explorerPlugin, helperAt, helperPath } = require('./plugins/explorer.cjs');
const { integrateAppImage } = require('./appimage.cjs');
const { cascadedBounds } = require('./windows.cjs');

const MAC = process.platform === 'darwin';
const LINUX = process.platform === 'linux';
const WINDOWS = process.platform === 'win32';
const ASSETS = path.join(__dirname, 'assets');
const PENDING_OPEN_MS = 2 * 60_000;
const log = (...args) => console.log('[tavya]', ...args);
const fromConsole = (url) => { try { return new URL(url).origin === ORIGIN; } catch { return false; } };

let server;
try {
  server = serverFromEnvironment();
} catch (error) {
  console.error(`[tavya] ${error.message}`);
  dialog.showErrorBox('tavya can’t start', error.message);
  process.exit(2);
}
const ORIGIN = server.origin;

// Tests and side-by-side builds keep their own profile (and their own single-instance lock).
if (process.env.TAVYA_DESKTOP_USER_DATA) app.setPath('userData', process.env.TAVYA_DESKTOP_USER_DATA);
// Wayland has no global key grabs; Chromium asks the desktop through the
// GlobalShortcuts portal instead (src/hotkey.cjs).
if (LINUX) app.commandLine.appendSwitch('enable-features', 'GlobalShortcutsPortal');

// The console reads the files it keeps offline from tavya-offline:// (src/plugins/offline-files.cjs).
registerOfflineScheme(protocol);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  start();
}

function start() {
  let win = null; // the window (a BaseWindow): one view per account, the shown one in front
  let tray = null;
  let quitting = false;
  let forMe = 0;
  let pendingOpen = null; // {target, at}
  let signIn = null; // the attempt in flight
  let manualCheck = false;
  let accounts = null;
  let shownSlot = null;
  const views = new Map(); // slot → WebContentsView
  const slots = new Map(); // slot → {ses, deviceToken, offline}

  const bridge = new Bridge({ origin: ORIGIN, log });
  bridge.attach(ipcMain);

  // ── links: Mac open-url (may come before ready), Linux second instances ──
  const startTarget = argvTarget(process.argv, ORIGIN);
  app.on('open-url', (event, url) => {
    event.preventDefault();
    const target = linkTarget(url, ORIGIN);
    if (target) openTarget(target);
  });
  app.on('second-instance', (_event, argv) => {
    const target = argvTarget(argv, ORIGIN);
    if (target) openTarget(target); else showWindow();
  });
  // A universal link (https://<console>/…) on a Mac, signed builds with Associated Domains.
  app.on('continue-activity', (event, type, details) => {
    if (type !== 'NSUserActivityTypeBrowsingWeb') return;
    const target = linkTarget(details?.webpageURL, ORIGIN);
    if (target) { event.preventDefault(); openTarget(target); }
  });
  if (process.defaultApp) {
    if (process.argv.length >= 2) app.setAsDefaultProtocolClient(SCHEME, process.execPath, [path.resolve(process.argv[1])]);
  } else if (MAC || (WINDOWS && !process.windowsStore)) {
    // Windows: the installer's own copy (a Store copy declares it in its manifest). Links arrive as second instances.
    app.setAsDefaultProtocolClient(SCHEME);
  }
  // Windows shows a notification only for an app with an identity (the installer's shortcut carries the same one).
  if (WINDOWS) app.setAppUserModelId('io.tavya.app');

  app.on('before-quit', () => { quitting = true; signIn?.cancel(); });
  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.on('window-all-closed', () => { /* stays in the tray; Quit is in its menu */ });
  app.on('activate', () => showWindow());

  app.whenReady().then(() => {
    // web/app.js and the server's logs know the app by this suffix (as the phone apps).
    app.userAgentFallback = `${app.userAgentFallback} tavya-app`;
    const userData = app.getPath('userData');
    const settings = new Settings(userData);
    accounts = new Accounts({ dir: userData });
    // Sign-ins of removed accounts that tavya has not heard about yet (offline then): ended at every start, and retried.
    // Node's fetch, as the device token's: only the headers given here, none of a session's cookies.
    const revocations = new PendingRevocations({ dir: userData, safeStorage, origin: ORIGIN, log });
    revocations.flush().catch((error) => log('ending removed sign-ins', error.message));
    app.on('before-quit', () => revocations.stop());
    // The Store's copy asks Windows for its startup task through tavya-files.exe (src/autostart.cjs).
    const launchAtLogin = createLaunchAtLogin(app, { startup: (args) => helperAt(helperPath())?.run(['startup', ...args]) ?? Promise.resolve(null) });
    if (LINUX && process.env.APPIMAGE && app.isPackaged) {
      try { integrateAppImage({ appImage: process.env.APPIMAGE, iconSource: path.join(ASSETS, 'icon.png') }); }
      catch (error) { log('AppImage desktop entry', error.message); }
    }

    // ── security: what the console may do, and nothing else may (in every account's session) ──
    const allowedPermission = (permission, origin, details = {}) => {
      if (!fromConsole(origin)) return false;
      if (permission === 'notifications') return true;
      // Copy buttons (navigator.clipboard.writeText); reading the clipboard stays refused.
      if (permission === 'clipboard-sanitized-write') return true;
      if (permission === 'media') {
        const types = details.mediaTypes || (details.mediaType ? [details.mediaType] : []);
        return types.length > 0 && types.every((type) => type === 'audio');
      }
      return false;
    };
    const guarded = new WeakSet();
    function guardSession(ses) {
      if (guarded.has(ses)) return;
      guarded.add(ses);
      ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
        const origin = details?.requestingUrl || webContents.getURL();
        const allowed = allowedPermission(permission, origin, details);
        if (allowed && permission === 'media' && MAC && systemPreferences.getMediaAccessStatus('microphone') !== 'granted')
          return systemPreferences.askForMediaAccess('microphone').then(callback, () => callback(false));
        callback(allowed);
      });
      ses.setPermissionCheckHandler((_webContents, permission, requestingOrigin, details) =>
        allowedPermission(permission, requestingOrigin, { mediaType: details?.mediaType }));
      ses.setDevicePermissionHandler(() => false);
      ses.setDisplayMediaRequestHandler((_request, callback) => callback({}));
    }

    // ── each account's slot: its session, device token and offline files ──
    function slot(id) {
      if (slots.has(id)) return slots.get(id);
      const partition = accounts.partition(id);
      const ses = partition ? session.fromPartition(partition) : session.defaultSession;
      guardSession(ses);
      try { ses.protocol.unhandle(OFFLINE_SCHEME); } catch { /* not handled yet */ }
      const deviceToken = new DeviceToken({ dir: accounts.slotDir(id), safeStorage, origin: ORIGIN, onEnded: () => accountEnded(id) });
      const offline = offlineFilesPlugin({ app, origin: ORIGIN, session: ses, net, shell, dir: path.join(accounts.slotDir(id), 'offline-files') });
      const entry = { ses, deviceToken, offline, storage: ses.getStoragePath() };
      slots.set(id, entry);
      return entry;
    }
    /** The slot a page (or a window it opened) belongs to: the one whose session it uses. */
    function slotOf(contents) {
      const storage = contents?.session?.getStoragePath();
      for (const [id, entry] of slots) if (entry.storage === storage) return id;
      return null;
    }
    /** How main asks tavya as an account: its device token, else its window's session. */
    async function asAccount(id, url) {
      const entry = slot(id);
      const token = entry.deviceToken.has() ? await entry.deviceToken.accessToken().catch(() => null) : null;
      return entry.ses.fetch(url, { credentials: 'include', headers: { accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } });
    }

    app.on('web-contents-created', (_event, contents) => {
      contents.on('will-attach-webview', (event) => event.preventDefault());
      // The window shows the console and nothing else: any other page opens in the
      // system browser. Frames inside the console (previews, artifacts) may load anything.
      const guard = (event) => {
        if (!event.isMainFrame || fromConsole(event.url)) return;
        event.preventDefault();
        openExternal(event.url);
      };
      contents.on('will-navigate', guard);
      contents.on('will-redirect', guard);
      contents.setWindowOpenHandler(({ url }) => {
        // A console page opened in a new tab (a tapped Shift before a shortcut, a
        // Ctrl/⌘-click) is another tavya window on that page, in the same account: the
        // console's own window options and bridge, the opener's size, a step down and right.
        if (fromConsole(url)) return { action: 'allow', overrideBrowserWindowOptions: {
          ...consoleWindowOptions(slotOf(contents)), ...cascadedBounds(windowOf(contents)?.getNormalBounds()) } };
        if (url === 'about:blank' || url.startsWith(`blob:${ORIGIN}/`))
          return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, ...(LINUX ? { icon: path.join(ASSETS, 'icon.png') } : {}),
            ...(accounts.partition(slotOf(contents)) ? { webPreferences: { partition: accounts.partition(slotOf(contents)) } } : {}) } };
        openExternal(url);
        return { action: 'deny' };
      });
      contents.on('context-menu', (_event, params) => contextMenu(contents, params));
    });

    // ── the window ──
    const background = () => (nativeTheme.shouldUseDarkColors ? '#14101a' : '#ffffff');
    const windowFrame = () => ({ minWidth: 380, minHeight: 480, title: 'tavya', autoHideMenuBar: true, backgroundColor: background(),
      ...(LINUX ? { icon: path.join(ASSETS, 'icon.png') } : {}) });
    const consolePreferences = (id) => ({
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false,
      navigateOnDragDrop: false, spellcheck: true, safeDialogs: true,
      ...(id && accounts.partition(id) ? { partition: accounts.partition(id) } : {}),
    });
    // Every other window showing the console (opened from a view), in its account's partition.
    const consoleWindowOptions = (id) => ({ ...windowFrame(), webPreferences: consolePreferences(id) });
    /** The window a page is in: the main window for an account's view, else its own. */
    const windowOf = (contents) => ([...views.values()].some((view) => view.webContents === contents) ? win : BrowserWindow.fromWebContents(contents));

    function layout() {
      if (!win || win.isDestroyed()) return;
      const { width, height } = win.getContentBounds();
      for (const view of views.values()) view.setBounds({ x: 0, y: 0, width, height });
    }
    /** An account's live view (made the first time): its console, with the bridge. */
    function ensureView(id, initialPath) {
      if (views.has(id)) return views.get(id);
      slot(id);
      const view = new WebContentsView({ webPreferences: consolePreferences(id) });
      view.setBackgroundColor(background());
      view.setVisible(false);
      win.contentView.addChildView(view);
      views.set(id, view);
      layout();
      const contents = view.webContents;
      contents.on('did-navigate', () => bridge.reset(contents));
      contents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
        if (!isMainFrame || code === -3 /* aborted */ || !fromConsole(url)) return;
        log('could not load', url, code, description);
        contents.loadFile(path.join(__dirname, 'offline.html'), { query: { url } });
      });
      contents.on('render-process-gone', (_event, details) => {
        log('renderer gone', details.reason);
        if (details.reason !== 'clean-exit') setTimeout(() => !contents.isDestroyed() && contents.loadURL(server.url), 1000);
      });
      contents.loadURL(initialPath ? `${ORIGIN}${initialPath}` : server.url);
      return view;
    }
    /** Put an account's view in front (made if needed); the others keep running behind it. */
    function showSlot(id, initialPath) {
      const view = ensureView(id, initialPath);
      shownSlot = id;
      for (const [other, each] of views) each.setVisible(other === id);
      if (win.isVisible()) view.webContents.focus();
      refreshTooltip();
      refreshMenus();
      return view;
    }
    const shownContents = () => views.get(shownSlot)?.webContents ?? null;

    const createWindow = (initialPath) => {
      const bounds = settings.get('bounds', {});
      win = new BaseWindow({
        ...windowFrame(),
        width: bounds.width || 1280, height: bounds.height || 840,
        ...(Number.isFinite(bounds.x) && Number.isFinite(bounds.y) ? { x: bounds.x, y: bounds.y } : {}),
        show: false,
      });
      if (bounds.maximized) win.maximize();
      const startHidden = launchAtLogin.openedAtLogin() && !initialPath;
      let saveTimer = null;
      const saveBounds = () => {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
          if (!win || win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
          settings.set('bounds', { ...(win.isMaximized() ? settings.get('bounds', {}) : win.getBounds()), maximized: win.isMaximized() });
        }, 500);
      };
      win.on('resize', () => { layout(); saveBounds(); });
      win.on('move', saveBounds);
      win.on('close', (event) => {
        if (quitting) return;
        event.preventDefault();
        win.hide();
      });
      win.on('focus', () => shownContents()?.focus());
      // Every account signed in runs behind the one shown: its desktop notifications arrive over its own page.
      for (const id of accounts.signedIn().map((account) => accounts.slotOf(account))) if (id !== accounts.shown()) ensureView(id);
      const first = showSlot(accounts.shown(), initialPath).webContents;
      // Shown once its first frame is drawn (or it failed to load: the offline page), not blank.
      let shown = false;
      const reveal = () => { if (shown || startHidden) return; shown = true; win.show(); first.focus(); };
      first.once('ready-to-show', reveal);
      first.once('did-finish-load', () => setTimeout(reveal, 50));
      first.once('did-fail-load', () => setTimeout(reveal, 500));
    };

    // ── the For-me count: tray, dock, launcher (every account's, added up) ──
    const trayImage = (dot) => {
      if (MAC) {
        const image = nativeImage.createFromPath(path.join(ASSETS, 'trayTemplate.png'));
        image.setTemplateImage(true);
        return image;
      }
      return nativeImage.createFromPath(path.join(ASSETS, dot ? 'tray-dot.png' : 'tray.png'));
    };
    function setBadge(count) {
      const next = Math.max(0, Math.min(99_999, Math.floor(Number(count) || 0)));
      if (next === forMe && tray) return;
      const dotChanged = (next > 0) !== (forMe > 0);
      forMe = next;
      if (MAC) {
        app.dock?.setBadge(forMe ? String(forMe) : '');
        tray?.setTitle(forMe ? String(forMe) : '', { fontType: 'monospacedDigit' });
      } else {
        app.setBadgeCount(forMe);
        if (dotChanged) tray?.setImage(trayImage(forMe > 0));
      }
      refreshTooltip();
      refreshMenus();
    }
    const relayViews = () => relays.entries().map(([id, relay]) => ({ id, name: accountName(id), state: relay.view() }));
    const accountName = (id) => { const account = accounts.state.accounts[accounts.accountOf(id)]; return account?.name || account?.email || 'tavya'; };
    const tooltip = () => `${forMe ? `tavya · ${forMe} for you` : 'tavya'}${relayViews().map(({ state }) => relayTooltip(state)).join('')}`;
    function refreshTooltip() { tray?.setToolTip(tooltip()); }

    // ── route agents' browsing through this computer (wiki features/browsing-relay): a connection per account ──
    const relays = createRelays({ origin: ORIGIN, settings, version: app.getVersion(), log,
      onChange: (id, state) => { bridge.emit(views.get(id)?.webContents, 'TavyaRelay', 'relayStatus', state); refreshTooltip(); refreshMenus(); } });
    const relayOf = (id) => relays.ensure(id, { deviceToken: slot(id).deviceToken, session: slot(id).ses });
    app.on('before-quit', () => relays.stopAll());

    // ── tavya's browser (wiki features/computer-browser): a Chrome window of its own per account, for its agents ──
    const browsers = createBrowsers({ origin: ORIGIN, settings, version: app.getVersion(), packaged: app.isPackaged, log,
      onChange: () => refreshMenus() });
    const browserOf = (id) => browsers.ensure(id, { deviceToken: slot(id).deviceToken, account: () => {
      const accountId = accounts.accountOf(id);
      const known = accountId ? accounts.state.accounts[accountId] : null;
      return known ? { id: accountId, name: known.name, email: known.email } : null;
    } });
    app.on('before-quit', () => { void browsers.stopAll(); });
    // A computer that wakes (or a screen unlocked after a night) reconnects its browsers now, not at the next check.
    for (const event of ['resume', 'unlock-screen']) powerMonitor.on(event, () => browsers.nudgeAll());

    // ── this screen for agents (wiki features/person-computer-use): a switch per account, one screen for all ──
    const sharedScreen = createSharedScreen({ open: () => openScreen(),
      locked: () => { try { return powerMonitor.getSystemIdleState(1) === 'locked'; } catch { return false; } },
      overlay: ({ onStop, onResume }) => createOverlay({ BrowserWindow, screen: require('electron').screen, onStop, onResume }) });
    const screens = createScreens({ origin: ORIGIN, settings, version: app.getVersion(), log, shared: sharedScreen,
      unavailable: () => screenUnavailable(), onChange: () => refreshMenus() });
    sharedScreen.listeners.add(() => refreshMenus());
    const screenOf = (id) => screens.ensure(id, { deviceToken: slot(id).deviceToken, account: () => {
      const accountId = accounts.accountOf(id);
      return accountId && accounts.state.accounts[accountId] ? { id: accountId } : null;
    } });
    app.on('before-quit', () => { void screens.stopAll(); });
    for (const event of ['resume', 'unlock-screen']) powerMonitor.on(event, () => screens.nudgeAll());

    // ── the accounts: what each page is told, and what follows when they change ──
    function emitAccounts() {
      for (const [id, view] of views) bridge.emit(view.webContents, 'TavyaAccounts', 'accounts', accounts.list(id));
      setBadge(accounts.total());
      refreshMenus();
    }
    /** Its device token was refused: that account alone is signed out here; its page says so when next shown. */
    function accountEnded(id) {
      if (!accounts.accountOf(id)) return;
      accounts.signedOut(id);
      relays.get(id)?.stop();
      void browsers.get(id)?.stop();
      void screens.get(id)?.stop();
      log('signed out', accounts.accountOf(id));
      emitAccounts();
    }
    /** Sign out where tavya sees it (the session and the app's grant), then wipe the slot's storage, token and files. */
    async function dropSlot(id) {
      const view = views.get(id);
      const entry = slots.get(id) ?? slot(id);
      views.delete(id);
      slots.delete(id);
      relays.drop(id);
      void browsers.drop(id);
      void screens.drop(id);
      accounts.forMe.delete(id);
      if (view) { win?.contentView.removeChildView(view); if (!view.webContents.isDestroyed()) view.webContents.close(); }
      for (const other of BrowserWindow.getAllWindows()) if (other.webContents.session.getStoragePath() === entry.storage) other.destroy();
      // What it takes to end it on tavya, kept until tavya hears it (offline: retried), then wiped here.
      const refresh = entry.deviceToken.read();
      const cookie = (await entry.ses.cookies.get({ url: ORIGIN }).catch(() => [])).map(({ name, value }) => `${name}=${value}`).join('; ');
      revocations.add({ refresh, cookie }).catch((error) => log('ending a removed sign-in', error.message));
      await entry.deviceToken.clear();
      await entry.offline?.methods.wipe().catch(() => {});
      await entry.ses.clearStorageData().catch(() => {});
      await entry.ses.clearCache().catch(() => {});
      try { entry.ses.protocol.unhandle(OFFLINE_SCHEME); } catch { /* not handled */ }
    }
    /** Open a console page in an account's view: in place through its console's listener, else by loading it. */
    function openIn(id, target) {
      showSlot(id);
      showWindow();
      const contents = views.get(id).webContents;
      if (!fromConsole(contents.getURL())) {
        if (target.path) contents.loadURL(`${ORIGIN}${target.path}`);
        if (target.ask) pendingOpen = { target: { ...target, path: null }, at: Date.now() };
        return;
      }
      if (!bridge.emit(contents, 'TavyaDesktop', 'open', target)) {
        if (target.path) contents.loadURL(`${ORIGIN}${target.path}`); else pendingOpen = { target, at: Date.now() };
      }
    }
    // The whole slot goes (Remove, signing out): its Finder / File Explorer projects too, and only its own.
    async function removeSlotProjects(id) {
      const kept = [
        ...((await finder?.methods.removeAll({}, id).catch(() => null))?.kept ?? []),
        ...((await explorer?.methods.removeAll({}, id).catch(() => null))?.kept ?? []),
      ];
      // Edits not yet in tavya were moved out, never deleted: say where.
      if (kept.length) notify(`Edits kept on this ${MAC ? 'Mac' : 'PC'}`, 'Not yet in tavya. Click to open them.', () => { for (const folder of kept) shell.openPath(folder); });
    }

    // ── shortcut, launch at login, updates ──
    const hotkey = new Hotkey({ globalShortcut, platform: process.platform, portal: LINUX, onPress: () => openTarget({ path: null, url: null, ask: true }) });
    const hotkeyStatus = hotkey.set(settings.get('hotkey', defaultAccelerator()));
    if (!hotkeyStatus.registered && hotkeyStatus.reason && settings.get('hotkeyWarned') !== hotkeyStatus.accelerator) {
      // Say it once per shortcut, plainly; Profile shows it for as long as it lasts.
      settings.set('hotkeyWarned', hotkeyStatus.accelerator);
      notify('Ask shortcut unavailable', hotkeyStatus.reason);
    }
    const packageType = (() => { try { return fs.readFileSync(path.join(process.resourcesPath, 'package-type'), 'utf8').trim(); } catch { return null; } })();
    let autoUpdater = null;
    const kind = updateKind({ packaged: app.isPackaged, packageType });
    if (kind !== 'none') ({ autoUpdater } = require('electron-updater'));
    const updates = new Updates({
      autoUpdater, kind, origin: ORIGIN, current: app.getVersion(), log,
      onStatus: (status) => {
        for (const view of views.values()) bridge.emit(view.webContents, 'TavyaDesktop', 'updateStatus', status);
        refreshMenus();
        if (manualCheck && ['none', 'error', 'available', 'ready'].includes(status.state)) {
          manualCheck = false;
          if (status.state === 'none') notify('tavya is up to date', `Version ${status.current}`);
          else if (status.state === 'error') notify('Couldn’t check for updates', status.error);
          else if (status.state === 'available') notify(`tavya ${status.version} is available`, 'Download it from the tavya menu.');
        }
        if (status.state === 'ready') notify(`tavya ${status.version} is ready`, 'Restart tavya to update.');
      },
    });
    updates.start();

    // Finder (Mac, macOS 13+, builds that carry the extension) and File Explorer (Windows 10 1809+, builds that carry
    // tavya-files.exe): src/plugins/finder.cjs, explorer.cjs. A project's folder belongs to the account that added it.
    const syncOwners = { owner: (projectId) => accounts.syncOwner(projectId), setOwner: (projectId, id) => accounts.setSyncOwner(projectId, id),
      held: () => Object.values(accounts.state.accounts).map((account) => account.slot) };
    const finderRaw = finderPlugin({ native: loadFinder(), origin: ORIGIN, shell, log });
    const explorerRaw = explorerPlugin({ helper: helperAt(helperPath()), origin: ORIGIN, shell, log, notify: (title, body) => notify(title, body) });
    const finder = ownedSync(finderRaw, syncOwners);
    const explorer = ownedSync(explorerRaw, syncOwners);
    /** A plugin whose every method acts for the calling page's account. */
    const perAccount = (methods) => Object.fromEntries(Object.entries(methods).map(([name, run]) =>
      [name, async (options, context) => run(options, slotOf(context.webContents) ?? refuse())]));
    const refuse = () => { throw { code: 'forbidden', message: 'Not an account’s page.' }; };

    // ── the bridge's plugins (contract 1) ──
    const keychain = slot(accounts.shown()).deviceToken.secure();
    bridge.register('TavyaSignIn', {
      methods: perAccount({
        open: async ({ url }) => {
          signIn?.cancel();
          const attempt = loopbackSignIn(url, { origin: ORIGIN, openExternal: (href) => shell.openExternal(href), onReturn: () => showWindow() });
          signIn = attempt;
          try { return await attempt.promise; } finally { if (signIn === attempt) signIn = null; }
        },
        // Offered only where the OS keychain can hold it, so the console never asks for a token nobody can keep.
        ...(keychain ? { saveDeviceToken: async ({ token }, id) => { await slot(id).deviceToken.save(token); relays.get(id)?.reconnect(); browsers.get(id)?.signedIn(); screens.get(id)?.signedIn(); } } : {}),
        // Signing out also takes this account's projects out of Finder / File Explorer (unregistering their sync
        // roots) and revokes their tokens; the other accounts' stay.
        clearDeviceToken: async (_options, id) => {
          await slot(id).deviceToken.clear();
          await removeSlotProjects(id);
        },
      }),
    });
    bridge.register('TavyaRelay', {
      methods: perAccount({ get: async (_options, id) => relayOf(id).get(), set: async (options, id) => relayOf(id).set(options) }),
      events: ['relayStatus'],
    });
    bridge.register('TavyaAccounts', {
      methods: perAccount({
        list: async (_options, id) => accounts.list(id),
        here: async (info, id) => {
          const known = info?.id ? { id: String(info.id), name: info.name, email: info.email, ...(info.image ? { image: info.image } : {}) } : {};
          const { use, drop, orphans = [] } = accounts.here(id, known);
          // Projects the slot's previous account put in Finder / File Explorer are not this one's.
          for (const projectId of orphans) for (const plugin of [finderRaw, explorerRaw])
            await plugin?.methods.remove({ projectId }).catch((error) => log('removing a project of an account gone', error.message));
          if (use) showSlot(accounts.slotOf(use));
          for (const gone of drop) await dropSlot(gone);
          if (known.id && !use) { relayOf(id).resume(); browserOf(id).resume(); screenOf(id).resume(); }
          if (!known.id) { relays.get(id)?.stop(); void browsers.get(id)?.stop(); void screens.get(id)?.stop(); }
          emitAccounts();
          return use ? { use } : {};
        },
        use: async ({ id: account, path: target } = {}) => {
          if (accounts.state.adding) { const adding = accounts.cancelAdd(); if (adding && adding !== accounts.slotOf(account)) await dropSlot(adding); }
          accounts.use(String(account));
          const id = accounts.slotOf(account);
          if (typeof target === 'string' && target.startsWith('/') && !target.startsWith('//')) openIn(id, { path: target, url: null, ask: false });
          else { showSlot(id); showWindow(); }
          emitAccounts();
        },
        add: async () => { showSlot(accounts.add()); emitAccounts(); },
        cancelAdd: async () => {
          const adding = accounts.cancelAdd();
          showSlot(accounts.shown());
          if (adding && adding !== accounts.shown()) await dropSlot(adding);
          emitAccounts();
        },
        remove: async ({ id: account } = {}) => {
          const id = accounts.slotOf(String(account));
          if (!id) return;
          await removeSlotProjects(id);
          accounts.remove(String(account));
          await dropSlot(id);
          showSlot(accounts.shown());
          emitAccounts();
        },
        route: async ({ path: target, as } = {}, id) => {
          if (typeof target !== 'string' || !target.startsWith('/') || target.startsWith('//')) throw { code: 'invalid', message: 'Not a console page.' };
          return routeLink({ path: target, as: typeof as === 'string' ? as : undefined, current: accounts.accountOf(id), accounts: accounts.signedIn(),
            check: async (account, linkPath) => {
              const response = await asAccount(accounts.slotOf(account), `${ORIGIN}/api/user/link-access?path=${encodeURIComponent(linkPath)}`);
              if ([401, 403, 404].includes(response.status)) return null;
              if (!response.ok) throw new Error(`link-access ${response.status}`);
              return response.json();
            } });
        },
      }),
      events: ['accounts'],
    });
    bridge.register('TavyaDesktop', {
      methods: {
        show: async (_options, context) => { const id = slotOf(context.webContents); if (id && views.get(id)?.webContents === context.webContents) showSlot(id); showWindow(); },
        setBadge: async ({ count }, context) => {
          const id = slotOf(context.webContents);
          if (!id) return;
          accounts.forMe.set(id, Math.max(0, Math.floor(Number(count) || 0)));
          emitAccounts();
        },
        getHotkey: async () => hotkey.status(),
        setHotkey: async ({ accelerator }) => {
          // A valid shortcut is kept even when it can't register now (it is retried at the next start);
          // an invalid one changes nothing.
          const status = hotkey.set(accelerator ?? '');
          settings.set('hotkey', hotkey.accelerator);
          refreshMenus();
          return status;
        },
        getLaunchAtLogin: async () => ({ enabled: await launchAtLogin.refresh() }),
        setLaunchAtLogin: async ({ enabled }) => { const now = await launchAtLogin.set(!!enabled); refreshMenus(); return { enabled: now }; },
        getUpdateStatus: async () => updates.status(),
        checkForUpdates: async () => updates.check(),
        installUpdate: async () => { quitting = true; if (!updates.install()) quitting = false; },
        // An ask's notification with its one-tap answers as buttons (#1852, wiki features/push-and-voice § Answers in a
        // notification): Electron shows buttons on macOS only, so elsewhere {shown: false} and the console shows its own.
        // A press, or a click, goes back to the console that asked (`notificationAction`), which gives the answer.
        notifyAsk: async (options, context) => ({ shown: askNotifications.show(options || {}, context.webContents) }),
        closeAsk: async ({ tag } = {}) => { askNotifications.close(tag); },
      },
      events: ['open', 'updateStatus', 'notificationAction'],
      onListen: (eventName, contents) => { if (eventName === 'open' && contents === shownContents()) flushPendingOpen(contents); },
    });
    bridge.register('TavyaOfflineFiles', slot(accounts.shown()).offline ? {
      methods: Object.fromEntries(Object.keys(slot(accounts.shown()).offline.methods).map((name) =>
        [name, async (options, context) => { const id = slotOf(context.webContents); if (!id) refuse(); return slot(id).offline.methods[name](options); }])),
    } : null);
    bridge.register('TavyaFinder', finder ? { methods: perAccount(finder.methods) } : null);
    bridge.register('TavyaExplorer', explorer ? { methods: perAccount(explorer.methods) } : null);

    // ── menus ──
    function trayMenu() {
      const status = updates.status();
      const update = {
        idle: { label: 'Check for updates…', click: () => { manualCheck = true; updates.check(); } },
        none: { label: 'Check for updates…', click: () => { manualCheck = true; updates.check(); } },
        error: { label: 'Check for updates…', click: () => { manualCheck = true; updates.check(); } },
        checking: { label: 'Checking for updates…', enabled: false },
        downloading: { label: status.percent ? `Downloading update… ${status.percent}%` : 'Downloading update…', enabled: false },
        ready: { label: `Restart to update to ${status.version}`, click: () => { quitting = true; updates.install(); } },
        available: { label: `Download tavya ${status.version}…`, click: () => openExternal(status.url) },
      }[status.state];
      const shortcut = hotkey.status();
      const signedIn = accounts.signedIn();
      // One account: For me. Several: each account's For me, the one shown checked (a switcher too).
      const forMeItems = signedIn.length > 1
        ? signedIn.map((account) => {
          const id = accounts.slotOf(account);
          const count = accounts.forMe.get(id) ?? 0;
          return { label: `${accountName(id)}${count ? ` (${count})` : ''}`, type: 'radio', checked: id === shownSlot,
            click: () => { accounts.use(account); openIn(id, { path: '/', url: null, ask: false }); emitAccounts(); } };
        })
        : [{ label: forMe ? `For me (${forMe})` : 'For me', click: () => openTarget({ path: '/', url: null, ask: false }) }];
      const relayItems = signedIn.length > 1
        ? relayTrayItemsForAccounts(signedIn.map((account) => accounts.slotOf(account)))
        : relayTrayItems(relays.get(shownSlot)?.view() ?? { enabled: false }, (enabled) => { void relayOf(shownSlot).set({ enabled }).catch((error) => log('relay', error.message)); });
      return Menu.buildFromTemplate([
        { label: 'Open tavya', click: () => showWindow() },
        { label: 'Ask tavya', ...(shortcut.registered ? { accelerator: shortcut.accelerator, registerAccelerator: false } : {}),
          click: () => openTarget({ path: null, url: null, ask: true }) },
        ...forMeItems,
        { type: 'separator' },
        ...relayItems,
        browserTrayItem(signedIn.map((account) => { const id = accounts.slotOf(account); return [id, browserOf(id).view(), accountName(id)]; }),
          (id, enabled) => { void browserOf(id).set({ enabled }).catch((error) => log('tavya’s browser', error.message)); }),
        // Only where this system's screen can be lent (Linux, the Mac, Windows): elsewhere it would be a switch that does nothing.
        ...(screenUnavailable() === SCREEN_ELSEWHERE ? [] : screenTrayItems(signedIn.map((account) => { const id = accounts.slotOf(account); return [id, screenOf(id).view(), accountName(id)]; }),
          (id, enabled) => { void screenOf(id).set({ enabled }).catch((error) => log('screen', error.message)); },
          { stopped: sharedScreen.stopped, resume: () => sharedScreen.resume() })),
        { type: 'separator' },
        { label: 'Launch at login', type: 'checkbox', checked: launchAtLogin.get(), click: (item) => { void Promise.resolve(launchAtLogin.set(item.checked)).finally(refreshMenus); } },
        ...(update ? [update] : []),
        { type: 'separator' },
        { label: 'Quit tavya', accelerator: MAC ? 'Command+Q' : 'Control+Q', registerAccelerator: false, click: () => { quitting = true; app.quit(); } },
      ]);
    }
    /** Several accounts: the switch for each, under one item, and what each carries now. */
    function relayTrayItemsForAccounts(ids) {
      const items = [{ label: 'Route agents’ browsing through this computer', submenu: ids.map((id) => ({
        label: accountName(id), type: 'checkbox', checked: !!relays.get(id)?.view().enabled,
        click: (item) => { void relayOf(id).set({ enabled: item.checked }).catch((error) => log('relay', error.message)); } })) }];
      for (const id of ids) {
        const state = relays.get(id)?.view();
        if (!state?.enabled) continue;
        for (const line of relayTrayItems(state, () => {}).slice(1)) items.push({ ...line, label: line.submenu ? line.label : `${accountName(id)}: ${line.label}` });
      }
      return items;
    }
    function appMenu() {
      return Menu.buildFromTemplate([
        ...(MAC ? [{ role: 'appMenu' }] : [{ label: 'File', submenu: [{ label: 'Close Window', accelerator: 'Control+W', click: (_item, used) => closeWindow(used) },
          { label: 'Quit', accelerator: 'Control+Q', click: () => { quitting = true; app.quit(); } }] }]),
        { role: 'editMenu' },
        { label: 'View', submenu: [
          { label: 'Back', accelerator: MAC ? 'Command+[' : 'Alt+Left', click: (_item, used) => consoleOf(used)?.navigationHistory.goBack() },
          { label: 'Forward', accelerator: MAC ? 'Command+]' : 'Alt+Right', click: (_item, used) => consoleOf(used)?.navigationHistory.goForward() },
          { type: 'separator' },
          { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: (_item, used) => consoleOf(used)?.reload() },
          { label: 'Force Reload', accelerator: 'Shift+CmdOrCtrl+R', click: (_item, used) => consoleOf(used)?.reloadIgnoringCache() },
          { label: 'Toggle Developer Tools', accelerator: MAC ? 'Alt+Command+I' : 'Control+Shift+I', click: (_item, used) => consoleOf(used)?.toggleDevTools() },
          { type: 'separator' },
          { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: (_item, used) => zoom(used, 0) },
          { label: 'Zoom In', accelerator: 'CmdOrCtrl+Plus', click: (_item, used) => zoom(used, 0.5) },
          { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: (_item, used) => zoom(used, -0.5) },
          { type: 'separator' }, { role: 'togglefullscreen' },
        ] },
        { role: 'windowMenu' },
      ]);
    }
    // The menu acts on the window it was used from (Electron passes it; for a key, the
    // focused one): the main window hides (it lives on in the tray), another closes.
    // In the main window it acts on the account shown.
    const menuWindow = (used) => (used && !used.isDestroyed?.() ? used : BaseWindow.getFocusedWindow() || win);
    function consoleOf(used) {
      const target = menuWindow(used);
      return target === win ? shownContents() : target?.webContents;
    }
    function zoom(used, step) {
      const contents = consoleOf(used);
      if (contents) contents.setZoomLevel(step === 0 ? 0 : contents.getZoomLevel() + step);
    }
    function closeWindow(used) {
      const target = menuWindow(used);
      if (!target || target === win) win?.hide(); else target.close();
    }
    function refreshMenus() { tray?.setContextMenu(trayMenu()); }

    function contextMenu(contents, params) {
      const items = [];
      for (const suggestion of params.dictionarySuggestions || []) items.push({ label: suggestion, click: () => contents.replaceMisspelling(suggestion) });
      if (params.misspelledWord) items.push({ label: 'Add to dictionary', click: () => contents.session.addWordToSpellCheckerDictionary(params.misspelledWord) }, { type: 'separator' });
      if (params.linkURL && /^(https?|mailto):/.test(params.linkURL)) items.push({ label: 'Open link in browser', click: () => openExternal(params.linkURL) },
        { label: 'Copy link', click: () => require('electron').clipboard.writeText(params.linkURL) }, { type: 'separator' });
      const can = params.editFlags || {};
      if (params.isEditable) items.push({ role: 'cut', enabled: can.canCut }, { role: 'copy', enabled: can.canCopy }, { role: 'paste', enabled: can.canPaste }, { type: 'separator' }, { role: 'selectAll' });
      else if (params.selectionText) items.push({ role: 'copy' });
      while (items.length && items.at(-1).type === 'separator') items.pop();
      if (items.length) Menu.buildFromTemplate(items).popup({ window: windowOf(contents) || undefined });
    }

    Menu.setApplicationMenu(appMenu());
    tray = new Tray(trayImage(false));
    tray.setToolTip('tavya');
    // A slot being added when the app last quit is dropped, unless it is the only one.
    if (accounts.state.adding && Object.keys(accounts.state.accounts).length) {
      const adding = accounts.cancelAdd();
      void dropSlot(adding).catch((error) => log('dropping a slot', error.message));
    }
    for (const account of accounts.signedIn()) { relayOf(accounts.slotOf(account)).resume(); browserOf(accounts.slotOf(account)).resume(); screenOf(accounts.slotOf(account)).resume(); }
    if (!MAC) tray.on('click', () => showWindow());
    // The Store's copy learns its startup task's state from Windows (the menu shows it once known).
    void launchAtLogin.refresh().then(refreshMenus, () => {});
    // Started by a link (or a Mac open-url before ready): open that page; Ask waits for the console to listen.
    const initial = startTarget || pendingOpen?.target;
    pendingOpen = initial?.ask ? { target: { ...initial, path: null }, at: Date.now() } : null;
    createWindow(initial?.path);
    refreshMenus();
    // What the tray and menus show, for diagnostics and tests (main process only; pages can't reach it).
    let trayPopup = null;
    globalThis.tavyaDesktop = {
      tray: () => ({ tooltip: tooltip(), forMe, items: trayMenu().items.map((item) => item.label || item.type) }),
      relay: () => relays.get(shownSlot)?.view() ?? { enabled: false, status: 'stopped' },
      relays: () => Object.fromEntries(relays.entries().map(([id, relay]) => [accounts.accountOf(id) ?? id, relay.view()])),
      browsers: () => Object.fromEntries(browsers.entries().map(([id, browser]) => [accounts.accountOf(id) ?? id, browser.view()])),
      screens: () => Object.fromEntries(screens.entries().map(([id, screen]) => [accounts.accountOf(id) ?? id, screen.view()])),
      /** The tray's menu shown in the window, for a screen recording (a bare X server has no tray to click). */
      popupTray: () => { trayPopup = trayMenu(); trayPopup.popup({ window: win, x: 430, y: 8 }); },
      closeTrayPopup: () => { trayPopup?.closePopup(win); trayPopup = null; },
      /** Click a tray item by its label (in a submenu too), as a person would (Electron toggles a checkbox first). */
      clickTray: (label) => {
        const find = (items) => { for (const item of items) { if (item.label === label) return item; const inner = item.submenu && find(item.submenu.items); if (inner) return inner; } };
        const item = find(trayMenu().items);
        if (!item) return false;
        item.click({}, win, null);
        return true;
      },
      hotkey: () => hotkey.status(),
      deviceToken: () => ({ secure: slot(shownSlot).deviceToken.secure(), saved: slot(shownSlot).deviceToken.has() }),
      updates: () => updates.status(),
      window: () => win,
      accounts: () => ({ ...accounts.state, shown: shownSlot, views: [...views.keys()] }),
      revocations: () => revocations,
      slotDir: (id) => accounts.slotDir(id),
      view: (id = shownSlot) => views.get(id)?.webContents ?? null,
    };
  });

  function showWindow() {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    if (MAC) app.focus({ steal: true });
  }

  /** Open a console page or Ask: in the account shown (its console asks which account can see a page), else once it listens. */
  function openTarget(target) {
    if (!win) { pendingOpen = { target, at: Date.now() }; return; }
    showWindow();
    const contents = views.get(shownSlot)?.webContents;
    if (!contents) return;
    if (!fromConsole(contents.getURL())) {
      // The offline page, or still loading: load the page asked for; Ask waits for the listener.
      if (target.path) contents.loadURL(`${ORIGIN}${target.path}`);
      if (target.ask) pendingOpen = { target: { ...target, path: null }, at: Date.now() };
      return;
    }
    if (!bridge.emit(contents, 'TavyaDesktop', 'open', target)) pendingOpen = { target, at: Date.now() };
  }
  function flushPendingOpen(contents) {
    if (!pendingOpen) return;
    const { target, at } = pendingOpen;
    pendingOpen = null;
    if (Date.now() - at < PENDING_OPEN_MS) bridge.emit(contents, 'TavyaDesktop', 'open', target);
  }
}

/** Only web and mail links leave the app, to the system's handler. */
function openExternal(url) {
  try {
    const { protocol } = new URL(url);
    if (['https:', 'http:', 'mailto:'].includes(protocol)) shell.openExternal(url).catch((error) => log('open external', error.message));
  } catch { /* not a URL */ }
}

/**
 * The asks' notifications with buttons (macOS: Electron's `actions`), one per task (its tag), replaced by the next.
 * Labels are the server's fixed words (src/domain/ask-answers.ts); at most three.
 */
const askNotifications = {
  shown: new Map(),
  show({ title, body, tag, silent, answers }, contents) {
    if (!MAC || !Notification.isSupported() || !Array.isArray(answers) || !answers.length || typeof tag !== 'string') return false;
    const buttons = answers.filter((answer) => answer && typeof answer.id === 'string' && typeof answer.label === 'string' && answer.label.length <= 40).slice(0, 3);
    if (!buttons.length) return false;
    this.close(tag);
    const notification = new Notification({ title: String(title || 'tavya'), body: String(body || ''), silent: !!silent,
      actions: buttons.map((answer) => ({ type: 'button', text: answer.label })) });
    const tell = (answer) => { if (!contents.isDestroyed()) contents.send('tavya:event', 'TavyaDesktop', 'notificationAction', { tag, answer }); };
    notification.on('action', (_event, index) => { this.forget(tag, notification); tell(buttons[index]?.id ?? null); });
    notification.on('click', () => { this.forget(tag, notification); tell(null); });
    notification.on('close', () => this.forget(tag, notification));
    this.shown.set(tag, notification);
    notification.show();
    return true;
  },
  close(tag) { const shown = this.shown.get(tag); this.shown.delete(tag); shown?.close(); },
  forget(tag, notification) { if (this.shown.get(tag) === notification) this.shown.delete(tag); },
};

function notify(title, body, onClick) {
  if (!Notification.isSupported()) return log(title, body);
  const notification = new Notification({ title, body, silent: true });
  if (onClick) notification.on('click', onClick);
  notification.show();
}
