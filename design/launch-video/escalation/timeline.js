// The narrated escalation cut (ESCALATION-BRIEF.md, one folder up): "Congratulations, you just built
// tavya", nine steps from "give an AI a computer" to the end card. The narration drives it: every
// cut and overlay is placed at a word of narration.json (narration.py: each word's time in the
// final voice track), so a re-timed narration re-times the film. seek(t) poses every element for
// time t (seconds). One timeline, two layouts: stage.html (1920×1080) or ?layout=portrait
// (1080×1350: headlines in a band at the top, the window full width with text ~1.8× larger).
// The window, camera, headline and card parts are the workspace cut's (../workspace/timeline.js).
/* global document, window, location */
const A = 'assets/';
const FPS = 60;
const PORTRAIT = new URLSearchParams(location.search).get('layout') === 'portrait';
document.documentElement.classList.toggle('portrait', PORTRAIT);
const WIN = PORTRAIT ? { x: 24, y: 386, scale: 1, vw: 1032, vh: 900 } : { x: 260, y: 212, scale: 1400 / 1440, vw: 1440, vh: 900 };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const lerp = (a, b, p) => a + (b - a) * p;
const ease = {
  inOut: (p) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2),
  out: (p) => 1 - Math.pow(1 - p, 3),
  outQuint: (p) => 1 - Math.pow(1 - p, 5),
  outBack: (p) => 1 + 2.2 * Math.pow(p - 1, 3) + 1.2 * Math.pow(p - 1, 2),
  in: (p) => p * p * p,
};
const ramp = (t, a, b, e = ease.inOut) => (t <= a ? 0 : t >= b ? 1 : e((t - a) / (b - a)));
function kf(t, keys, e = ease.inOut) {
  if (t <= keys[0][0]) return keys[0][1];
  for (let i = 1; i < keys.length; i++) {
    const [t1, v1] = keys[i];
    const [t0, v0] = keys[i - 1];
    if (t <= t1) {
      const p = e((t - t0) / (t1 - t0));
      return Array.isArray(v0) ? v0.map((v, j) => lerp(v, v1[j], p)) : lerp(v0, v1, p);
    }
  }
  return keys[keys.length - 1][1];
}
const el = (tag, cls, parent, html) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (html != null) n.innerHTML = html;
  parent?.appendChild(n);
  return n;
};
const stage = document.getElementById('stage');
const pending = new Set();
const setSrc = (img, src) => { if (img.getAttribute('src') !== src) { img.src = src; pending.add(img); } };
const getJSON = (u) => { try { const x = new XMLHttpRequest(); x.open('GET', u, false); x.send(); return JSON.parse(x.responseText); } catch { return {}; } };

