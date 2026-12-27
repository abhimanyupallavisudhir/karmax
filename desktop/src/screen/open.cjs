// This computer's screen backend, by platform and session (wiki features/person-computer-use § Platforms): Linux on
// X11 now; GNOME on Wayland through the desktop portals, then the Mac and Windows, follow.
'use strict';

/** Not on this operating system yet (the tray shows no switch). */
const SCREEN_ELSEWHERE = 'not on this system yet';

/** Why this computer's screen cannot be lent to agents yet, or undefined when it can. */
function screenUnavailable(env = process.env, platform = process.platform) {
  if (platform !== 'linux') return SCREEN_ELSEWHERE;
  const session = String(env.XDG_SESSION_TYPE ?? '').toLowerCase();
  if (session === 'wayland' || (env.WAYLAND_DISPLAY && session !== 'x11')) return 'not on Wayland yet';
  if (!env.DISPLAY) return 'no screen here';
  return undefined;
}

/** Open the backend (it throws where screenUnavailable says why). */
async function openScreen({ env = process.env, platform = process.platform, self = process.pid } = {}) {
  const why = screenUnavailable(env, platform);
  if (why) throw Object.assign(new Error(why), { unavailable: true });
  const { LinuxX11Screen } = require('./linux-x11.cjs');
  return LinuxX11Screen.open({ display: env.DISPLAY, self });
}

module.exports = { screenUnavailable, openScreen, SCREEN_ELSEWHERE };
