// The workspace cut's timeline (December 2026, BRIEF.md): a 4-beat film, the final cut's look
// (../final), every console screen captured fresh by capture.cjs. seek(t) poses every element
// for time t (seconds). One timeline, two layouts: stage.html (1920×1080) or
// stage.html?layout=portrait (1080×1350: headlines in a band at the top, the window filling the
// width below, its text ~1.8× larger relative to the frame).
/* global document, window, location */
const A = 'assets/';
const FPS = 60;
const PORTRAIT = new URLSearchParams(location.search).get('layout') === 'portrait';
document.documentElement.classList.toggle('portrait', PORTRAIT);
// The browser window: where it sits (frame px), its scale, and its viewport onto the
// 1440×900 screens (content px). In portrait the window is drawn at scale 1, so its text
// is as many pixels tall as in landscape in a frame 1080 instead of 1920 wide.
const WIN = PORTRAIT ? { x: 24, y: 386, scale: 1, vw: 1032, vh: 900 } : { x: 260, y: 212, scale: 1400 / 1440, vw: 1440, vh: 900 };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const lerp = (a, b, p) => a + (b - a) * p;
const ease = {
  inOut: (p) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2),
  out: (p) => 1 - Math.pow(1 - p, 3),
  outQuint: (p) => 1 - Math.pow(1 - p, 5),
  in: (p) => p * p * p,
};
const ramp = (t, a, b, e = ease.inOut) => (t <= a ? 0 : t >= b ? 1 : e((t - a) / (b - a)));
// Piecewise keyframes [[t, value | [values]], …], eased between neighbours.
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

// ── components ──────────────────────────────────────────────────────────────
function headline(parent, title, sub) {
  const h = el('div', 'headline', parent.band ?? parent);
  const h1 = el('h1', '', h);
  const words = [];
  for (const part of title.split(/(\*[^*]+\*)/)) {
    if (!part) continue;
    const gold = part.startsWith('*');
    for (const w of part.replace(/\*/g, '').split(' ')) {
      if (!w) continue;
      const s = el('span', `word${gold ? ' gold' : ''}`, h1, w);
      words.push(s); h1.appendChild(document.createTextNode(' '));
    }
  }
  const p = sub ? el('p', '', h, sub) : null;
  return (lt) => {
    words.forEach((w, i) => {
      const q = ramp(lt, 0.05 + i * 0.055, 0.6 + i * 0.055, ease.outQuint);
      w.style.opacity = q; w.style.transform = `translateY(${(1 - q) * 28}px)`;
      w.style.filter = `blur(${(1 - q) * 6}px)`;
    });
    if (p) { const q = ramp(lt, 0.35, 0.95, ease.out); p.style.opacity = q; p.style.transform = `translateY(${(1 - q) * 14}px)`; }
  };
}

const CURSOR = `<svg viewBox="0 0 24 24" width="30" height="30"><path d="M4 2.5v17.2l4.6-4.3 3 6.8 2.9-1.3-3-6.6h6.3z" fill="#111" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>`;

