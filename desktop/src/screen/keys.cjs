// Key names agents use (the desktop tool's: `ctrl+s`, `enter`, `alt+tab`, `F5`) → X keysyms, which both X11 (XTEST)
// and the Wayland RemoteDesktop portal (NotifyKeyboardKeysym) take.
'use strict';

const NAMED = {
  ctrl: 0xffe3, control: 0xffe3, shift: 0xffe1, alt: 0xffe9, option: 0xffe9, altgr: 0xfe03,
  super: 0xffeb, win: 0xffeb, windows: 0xffeb, cmd: 0xffeb, command: 0xffeb, meta: 0xffeb,
  enter: 0xff0d, return: 0xff0d, esc: 0xff1b, escape: 0xff1b, tab: 0xff09, backspace: 0xff08, delete: 0xffff, del: 0xffff,
  insert: 0xff63, home: 0xff50, end: 0xff57, pageup: 0xff55, page_up: 0xff55, pagedown: 0xff56, page_down: 0xff56,
  up: 0xff52, down: 0xff54, left: 0xff51, right: 0xff53, space: 0x20, menu: 0xff67, print: 0xff61, printscreen: 0xff61,
  capslock: 0xffe5, numlock: 0xff7f, scrolllock: 0xff14, pause: 0xff13,
  plus: 0x2b, minus: 0x2d, equal: 0x3d, comma: 0x2c, period: 0x2e, slash: 0x2f, backslash: 0x5c, semicolon: 0x3b,
};
const MODIFIERS = new Set([0xffe3, 0xffe1, 0xffe9, 0xfe03, 0xffeb]);
const ESCAPE = 0xff1b;

/** One character's keysym (Latin-1 as itself, any other code point as 0x01000000 + it). */
function charKeysym(ch) {
  if (ch === '\n' || ch === '\r') return 0xff0d;
  if (ch === '\t') return 0xff09;
  const cp = ch.codePointAt(0);
  if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff)) return cp;
  return 0x01000000 + cp;
}

/** `ctrl+shift+t` → [keysyms…] (modifiers first). Throws on a name it does not know. */
function parseChord(chord) {
  const parts = String(chord ?? '').trim().split(/\s*\+\s*/).filter(Boolean);
  if (!parts.length) throw Object.assign(new Error('key: give a key or chord, such as enter or ctrl+s'), { code: 'bad_request' });
  return parts.map((part) => {
    const lower = part.toLowerCase();
    if (lower in NAMED) return NAMED[lower];
    const f = /^f(\d{1,2})$/.exec(lower);
    if (f && Number(f[1]) >= 1 && Number(f[1]) <= 24) return 0xffbe + Number(f[1]) - 1;
    if ([...part].length === 1) return charKeysym(part.length === 1 && /[A-Z]/.test(part) ? part.toLowerCase() : part);
    throw Object.assign(new Error(`key: unknown key “${part}”`), { code: 'bad_request' });
  });
}

module.exports = { NAMED, MODIFIERS, ESCAPE, charKeysym, parseChord };
