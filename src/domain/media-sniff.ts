/**
 * What a file is, by its first bytes (never by its name or a browser's word
 * for it): the formats a form's answer may carry and its media may show
 * (wiki features/message-forms § Media). Anything else is a plain file.
 */
export type SniffedKind = 'image' | 'video' | 'audio' | 'pdf' | 'file';
export interface Sniffed { kind: SniffedKind; mediaType: string; ext: string }

const at = (bytes: Uint8Array, offset: number, text: string) =>
  bytes.length >= offset + text.length && [...text].every((char, i) => bytes[offset + i] === char.charCodeAt(0));

/** The format of `bytes` (its first 64 are enough). */
export function sniffMedia(bytes: Uint8Array): Sniffed {
  const b = bytes;
  if (b.length >= 8 && b[0] === 0x89 && at(b, 1, 'PNG\r\n\x1a\n')) return { kind: 'image', mediaType: 'image/png', ext: 'png' };
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { kind: 'image', mediaType: 'image/jpeg', ext: 'jpg' };
  if (at(b, 0, 'GIF87a') || at(b, 0, 'GIF89a')) return { kind: 'image', mediaType: 'image/gif', ext: 'gif' };
  if (at(b, 0, 'RIFF') && at(b, 8, 'WEBP')) return { kind: 'image', mediaType: 'image/webp', ext: 'webp' };
  if (at(b, 0, 'RIFF') && at(b, 8, 'WAVE')) return { kind: 'audio', mediaType: 'audio/wav', ext: 'wav' };
  if (at(b, 0, '%PDF-')) return { kind: 'pdf', mediaType: 'application/pdf', ext: 'pdf' };
  if (at(b, 0, 'OggS')) return { kind: 'audio', mediaType: 'audio/ogg', ext: 'ogg' };
  if (at(b, 0, 'fLaC')) return { kind: 'audio', mediaType: 'audio/flac', ext: 'flac' };
  if (at(b, 0, 'ID3') || (b.length >= 2 && b[0] === 0xff && (b[1]! & 0xe0) === 0xe0 && (b[1]! & 0x06) !== 0))
    return { kind: 'audio', mediaType: 'audio/mpeg', ext: 'mp3' };
  // Matroska/WebM: a browser's recording (MediaRecorder) is audio-only WebM, told apart by its codec track.
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    const head = Buffer.from(b.subarray(0, Math.min(b.length, 4096))).toString('latin1');
    const video = /V_VP8|V_VP9|V_AV1|V_MPEG4/.test(head);
    const audio = /A_OPUS|A_VORBIS|A_AAC/.test(head);
    return audio && !video ? { kind: 'audio', mediaType: 'audio/webm', ext: 'webm' } : { kind: 'video', mediaType: 'video/webm', ext: 'webm' };
  }
  // ISO media (MP4, MOV, M4A, HEIC/AVIF): its brand says which.
  if (at(b, 4, 'ftyp')) {
    const brand = Buffer.from(b.subarray(8, 12)).toString('latin1');
    if (/^(avif|avis)$/.test(brand)) return { kind: 'image', mediaType: 'image/avif', ext: 'avif' };
    if (/^(heic|heix|mif1|msf1)$/.test(brand)) return { kind: 'image', mediaType: 'image/heic', ext: 'heic' };
    if (/^(M4A |M4B )$/.test(brand)) return { kind: 'audio', mediaType: 'audio/mp4', ext: 'm4a' };
    if (brand === 'qt  ') return { kind: 'video', mediaType: 'video/quicktime', ext: 'mov' };
    return { kind: 'video', mediaType: 'video/mp4', ext: 'mp4' };
  }
  return { kind: 'file', mediaType: 'application/octet-stream', ext: '' };
}

/** Whether a sniffed file is what a field accepts (`image`, `video`, `audio`, `pdf`, `any`). */
export function acceptsSniffed(accept: string | undefined, sniffed: Sniffed): boolean {
  if (!accept || accept === 'any') return true;
  return accept === sniffed.kind;
}
