// Show tab on the very computer tavya's browser runs on (wiki features/computer-browser § Show tab): Chrome makes the
// task's tab active in its window, but whether that window comes in front of the others is the desktop's to decide.
// Chrome's own request is refused almost everywhere a program asks for itself while another program has the person's
// attention: Wayland gives focus only with a token from the program the person just used (xdg-activation), Windows'
// foreground lock lets only the foreground program hand it on, macOS 14 asks programs to yield activation. So this asks
// the desktop itself, with what it offers its person's own tools:
// - X11 (and a Chrome under XWayland): EWMH's _NET_ACTIVE_WINDOW, through wmctrl or xdotool when installed;
// - Wayland: sway (swaymsg), Hyprland (hyprctl), KDE Plasma (kdotool); GNOME offers programs nothing (its Shell's Eval
//   is closed since GNOME 41), so there it is not raised and tavya names the window instead;
// - macOS: NSRunningApplication.activate of that Chrome's own process (no permission asked);
// - Windows: WScript.Shell's AppActivate of that process (Windows may only flash it in the taskbar).
// `raised` is what the desktop answered, never a promise the person sees it: tavya always names the window too.
// Node built-ins only (bundled into the CLI and the desktop app with local-browser.mjs).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const RAISE_MS = 2_000;

/** Is `name` a program on PATH (Linux)? */
export function onPath(name, env = process.env) {
  return (env.PATH ?? '').split(path.delimiter).filter(Boolean).some((dir) => {
    try { fs.accessSync(path.join(dir, name), fs.constants.X_OK); return true; } catch { return false; }
  });
}

/**
 * What to run to raise the window titled `title` (starting with it; none: by process only) of Chrome's process `pid`,
 * in order (the first that succeeds wins):
 * [{program, args, ok?(stdout)}]. Empty: this desktop offers nothing.
 */
export function raiseCommands({ title, pid, platform = process.platform, env = process.env, has = (name) => onPath(name, env) }) {
  const out = [];
  const id = Number.isInteger(pid) && pid > 0 ? pid : undefined;
  if (platform === 'darwin') {
    if (id) out.push({ program: 'osascript', args: ['-l', 'JavaScript', '-e',
      `ObjC.import('AppKit'); const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${id}); app && !app.isNil() ? app.activateWithOptions(3) : false`],
    ok: (stdout) => /true/i.test(stdout) });
    return out;
  }
  if (platform === 'win32') {
    if (id) out.push({ program: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', `(New-Object -ComObject WScript.Shell).AppActivate(${id})`],
      ok: (stdout) => /true/i.test(stdout) });
    return out;
  }
  if (platform !== 'linux') return out;
  const wayland = !!env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === 'wayland';
  if (wayland) {
    if (env.SWAYSOCK && id && has('swaymsg')) out.push({ program: 'swaymsg', args: [`[pid=${id}] focus`] });
    if (env.HYPRLAND_INSTANCE_SIGNATURE && id && has('hyprctl')) out.push({ program: 'hyprctl', args: ['dispatch', 'focuswindow', `pid:${id}`], ok: (stdout) => !/error|no such/i.test(stdout) });
    if (title && /kde/i.test(env.XDG_CURRENT_DESKTOP ?? '') && has('kdotool')) out.push({ program: 'kdotool', args: ['search', '--name', escapeRegex(title), 'windowactivate'] });
  }
  // X11, or a Chrome under XWayland (its windows are X11 windows there).
  if (env.DISPLAY && title) {
    if (has('wmctrl')) out.push({ program: 'wmctrl', args: ['-a', title] });
    if (has('xdotool')) out.push({ program: 'xdotool', args: ['search', '--name', `^${escapeRegex(title)}`, 'windowactivate'] });
  }
  return out;
}

const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Ask this desktop to raise the window: {raised, how} (how: the program that did). Never throws. */
export async function raiseWindow({ title, pid, platform = process.platform, env = process.env, has, run = runProgram }) {
  for (const command of raiseCommands({ title, pid, platform, env, ...(has ? { has } : {}) })) {
    const answer = await run(command.program, command.args).catch(() => undefined);
    if (answer && answer.code === 0 && (!command.ok || command.ok(answer.stdout))) return { raised: true, how: command.program };
  }
  return { raised: false };
}

function runProgram(program, args) {
  return new Promise((resolve) => {
    execFile(program, args, { timeout: RAISE_MS, windowsHide: true }, (error, stdout) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout ?? '') });
    });
  });
}
