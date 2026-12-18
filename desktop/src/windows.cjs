// Where a console window opened from another one goes (desktop/src/main.cjs's
// window-open handler): the opener's size, one step down and to the right, so
// both show. Without the opener's bounds, the defaults of the main window.
'use strict';

const STEP = 28;

/** @param {{x: number, y: number, width: number, height: number} | undefined} opener */
function cascadedBounds(opener) {
  if (!opener || !(opener.width > 0) || !(opener.height > 0)) return { width: 1280, height: 840 };
  return { x: Math.round(opener.x + STEP), y: Math.round(opener.y + STEP), width: Math.round(opener.width), height: Math.round(opener.height) };
}

module.exports = { cascadedBounds, STEP };
