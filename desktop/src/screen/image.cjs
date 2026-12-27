// Screenshots of a person's screen as agents get them (wiki features/person-computer-use § Screenshots): shrunk to
// fit 1280×800 at a whole-percent scale (as tavya's cloud computers do, src/world/desktop-control.ts fitScale, so an
// agent's x and y map back within a pixel), windows agents may not see painted over, and encoded as PNG in memory.
// Never written to disk.
'use strict';
const zlib = require('node:zlib');

/** The largest screenshot an agent sees (WXGA): Claude shrinks larger images itself, which would break the mapping. */
const SHOT_BOX = Object.freeze({ width: 1280, height: 800 });

/** The scale that fits a screen into `box`, never above 1, in whole percent (the server's fitScale). */
function fitScale(screen, box = SHOT_BOX) {
  const exact = Math.min(1, box.width / screen.width, box.height / screen.height);
  return exact >= 1 ? 1 : Math.max(1, Math.floor(exact * 100)) / 100;
}

/**
 * Paint rectangles (screen pixels) over a BGRX frame in place: what is behind them is not sent. `label` rectangles are
 * drawn in tavya's neutral grey so the agent sees there is a window, not what is in it.
 */
function paintOver(frame, rects) {
  const { width, height, bgrx } = frame;
  for (const r of rects) {
    const x0 = Math.max(0, Math.floor(r.x)), y0 = Math.max(0, Math.floor(r.y));
    const x1 = Math.min(width, Math.ceil(r.x + r.width)), y1 = Math.min(height, Math.ceil(r.y + r.height));
    for (let y = y0; y < y1; y++) {
      const row = y * width * 4;
      for (let x = x0; x < x1; x++) {
        const at = row + x * 4;
        // A faint diagonal hatch: plainly "hidden", never mistaken for an empty window.
        const v = ((x + y) >> 3) & 1 ? 0x3a : 0x44;
        bgrx[at] = v; bgrx[at + 1] = v; bgrx[at + 2] = v;
      }
    }
  }
  return frame;
}

/** Shrink a BGRX frame by `scale` (≤ 1), averaging each target pixel's area. Returns RGB rows. */
function shrink(frame, scale) {
  const { width, height, bgrx } = frame;
  const w = Math.max(1, Math.floor(width * scale)), h = Math.max(1, Math.floor(height * scale));
  const rgb = Buffer.alloc(w * h * 3);
  for (let ty = 0; ty < h; ty++) {
    const sy0 = Math.floor(ty / scale), sy1 = Math.min(height, Math.max(sy0 + 1, Math.floor((ty + 1) / scale)));
    for (let tx = 0; tx < w; tx++) {
      const sx0 = Math.floor(tx / scale), sx1 = Math.min(width, Math.max(sx0 + 1, Math.floor((tx + 1) / scale)));
      let r = 0, g = 0, b = 0, n = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        let at = (sy * width + sx0) * 4;
        for (let sx = sx0; sx < sx1; sx++, at += 4) { b += bgrx[at]; g += bgrx[at + 1]; r += bgrx[at + 2]; n++; }
      }
      const o = (ty * w + tx) * 3;
      rgb[o] = r / n; rgb[o + 1] = g / n; rgb[o + 2] = b / n;
    }
  }
  return { width: w, height: h, rgb };
}

const CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const head = Buffer.alloc(8); head.writeUInt32BE(data.length, 0); head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** RGB rows → PNG (each row filtered "up": screens compress far better than unfiltered). */
function png({ width, height, rgb }) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const o = y * (stride + 1);
    raw[o] = 2;
    for (let i = 0; i < stride; i++) raw[o + 1 + i] = (rgb[y * stride + i] - (y ? rgb[(y - 1) * stride + i] : 0)) & 0xff;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

/** A frame, with `hidden` painted over, as the agent sees it. */
function screenshot(frame, hidden = []) {
  const scale = fitScale(frame);
  const small = shrink(paintOver(frame, hidden), scale);
  return { data: png(small), mimeType: 'image/png', width: small.width, height: small.height, scale };
}

/**
 * A PNG (8-bit RGB or RGBA, not interlaced: what GNOME Shell's screenshots are) → a BGRX frame like X11's, so one
 * pipeline paints over and shrinks either.
 */
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let width, height, depth, type, interlace;
  const idat = [];
  for (let at = 8; at < buf.length;) {
    const n = buf.readUInt32BE(at);
    const kind = buf.toString('latin1', at + 4, at + 8);
    if (kind === 'IHDR') { width = buf.readUInt32BE(at + 8); height = buf.readUInt32BE(at + 12); depth = buf[at + 16]; type = buf[at + 17]; interlace = buf[at + 20]; }
    else if (kind === 'IDAT') idat.push(buf.subarray(at + 8, at + 8 + n));
    else if (kind === 'IEND') break;
    at += 12 + n;
  }
  if (depth !== 8 || (type !== 2 && type !== 6) || interlace) throw new Error(`unsupported PNG (depth ${depth}, type ${type}, interlace ${interlace})`);
  const bpp = type === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bgrx = Buffer.alloc(width * height * 4);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      let add = 0;
      if (filter === 1) add = a; else if (filter === 2) add = b; else if (filter === 3) add = (a + b) >> 1;
      else if (filter === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      line[i] = (line[i] + add) & 0xff;
    }
    const row = y * width * 4;
    for (let x = 0; x < width; x++) { const o = row + x * 4, s = x * bpp; bgrx[o] = line[s + 2]; bgrx[o + 1] = line[s + 1]; bgrx[o + 2] = line[s]; }
    prev = line;
  }
  return { width, height, bgrx };
}

module.exports = { SHOT_BOX, fitScale, paintOver, shrink, png, screenshot, decodePng };
