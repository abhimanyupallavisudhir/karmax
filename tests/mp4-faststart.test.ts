import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { faststartMp4, savedMediaBytes } from '../src/store/mp4-faststart.js';

// Saved MP4/MOV copies get their index first (src/store/mp4-faststart.ts):
// 43 of the 209 MP4s saved on tavya.io by 2026-12-11 had it at the end, so a
// player asked for the file's end before it knew the duration or could seek.

const fixture = (name: string) => fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'video', name));
/** Top-level box types, in order. */
const boxes = (data: Buffer) => {
  const types: string[] = [];
  for (let at = 0; at < data.length;) {
    let size = data.readUInt32BE(at);
    if (size === 1) size = Number(data.readBigUInt64BE(at + 8));
    types.push(data.toString('latin1', at + 4, at + 8));
    at += size || data.length;
  }
  return types;
};
const box = (type: string, ...body: Buffer[]) => {
  const payload = Buffer.concat(body);
  const header = Buffer.alloc(8); header.writeUInt32BE(8 + payload.length); header.write(type, 4, 'latin1');
  return Buffer.concat([header, payload]);
};
/** A chunk offset table: `stco` (32-bit) or `co64`. */
const offsets = (type: 'stco' | 'co64', values: number[]) => {
  const body = Buffer.alloc(8 + values.length * (type === 'co64' ? 8 : 4));
  body.writeUInt32BE(values.length, 4);
  values.forEach((value, i) => type === 'co64' ? body.writeBigUInt64BE(BigInt(value), 8 + i * 8) : body.writeUInt32BE(value, 8 + i * 4));
  return box(type, body);
};
const index = (...tables: Buffer[]) => box('moov', box('mvhd', Buffer.alloc(100)),
  ...tables.map((table) => box('trak', box('mdia', box('minf', box('stbl', table))))));
const readOffsets = (data: Buffer, type: 'stco' | 'co64') => {
  const at = data.indexOf(type, 0, 'latin1') + 4;
  const count = data.readUInt32BE(at + 4);
  return Array.from({ length: count }, (_, i) => type === 'co64' ? Number(data.readBigUInt64BE(at + 8 + i * 8)) : data.readUInt32BE(at + 8 + i * 4));
};

it('moves an index at the end to the front, exactly as ffmpeg -movflags +faststart does', () => {
  const late = fixture('portrait-4x5-index-at-end.mp4');
  expect(boxes(late)).toEqual(['ftyp', 'free', 'mdat', 'moov']);
  const fast = faststartMp4(late)!;
  expect(boxes(fast)).toEqual(['ftyp', 'moov', 'free', 'mdat']);
  // portrait-4x5.mp4 is `ffmpeg -i portrait-4x5-index-at-end.mp4 -c copy -movflags +faststart`.
  expect(fast.equals(fixture('portrait-4x5.mp4'))).toBe(true);
  expect(savedMediaBytes(late, 'video/mp4').equals(fast)).toBe(true);
  expect(savedMediaBytes(late, 'video/quicktime').equals(fast)).toBe(true);
});

it('keeps what needs no move or is not an MP4 it understands', () => {
  const fast = fixture('portrait-4x5.mp4');
  expect(faststartMp4(fast)).toBeUndefined();
  expect(savedMediaBytes(fast, 'video/mp4')).toBe(fast);
  const late = fixture('portrait-4x5-index-at-end.mp4');
  expect(savedMediaBytes(late, 'video/webm')).toBe(late); // only MP4/MOV types are touched
  expect(faststartMp4(late.subarray(0, late.length - 10))).toBeUndefined(); // truncated
  expect(faststartMp4(Buffer.from('not a video at all'))).toBeUndefined();
  const ftyp = box('ftyp', Buffer.from('isom\0\0\0\0isom'));
  const mdat = box('mdat', Buffer.alloc(64, 7));
  // Fragmented: each fragment indexes itself.
  expect(faststartMp4(Buffer.concat([ftyp, mdat, box('moof', Buffer.alloc(8)), index(offsets('stco', [ftyp.length + 8]))]))).toBeUndefined();
  // A compressed index cannot be rewritten in place.
  expect(faststartMp4(Buffer.concat([ftyp, mdat, box('moov', box('cmov', Buffer.alloc(16)))]))).toBeUndefined();
  // An offset into the index itself is not media.
  expect(faststartMp4(Buffer.concat([ftyp, mdat, index(offsets('stco', [ftyp.length + mdat.length + 4]))]))).toBeUndefined();
});

it('shifts 32- and 64-bit chunk offsets in every track; media after the index stays put', () => {
  const ftyp = box('ftyp', Buffer.from('qt  \0\0\0\0qt  '));
  const first = box('mdat', Buffer.from('AAAABBBBCCCC'));
  const late = (moov: Buffer) => Buffer.concat([ftyp, first, moov, box('mdat', Buffer.from('DDDD'))]);
  const at = { a: ftyp.length + 8, b: ftyp.length + 12, c: ftyp.length + 16 };
  const moov = (tail: number) => index(offsets('stco', [at.a, at.c]), offsets('co64', [at.b, tail]));
  const tail = ftyp.length + first.length + moov(0).length + 8;
  const original = late(moov(tail));
  const fast = faststartMp4(original)!;
  expect(fast.length).toBe(original.length);
  expect(boxes(fast)).toEqual(['ftyp', 'moov', 'mdat', 'mdat']);
  const stco = readOffsets(fast, 'stco'), co64 = readOffsets(fast, 'co64');
  const read = (data: Buffer, offset: number) => data.toString('latin1', offset, offset + 4);
  expect(stco.map((offset) => read(fast, offset))).toEqual(['AAAA', 'CCCC']);
  expect(co64.map((offset) => read(fast, offset))).toEqual(['BBBB', 'DDDD']);
  expect(co64[1]).toBe(tail);
});
