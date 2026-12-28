// What the person sees while an agent uses their screen (wiki features/person-computer-use § Indicator): a thin amber
// frame around every display (input passes through it) and a pill at the top of the main one naming the task and
// what it does, with Stop (Esc does the same). Paused while they use the mouse or keys; Resume after a stop.
// Electron windows of the app's own, left out of what agents are told of the screen (they are no app to act on): the
// frame lets input through, and the pill steps to the other edge of the screen whenever an agent's pointer would land
// on it, so it never hides an app's menu from agents nor takes their click (an agent can never press Stop or Resume).
'use strict';

const EDGE = 4;
const PILL = { width: 460, height: 40 };
const AMBER = '#f5a524';
/** On every Space and over full-screen apps; on a Mac without hiding the app's Dock icon to get there. */
const ALL_SPACES = { visibleOnFullScreen: true, skipTransformProcessType: true };

const pillHtml = () => `<!doctype html><meta charset="utf-8"><style>
  html,body{margin:0;height:100%;background:transparent;font:13px system-ui,sans-serif;overflow:hidden;user-select:none}
  .pill{box-sizing:border-box;height:100%;display:flex;align-items:center;gap:10px;padding:0 6px 0 14px;border-radius:20px;
    background:#1d1d1f;color:#f5f5f7;border:2px solid ${AMBER}}
  .dot{width:9px;height:9px;border-radius:50%;background:${AMBER};flex:none}
  .paused .dot{background:#8e8e93}
  #words{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  button{font:inherit;border:0;border-radius:14px;padding:5px 12px;background:${AMBER};color:#1d1d1f;font-weight:600;cursor:pointer}
  kbd{font:11px ui-monospace,monospace;opacity:.7;margin-left:4px}
</style><div class="pill" id="pill"><span class="dot"></span><span id="words"></span><button id="act"></button></div>
<script>
  const act = document.getElementById('act');
  act.onclick = () => { document.title = act.dataset.do + ' ' + Date.now(); };
  window.show = (state) => {
    document.getElementById('words').textContent = state.words;
    document.getElementById('pill').className = 'pill' + (state.paused || state.stopped ? ' paused' : '');
    act.dataset.do = state.stopped ? 'resume' : 'stop';
    act.innerHTML = state.stopped ? 'Resume' : state.escOff ? 'Stop<kbd>Esc off</kbd>' : 'Stop<kbd>Esc</kbd>';
    act.title = !state.stopped && state.escOff ? 'The app in front keeps Esc from tavya. Use Stop.' : '';
  };
</script>`;

/** The words on the pill. */
function pillWords({ task, words, paused, stopped }) {
  if (stopped) return 'Agents stopped on this screen';
  const who = task?.num != null ? `#${task.num}` : 'An agent';
  if (paused) return `${who} · paused while you use the computer`;
  return `${who} · ${words || 'using your screen'}`;
}

/**
 * @param {{ BrowserWindow: any, screen: any, onStop: () => void, onResume: () => void, lingerMs?: number }} electron
 */
