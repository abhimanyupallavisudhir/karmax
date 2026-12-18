import fs from 'node:fs';
import path from 'node:path';

/**
 * Stand-in converters for the converter host (its KARMAX_DERIVE_BIN), so a
 * thumbnail journey runs wherever the tests do, with or without libvips,
 * poppler, LibreOffice and ffmpeg (tests/derive-converters.test.ts runs the
 * real ones). A "photo" here is a small real picture; the stand-ins make:
 *
 * - vipsheader: 96 × 96, taken at the date after `TAKEN:` in the file (EXIF's form) when it has one;
 * - vipsthumbnail: the picture itself, as the thumbnail or the preview;
 * - soffice, pdfinfo, pdftoppm: a one-page PDF of a document, its first page an orange square;
 * - and a file starting HANG makes any of them hang.
 */

export const PICTURES = {
  green: Buffer.from('UklGRioBAABXRUJQVlA4WAoAAAAIAAAAXwAAXwAAVlA4IEoAAACwBACdASpgAGAAPtFosFMoJiSioOgBABoJaQAAB3ZVfL3GnvJvp06eeCWFxsRAAP4TGm9f/Qr1l99NVCarFUhT1Y9MBB1EMMAAAEVYSUa6AAAARXhpZgAASUkqAAgAAAAGABIBAwABAAAAAQAAABoBBQABAAAAVgAAABsBBQABAAAAXgAAACgBAwABAAAAAgAAABMCAwABAAAAAQAAAGmHBAABAAAAZgAAAAAAAAA4YwAA6AMAADhjAADoAwAABgAAkAcABAAAADAyMTABkQcABAAAAAECAwAAoAcABAAAADAxMDABoAMAAQAAAP//AAACoAQAAQAAAGAAAAADoAQAAQAAAGAAAAAAAAAA', 'base64'),
  blue: Buffer.from('UklGRjIBAABXRUJQVlA4WAoAAAAIAAAAXwAAXwAAVlA4IFIAAADwBACdASpgAGAAPtFosFMoJiSioOgBABoJaQDVfAJ76dOnTp0+Wc07UdbLKAe8YAAA/t+AP/V38ffeyV8qSm6dmxYczSUXDVnxAPijZipkAAAARVhJRroAAABFeGlmAABJSSoACAAAAAYAEgEDAAEAAAABAAAAGgEFAAEAAABWAAAAGwEFAAEAAABeAAAAKAEDAAEAAAACAAAAEwIDAAEAAAABAAAAaYcEAAEAAABmAAAAAAAAADhjAADoAwAAOGMAAOgDAAAGAACQBwAEAAAAMDIxMAGRBwAEAAAAAQIDAACgBwAEAAAAMDEwMAGgAwABAAAA//8AAAKgBAABAAAAYAAAAAOgBAABAAAAYAAAAAAAAAA=', 'base64'),
  orange: Buffer.from('/9j/4QC8RXhpZgAASUkqAAgAAAAGABIBAwABAAAAAQAAABoBBQABAAAAVgAAABsBBQABAAAAXgAAACgBAwABAAAAAgAAABMCAwABAAAAAQAAAGmHBAABAAAAZgAAAAAAAAA4YwAA6AMAADhjAADoAwAABgAAkAcABAAAADAyMTABkQcABAAAAAECAwAAoAcABAAAADAxMDABoAMAAQAAAP//AAACoAQAAQAAAGAAAAADoAQAAQAAAGAAAAAAAAAA/9sAQwAQCwwODAoQDg0OEhEQExgoGhgWFhgxIyUdKDozPTw5Mzg3QEhcTkBEV0U3OFBtUVdfYmdoZz5NcXlwZHhcZWdj/9sAQwEREhIYFRgvGhovY0I4QmNjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2Nj/8AAEQgAYABgAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/aAAwDAQACEQMRAD8As0UUV557AUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFAH/9k=', 'base64'),
};

/** A photo: a picture, with when it was taken (EXIF's `YYYY:MM:DD HH:MM:SS`) after its bytes, where decoders ignore it. */
export const photo = (picture: Buffer, taken?: string, salt = '') => Buffer.concat([picture, Buffer.from(`${taken ? `TAKEN:${taken}` : ''}#${salt}`)]);

/** A one-page PDF with a line of text (pdf.js draws it). */
export function onePagePdf(text = 'Preview'): Buffer {
  const stream = `BT /F1 24 Tf 40 100 Td (${text}) Tj ET`;
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** Write the stand-ins into `bin` (shell scripts; they find their input among their arguments, as the host names it). */
export function writeStandIns(bin: string): void {
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'page.jpg'), PICTURES.orange);
  fs.writeFileSync(path.join(bin, 'doc.pdf'), onePagePdf());
  const input = [
    'f=""',
    'for arg in "$@"; do case "$arg" in in.*|page.png|preview.pdf|frame.png) f="$arg" ;; esac; done',
    '[ -n "$f" ] && [ "$(head -c 4 "$f")" = HANG ] && exec sleep 600',
  ].join('\n');
  const tool = (name: string, body: string[]) => fs.writeFileSync(path.join(bin, name), ['#!/bin/sh', input, ...body, ''].join('\n'), { mode: 0o755 });
  tool('vipsheader', [
    `taken=$(grep -ao 'TAKEN:[0-9: ]*' "$f" | head -1 | cut -c7-)`,
    `printf 'width: 96\\nheight: 96\\n'`,
    `[ -n "$taken" ] && printf 'exif-ifd2-DateTimeOriginal: %s (ASCII)\\n' "$taken"`,
    'exit 0',
  ]);
  tool('vipsthumbnail', [
    'out=""; next=0',
    'for arg in "$@"; do if [ "$next" = 1 ]; then out="${arg%%\\[*}"; next=0; fi; [ "$arg" = "-o" ] && next=1; done',
    'cp "$f" "$out"',
  ]);
  tool('pdfinfo', [`printf 'Pages:          1\\n'`]);
  tool('pdftoppm', [`cp "${path.join(bin, 'page.jpg')}" page.png`]);
  tool('soffice', [
    'for arg in "$@"; do case "$arg" in in.*) name="${arg%.*}" ;; esac; done',
    `cp "${path.join(bin, 'doc.pdf')}" "out/$name.pdf"`,
  ]);
}
