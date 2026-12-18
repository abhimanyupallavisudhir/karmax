// Launch at login, off until the person turns it on (tray menu or Profile).
// A Mac uses the system's login items (SMAppService), Windows the Run key
// (Electron's login item settings, started with --hidden) — except the Store's copy,
// whose registry writes stay private to its package: it uses its manifest's startup
// task (`tavyaFiles`: at sign-in tavya-files.exe starts the app with --hidden when
// Open at login is on; `tavya-files startup` sets it and asks Windows, so the
// state is read and changed asynchronously). Linux has no API for it,
// so the app writes an XDG autostart entry (~/.config/autostart), which GNOME,
// KDE, Xfce and the rest read. Started at login, the app waits in the tray.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HIDDEN_FLAG = '--hidden';
const ENTRY_NAME = 'io.tavya.app.desktop';

/** Quote one Exec argument per the Desktop Entry spec. */
function execArgument(value) {
  if (!/[\s"'\\$`<>|&;()*?#~=%]/.test(value)) return value;
  return `"${value.replace(/(["`$\\])/g, '\\$1')}"`;
}

function autostartEntry({ exec, name = 'tavya' }) {
  return [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${name}`,
    `Exec=${execArgument(exec)} ${HIDDEN_FLAG}`,
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

function autostartFile(env = process.env) {
  const config = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(config, 'autostart', ENTRY_NAME);
}

/** The executable a login should start: the AppImage itself, not its mount. */
function linuxExecutable(env = process.env, execPath = process.execPath) {
  return env.APPIMAGE || execPath;
}

/**
 * @param {{ platform?: string, env?: object, windowsStore?: boolean, argv?: string[],
 *   startup?: (args: string[]) => Promise<{enabled?: boolean, error?: string} | null> }} [options]
 * `startup` runs `tavya-files.exe startup [--enable|--disable]` (the Store's copy only).
 * Returns {get() (the last known state), set(enabled) (a boolean, or for the Store a promise of one), refresh(), openedAtLogin()}.
 */
function createLaunchAtLogin(app, { platform = process.platform, env = process.env, windowsStore = process.windowsStore === true,
  argv = process.argv, startup = null } = {}) {
  if (platform === 'win32' && windowsStore) {
    let enabled = false;
    const ask = async (args) => {
      try {
        const answer = startup ? await startup(args) : null;
        if (answer && !answer.error) enabled = answer.enabled === true;
      } catch { /* the helper is missing or Windows refused: the last known state stands */ }
      return enabled;
    };
    return {
      get: () => enabled,
      set: (on) => ask([on ? '--enable' : '--disable']),
      refresh: () => ask([]),
      openedAtLogin: () => argv.includes(HIDDEN_FLAG),
    };
  }
  if (platform === 'darwin') {
    return {
      get: () => app.getLoginItemSettings().openAtLogin === true,
      set: (enabled) => { app.setLoginItemSettings({ openAtLogin: !!enabled }); return app.getLoginItemSettings().openAtLogin === true; },
      refresh: async () => app.getLoginItemSettings().openAtLogin === true,
      openedAtLogin: () => app.getLoginItemSettings().wasOpenedAtLogin === true || argv.includes(HIDDEN_FLAG),
    };
  }
  if (platform === 'win32') {
    const options = { args: [HIDDEN_FLAG] };
    return {
      get: () => app.getLoginItemSettings(options).openAtLogin === true,
      set: (enabled) => { app.setLoginItemSettings({ openAtLogin: !!enabled, ...options }); return app.getLoginItemSettings(options).openAtLogin === true; },
      refresh: async () => app.getLoginItemSettings(options).openAtLogin === true,
      openedAtLogin: () => argv.includes(HIDDEN_FLAG),
    };
  }
  const file = autostartFile(env);
  return {
    get: () => fs.existsSync(file),
    set: (enabled) => {
      if (enabled) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, autostartEntry({ exec: linuxExecutable(env), name: app.getName() }));
      } else {
        fs.rmSync(file, { force: true });
      }
      return fs.existsSync(file);
    },
    refresh: async () => fs.existsSync(file),
    openedAtLogin: () => argv.includes(HIDDEN_FLAG),
  };
}

module.exports = { HIDDEN_FLAG, autostartEntry, autostartFile, linuxExecutable, createLaunchAtLogin };
