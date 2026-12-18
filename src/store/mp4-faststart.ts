/** "Fast start" for an MP4 or QuickTime file whose index (`moov`) follows its
 * media (`mdat`), as ffmpeg's `-movflags +faststart` and qt-faststart do: the
 * index moves to the front and every chunk offset it holds (`stco`, `co64`)
 * moves by the index's size. Lossless (the same boxes, reordered; no sample is
 * touched) and the same length. A player then reads the duration and the seek
 * table from the first bytes instead of asking for the end of the file first,
 * which a slow source answers late (or, without byte ranges, only after the
 * whole file).
 *
 * Returns the rewritten bytes, or `undefined` when there is nothing to move or
 * the file is not one this can rewrite safely: no `moov`/`mdat`, fragmented
 * (`moof`), a compressed index (`cmov`), an offset into the index itself, or a
 * box that does not fit its file. Such files are kept as they are. */
export function faststartMp4(data: Buffer): Buffer | undefined {
  const boxes = topLevelBoxes(data);
  if (!boxes) return undefined;
  const moovs = boxes.filter((box) => box.type === 'moov');
  const firstMdat = boxes.findIndex((box) => box.type === 'mdat');
  if (moovs.length !== 1 || firstMdat < 0 || boxes.some((box) => box.type === 'moof')) return undefined;
  const moov = moovs[0]!;
  if (boxes.indexOf(moov) < firstMdat) return undefined;
  // The index goes right after `ftyp` when the file opens with one, else first.
  const lead = boxes[0]!.type === 'ftyp' ? boxes[0]! : undefined;
  const insertAt = lead ? lead.end : 0;
  const size = moov.end - moov.start;
  const index = Buffer.from(data.subarray(moov.start, moov.end));
  // Bytes in [insertAt, moov.start) move by `size`; bytes after the index stay where they are.
  const moved = (offset: number): number | undefined => offset >= moov.end ? offset
    : offset >= insertAt && offset < moov.start ? offset + size : undefined;
  if (!shiftChunkOffsets(index, 8 + (moov.large ? 8 : 0), index.length, moved)) return undefined;
  const out = Buffer.concat([data.subarray(0, insertAt), index, data.subarray(insertAt, moov.start), data.subarray(moov.end)]);
  return out.length === data.length ? out : undefined;
}

interface Box { type: string; start: number; end: number; large: boolean }

/** The boxes at one level of `data[from, to)`, or `undefined` if one does not fit. */
function boxesIn(data: Buffer, from: number, to: number): Box[] | undefined {
  const boxes: Box[] = [];
  for (let at = from; at < to;) {
    if (to - at < 8) return undefined;
    let size = data.readUInt32BE(at);
    const type = data.toString('latin1', at + 4, at + 8);
    let large = false;
    if (size === 1) {
      if (to - at < 16) return undefined;
      const big = data.readBigUInt64BE(at + 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
      size = Number(big);
      large = true;
    } else if (size === 0) size = to - at;
    if (size < (large ? 16 : 8) || at + size > to) return undefined;
    boxes.push({ type, start: at, end: at + size, large });
    at += size;
  }
  return boxes;
}

const topLevelBoxes = (data: Buffer) => { const boxes = boxesIn(data, 0, data.length); return boxes?.length ? boxes : undefined; };

/** Containers on the way from `moov` to the chunk offset tables. */
const PATH = new Set(['trak', 'mdia', 'minf', 'stbl']);

/** Rewrites every `stco`/`co64` under `index[from, to)` in place through `moved`;
 * false when one cannot be (malformed, compressed, an offset `moved` refuses). */
function shiftChunkOffsets(index: Buffer, from: number, to: number, moved: (offset: number) => number | undefined): boolean {
  const boxes = boxesIn(index, from, to);
  if (!boxes) return false;
  for (const box of boxes) {
    const body = box.start + (box.large ? 16 : 8);
    if (box.type === 'cmov') return false;
    if (PATH.has(box.type) && !shiftChunkOffsets(index, body, box.end, moved)) return false;
    if (box.type !== 'stco' && box.type !== 'co64') continue;
    const wide = box.type === 'co64';
    if (box.end - body < 8) return false;
    const count = index.readUInt32BE(body + 4);
    if (body + 8 + count * (wide ? 8 : 4) > box.end) return false;
    for (let i = 0, at = body + 8; i < count; i++, at += wide ? 8 : 4) {
      const offset = wide ? Number(index.readBigUInt64BE(at)) : index.readUInt32BE(at);
      const next = moved(offset);
      if (next === undefined || (!wide && next > 0xffff_ffff)) return false;
      if (wide) index.writeBigUInt64BE(BigInt(next), at); else index.writeUInt32BE(next, at);
    }
  }
  return true;
}

/** Media types whose saved copy is made fast-start. */
export const FASTSTART_TYPES = new Set(['video/mp4', 'video/quicktime', 'audio/mp4']);

/** What a saved copy of `data` (served as `mediaType`) holds: an MP4 or
 * QuickTime file with its index first, else `data` itself. */
export const savedMediaBytes = (data: Buffer, mediaType: string): Buffer =>
  (FASTSTART_TYPES.has(mediaType) && faststartMp4(data)) || data;