// A browser window showing 1440×900 screens through a WIN.vw×WIN.vh viewport, with a
// camera (zoom z at focus fx, fy).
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
    if (!s.endsWith('/')) setSrc(img, A + s + (s.includes('.') ? '' : '.png'));
    imgs[s] = img;
  }
  const cursor = el('div', 'cursor', content, CURSOR);
  const ripple = el('div', 'ripple', content);
  let cam = { z: 1, tx: 0, ty: 0 };
  return {
    win, imgs,
    place(px = x, py = y, s = scale, opacity = 1, extra = '') {
      win.style.left = `${px}px`; win.style.top = `${py}px`; win.style.width = `${vw}px`;
      win.style.transform = `scale(${s}) ${extra}`; win.style.opacity = opacity;
    },
    url(text) { bar.innerHTML = text; },
    show(weights) { for (const [k, img] of Object.entries(imgs)) img.style.opacity = weights[k] ?? 0; },
    seq(key, dir, frame) { setSrc(imgs[key], `${A}${dir}/${String(frame).padStart(4, '0')}.jpg`); },
    camera(z, fx, fy) {
      const tx = clamp(vw / 2 - fx * z, vw - 1440 * z, 0);
      const ty = clamp(vh / 2 - fy * z, vh - 900 * z, 0);
      cam = { z, tx, ty };
      for (const img of Object.values(imgs)) img.style.transform = `translate(${tx}px, ${ty}px) scale(${z})`;
    },
    /** Where screen point (cx, cy) is in the viewport now, and the camera's zoom. */
    view: (cx, cy) => [cx * cam.z + cam.tx, cy * cam.z + cam.ty, cam.z],
    // Cursor at content point (cx, cy); press 0..1 shrinks it; ripple p 0..1.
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
// Pointer motion: keys [[t, x, y]], clicks [t…] (ripple 0.45 s, press dip 0.15 s).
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

// ── third cut: what the capture recorded (boxes to aim at, the CLI's real output) ──
const getJSON = (u) => { try { const x = new XMLHttpRequest(); x.open('GET', u, false); x.send(); return JSON.parse(x.responseText); } catch { return {}; } };
const SHOTS = getJSON(A + 'shots.json');
const bx = (shot, key) => SHOTS[shot]?.boxes?.[key] ?? null;
/** Camera [z, fx, fy] aimed at a box: its centre, or for a big box its top-left part. */
const at = (shot, key, z, dx = 0, dy = 0) => {
  const b = bx(shot, key);
  if (!b) return [z, 720, 450];
  return [z, b.x + Math.min(b.w / 2, 0.42 * WIN.vw / z) + dx, b.y + Math.min(b.h / 2, 0.36 * WIN.vh / z) + dy];
};
/** at(), but in portrait never so close that the box is wider than the viewport (a prompt's lines stay whole). */
const fit = (shot, key, z, dx, dy) => { const b = bx(shot, key); return at(shot, key, PORTRAIT && b ? Math.min(z, (WIN.vw - 24) / b.w) : z, dx, dy); };
const mid = (shot, key, fallback = [720, 450]) => { const b = bx(shot, key); return b ? [b.x + b.w / 2, b.y + b.h / 2] : fallback; };
const seqFrames = (name) => SHOTS[name]?.frames ?? 1;

// ── scenes ──────────────────────────────────────────────────────────────────
const scenes = [];
function scene(start, end, build, { fadeIn = 0.35, fadeOut = 0.35 } = {}) {
  const layer = el('div', 'layer', stage);
  // Portrait: headlines, pills and lines sit in their own band above the window.
  if (PORTRAIT) layer.band = el('div', 'band', layer);
  const update = build(layer, end - start);
  scenes.push({ start, end, layer, update, fadeIn, fadeOut });
}
const host = (path) => `<b>tavya.io</b>${path}`;
const enter = (w, lt, dur, from = 60) => {
  const q = ramp(lt, 0.1, 0.85, ease.outQuint);
  const out = ramp(lt, dur - 0.35, dur, ease.in);
  w.place(WIN.x, WIN.y + (1 - q) * from + out * 20, WIN.scale * (0.97 + 0.03 * q), q * (1 - out),
    `perspective(2400px) rotateX(${(1 - q) * 8}deg)`);
};
let T = 0;
const next = (d) => { const a = T; T += d; return [a, T]; };
/** Shows one screen of `list` per time window [[t, screen], …], crossfading over `x` seconds. */
const showAt = (w, lt, list, x = 0.22) => {
  const weights = {};
  list.forEach(([t, s], i) => {
    const nextT = list[i + 1]?.[0] ?? Infinity;
    weights[s] = Math.max(weights[s] ?? 0, ramp(lt, t - x, t) * (1 - ramp(lt, nextT - x, nextT)) + (i === 0 && lt < t ? 1 : 0));
  });
  w.show(weights);
};


// ── this cut's parts ───────────────────────────────────────────────────────────
/** Pills under a headline, each popping in at its own moment ([text, at]), with a brief glow. */
function pills(parent, items, top = 128) {
  const row = el('div', 'pills', parent.band ?? parent); row.style.top = `${top}px`;
  const nodes = items.map(([text]) => el('span', 'pill', row, text));
  return (lt) => nodes.forEach((n, i) => {
    const t0 = items[i][1];
    const q = ramp(lt, t0, t0 + 0.45, ease.outQuint);
    n.style.opacity = q;
    n.style.transform = `translateY(${(1 - q) * 18}px) scale(${0.86 + 0.14 * q})`;
    n.style.filter = `blur(${(1 - q) * 6}px)`;
    const glow = Math.max(0, 1 - Math.abs(lt - t0 - 0.35) / 0.45);
    n.style.boxShadow = `0 0 ${28 * glow}px rgba(240,191,85,${0.45 * glow}), inset 0 0 0 1px rgba(240,191,85,${0.25 + 0.5 * glow})`;
  });
}
/** A prominent line under the headline that swaps: variants [{at, text}], words arriving one by one. */
function lead(parent, variants, top = 126) {
  const box = el('div', 'lead', parent.band ?? parent); box.style.top = `${top}px`;
  const vs = variants.map((v) => {
    const line = el('div', 'lead-line', box);
    // *…* marks the gold phrase, which may span words.
    const words = [];
    for (const part of v.text.split(/(\*[^*]+\*)/)) {
      if (!part) continue;
      const gold = part.startsWith('*');
      for (const w of part.replace(/\*/g, '').split(' ')) {
        if (!w) continue;
        words.push(el('span', `word${gold ? ' gold' : ''}`, line, w)); line.appendChild(document.createTextNode(' '));
      }
    }
    return { ...v, line, words };
  });
  let fitted = !PORTRAIT;
  return (lt) => {
    if (!fitted) {
      fitted = true;
      const hs = vs.map((v) => v.line.offsetHeight), max = Math.max(...hs);
      box.style.height = `${max}px`;
      vs.forEach((v, j) => { v.line.style.top = `${(max - hs[j]) / 2}px`; });
    }
    let i = 0; vs.forEach((v, j) => { if (lt >= v.at) i = j; });
    vs.forEach((v, j) => {
      const out = j < i ? ramp(lt, vs[i].at - 0.3, vs[i].at, ease.in) : 0;
      v.line.style.opacity = j > i ? 0 : 1 - out;
      v.line.style.transform = `translateY(${-out * 20}px)`;
      v.line.style.filter = `blur(${out * 6}px)`;
      v.words.forEach((w, k) => {
        const q = j === i ? ramp(lt, v.at + 0.15 + k * 0.06, v.at + 0.65 + k * 0.06, ease.outQuint) : j < i ? 1 : 0;
        w.style.opacity = q; w.style.transform = `translateY(${(1 - q) * 20}px)`; w.style.filter = `blur(${(1 - q) * 5}px)`;
      });
    });
  };
}

// ── this cut's parts ─────────────────────────────────────────────────────────
/** A small label above a headline: which "only on tavya" this is. */
function kicker(parent, text) {
  const k = el('div', 'kicker', parent.band ?? parent, text);
  return (lt) => { const q = ramp(lt, 0, 0.4, ease.out); k.style.opacity = q; k.style.transform = `translateY(${(1 - q) * 8}px)`; };
}
/** Swaps the headline's subtitle at given times: [{at, text}] (the first at 0). */
function subs(h, variants) {
  const p = h.querySelector('p');
  return (lt) => {
    let i = 0; variants.forEach((v, j) => { if (lt >= v.at) i = j; });
    const v = variants[i];
    if (p.dataset.i !== String(i)) { p.innerHTML = v.text; p.dataset.i = String(i); }
    const fadeIn = i === 0 ? ramp(lt, 0.35, 0.95, ease.out) : ramp(lt, v.at, v.at + 0.4, ease.out);
    const next = variants[i + 1];
    const fadeOut = next ? 1 - ramp(lt, next.at - 0.25, next.at, ease.in) : 1;
    p.style.opacity = Math.min(fadeIn, fadeOut); p.style.transform = `translateY(${(1 - fadeIn) * 12}px)`;
  };
}
/** A label pinned to a point of a screen (content px), riding the camera: who said a message. */
function pin(w, cls, html) {
  const t = el('div', `pin ${cls}`, w.win.querySelector('.content'), html);
  return (lt, at, cx, cy, until = Infinity) => {
    const q = ramp(lt, at, at + 0.35, ease.outQuint) * (1 - ramp(lt, until, until + 0.25));
    const [x, y, z] = w.view(cx, cy);
    t.style.opacity = q; t.style.left = `${x}px`; t.style.top = `${y}px`;
    t.style.transform = `translate(0, -50%) scale(${(0.85 + 0.15 * q) * Math.max(0.9, Math.min(1.25, z))})`;
  };
}
/** A rectangle that glows around a box of a screen (content px): where to look. */
function ring(w) {
  const r = el('div', 'ring', w.win.querySelector('.content'));
  return (lt, at, b, until = Infinity, pad = 10) => {
    if (!b) { r.style.opacity = 0; return; }
    const q = ramp(lt, at, at + 0.35, ease.outQuint) * (1 - ramp(lt, until, until + 0.25));
    const [x, y, z] = w.view(b.x - pad, b.y - pad);
    r.style.opacity = q; r.style.left = `${x}px`; r.style.top = `${y}px`;
    r.style.width = `${(b.w + 2 * pad) * z}px`; r.style.height = `${(b.h + 2 * pad) * z}px`;
  };
}
const msgBox = (shot, i) => (bx(shot, 'msgs') || [])[i] || null;
const msgLabel = (shot, i) => { const b = msgBox(shot, i); return b ? [b.x + 150, b.y + 14] : [520, 200]; };

// 0 · The hook: what every agent workspace does, and where it stops.
scene(...next(4.6), (L, dur) => {
  L.id = 'hook';
  const line = lead(L, [{ at: 0.0, text: 'Cloud agents write code, open PRs, run on schedules.' }], PORTRAIT ? 0 : 390);
  const big = el('div', 'big hook-big', L.band ?? L);
  big.innerHTML = 'Until the work <span class="gold">leaves Git.</span>';
  const walls = el('div', 'walls', L);
  const items = ['One vendor’s models', 'No .env, no data', 'No logins, no card', 'Only you'].map((t) => el('span', 'wall', walls, `<i>⊘</i>${t}`));
  return (lt) => {
    line(lt);
    const b = ramp(lt, 1.35, 1.9, ease.outQuint);
    big.style.opacity = b; big.style.transform = `translateY(${(1 - b) * 26}px)`; big.style.filter = `blur(${(1 - b) * 6}px)`;
    items.forEach((n, i) => {
      const t0 = 2.15 + i * 0.22, q = ramp(lt, t0, t0 + 0.32, ease.outQuint);
      n.style.opacity = q; n.style.transform = `translateY(${(1 - q) * -40}px) scale(${1.15 - 0.15 * q})`;
      const thud = Math.max(0, 1 - Math.abs(lt - t0 - 0.3) / 0.3);
      n.style.boxShadow = `0 0 ${26 * thud}px rgba(255,107,107,${0.5 * thud}), inset 0 0 0 1px rgba(255,120,120,${0.25 + 0.45 * thud})`;
    });
  };
}, { fadeIn: 0.01 });

// 1 · Any model, and they check each other: the picker, then Codex builds and Claude reviews.
scene(...next(7.0), (L, dur) => {
  const k = kicker(L, 'Only on tavya · 1 / 5');
  const h = headline(L, 'Any model. *They check each other.*', 'Claude, Codex and OpenCode, on your plan or your API key.');
  const s = subs(L.querySelector('.headline'), [{ at: 0, text: 'Claude, Codex and OpenCode, on your plan or your API key.' }, { at: 2.7, text: 'Codex builds it. Claude reviews it, and sends it back.' }]);
  const w = browserWindow(L, { screens: ['models', 'review'] });
  const list = bx('models', 'list') || { x: 315, y: 612, w: 698, h: 300 };
  const codex1 = pin(w, 'codex', 'Codex <small>GPT-6.2-Sol</small>'), claude1 = pin(w, 'claude', 'Claude <small>Opus 5.5</small>');
  const codex2 = pin(w, 'codex', 'Codex <small>GPT-6.2-Sol</small>'), claude2 = pin(w, 'claude', 'Claude <small>Opus 5.5</small>');
  const glow = ring(w);
  return (lt) => {
    k(lt); h(lt); s(lt); enter(w, lt, dur);
    showAt(w, lt, [[0, 'models'], [2.7, 'review']], 0.2);
    w.url(host(lt < 2.7 ? '/personal/acme-app' : '/personal/acme-app/tasks/1'));
    const sent = msgBox('review', 1);
    const [z, fx, fy] = kf(lt, [[0.3, [1, 720, 450]], [1.3, [1.55, list.x + 330, list.y + 120]], [2.6, [1.6, list.x + 330, list.y + 130]],
      [2.7, [1.25, PORTRAIT ? 690 : 900, 380]], [4.6, [1.32, PORTRAIT ? 690 : 900, 420]], [6.0, [1.32, PORTRAIT ? 690 : 900, 560]], [dur, [1.32, PORTRAIT ? 690 : 900, 600]]]);
    w.camera(z, fx, fy);
    if (lt >= 2.7) {
      codex1(lt, 3.05, ...msgLabel('review', 0)); claude1(lt, 3.45, ...msgLabel('review', 1));
      codex2(lt, 5.2, ...msgLabel('review', 2)); claude2(lt, 5.7, ...msgLabel('review', 3));
      glow(lt, 3.9, sent && { x: sent.x, y: sent.y + 36, w: 330, h: 26 }, 5.6, 8);
    } else { for (const p of [codex1, claude1, codex2, claude2]) p(-1, 0, 0, 0); glow(-1, 0, null); }
    w.pointer(0, 0, 0);
  };
});

// 2 · Real-world agency: the vault (used blind), a login approved, booked on the card, confirmed by mail.
scene(...next(7.0), (L, dur) => {
  const k = kicker(L, 'Only on tavya · 2 / 5');
  const h = headline(L, 'Real logins. A card. *Its own inbox.*', 'Agents sign in without seeing your passwords.');
  const s = subs(L.querySelector('.headline'), [{ at: 0, text: 'Agents sign in without seeing your passwords.' },
    { at: 2.2, text: 'You approve once, and the agent never sees the password.' }, { at: 4.4, text: 'It pays within its budget and reads its own mailbox.' }]);
  const w = browserWindow(L, { screens: ['vault', 'flight-ask', 'flight-booked'] });
  const dialog = bx('vault', 'dialog') || { x: 240, y: 183, w: 960, h: 535 };
  const card = bx('flight-ask', 'card') || { x: 400, y: 450, w: 570, h: 140 };
  const allow = mid('flight-ask', 'allow', [600, 560]);
  const booked = bx('flight-booked', 'msg') || { x: 384, y: 500, w: 608, h: 200 };
  const mail = bx('flight-booked', 'mail');
  const glow = ring(w);
  return (lt) => {
    k(lt); h(lt); s(lt); enter(w, lt, dur);
    showAt(w, lt, [[0, 'vault'], [2.2, 'flight-ask'], [4.4, 'flight-booked']], 0.2);
    w.url(host(lt < 2.2 ? '/personal/settings#settings-payments' : '/personal/admin_docs/tasks/1'));
    const [z, fx, fy] = kf(lt, [[0.3, [1, 720, 450]], [1.2, [1.45, dialog.x + dialog.w - 420, dialog.y + 220]], [2.1, [1.5, dialog.x + dialog.w - 420, dialog.y + 240]],
      [2.2, [1.3, card.x + card.w / 2, card.y + 20]], [3.6, [1.55, card.x + card.w / 2, card.y + card.h / 2]], [4.3, [1.55, card.x + card.w / 2, card.y + card.h / 2]],
      [4.4, [1.3, booked.x + booked.w / 2, booked.y + 40]], [dur, [1.45, booked.x + booked.w / 2, booked.y + booked.h / 2 - 20]]]);
    w.camera(z, fx, fy);
    // The vault's two policy columns (Blind use, Agent sees); then the mailbox row with what arrived.
    if (lt < 2.2) glow(lt, 0.9, { x: dialog.x + dialog.w - 352, y: dialog.y + 120, w: 215, h: dialog.h - 132 }, 2.0, 6);
    else if (lt >= 4.4) glow(lt, 5.0, mail ? { x: mail.x - 8, y: mail.y - 6, w: 560, h: mail.h + 52 } : null, dur, 6);
    else glow(-1, 0, null);
    pointerAt(w, lt, [[2.2, card.x + card.w - 60, card.y + card.h + 60], [3.4, ...allow], [4.3, allow[0] + 10, allow[1] + 6]], [3.55], ramp(lt, 2.4, 2.7) * (1 - ramp(lt, 4.2, 4.4)));
  };
});

// 3 · Beyond Git: a project's repositories, data and .env in one place; and generate.
scene(...next(7.0), (L, dur) => {
  const k = kicker(L, 'Only on tavya · 3 / 5');
  const h = headline(L, 'Not just Git. *All your files.*', 'Like Google Drive, except agents run straight on it.');
  const s = subs(L.querySelector('.headline'), [{ at: 0, text: 'Like Google Drive, except agents run straight on it.' },
    { at: 2.0, text: 'Repositories, versioned data and your .env, in every task.' }, { at: 3.9, text: 'Built-in generate: images, video and speech, on one credit.' }]);
  const w = browserWindow(L, { screens: ['files', 'secrets', 'gen-review'] });
  const sec = bx('secrets', 'env') || { x: 620, y: 600, w: 120, h: 20 };
  const genMsg = bx('gen-review', 'review') || { x: 384, y: 450, w: 608, h: 300 };
  const glow = ring(w), glow2 = ring(w);
  return (lt) => {
    k(lt); h(lt); s(lt); enter(w, lt, dur);
    showAt(w, lt, [[0, 'files'], [2.0, 'secrets'], [3.9, 'gen-review']], 0.2);
    w.url(host(lt < 2.0 ? '/personal/thesis/files/so-arena' : lt < 3.9 ? '/personal/thesis/settings' : '/personal/thesis/tasks/16'));
    const [z, fx, fy] = kf(lt, [[0.3, [1, 720, 450]], [1.3, [1.6, PORTRAIT ? 610 : 720, 300]], [1.95, [1.62, PORTRAIT ? 610 : 720, 300]],
      [2.0, [1.3, sec.x + 200, sec.y - 60]], [3.85, [1.5, sec.x + 200, sec.y - 40]],
      [3.9, [1.2, genMsg.x + genMsg.w / 2, genMsg.y + genMsg.h / 2]], [dur, [1.35, genMsg.x + genMsg.w / 2, genMsg.y + genMsg.h / 2]]]);
    w.camera(z, fx, fy);
    const data = bx('files', 'data');
    // The two data mounts (versioned, beside the repository's own folders); then the .env's secrets.
    const rowAt = (dy, wpx) => data && { x: data.x - 34, y: data.y - 8 + dy, w: wpx, h: data.h + 16 };
    glow2(lt, 1.1, lt < 2.0 ? rowAt(108, 160) : null, 1.85, 4);
    if (lt < 2.0) glow(lt, 0.9, rowAt(0, 150), 1.85, 4);
    else if (lt < 3.9) glow(lt, 2.5, { x: sec.x - 90, y: sec.y - 90, w: 850, h: 180 }, 3.75, 6);
    else glow(-1, 0, null);
    w.pointer(0, 0, 0);
  };
});

// 4 · Autonomy: one agent asks another, sets up the next task, keeps the wiki.
scene(...next(7.0), (L, dur) => {
  const k = kicker(L, 'Only on tavya · 4 / 5');
  const h = headline(L, 'Agents that *run the company.*', 'They find each other’s tasks and ask the agent that did the work.');
  const s = subs(L.querySelector('.headline'), [{ at: 0, text: 'They find each other’s tasks and ask the agent that did the work.' },
    { at: 2.4, text: 'They create tasks that start on events, schedules or other tasks.' }, { at: 4.0, text: 'An authorized agent approves requests within its budget.' },
    { at: 5.5, text: 'And they keep a shared wiki, in Git.' }]);
  const w = browserWindow(L, { screens: ['auto', 'auto-created', 'auto-decision', 'wiki'] });
  const dec = bx('auto-decision', 'row') || { x: 700, y: 330, w: 220, h: 18 };
  const ask = bx('auto', 'ask') || { x: 450, y: 400, w: 200, h: 20 };
  const made = bx('auto', 'created') || { x: 450, y: 500, w: 200, h: 20 };
  const glow = ring(w);
  return (lt) => {
    k(lt); h(lt); s(lt); enter(w, lt, dur);
    showAt(w, lt, [[0, 'auto'], [2.4, 'auto-created'], [4.0, 'auto-decision'], [5.5, 'wiki']], 0.2);
    w.url(host(lt < 2.4 ? '/personal/acme-app/tasks/2' : lt < 4.0 ? '/personal/acme-app/tasks/3' : lt < 5.5 ? '/personal/acme-app/tasks/2' : '/personal/tavya/wiki'));
    const [z, fx, fy] = kf(lt, [[0.3, [1, 720, 450]], [1.1, [1.5, ask.x + 330, ask.y + 30]], [2.3, [1.5, made.x + 330, made.y - 20]],
      [2.4, [1.3, 560, 150]], [3.9, [1.4, 560, 160]], [4.0, [1.3, dec.x + (PORTRAIT ? -50 : 120), dec.y]], [5.4, [1.55, dec.x + (PORTRAIT ? -50 : 120), dec.y]], [5.5, [1.05, 720, 420]], [dur, [1.18, 640, 380]]]);
    w.camera(z, fx, fy);
    if (lt < 2.4) glow(lt, 0.9, { x: ask.x - 40, y: ask.y - 10, w: 640, h: 64 }, 2.25, 6);
    else if (lt < 5.5) glow(lt, 4.35, { x: dec.x - 330, y: dec.y - 12, w: dec.w + 360, h: dec.h + 24 }, 5.3, 4);
    else glow(-1, 0, null);
    w.pointer(0, 0, 0);
  };
});

// 5 · Teams, your own cloud, open source.
scene(...next(6.6), (L, dur) => {
  const k = kicker(L, 'Only on tavya · 5 / 5');
  const h = headline(L, 'Your team. Your cloud. *Open source.*', 'People and agents share one workspace, under one set of permissions.');
  const s = subs(L.querySelector('.headline'), [{ at: 0, text: 'People and agents share one workspace, under one set of permissions.' },
    { at: 2.7, text: 'Bring your own AWS, Google Cloud, Hetzner, Fly.io, E2B or Daytona.' }, { at: 4.7, text: 'All of it AGPL-3.0: read it, run it yourself.' }]);
  const w = browserWindow(L, { screens: ['people', 'computers'] });
  const menu = bx('computers', 'button') || { x: 540, y: 330, w: 180, h: 30 };
  const stamp = el('div', 'stamp', L, '<b>AGPL-3.0</b><span>github.com/abhimanyupallavisudhir/karmax</span>');
  return (lt) => {
    k(lt); h(lt); s(lt); enter(w, lt, dur);
    showAt(w, lt, [[0, 'people'], [2.7, 'computers']], 0.2);
    w.url(host('/personal/settings'));
    const [z, fx, fy] = kf(lt, [[0.3, [1, 720, 450]], [1.4, [1.4, 900, 300]], [2.6, [1.42, 900, 320]], [2.7, [1.3, menu.x + 260, menu.y + 140]], [dur, [1.45, menu.x + 240, menu.y + 150]]]);
    w.camera(z, fx, fy); w.pointer(0, 0, 0);
    const q = ramp(lt, 4.7, 5.2, ease.outQuint);
    stamp.style.opacity = q; stamp.style.transform = `translate(-50%, ${(1 - q) * 30}px) scale(${0.92 + 0.08 * q})`;
  };
});

// 6–9 · Built with tavya: the platform itself, Pramāṇa, a research paper, your Drive.
const BUILT = 'Built with *tavya.*';
/** A card of a proof (a page, a browser, a photo), arriving at t0 with a tilt. */
function card(L, cls, [x, y, wpx], rot, t0, html, dur) {
  const c = el('div', `ex ${cls}`, L, html); c.style.left = `${x}px`; c.style.top = `${y}px`; c.style.width = `${wpx}px`;
  return (lt) => { const q = ramp(lt, t0, t0 + 0.6, ease.outQuint); c.style.opacity = q * (1 - ramp(lt, dur - 0.3, dur)); c.style.transform = `translateY(${(1 - q) * 70}px) rotate(${rot * q}deg) scale(${0.94 + 0.06 * q})`; };
}
const img = (src) => `<img src="${A}${src}">`;
/** Part of a screen (a box in content px, padded), filling a card `wpx` wide. */
const crop = (src, b, wpx, pad = 24) => {
  const r = b ? { x: b.x - pad, y: b.y - pad, w: b.w + 2 * pad, h: b.h + 2 * pad } : { x: 0, y: 0, w: 1440, h: 900 };
  const k = wpx / r.w;
  return `<div class="crop" style="height:${Math.round(r.h * k)}px"><img src="${A}${src}" style="width:${1440 * k}px;left:${-r.x * k}px;top:${-r.y * k}px"></div>`;
};
const union = (...bs) => { bs = bs.filter(Boolean); if (!bs.length) return null; const x = Math.min(...bs.map((b) => b.x)), y = Math.min(...bs.map((b) => b.y));
  return { x, y, w: Math.max(...bs.map((b) => b.x + b.w)) - x, h: Math.max(...bs.map((b) => b.y + b.h)) - y }; };
const browserCard = (url, src) => `<div class="chrome"><i></i><i></i><i></i><div class="url">${url}</div></div>${img(src)}`;
const pos = (landscape, portrait) => (PORTRAIT ? portrait : landscape);

scene(...next(5.0), (L, dur) => {
  const h = headline(L, BUILT, null);
  const ld = lead(L, [{ at: 0.35, text: 'This entire platform: *every feature, every fix.*' }], PORTRAIT ? 0 : 150);
  const parts = [
    card(L, 'browser', pos([120, 250, 1150], [30, 410, 1020]), -1, 0.3, `<div class="chrome"><i></i><i></i><i></i><div class="url"><b>tavya.io</b>/personal/tavya</div></div>${crop('tavya-list.png', { x: 300, y: 255, w: 1080, h: 600 }, PORTRAIT ? 1020 : 1150, 0)}`, dur),
    card(L, 'app', pos([1250, 470, 600], [380, 980, 660]), 2.5, 0.9, img('desktop-dark.webp'), dur),
  ];
  return (lt) => { h(lt); ld(lt); parts.forEach((f) => f(lt)); };
});
scene(...next(4.8), (L, dur) => {
  const h = headline(L, BUILT, null);
  const ld = lead(L, [{ at: 0.3, text: 'Pramāṇa: *a library of Indian literature.*' }], PORTRAIT ? 0 : 150);
  const parts = [
    card(L, 'browser', pos([130, 270, 960], [40, 420, 1000]), -1.5, 0.25, browserCard('<b>indike.org</b>/pramana', 'pramana.png'), dur),
    card(L, 'browser', pos([900, 380, 880], [80, 860, 960]), 1.8, 0.85, browserCard('<b>indike.org</b>/pramana/timeline', 'pramana-timeline.png'), dur),
  ];
  return (lt) => { h(lt); ld(lt); parts.forEach((f) => f(lt)); };
});
scene(...next(4.8), (L, dur) => {
  const h = headline(L, BUILT, null);
  const ld = lead(L, [{ at: 0.3, text: 'Research, end to end: *experiments, figures, the paper.*' }], PORTRAIT ? 0 : 150);
  const parts = [
    card(L, 'page', pos([170, 260, 430], [40, 420, 400]), -4, 0.25, img('paper-1.png'), dur),
    card(L, 'page', pos([560, 290, 430], [360, 440, 400]), 2, 0.6, img('paper-5.png'), dur),
    card(L, 'page', pos([950, 270, 430], [660, 420, 400]), -2, 0.95, img('paper-7.png'), dur),
    card(L, 'page', pos([1340, 300, 430], [200, 870, 400]), 3, 1.3, img('paper-12.png'), dur),
  ];
  return (lt) => { h(lt); ld(lt); parts.forEach((f) => f(lt)); };
});
scene(...next(5.0), (L, dur) => {
  const h = headline(L, BUILT, null);
  const ld = lead(L, [{ at: 0.3, text: 'Even your Google Drive and Photos, *with agents built in.*' }], PORTRAIT ? 0 : 150);
  const parts = [
    card(L, 'browser', pos([110, 250, 860], [40, 410, 1000]), -1.2, 0.25, browserCard('<b>tavya.io</b>/personal/Drive/files/Photos/2026-02 New York', 'drive-photo.png'), dur),
    card(L, 'chat', pos([1030, 470, 760], [120, 920, 840]), 1.4, 0.85, crop('drive-task.png', union(bx('drive-task', 'ask'), bx('drive-task', 'msg')), PORTRAIT ? 840 : 760), dur),
  ];
  return (lt) => { h(lt); ld(lt); parts.forEach((f) => f(lt)); };
});

// 10 · The close.
scene(...next(5.6), (L) => {
  L.id = 'end';
  const glow = el('div', 'glow', L);
  const mark = el('img', 'mark', L); setSrc(mark, A + 'brand/icon-512.png');
  const name = el('div', 'wordmark', L, 'tavya');
  const tag = el('div', 'tagline end-tag', L, 'The <em class="gold">best</em> agent workspace for all your work.');
  const cta = el('div', 'cta', L, 'tavya.io');
  const sub = el('div', 'tagline end-sub', L, 'Open source · Free $5 trial');
  const [mt, nt, tt, ct, st] = PORTRAIT ? [280, 480, 690, 910, 1030] : [150, 330, 500, 610, 730];
  mark.style.top = `${mt}px`; name.style.top = `${nt}px`; tag.style.top = `${tt}px`; cta.style.top = `${ct}px`; sub.style.top = `${st}px`; glow.style.top = `${mt + 90}px`;
  return (lt) => {
    const q = ramp(lt, 0.0, 0.9, ease.outQuint);
    mark.style.opacity = q; mark.style.transform = `scale(${0.7 + 0.3 * q}) rotate(${(1 - q) * -10}deg)`;
    glow.style.opacity = ramp(lt, 0.1, 1.2) * 0.9;
    const n = ramp(lt, 0.25, 0.95, ease.outQuint); name.style.opacity = n; name.style.transform = `translateY(${(1 - n) * 24}px)`;
    const g = ramp(lt, 0.6, 1.3, ease.out); tag.style.opacity = g; tag.style.transform = `translateY(${(1 - g) * 14}px)`;
    const c = ramp(lt, 1.1, 1.7, ease.outQuint); cta.style.opacity = c; cta.style.transform = `translateX(-50%) scale(${0.9 + 0.1 * c})`;
    sub.style.opacity = ramp(lt, 1.5, 2.1);
  };
}, { fadeOut: 0.6 });

const DURATION = T;
async function seek(t) {
  for (const s of scenes) {
    const on = t >= s.start - 0.001 && t < s.end;
    if (!on) { s.layer.style.opacity = 0; s.layer.style.display = 'none'; continue; }
    s.layer.style.display = 'block';
    const dur = s.end - s.start, lt = t - s.start;
    const fin = s.fadeIn ? ramp(lt, 0, s.fadeIn, (p) => p) : 1, fout = s.fadeOut ? 1 - ramp(lt, dur - s.fadeOut, dur, (p) => p) : 1;
    s.layer.style.opacity = Math.min(fin, fout);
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
// The score (../first-cut/music.py) ticks on each: the walls landing, the cursor's click, the proofs arriving.
window.CLICKS = [[0, 2.45], [0, 2.67], [0, 2.89], [0, 3.11], [2, 3.55], [6, 0.9], [7, 0.85], [8, 0.6], [8, 0.95], [8, 1.3], [9, 0.85]]
  .map(([i, d]) => scenes[i].start + d).sort((a, b) => a - b);
// The poster: the close, settled.
window.POSTER = scenes[scenes.length - 1].start + 3.0;