// ── the narration: when each line and word is said ───────────────────────────
const NARR = getJSON(A + 'esc/narration.json');
const LINE = Object.fromEntries((NARR.lines || []).map((l) => [l.id, l]));
const line = (id) => LINE[id] || { start: 0, end: 0, words: [] };
/** When `word` (the nth time in line `id`; "a|b": either spelling Whisper may hear) starts: Whisper's time, kept inside the line. */
function W(id, word, n = 1) {
  const l = line(id), wants = word.toLowerCase().split('|');
  const hits = l.words.filter((w) => { const x = w.w.toLowerCase().replace(/[^a-z0-9.'-]/g, '').replace(/\.$/, ''); return wants.some((want) => x.startsWith(want)); });
  const w = hits[n - 1];
  return w ? clamp(w.start, l.start, l.end) : l.start;
}
const S = (id) => line(id).start;
const E = (id) => line(id).end;
const LEAD = 0.12; // a cut lands this much before the word it shows
const XF = 0.22; // a step dissolves over the one before it for this long, which holds until it is covered: never an empty stage

// ── components (../workspace/timeline.js) ──────────────────────────────────
/** A headline whose words arrive one by one (*…* in gold); variants swap at their times. */
function headline(parent, variants) {
  const h = el('div', 'headline swapper', parent.band ?? parent);
  const h1 = el('h1', '', h);
  const vs = variants.map((v) => {
    const box = el('div', 'v', h1);
    const words = [];
    for (const part of v.text.split(/(\*[^*]+\*)/)) {
      if (!part) continue;
      const gold = part.startsWith('*');
      for (const w of part.replace(/\*/g, '').split(' ')) {
        if (!w) continue;
        words.push(el('span', `word${gold ? ' gold' : ''}`, box, w)); box.appendChild(document.createTextNode(' '));
      }
    }
    return { ...v, box, words };
  });
  let fitted = false;
  return (lt) => {
    if (!fitted) {
      fitted = true;
      // Portrait headlines wrap: the box is as tall as the tallest variant, each centred in it.
      if (PORTRAIT) {
        vs.forEach((v) => { v.box.style.whiteSpace = 'normal'; });
        const hs = vs.map((v) => v.box.offsetHeight), max = Math.max(...hs);
        h1.style.height = `${max}px`;
        vs.forEach((v, j) => { v.box.style.top = `${(max - hs[j]) / 2}px`; });
      }
    }
    let i = 0; vs.forEach((v, j) => { if (lt >= v.at) i = j; });
    vs.forEach((v, j) => {
      const out = j < i ? ramp(lt, vs[i].at - 0.22, vs[i].at, ease.in) : 0;
      v.box.style.opacity = j > i ? 0 : 1 - out;
      v.box.style.transform = `translateY(${-out * 22}px)`;
      v.box.style.filter = `blur(${out * 6}px)`;
      v.words.forEach((w, k) => {
        const at = (v.words_at?.[k] ?? v.at + k * 0.055);
        const q = j === i ? ramp(lt, at + 0.02, at + 0.5, ease.outQuint) : j < i ? 1 : 0;
        w.style.opacity = q; w.style.transform = `translateY(${(1 - q) * 26}px)`; w.style.filter = `blur(${(1 - q) * 6}px)`;
      });
    });
  };
}
/** "Step n": which rung of the ladder this is. */
function kicker(parent, text) {
  const k = el('div', 'kicker', parent.band ?? parent, text);
  return (lt) => { const q = ramp(lt, 0, 0.35, ease.out); k.style.opacity = q; k.style.transform = `translateY(${(1 - q) * 8}px)`; };
}

const CURSOR = `<svg viewBox="0 0 24 24" width="30" height="30"><path d="M4 2.5v17.2l4.6-4.3 3 6.8 2.9-1.3-3-6.6h6.3z" fill="#111" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>`;
function browserWindow(parent, { screens, x = WIN.x, y = WIN.y, scale = WIN.scale }) {
  const { vw, vh } = WIN;
  const win = el('div', 'win', parent);
  const chrome = el('div', 'chrome', win, '<i></i><i></i><i></i>');
  const bar = el('div', 'url', chrome);
  const content = el('div', 'content', win);
  content.style.width = `${vw}px`; content.style.height = `${vh}px`;
  const imgs = {};
  for (const s of screens) {
    const img = el('img', 'screen', content);
    img.style.opacity = 0;
    setSrc(img, A + s + (s.includes('.') ? '' : '.png'));
    imgs[s] = img;
  }
  const extra = el('div', '', content); extra.style.cssText = 'position:absolute;inset:0;opacity:0';
  const cursor = el('div', 'cursor', content, CURSOR);
  const ripple = el('div', 'ripple', content);
  let cam = { z: 1, tx: 0, ty: 0 };
  return {
    win, imgs, extra, bar,
    place(px = x, py = y, s = scale, opacity = 1, more = '') {
      win.style.left = `${px}px`; win.style.top = `${py}px`; win.style.width = `${vw}px`;
      win.style.transform = `scale(${s}) ${more}`; win.style.opacity = opacity;
    },
    url(text) { if (bar.innerHTML !== text) bar.innerHTML = text; },
    show(weights) { for (const [k, img] of Object.entries(imgs)) img.style.opacity = weights[k] ?? 0; },
    camera(z, fx, fy) {
      const tx = clamp(vw / 2 - fx * z, vw - 1440 * z, 0);
      const ty = clamp(vh / 2 - fy * z, vh - 900 * z, 0);
      cam = { z, tx, ty };
      for (const img of Object.values(imgs)) img.style.transform = `translate(${tx}px, ${ty}px) scale(${z})`;
    },
    view: (cx, cy) => [cx * cam.z + cam.tx, cy * cam.z + cam.ty, cam.z],
    pointer(cx, cy, visible = 1, press = 0) {
      const sx = cx * cam.z + cam.tx, sy = cy * cam.z + cam.ty;
      cursor.style.left = `${sx}px`; cursor.style.top = `${sy}px`; cursor.style.opacity = visible;
      cursor.style.transform = `scale(${1 - press * 0.18})`;
    },
    click(cx, cy, p) {
      const sx = cx * cam.z + cam.tx, sy = cy * cam.z + cam.ty;
      ripple.style.left = `${sx}px`; ripple.style.top = `${sy}px`;
      ripple.style.opacity = p > 0 && p < 1 ? 1 - p : 0; ripple.style.transform = `scale(${0.4 + p * 1.2})`;
    },
  };
}
function pointerAt(w, lt, keys, clicks = [], visible = 1) {
  const [x, y] = kf(lt, keys.map(([t, x, y]) => [t, [x, y]]));
  let press = 0, rip = -1, rx = x, ry = y;
  for (const c of clicks) {
    const d = lt - c;
    if (d > -0.12 && d < 0.18) press = Math.max(press, 1 - Math.abs(d - 0.03) / 0.15);
    if (d >= 0 && d < 0.45) { rip = d / 0.45; [rx, ry] = kf(c, keys.map(([t, x, y]) => [t, [x, y]])); }
  }
  w.pointer(x, y, visible, clamp(press, 0, 1));
  w.click(rx, ry, rip);
}
const SHOTS = getJSON(A + 'shots.json');
const bx = (shot, key) => SHOTS[shot]?.boxes?.[key] ?? null;
const mid = (shot, key, fallback = [720, 450]) => { const b = bx(shot, key); return b ? [b.x + b.w / 2, b.y + b.h / 2] : fallback; };
function pin(w, cls, html) {
  const t = el('div', `pin ${cls}`, w.win.querySelector('.content'), html);
  return (lt, at, cx, cy, until = Infinity) => {
    const q = ramp(lt, at, at + 0.3, ease.outQuint) * (1 - ramp(lt, until, until + 0.2));
    const [x, y, z] = w.view(cx, cy);
    t.style.opacity = q; t.style.left = `${x}px`; t.style.top = `${y}px`;
    t.style.transform = `translate(0, -50%) scale(${(0.85 + 0.15 * q) * Math.max(0.9, Math.min(1.25, z))})`;
  };
}
function ring(w) {
  const r = el('div', 'ring', w.win.querySelector('.content'));
  return (lt, at, b, until = Infinity, pad = 10) => {
    if (!b) { r.style.opacity = 0; return; }
    const q = ramp(lt, at, at + 0.3, ease.outQuint) * (1 - ramp(lt, until, until + 0.2));
    const [x, y, z] = w.view(b.x - pad, b.y - pad);
    r.style.opacity = q; r.style.left = `${x}px`; r.style.top = `${y}px`;
    r.style.width = `${(b.w + 2 * pad) * z}px`; r.style.height = `${(b.h + 2 * pad) * z}px`;
  };
}
const msgBox = (shot, i) => (bx(shot, 'msgs') || [])[i] || null;
const msgLabel = (shot, i) => { const b = msgBox(shot, i); return b ? [b.x + 150, b.y + 14] : [520, 200]; };
const host = (path) => `<b>tavya.io</b>${path}`;
// The window rises in (from 35% opacity: the step's dissolve does the rest) and drifts on while the next step covers it.
const enter = (w, lt, dur, from = 60) => {
  const q = ramp(lt, 0.0, 0.7, ease.outQuint);
  const out = ramp(lt, dur, dur + XF, ease.in);
  w.place(WIN.x, WIN.y + (1 - q) * from + out * 20, WIN.scale * (0.97 + 0.03 * q), 0.35 + 0.65 * q, `perspective(2400px) rotateX(${(1 - q) * 8}deg)`);
};
/** One screen of `list` per window [[t, screen], …], crossfading over `x` seconds. */
const showAt = (w, lt, list, x = 0.18) => {
  const weights = {};
  list.forEach(([t, s], i) => {
    const nextT = list[i + 1]?.[0] ?? Infinity;
    weights[s] = Math.max(weights[s] ?? 0, ramp(lt, t - x, t) * (1 - ramp(lt, nextT - x, nextT)) + (i === 0 && lt < t ? 1 : 0));
  });
  w.show(weights);
};
const pick = (lt, list) => { let v = list[0][1]; for (const [t, x] of list) if (lt >= t) v = x; return v; };
const pos = (landscape, portrait) => (PORTRAIT ? portrait : landscape);

// ── a cartoon (prep.sh: 24 fps frames), played by an edit list of source times ──
// The frame is framed so the scene's subject sits in the frame: landscape below the headline,
// portrait cropped in on the subject (src x ≈ 980 of 1920) below the band.
function cartoon(parent, clips) {
  const frame = el('div', 'cartoon', parent);
  const [x, y, w, h] = pos([90, 150, 1740, 979], [0, 250, 1080, 1100]);
  frame.style.left = `${x}px`; frame.style.top = `${y}px`; frame.style.width = `${w}px`; frame.style.height = `${h}px`;
  const imgs = Object.fromEntries(clips.map((c) => [c, el('img', '', frame)]));
  // Portrait: the 16:9 frame scaled to 1.28× the band's height, centred on the subject.
  const fit = PORTRAIT ? { w: 1955, h: 1100, left: 540 - 980 * (1955 / 1920), top: 0 } : { w, h, left: 0, top: 0 };
  for (const img of Object.values(imgs)) { img.style.width = `${fit.w}px`; img.style.height = `${fit.h}px`; img.style.left = `${fit.left}px`; img.style.top = `${fit.top}px`; }
  return {
    frame,
    /** Shows clip `c` at source time `ct` (s), with weight `a`, pushed in by `zoom`. */
    pose(c, ct, a = 1, zoom = 1) {
      const n = clamp(Math.floor(ct * 24 + 1e-6), 0, 143);
      setSrc(imgs[c], `${A}esc/${c}/${String(n).padStart(4, '0')}.jpg`);
      imgs[c].style.opacity = a; imgs[c].style.transform = `scale(${zoom})`;
    },
    hide(c) { imgs[c].style.opacity = 0; },
    /** Where source point (sx, sy) of the 1920×1080 clip is on the stage. */
    at(sx, sy, zoom = 1) {
      const cx = fit.w / 2, cy = fit.h / 2;
      const px = fit.left + cx + (sx * fit.w / 1920 - cx) * zoom, py = fit.top + cy + (sy * fit.h / 1080 - cy) * zoom;
      return [x + px, y + py];
    },
  };
}
/** Back and forth over [a, b] of a clip: a loop with no jump (the smug finger-wag, the eager bounce). */
const boomerang = (t, a, b) => { const d = b - a, p = ((t % (2 * d)) + 2 * d) % (2 * d); return a + (p < d ? p : 2 * d - p); };
/** A speech bubble whose tail is at (x, y): its bottom-left corner, or with side 'right' its bottom-right (the bubble to the speaker's left). */
function bubble(parent, cls, text, side = 'left') {
  const b = el('div', `bubble ${cls} ${side}`, parent, text);
  return (lt, at, until, x, y) => {
    const q = ramp(lt, at, at + 0.35, ease.outBack) * (1 - ramp(lt, until - 0.15, until, ease.in));
    // Kept inside the frame (the portrait cut is narrow): it shifts rather than run off the edge.
    const left = side === 'right' ? x - b.offsetWidth : x;
    b.style.opacity = clamp(q, 0, 1); b.style.left = `${clamp(left, 28, (PORTRAIT ? 1080 : 1920) - b.offsetWidth - 28)}px`; b.style.top = `${y}px`;
    b.style.transform = `translateY(-100%) scale(${0.6 + 0.4 * q})`;
  };
}

// ── scenes ──────────────────────────────────────────────────────────────────
const scenes = [];
function scene(start, end, build, { fadeIn = XF, fadeOut = 0 } = {}) {
  const layer = el('div', 'layer', stage);
  if (PORTRAIT) layer.band = el('div', 'band', layer);
  const update = build(layer, end - start, start);
  scenes.push({ start, end, layer, update, fadeIn, fadeOut });
}
// Sounds the score places (mix.py): kind at film time.
const SFX = [];
const sfx = (t, kind) => SFX.push([Math.round(t * 1000) / 1000, kind]);
const cut = (id) => S(id) - LEAD;

// 1 · Give an AI a computer… don't babysit it. The tired developer holding the lid open.
const T1 = [0, cut('L03')];
scene(...T1, (L, dur) => {
  const k = kicker(L, 'Step 1');
  const h = headline(L, [{ at: S('L01') - 0.1, text: 'Give an AI *a computer.*' }, { at: S('L02') - 0.05, text: 'Don’t *babysit it* all day.' }]);
  const c = cartoon(L, ['dev']);
  return (lt) => {
    k(lt); h(lt);
    // 0.8× speed from 0.9 s: he nods off, jerks awake as "But you don't want…" starts, droops again.
    c.pose('dev', clamp((lt - 0.9) * 0.8, 0, 5.95), ramp(lt, 0, 0.5, ease.out), 1 + 0.05 * ramp(lt, 0, dur, (p) => p));
  };
}, { fadeIn: 0.01 });

// 2 · So you move agents to cloud computers, in parallel — like Claude Code on the web, Codex, Devin, Cursor, Paperclip.
const VMS = [
  // "Claude Code on the web": the second "cloud…" Whisper hears (the first is "cloud computers"; this voice's /klɔːd/ is heard as "cloud").
  ['Claude Code', 'claude.svg', W('L03', 'claude|clod|cloud', 2)], ['Codex', 'openai.svg', W('L03', 'codex|codec')], ['Devin', 'devin.svg', W('L03', 'dev')],
  ['Cursor', 'cursor.svg', W('L03', 'cursor')], ['Paperclip', 'paperclip.png', W('L03', 'paperclip')],
];
scene(cut('L03'), cut('L04'), (L, dur, t0) => {
  const k = kicker(L, 'Step 2');
  const h = headline(L, [{ at: 0.05, text: 'Run them in the cloud, *in parallel.*' }]);
  const row = el('div', 'clouds', L); row.style.top = `${pos(390, 470)}px`;
  const boxes = VMS.map(([name, logo], i) => {
    const vm = el('div', 'vm', row, `<div class="bar"><i></i><i></i><i></i><span>cloud ${i + 1}</span><em class="dot"></em></div><div class="vterm"></div><div class="who"><div class="tile${logo.endsWith('.png') ? ' full' : ''}"><img src="${A}esc/logos/${logo}"></div><div class="name">${name}</div></div>`);
    const term = vm.querySelector('.vterm');
    const bars = Array.from({ length: 9 }, (_, j) => { const b = el('b', '', term); b.style.background = ['#8e95ff', '#62d6a0', '#f0bf55', '#c9a7ff'][(i + j) % 4]; return b; });
    return { vm, bars, tile: vm.querySelector('.tile'), name: vm.querySelector('.name'), dot: vm.querySelector('.dot') };
  });
  // The five computers are up as the step lands; each logo lights ~0.15 s before its name is said.
  const up = 0.06, par = W('L03', 'in') - t0, LOGO = 0.19;
  for (let i = 0; i < 5; i++) sfx(t0 + up + i * 0.1, 'tick');
  VMS.forEach(([, , at]) => sfx(at - LOGO, 'pop'));
  return (lt) => {
    k(lt); h(lt);
    boxes.forEach((b, i) => {
      const q = ramp(lt, up + i * 0.1, up + i * 0.1 + 0.55, ease.outBack);
      b.vm.style.opacity = clamp(0.2 + q * 1.4, 0, 1);
      b.vm.style.transform = `translateY(${(1 - q) * 60}px) scale(${0.9 + 0.1 * q})`;
      // Each terminal types: bars grow in turn, faster once they all run "in parallel".
      const speed = lt < par ? 2.2 : 6.5, run = Math.max(0, lt - up - i * 0.1) * speed;
      b.bars.forEach((bar, j) => { const p = clamp(run - j * 0.9, 0, 1); bar.style.width = `${p * (40 + ((i * 37 + j * 53) % 55))}%`; });
      b.dot.style.opacity = 0.4 + 0.6 * Math.abs(Math.sin((lt + i) * 4));
      const at = VMS[i][2] - t0 - LOGO, l = ramp(lt, at, at + 0.4, ease.outBack);
      b.tile.style.opacity = clamp(l * 1.5, 0, 1); b.tile.style.transform = `scale(${0.5 + 0.5 * l})`;
      b.name.style.opacity = clamp(l * 1.5, 0, 1); b.name.style.transform = `translateX(${(1 - l) * -12}px)`;
    });
  };
});

// 3 · But most workspaces stop at code: your .env secrets, datasets and databases, videos — so, Drive, with agents on it.
scene(cut('L04'), cut('L07'), (L, dur, t0) => {
  const k = kicker(L, 'Step 3');
  const h = headline(L, [{ at: 0.05, text: 'Beyond *code.*' }, { at: S('L06') - t0 - 0.05, text: 'Like Google Drive, *with agents on it.*' }]);
  const w = browserWindow(L, { screens: ['files', 'secrets', 'files-data', 'drive-video', 'drive-album', 'drive-task'] });
  const tEnv = W('L05', '.env|dot|env') - t0 - LEAD, tData = W('L05', 'huge') - t0 - LEAD, tDb = W('L05', 'databases|data', 2) - t0 - 0.05, tVid = W('L05', 'videos') - t0 - LEAD;
  const tDrive = W('L06', 'google') - t0 - LEAD, tRun = W('L06', 'except') - t0 - LEAD;
  const sec = bx('secrets', 'env') || { x: 620, y: 600, w: 120, h: 20 };
  const list = bx('files-data', 'list') || { x: 285, y: 136, w: 1102, h: 300 };
  const row = (key, fb) => { const b = bx('files-data', key); return b ? { x: list.x + 4, y: b.y - 9, w: list.w - 8, h: b.h + 18 } : fb; };
  const jsonl = row('jsonl', { x: 289, y: 170, w: 1094, h: 40 }), sqlite = row('sqlite', { x: 289, y: 215, w: 1094, h: 40 }), runs = row('runs', null);
  // Datasets: the JSONL and the run logs together; then the database alone.
  const datasets = runs ? { x: jsonl.x, y: Math.min(jsonl.y, runs.y), w: jsonl.w, h: Math.max(jsonl.y + jsonl.h, runs.y + runs.h) - Math.min(jsonl.y, runs.y) } : jsonl;
  const vid = bx('drive-video', 'video') || { x: 330, y: 200, w: 1010, h: 570 };
  const sorted = bx('drive-task', 'msg') || { x: 400, y: 400, w: 600, h: 60 };
  const glow = ring(w);
  sfx(t0 + tEnv + 0.3, 'tick'); sfx(t0 + tData + 0.25, 'tick'); sfx(t0 + tDb + 0.2, 'tick'); sfx(t0 + tVid + 0.25, 'tick');
  return (lt) => {
    k(lt); h(lt); enter(w, lt, dur);
    showAt(w, lt, [[0, 'files'], [tEnv, 'secrets'], [tData, 'files-data'], [tVid, 'drive-video'], [tDrive, 'drive-album'], [tRun, 'drive-task']]);
    w.url(host(pick(lt, [[0, '/personal/thesis/files/so-arena'], [tEnv, '/personal/thesis/settings'], [tData, '/personal/thesis/files/so-arena/data'],
      [tVid, '/personal/Drive/files/Videos/Santorini%20sunset.mp4'], [tDrive, '/personal/Drive/files/Photos/2026-02 New York'], [tRun, '/personal/Drive/tasks/1']])));
    const dcx = pos(720, list.x + list.w / 2 - 120), dcy = datasets.y + datasets.h / 2 + 40;
    const [z, fx, fy] = kf(lt, [[0, [1, 720, 450]], [tEnv - 0.05, [1.2, 720, 400]], [tEnv, [1.35, sec.x + 200, sec.y - 40]], [tData - 0.05, [1.45, sec.x + 200, sec.y - 30]],
      [tData, [pos(1.35, 1.25), dcx, dcy]], [tVid - 0.05, [pos(1.45, 1.32), dcx, dcy + 10]],
      [tVid, [pos(1.1, 1.05), vid.x + vid.w / 2, vid.y + vid.h / 2]], [tDrive - 0.05, [pos(1.18, 1.1), vid.x + vid.w / 2, vid.y + vid.h / 2]],
      [tDrive, pos([1.9, 640, 250], [1.6, 600, 250])], [tRun - 0.05, pos([1.96, 650, 255], [1.66, 610, 255])],
      [tRun, [1.25, sorted.x + sorted.w / 2, sorted.y + 20]], [dur, [1.4, sorted.x + sorted.w / 2, sorted.y + 30]]]);
    w.camera(z, fx, fy); w.pointer(0, 0, 0);
    if (lt >= tEnv && lt < tData) glow(lt, tEnv + 0.3, { x: sec.x - 90, y: sec.y - 90, w: 850, h: 180 }, tData - 0.25, 6);
    else if (lt >= tData && lt < tDb) glow(lt, tData + 0.25, datasets, tDb - 0.12, 4);
    else if (lt >= tDb && lt < tVid) glow(lt, tDb + 0.1, sqlite, tVid - 0.15, 4);
    else if (lt >= tVid && lt < tDrive) glow(lt, tVid + 0.25, vid, tDrive - 0.2, 6);
    else if (lt >= tRun) glow(lt, tRun + 0.35, { x: sorted.x - 6, y: sorted.y - 6, w: Math.min(sorted.w, 640), h: Math.min(sorted.h, 120) }, dur, 6);
    else glow(-1, 0, null);
  };
});

// 4 · Logins and money: a vault agents use blind, their own inbox, a card with a hard budget.
scene(cut('L07'), cut('L09'), (L, dur, t0) => {
  const k = kicker(L, 'Step 4');
  const tAsk = W('L08', 'vault') - t0 - LEAD, tInbox = W('L08', 'their') - t0 - LEAD, tCard = W('L08', 'card') - t0 - LEAD;
  const h = headline(L, [{ at: 0.05, text: 'Blind-use vault. Agent inbox. *Budgeted card.*' }]);
  const w = browserWindow(L, { screens: ['vault', 'flight-ask', 'flight-booked'] });
  const dialog = bx('vault', 'dialog') || { x: 240, y: 183, w: 960, h: 535 };
  const card = bx('flight-ask', 'card') || { x: 400, y: 450, w: 570, h: 140 };
  const allow = mid('flight-ask', 'allow', [600, 560]);
  const booked = bx('flight-booked', 'msg') || { x: 384, y: 500, w: 608, h: 200 };
  const mail = bx('flight-booked', 'mail');
  const tClick = W('L08', 'seeing') - t0;
  sfx(t0 + tClick, 'click'); sfx(t0 + tClick + 0.05, 'pop');
  const glow = ring(w);
  return (lt) => {
    k(lt); h(lt); enter(w, lt, dur);
    showAt(w, lt, [[0, 'vault'], [tAsk, 'flight-ask'], [tInbox, 'flight-booked']]);
    w.url(host(lt < tAsk ? '/personal/settings#settings-payments' : '/personal/admin_docs/tasks/1'));
    const [z, fx, fy] = kf(lt, [[0, [1, 720, 450]], [tAsk - 0.6, [1.45, dialog.x + dialog.w - 420, dialog.y + 230]], [tAsk - 0.05, [1.5, dialog.x + dialog.w - 420, dialog.y + 240]],
      [tAsk, [1.3, card.x + card.w / 2, card.y + 20]], [tInbox - 0.6, [1.55, card.x + card.w / 2, card.y + card.h / 2]], [tInbox - 0.05, [1.55, card.x + card.w / 2, card.y + card.h / 2]],
      [tInbox, [1.35, booked.x + booked.w / 2, (mail?.y ?? booked.y) + 20]], [tCard, [1.5, booked.x + booked.w / 2, (mail?.y ?? booked.y) + 30]],
      [dur, [1.5, booked.x + booked.w / 2, booked.y + booked.h / 2]]]);
    w.camera(z, fx, fy);
    if (lt < tAsk) glow(lt, 0.7, { x: dialog.x + dialog.w - 352, y: dialog.y + 120, w: 215, h: dialog.h - 132 }, tAsk - 0.2, 6);
    else if (lt >= tInbox && lt < tCard) glow(lt, tInbox + 0.25, mail ? { x: mail.x - 8, y: mail.y - 6, w: 560, h: mail.h + 52 } : null, tCard - 0.2, 6);
    else if (lt >= tCard) glow(lt, tCard + 0.2, { x: booked.x, y: booked.y, w: booked.w, h: Math.min(booked.h, 150) }, dur, 6);
    else glow(-1, 0, null);
    pointerAt(w, lt, [[tAsk, card.x + card.w - 60, card.y + card.h + 60], [tClick - 0.15, ...allow], [tInbox, allow[0] + 10, allow[1] + 6]], [tClick],
      ramp(lt, tAsk + 0.1, tAsk + 0.35) * (1 - ramp(lt, tInbox - 0.2, tInbox)));
  };
});

// 5 · Half the internet blocks cloud servers: a residential relay through your own computer.
// 403 through "…blocks cloud servers."; "build" → the desktop switch; "residential" → on; "routing" → My computer online; "own" → you're in, held to the cut.
scene(cut('L09'), cut('L11'), (L, dur, t0) => {
  const k = kicker(L, 'Step 5');
  const tRelay = W('L10', 'build') - t0 - LEAD, tFlip = W('L10', 'residential') - t0, tMine = W('L10', 'routing') - t0 - LEAD, tOk = W('L10', 'own') - t0 - LEAD;
  const h = headline(L, [{ at: 0.05, text: 'Cloud IPs get *blocked.*' }, { at: tRelay, text: 'Route through *your own computer.*' }]);
  const w = browserWindow(L, { screens: ['relay-off', 'relay-on', 'relay-mine'] });
  // The page a cloud browser is refused, and the same page through the relay.
  w.extra.innerHTML = '<div class="err"><div class="code">403</div><div class="what">Access denied</div><div class="why">Requests from datacenter IP ranges are blocked.</div></div>'
    + '<div class="err ok" style="opacity:0"><div class="code">✓</div><div class="what">You’re in</div><div class="why">Seen from a home connection</div></div>';
  const [bad, good] = w.extra.children;
  const toggle = mid('relay-off', 'toggle', [1300, 400]);
  const row = bx('relay-on', 'row') || { x: 300, y: 380, w: 840, h: 50 };
  const mine = bx('relay-mine', 'row') || { x: 300, y: 380, w: 840, h: 60 };
  const tBuzz = W('L09', 'blocks') - t0;
  sfx(t0 + tBuzz, 'buzz'); sfx(t0 + tFlip, 'click'); sfx(t0 + tFlip + 0.04, 'pop'); sfx(t0 + tOk + 0.1, 'chime-soft');
  const glow = ring(w);
  return (lt) => {
    k(lt); h(lt); enter(w, lt, dur);
    // The refused page until "build", the relay screens, then the page again, through the relay.
    const pageIn = 1 - ramp(lt, tRelay - 0.12, tRelay + 0.06), pageBack = ramp(lt, tOk - 0.1, tOk + 0.08);
    w.extra.style.opacity = Math.max(pageIn, pageBack);
    good.style.opacity = lt >= tOk - 0.1 ? 1 : 0; bad.style.opacity = lt >= tOk - 0.1 ? 0 : 1;
    good.style.transform = `scale(${0.94 + 0.06 * ramp(lt, tOk - 0.1, tOk + 0.3, ease.outBack)})`;
    // The refusal lands with a shake.
    const shake = lt > tBuzz && lt < tBuzz + 0.35 ? Math.sin((lt - tBuzz) * 70) * 10 * (1 - (lt - tBuzz) / 0.35) : 0;
    bad.style.transform = `translateX(${shake}px)`;
    showAt(w, lt, [[0, 'relay-off'], [tFlip + 0.08, 'relay-on'], [tMine, 'relay-mine']], 0.12);
    w.url(lt < tRelay || lt >= tOk ? '<b>tickets.example.com</b>/checkout' : '<b>tavya</b> · Profile');
    // Portrait: the whole row (its label and the switch) in a 1032 px window, so a little less zoom.
    const rx = pos(toggle[0] - 300, row.x + row.w / 2), zr = pos(1.6, 1.42), mx = mine.x + mine.w / 2 - pos(60, 0), my = mine.y + mine.h / 2;
    const [z, fx, fy] = kf(lt, [[0, [1, 720, 450]], [tRelay - 0.06, [1, 720, 450]], [tRelay, [zr - 0.25, rx, toggle[1]]], [tFlip, [zr, rx, toggle[1]]], [tMine - 0.05, [zr + 0.02, rx, toggle[1]]],
      [tMine, [zr - 0.1, mx, my]], [tOk - 0.1, [zr - 0.05, mx, my]]]);
    w.camera(z, fx, fy);
    if (lt >= tFlip && lt < tMine) glow(lt, tFlip + 0.12, row, tMine - 0.1, 8);
    else if (lt >= tMine && lt < tOk) glow(lt, tMine + 0.12, mine, tOk - 0.08, 8);
    else glow(-1, 0, null);
    pointerAt(w, lt, [[tRelay, toggle[0] - 140, toggle[1] + 90], [tFlip - 0.12, ...toggle], [tMine, toggle[0] + 6, toggle[1] + 8]], [tFlip],
      ramp(lt, tRelay + 0.05, tRelay + 0.2) * (1 - ramp(lt, tMine - 0.12, tMine)));
  };
});

// 6 · Stuck creating and reviewing tasks? Agents do that too: message, sub-tasks, review, the Authorizer.
scene(cut('L11'), cut('L14'), (L, dur, t0) => {
  const k = kicker(L, 'Step 6');
  const tWait = S('L12') - t0 - LEAD, tMsg = W('L13', 'message') - t0 - LEAD, tSpawn = W('L13', 'spawn') - t0 - LEAD, tAuth = W('L13', 'approve') - t0 - LEAD;
  const h = headline(L, [{ at: 0.05, text: 'Now *you’re* the bottleneck.' }, { at: tWait, text: 'Agents *create, review & approve.*' }]);
  const w = browserWindow(L, { screens: ['tavya-list', 'auto', 'auto-created', 'auto-decision'] });
  const ask = bx('auto', 'ask') || { x: 450, y: 400, w: 200, h: 20 };
  const made = bx('auto', 'created') || { x: 450, y: 500, w: 200, h: 20 };
  const dec = bx('auto-decision', 'row') || { x: 700, y: 330, w: 220, h: 18 };
  const tChime = W('L13', 'authorizer') - t0;
  sfx(t0 + tChime, 'chime');
  const glow = ring(w);
  return (lt) => {
    k(lt); h(lt); enter(w, lt, dur);
    showAt(w, lt, [[0, 'tavya-list'], [tWait, 'auto'], [tSpawn, 'auto-created'], [tAuth, 'auto-decision']]);
    w.url(host(pick(lt, [[0, '/personal/tavya'], [tWait, '/personal/acme-app/tasks/4'], [tSpawn, '/personal/acme-app/tasks/5'], [tAuth, '/personal/acme-app/tasks/4']])));
    const [z, fx, fy] = kf(lt, [[0, [1.15, 760, 300]], [tWait - 0.05, [1.15, 760, 640]], [tWait, [1.2, ask.x + 300, ask.y]], [tMsg, [1.5, ask.x + 330, ask.y + 30]],
      [tSpawn - 0.05, [1.5, made.x + 330, made.y - 20]], [tSpawn, [1.3, 560, 150]], [tAuth - 0.05, [1.4, 560, 160]],
      [tAuth, [1.3, dec.x + pos(120, -50), dec.y]], [dur, [1.6, dec.x + pos(120, -50), dec.y]]], ease.inOut);
    w.camera(z, fx, fy); w.pointer(0, 0, 0);
    if (lt >= tMsg && lt < tSpawn) glow(lt, tMsg + 0.15, { x: ask.x - 40, y: ask.y - 10, w: 640, h: 64 }, tSpawn - 0.15, 6);
    else if (lt >= tAuth) glow(lt, tChime - 0.1, { x: dec.x - 330, y: dec.y - 12, w: dec.w + 360, h: dec.h + 24 }, dur, 4);
    else glow(-1, 0, null);
  };
});

// 7 · Every model has quirks: Gemini, too eager to please; Claude, a bit… Reddit. (The same room as step 1.)
const tGemini = cut('L14'), tClaude = S('L16') + 0.12, tCheck = S('L17') + 0.05;
scene(tGemini, tCheck, (L, dur, t0) => {
  const k = kicker(L, 'Step 7');
  const h = headline(L, [{ at: 0.05, text: 'Every model has *quirks.*' }]);
  const c = cartoon(L, ['gemini', 'claude']);
  const gb = bubble(L, 'gemini', 'Absolutely! Brilliant point!!'), cb = bubble(L, 'claude', 'Well, actually…', 'right');
  const gShy = E('L15') - t0 - 0.1, swap = tClaude - t0, cShy = E('L16') - t0 - 0.05;
  sfx(W('L15', 'some') - 0.05, 'pop'); sfx(t0 + swap + 0.25, 'pop');
  return (lt) => {
    k(lt); h(lt);
    const z = 1 + 0.03 * ramp(lt, 0, dur, (p) => p);
    // Gemini: the eager bounce (0.25–1.75 s of its clip, back and forth), sheepish (3.25 s on) in the beat after "please…".
    const ga = 1 - ramp(lt, swap - 0.08, swap + 0.08, (p) => p);
    if (ga > 0) c.pose('gemini', lt < gShy ? boomerang(lt + 0.25, 0.25, 1.75) : 3.25 + (lt - gShy), ga * ramp(lt, 0, 0.3, ease.out), z); else c.hide('gemini');
    // Claude: the smug glasses-push (0–0.75 s, back and forth) through "…well, Reddit.", sheepish (3.2 s on) in the beat after.
    if (lt >= swap - 0.08) c.pose('claude', lt < cShy ? boomerang(lt - swap, 0, 0.75) : 3.2 + (lt - cShy), ramp(lt, swap - 0.08, swap + 0.08, (p) => p), z); else c.hide('claude');
    // Claude's bubble: to the left of his head, its tail at his top-left petals, clear of the ⇧ // ✱ his clip draws on his right.
    const [gx, gy] = c.at(1150, 300, z), [cx, cy] = c.at(830, 240, z);
    gb(lt, W('L15', 'some') - t0 - 0.05, swap, gx, gy);
    cb(lt, swap + 0.25, cShy + 0.27, cx, cy);
  };
});
// …so they check each other: the model picker, then Codex builds and Claude reviews.
scene(tCheck, cut('L18'), (L, dur, t0) => {
  const k = kicker(L, 'Step 7');
  const h = headline(L, [{ at: 0.05, text: 'Let them *check each other.*' }]);
  const w = browserWindow(L, { screens: ['models', 'review'] });
  const tRev = W('L17', 'check') - t0 - LEAD;
  const list = bx('models', 'list') || { x: 315, y: 612, w: 698, h: 300 };
  const codex1 = pin(w, 'codex', 'Codex <small>GPT-6.2-Sol</small>'), claude1 = pin(w, 'claude', 'Claude <small>Opus 5.5</small>');
  const codex2 = pin(w, 'codex', 'Codex <small>GPT-6.2-Sol</small>'), claude2 = pin(w, 'claude', 'Claude <small>Opus 5.5</small>');
  const glow = ring(w);
  const fxr = pos(900, 690);
  return (lt) => {
    k(lt); h(lt); enter(w, lt, dur, 40);
    showAt(w, lt, [[0, 'models'], [tRev, 'review']], 0.15);
    w.url(host(lt < tRev ? '/personal/acme-app' : '/personal/acme-app/tasks/1'));
    const [z, fx, fy] = kf(lt, [[0, [1.35, list.x + 330, list.y + 100]], [tRev - 0.05, [1.55, list.x + 330, list.y + 130]], [tRev, [1.25, fxr, 380]], [dur, [1.32, fxr, 520]]]);
    w.camera(z, fx, fy);
    if (lt >= tRev) {
      const sent = msgBox('review', 1);
      codex1(lt, tRev + 0.1, ...msgLabel('review', 0)); claude1(lt, tRev + 0.3, ...msgLabel('review', 1));
      codex2(lt, tRev + 0.6, ...msgLabel('review', 2)); claude2(lt, tRev + 0.8, ...msgLabel('review', 3));
      glow(lt, tRev + 0.45, sent && { x: sent.x, y: sent.y + 36, w: 330, h: 26 }, dur, 8);
    } else { for (const p of [codex1, claude1, codex2, claude2]) p(-1, 0, 0, 0); glow(-1, 0, null); }
    w.pointer(0, 0, 0);
  };
});

// 8 · Triggers, a shared wiki for agent memory, built-in media, your team: the project runs itself.
scene(cut('L18'), cut('L20'), (L, dur, t0) => {
  const k = kicker(L, 'Step 8');
  const tWiki = S('L19') - t0 - LEAD, tMedia = W('L19', 'image') - t0 + 0.08, tTeam = W('L19', 'and', 2) - t0 - LEAD;
  const h = headline(L, [{ at: 0.05, text: 'Tasks that *start themselves.*' }, { at: tWiki, text: 'A wiki for *agent memory.*' }, { at: tMedia, text: 'Image, video, voice: *built in.*' }, { at: tTeam, text: 'And *your team.*' }]);
  const w = browserWindow(L, { screens: ['triggers', 'wiki', 'gen-review', 'people'] });
  const tDep = W('L18', 'dependencies') - t0 - 0.05, tSch = W('L18', 'schedules') - t0 - 0.05, tHook = W('L18', 'webhooks') - t0 - 0.05, tSelf = W('L18', 'runs') - t0 - 0.3;
  const tPkg = W('L18', 'package') - t0 - 0.05, tNews = W('L18', 'breaking') - t0 - 0.05;
  const listB = bx('triggers', 'list') || { x: 300, y: 200, w: 1100, h: 600 };
  const stamp = el('div', 'stamp', L, '<b>AGPL-3.0</b><span>Open source · Self-host or cloud</span>');
  const genB = bx('gen-review', 'review') || { x: 384, y: 450, w: 608, h: 300 };
  const glow = ring(w);
  // The list's rows, as captured: the first armed row waits on another task; the series rows have schedules or events.
  const rowsAt = (b) => b && { x: listB.x + 4, y: b.y - 6, w: listB.w - 8, h: b.h + 12 };
  return (lt) => {
    k(lt); h(lt); enter(w, lt, dur);
    showAt(w, lt, [[0, 'triggers'], [tWiki, 'wiki'], [tMedia, 'gen-review'], [tTeam, 'people']]);
    w.url(host(pick(lt, [[0, '/personal/acme-app'], [tWiki, '/personal/tavya/wiki'], [tMedia, '/personal/thesis/tasks/16'], [tTeam, '/personal/settings']])));
    const fy0 = listB.y + 140;
    const [z, fx, fy] = kf(lt, [[0, [1.05, 720, 420]], [tDep, [pos(1.3, 1.12), pos(820, 690), fy0]], [tSelf, [pos(1.35, 1.15), pos(820, 690), fy0 + 60]], [tWiki - 0.05, [1.1, 720, 420]],
      [tWiki, [1.05, 720, 420]], [tMedia - 0.05, [1.15, 640, 380]], [tMedia, [1.2, genB.x + genB.w / 2, genB.y + genB.h / 2]], [tTeam - 0.05, [1.35, genB.x + genB.w / 2, genB.y + genB.h / 2]],
      [tTeam, pos([1.28, 830, 320], [1.15, 949, 451])], [dur, pos([1.32, 830, 330], [1.18, 949, 456])]]);
    w.camera(z, fx, fy); w.pointer(0, 0, 0);
    // Each row as it is named: after another task, on a schedule, on a webhook, package updates, breaking news.
    const which = pick(lt, [[0, null], [tDep, 'after'], [tSch, 'dream'], [tHook, 'fix'], [tPkg, 'deps'], [tNews, 'news'], [tSelf, null]]);
    if (which && lt < tWiki) glow(lt, tDep, rowsAt(bx('triggers', which)), tSelf, 2);
    else if (lt >= tMedia && lt < tTeam) glow(lt, tMedia + 0.3, genB, tTeam - 0.1, 6);
    else glow(-1, 0, null);
    const q = ramp(lt, tTeam + 0.35, tTeam + 0.75, ease.outQuint);
    stamp.style.opacity = q; stamp.style.transform = `translate(-50%, ${(1 - q) * 30}px) scale(${0.92 + 0.08 * q})`;
  };
});

// 9 · "Congratulations — you just built tavya, the best agent workspace for all your work." One breath,
// then the score alone: the "Built with tavya" grid (voiceless), then the end card again, with its CTA.
const T9 = cut('L20');
const HOLD = 0.4, GRID = 5.0, END = 2.9; // the payoff card after its last word; the grid; the end card
const T_GRID = E('L20') + HOLD, T_END = T_GRID + GRID;
const tName = W('L20', 'tav|tuv|tov|tab');
/** The end card's parts (mark, wordmark, tagline; the CTA and its line on the last card), placed alike on both cards. */
function endCard(L, withCta) {
  L.classList.add('endcard');
  const glow = el('div', 'glow', L);
  const mark = el('img', 'mark', L); setSrc(mark, A + 'brand/icon-512.png');
  const name = el('div', 'wordmark', L, 'tavya');
  const tag = el('div', 'tagline end-tag', L, 'The <em class="gold">best</em> agent workspace for all your work.');
  const [mt, nt, tt, ct, st] = PORTRAIT ? [280, 480, 690, 910, 1030] : [150, 330, 500, 610, 730];
  mark.style.top = `${mt}px`; name.style.top = `${nt}px`; tag.style.top = `${tt}px`; glow.style.top = `${mt + 90}px`;
  const parts = { glow, mark, name, tag, best: tag.querySelector('em') };
  if (withCta) {
    parts.cta = el('div', 'cta', L, 'tavya.io'); parts.sub = el('div', 'tagline end-sub', L, 'Open source · Free $5 trial');
    parts.cta.style.top = `${ct}px`; parts.sub.style.top = `${st}px`;
  }
  return parts;
}
// 9A · the payoff: the mark lands on "Congratulations", the name on "tavya", the line on "the best…".
scene(T9, T_GRID, (L, dur, t0) => {
  const { glow, mark, name, tag, best } = endCard(L, false);
  const tN = tName - t0 - 0.06, tTag = W('L20', 'the') - t0 - 0.05, tBest = W('L20', 'best') - t0;
  sfx(t0 + tN, 'chime-end');
  return (lt) => {
    const q = ramp(lt, 0.05, 0.75, ease.outQuint);
    mark.style.opacity = q; mark.style.transform = `scale(${0.7 + 0.3 * q}) rotate(${(1 - q) * -10}deg)`;
    glow.style.opacity = ramp(lt, 0.05, tN + 0.6) * 0.9;
    const n = ramp(lt, tN, tN + 0.5, ease.outQuint); name.style.opacity = n; name.style.transform = `translateY(${(1 - n) * 24}px)`;
    const g = ramp(lt, tTag, tTag + 0.5, ease.out); tag.style.opacity = g; tag.style.transform = `translateY(${(1 - g) * 14}px)`;
    const b = Math.max(0, 1 - Math.abs(lt - tBest - 0.15) / 0.3); best.style.transform = `scale(${1 + 0.12 * b})`;
  };
});

// 9B · Built with tavya: four proofs at once, credited on screen only (never said), under the score's swell.
const PROOFS = [
  { title: 'tavya itself', sub: 'by Abhimanyu', img: 'tavya-list.png', focus: pos({ x: 288, y: 262, w: 900, h: 393 }, { x: 288, y: 262, w: 700, h: 558 }) },
  { title: 'Pramāṇa', sub: 'by my X.com mutual Niṣāda · indike.org/pramana', img: 'pramana.png', focus: pos({ x: 150, y: 70, w: 1140, h: 498 }, { x: 150, y: 80, w: 760, h: 605 }) },
  { title: 'This video', sub: 'scripted, voiced & rendered by tavya agents', img: 'film-player.png', focus: pos({ x: 170, y: 114, w: 1100, h: 480 }, { x: 174, y: 114, w: 844, h: 672 }) },
  // The Drive's photo, and the agent's word that it sorted them (drive-task's message) inset.
  { title: 'Drive & Photos', sub: 'personal albums sorted by an agent', img: 'drive-photo.png', focus: pos({ x: 286, y: 84, w: 1100, h: 480 }, { x: 330, y: 84, w: 1000, h: 797 }),
    inset: { img: 'drive-task.png', box: { x: 378, y: 318, w: 620, h: 124 }, w: pos(0.56, 0.86) } },
];
scene(T_GRID, T_END, (L, dur, t0) => {
  const head = el('div', 'built-head', L, 'Built with <span class="gold">tavya</span>');
  // Landscape: two columns of 780 px under the headline; portrait: two of 492 px, squarer shots.
  const [left, top, colW, gapX, gapY, shotH] = pos([150, 156, 780, 60, 30, 340], [32, 238, 492, 32, 40, 392]);
  const cells = PROOFS.map((p, i) => {
    const c = el('div', 'built-cell', L);
    c.style.left = `${left + (i % 2) * (colW + gapX)}px`; c.style.width = `${colW}px`;
    c.style.top = `${top + Math.floor(i / 2) * (shotH + pos(88, 112) + gapY)}px`;
    const shot = el('div', 'built-shot', c); shot.style.width = `${colW}px`; shot.style.height = `${shotH}px`;
    const img = el('img', '', shot); setSrc(img, A + p.img);
    // Cover the shot with the focus rectangle (in the capture's 1440 × 900 CSS pixels), centred.
    const f = p.focus, k = Math.max(colW / f.w, shotH / f.h);
    img.style.width = `${1440 * k}px`;
    const ox = -(f.x + f.w / 2) * k + colW / 2, oy = -(f.y + f.h / 2) * k + shotH / 2;
    if (p.inset) {
      const iw = colW * p.inset.w, ik = iw / p.inset.box.w, box = el('div', 'built-inset', shot);
      box.style.width = `${iw}px`; box.style.height = `${p.inset.box.h * ik}px`;
      const ii = el('img', '', box); setSrc(ii, A + p.inset.img);
      ii.style.width = `${1440 * ik}px`; ii.style.left = `${-p.inset.box.x * ik}px`; ii.style.top = `${-p.inset.box.y * ik}px`;
    }
    // Portrait: a two-part credit goes on two lines, never breaking before its "·".
    el('div', 'built-cap', c, `${p.title}<small>${PORTRAIT ? p.sub.replace(' · ', '<br>') : p.sub}</small>`);
    return { c, img, ox, oy };
  });
  sfx(t0 + 0.02, 'whoosh'); cells.forEach((_, i) => sfx(t0 + 0.22 + i * 0.12, 'tick'));
  return (lt) => {
    const h = ramp(lt, 0.0, 0.5, ease.outQuint); head.style.opacity = h; head.style.transform = `translateY(${(1 - h) * 20}px)`;
    cells.forEach(({ c, img, ox, oy }, i) => {
      const q = ramp(lt, 0.15 + i * 0.12, 0.75 + i * 0.12, ease.outQuint);
      c.style.opacity = q; c.style.transform = `translateY(${(1 - q) * 46}px) scale(${0.96 + 0.04 * q})`;
      // A slow push-in about the focus's centre, all the time the grid is up.
      const z = 1 + 0.05 * ramp(lt, 0, dur + 0.5, (p) => p), cx = colW / 2, cy = shotH / 2;
      img.style.transform = `translate(${cx + (ox - cx) * z}px, ${cy + (oy - cy) * z}px) scale(${z})`;
    });
  };
}, { fadeIn: 0.45 });

// 9C · the end card again, now with its CTA, as the score resolves; it is the poster.
scene(T_END, T_END + END, (L) => {
  L.id = 'end';
  const { glow, mark, name, tag, cta, sub } = endCard(L, true);
  return (lt) => {
    glow.style.opacity = 0.9; mark.style.opacity = 1; name.style.opacity = 1; tag.style.opacity = 1;
    const c = ramp(lt, 0.25, 0.8, ease.outQuint); cta.style.opacity = c; cta.style.transform = `translateX(-50%) scale(${0.9 + 0.1 * c})`;
    sub.style.opacity = ramp(lt, 0.5, 1.0);
  };
}, { fadeIn: 0.5, fadeOut: 0.6 });

const DURATION = scenes[scenes.length - 1].end;
async function seek(t) {
  for (const [i, s] of scenes.entries()) {
    const next = scenes[i + 1], hold = next && Math.abs(next.start - s.end) < 0.01 ? next.fadeIn : 0;
    const on = t >= s.start - 0.001 && t < s.end + hold;
    if (!on) { s.layer.style.opacity = 0; s.layer.style.display = 'none'; continue; }
    s.layer.style.display = 'block';
    const dur = s.end - s.start, lt = t - s.start;
    const fin = s.fadeIn ? ramp(lt, 0, s.fadeIn, ease.inOut) : 1, fout = s.fadeOut ? 1 - ramp(lt, dur - s.fadeOut, dur, (p) => p) : 1;
    // A dissolve: this step fades out under the next while that one fades in over it.
    s.layer.style.opacity = Math.min(fin, fout, hold ? 1 - ramp(lt, dur, dur + hold, ease.inOut) : 1);
    s.update(lt, dur);
  }
  const waits = [...pending].map((image) => image.decode().catch(() => {}));
  pending.clear();
  await Promise.all(waits);
}
window.seek = seek;
window.DURATION = DURATION;
window.FPS = FPS;
window.SCENES = scenes.map((s) => [s.start, s.end]);
window.SFX = SFX.sort((a, b) => a[0] - b[0]);
// The score swells where nobody speaks: the beat after "…well, Reddit.", the grid (higher: it has the stage
// to itself), and the end card, where it resolves.
window.SWELLS = [[E('L16'), S('L17')], [E('L20'), T_END, 5.0], [T_END, DURATION]];
// The grid names a friend on purpose (the owner's credit on the Pramāṇa card): ocr-sweep.py allows her name there only,
// from the grid's first frame to the last of its dissolve into the end card.
window.ALLOW = [{ from: T_GRID - 0.05, to: T_END + 0.5 + 0.1, what: 'the Built-with-tavya grid and its Pramāṇa credit' }];
// The final end card, CTA and all, before the fade out.
window.POSTER = DURATION - 1.0;