function createOverlay({ BrowserWindow, screen, onStop, onResume, lingerMs = 8000 }) {
  let frame = [];
  let pill;
  let hideTimer;
  let state = { words: '', task: undefined, paused: false, stopped: false };
  let edge = 'top';
  const common = { frame: false, transparent: false, resizable: false, movable: false, minimizable: false, maximizable: false, focusable: false,
    skipTaskbar: true, alwaysOnTop: true, hasShadow: false, show: false, webPreferences: { sandbox: true, contextIsolation: true },
    // On a Mac, else macOS moves the frame's edges off the menu bar and the Dock.
    enableLargerThanScreen: true };

  function build() {
    if (pill && !pill.isDestroyed()) return;
    frame = [];
    for (const display of screen.getAllDisplays()) {
      const b = display.bounds;
      for (const r of [{ x: b.x, y: b.y, width: b.width, height: EDGE }, { x: b.x, y: b.y + b.height - EDGE, width: b.width, height: EDGE },
        { x: b.x, y: b.y + EDGE, width: EDGE, height: b.height - 2 * EDGE }, { x: b.x + b.width - EDGE, y: b.y + EDGE, width: EDGE, height: b.height - 2 * EDGE }]) {
        const edge = new BrowserWindow({ ...common, ...r, backgroundColor: AMBER });
        edge.setIgnoreMouseEvents(true);
        edge.setAlwaysOnTop(true, 'screen-saver');
        edge.setVisibleOnAllWorkspaces?.(true, ALL_SPACES);
        frame.push(edge);
      }
    }
    pill = new BrowserWindow({ ...common, transparent: true, backgroundColor: '#00000000', ...PILL, ...pillAt('top') });
    pill.setAlwaysOnTop(true, 'screen-saver');
    pill.setVisibleOnAllWorkspaces?.(true, ALL_SPACES);
    // The pill's button says what it was pressed for in the page's title (no preload, no IPC to the page).
    pill.webContents.on('page-title-updated', (event, title) => {
      event.preventDefault();
      if (title.startsWith('stop ')) onStop();
      else if (title.startsWith('resume ')) onResume();
    });
    pill.webContents.on('did-finish-load', () => paint());
    void pill.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(pillHtml())}`);
  }

  /** Where the pill sits: the top or the bottom edge of the main display's work area, centred. */
  function pillAt(edge) {
    const main = screen.getPrimaryDisplay().workArea;
    return { x: Math.round(main.x + (main.width - PILL.width) / 2), y: edge === 'top' ? main.y + 12 : main.y + main.height - PILL.height - 12 };
  }

  function paint() {
    if (!pill || pill.isDestroyed() || pill.webContents.isLoading()) return;
    void pill.webContents.executeJavaScript(`show(${JSON.stringify({ ...state, words: pillWords(state) })})`).catch(() => {});
  }

  function showAll() {
    build();
    clearTimeout(hideTimer);
    for (const w of [...frame, pill]) if (!w.isDestroyed() && !w.isVisible()) w.showInactive();
    paint();
  }

  function hideLater(ms = lingerMs) {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => { if (!state.stopped) for (const w of [...frame, pill]) if (w && !w.isDestroyed()) w.hide(); }, ms);
    hideTimer.unref?.();
  }

  /** The window ids (X11's, or the Mac window server's) of the frame and the pill (not windows to agents). */
  function frameIds() {
    const ids = new Set();
    for (const w of [...frame, ...(pill ? [pill] : [])]) {
      if (w.isDestroyed()) continue;
      // A Mac's native handle is a view, not the window server's number: the media source id ("window:<n>:0") names it.
      if (process.platform === 'darwin') { const n = Number(/^window:(\d+):/.exec(w.getMediaSourceId?.() ?? '')?.[1]); if (n) ids.add(n); continue; }
      const handle = w.getNativeWindowHandle();
      ids.add(handle.length >= 8 ? Number(handle.readBigUInt64LE(0)) : handle.readUInt32LE(0));
    }
    return ids;
  }

  return {
    /** An agent acts: shown, and kept up a while after its last action. */
    acting({ task, words }) { state = { ...state, task, words, paused: false }; showAll(); hideLater(); },
    paused(on) { if (state.paused === on) return; state = { ...state, paused: on }; if (!pill?.isVisible?.()) return; paint(); if (!on) hideLater(); },
    /** The Mac's secure keyboard entry, or a Windows app run as administrator, hides the person's Esc from tavya: the pill offers Stop alone. */
    escapeHidden(on) { if (!!state.escOff === on) return; state = { ...state, escOff: on }; paint(); },
    stopped(on) { state = { ...state, stopped: on, paused: false }; if (on) showAll(); else { paint(); hideLater(1500); } },
    passThrough: (window) => { const ids = frameIds(); return ids.has(window.id) || (window.client != null && ids.has(window.client)); },
    /** An agent's pointer goes to (x, y) (screen pixels): the pill moves to the other edge first if it is there. */
    dodge(px, py) {
      if (!pill || pill.isDestroyed() || !pill.isVisible()) return;
      // Windows' helper speaks in pixels, Electron in points scaled by the display's DPI.
      const { x, y } = process.platform === 'win32' && screen.screenToDipPoint ? screen.screenToDipPoint({ x: px, y: py }) : { x: px, y: py };
      const b = pill.getBounds();
      const m = 24;
      if (x < b.x - m || x > b.x + b.width + m || y < b.y - m || y > b.y + b.height + m) return;
      edge = edge === 'top' ? 'bottom' : 'top';
      const to = pillAt(edge);
      pill.setPosition(to.x, to.y);
    },
    close() { clearTimeout(hideTimer); for (const w of [...frame, pill]) if (w && !w.isDestroyed()) w.destroy(); frame = []; pill = undefined; },
  };
}

module.exports = { createOverlay, pillWords, EDGE };
