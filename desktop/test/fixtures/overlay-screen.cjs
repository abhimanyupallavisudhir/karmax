// Electron main for test/screen-mac.test.cjs and test/screen-windows.test.cjs: the amber frame and pill on a real Mac
// or Windows, as the system lists them.
// Prints one JSON line: how many of tavya's own windows the overlay claims (left out of what agents are told), any it
// misses, and where the pill sits; with SCREEN_SHOTS_DIR, what an agent sees while it works.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, screen } = require('electron');
const { createOverlay } = require('../../src/screen/overlay.cjs');
const { MacScreen } = require('../../src/screen/mac.cjs');
const { WindowsScreen } = require('../../src/screen/windows.cjs');
const { ScreenController } = require('../../src/screen/controller.cjs');

app.dock?.hide();
app.whenReady().then(async () => {
  let out;
  try {
    const overlay = createOverlay({ BrowserWindow, screen, onStop() {}, onResume() {} });
    overlay.acting({ task: { num: 12 }, words: 'Typing in TextEdit' });
    // The pill's page loaded and painted (a cold Electron on CI takes a while).
    const pill = () => BrowserWindow.getAllWindows().find((w) => w.getBounds().height === 40);
    for (let i = 0; i < 100 && (!pill() || pill().webContents.isLoading()); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    overlay.acting({ task: { num: 12 }, words: 'Typing in TextEdit' });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const edges = BrowserWindow.getAllWindows().filter((w) => w !== pill()).map((w) => w.getBounds());
    const display = screen.getPrimaryDisplay().bounds;
    const backend = process.platform === 'win32' ? await WindowsScreen.open() : await MacScreen.open({ ask: false });
    const windows = await backend.windows();
    const own = windows.filter((w) => w.own);
    const claimed = own.filter((w) => overlay.passThrough(w));
    const controller = new ScreenController({ backend, settleMs: 0, passThrough: (w) => overlay.passThrough(w) });
    const shot = await controller.run({ args: { action: 'screenshot' } });
    if (process.env.SCREEN_SHOTS_DIR) {
      fs.mkdirSync(process.env.SCREEN_SHOTS_DIR, { recursive: true });
      fs.writeFileSync(path.join(process.env.SCREEN_SHOTS_DIR, '05-agent-at-work.png'), Buffer.from(shot.image, 'base64'));
    }
    out = { display, edges, own: own.length, claimed: claimed.length, missed: own.filter((w) => !overlay.passThrough(w)).map((w) => [w.title, w.layer, w.rect]), hidden: shot.hidden ?? '' };
    controller.close();
    overlay.close();
  } catch (error) { out = { error: String(error?.stack ?? error) }; }
  process.stdout.write(`${JSON.stringify(out)}\n`);
  app.exit(0);
});
