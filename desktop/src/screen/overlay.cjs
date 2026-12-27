// What the person sees while an agent uses their screen (wiki features/person-computer-use § Indicator): a thin amber
// frame around every display (input passes through it) and a pill at the top of the main one naming the task and
// what it does, with Stop (Esc does the same). Paused while they use the mouse or keys; Resume after a stop.
// Electron windows of the app's own: agents can neither click them nor see them (tavya's own windows are blocked
// and hidden), and the frame's windows are left out of what agents are told of the screen altogether.
'use strict';

const EDGE = 4;
const PILL = { width: 460, height: 40 };
const AMBER = '#f5a524';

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
  act.onclick = () => { location.hash = act.dataset.do + '-' + Date.now(); };
  window.show = (state) => {
    document.getElementById('words').textContent = state.words;
    document.getElementById('pill').className = 'pill' + (state.paused || state.stopped ? ' paused' : '');
    act.dataset.do = state.stopped ? 'resume' : 'stop';
    act.innerHTML = state.stopped ? 'Resume' : 'Stop<kbd>Esc</kbd>';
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
  const common = { frame: false, transparent: false, resizable: false, movable: false, minimizable: false, maximizable: false, focusable: false,
    skipTaskbar: true, alwaysOnTop: true, hasShadow: false, show: false, webPreferences: { sandbox: true, contextIsolation: true } };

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
        edge.setVisibleOnAllWorkspaces?.(true);
        frame.push(edge);
      }
    }
    const main = screen.getPrimaryDisplay().workArea;
    pill = new BrowserWindow({ ...common, transparent: true, backgroundColor: '#00000000', ...PILL,
      x: Math.round(main.x + (main.width - PILL.width) / 2), y: main.y + 12 });
    pill.setAlwaysOnTop(true, 'screen-saver');
    pill.setVisibleOnAllWorkspaces?.(true);
    pill.webContents.on('did-navigate-in-page', (_event, url) => {
      const hash = new URL(url).hash;
      if (hash.startsWith('#stop')) onStop();
      else if (hash.startsWith('#resume')) onResume();
    });
    void pill.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(pillHtml())}`).then(() => paint());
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

  /** The X window ids of the frame (their input passes through: not windows to agents). */
  function frameIds() {
    const ids = new Set();
    for (const w of frame) {
      if (w.isDestroyed()) continue;
      const handle = w.getNativeWindowHandle();
      ids.add(handle.length >= 8 ? Number(handle.readBigUInt64LE(0)) : handle.readUInt32LE(0));
    }
    return ids;
  }

  return {
    /** An agent acts: shown, and kept up a while after its last action. */
    acting({ task, words }) { state = { ...state, task, words, paused: false }; showAll(); hideLater(); },
    paused(on) { if (state.paused === on) return; state = { ...state, paused: on }; if (!pill?.isVisible?.()) return; paint(); if (!on) hideLater(); },
    stopped(on) { state = { ...state, stopped: on, paused: false }; if (on) showAll(); else { paint(); hideLater(1500); } },
    passThrough: (window) => { const ids = frameIds(); return ids.has(window.id) || (window.client != null && ids.has(window.client)); },
    close() { clearTimeout(hideTimer); for (const w of [...frame, pill]) if (w && !w.isDestroyed()) w.destroy(); frame = []; pill = undefined; },
  };
}

module.exports = { createOverlay, pillWords, EDGE };
