// This computer's screen backend, by platform and session (wiki features/person-computer-use § Platforms): Linux on
// X11 (the app's own X client) and on GNOME under Wayland (GNOME Shell, through tavya's extension), the Mac
// (macOS 14+, the app's tavya-screen helper) and Windows (its tavya-screen.exe).
'use strict';

/** Not on this operating system yet (the tray shows no switch). */
const SCREEN_ELSEWHERE = 'not on this system yet';
/** GNOME on Wayland, before the Shell has loaded the extension the app installed: once per computer. */
const SIGN_IN_AGAIN = 'sign out and in once to finish';

const wayland = (env) => {
  const session = String(env.XDG_SESSION_TYPE ?? '').toLowerCase();
  return session === 'wayland' || (!!env.WAYLAND_DISPLAY && session !== 'x11');
};
const gnome = (env) => String(env.XDG_CURRENT_DESKTOP ?? '').split(':').some((d) => /^(gnome|ubuntu|pop|zorin)$/i.test(d));

/** Why this computer's screen cannot be lent to agents yet, or undefined when it can. */
function screenUnavailable(env = process.env, platform = process.platform, mac = {}, win = {}) {
  if (platform === 'darwin') return require('./mac.cjs').macUnavailable(mac);
  if (platform === 'win32') return require('./windows.cjs').windowsUnavailable(win);
  if (platform !== 'linux') return SCREEN_ELSEWHERE;
  if (wayland(env)) return gnome(env) ? undefined : 'on Wayland, GNOME only for now';
  if (!env.DISPLAY) return 'no screen here';
  return undefined;
}

/** Open the backend (it throws, with `unavailable`, where it cannot and says why). */
async function openScreen({ env = process.env, platform = process.platform, self = process.pid, installExtension, LinuxGnomeScreen, mac, win } = {}) {
  const why = screenUnavailable(env, platform, mac, win);
  if (why) throw Object.assign(new Error(why), { unavailable: true });
  if (platform === 'darwin') return require('./mac.cjs').MacScreen.open({ self, ...mac });
  if (platform === 'win32') return require('./windows.cjs').WindowsScreen.open({ self, ...win });
  if (!wayland(env)) {
    const { LinuxX11Screen } = require('./linux-x11.cjs');
    return LinuxX11Screen.open({ display: env.DISPLAY, self });
  }
  const gnomeBackend = require('./linux-gnome.cjs');
  await (installExtension ?? gnomeBackend.installExtension)();
  try { return await (LinuxGnomeScreen ?? gnomeBackend.LinuxGnomeScreen).open({ self }); } catch (error) {
    if (error.extension === 'missing') throw Object.assign(new Error(SIGN_IN_AGAIN), { unavailable: true });
    throw error;
  }
}

module.exports = { screenUnavailable, openScreen, SCREEN_ELSEWHERE, SIGN_IN_AGAIN };
