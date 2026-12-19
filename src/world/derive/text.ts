import { Readable } from 'node:stream';
import {
  DeriveOutdated, DeriveRefusal, OCR_DERIVER, OFFICE_TEXT_DERIVER, PDF_TEXT_DERIVER, TEXT_DERIVER, mediaKind,
} from '../../domain/derivatives.js';
import { TEXT_FILE_MAX, textOf } from '../../domain/file-search.js';
import { held, type ConversionOp, type ConverterTools } from './converters.js';
import type { DeriveInput, DeriveOutput, Deriver } from './media.js';

/**
 * The text extractors (C5b; wiki features/project-files § Search; their specs
 * in src/domain/derivatives.ts): what a file says, for search. The worker
 * keeps `text` in `file_texts` under the deriver's name, beside its record;
 * nothing goes to the object store. Plain text is decoded here (UTF-8 only,
 * no parser); PDFs, Office files and OCR are parsed by the converter host
 * (the `deriver` container), which sends the text back over its socket.
 */

/** A file's first `max` bytes (and whether there were more), stopping the read there. */
async function head(stream: Readable, max: number): Promise<{ bytes: Buffer; more: boolean }> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    chunks.push(chunk);
    length += chunk.length;
    if (length > max) { stream.destroy(); return { bytes: Buffer.concat(chunks).subarray(0, max), more: true }; }
  }
  return { bytes: Buffer.concat(chunks), more: false };
}

/** Plain text (code, Markdown, CSV…): its bytes as UTF-8, when they are text. Read in batches (a repository's through one Git process). */
export const textDeriver: Deriver = {
  ...TEXT_DERIVER,
  batch: 200,
  async derive({ file }): Promise<DeriveOutput> {
    try {
      if (file.size > TEXT_FILE_MAX) return { objects: [], meta: { chars: 0, skipped: 'large' } };
      const { bytes } = await head(file.stream, TEXT_FILE_MAX);
      const text = textOf(bytes);
      // Binary bytes behind a text name: nothing to search, recorded so it is not read again.
      if (!text) return { objects: [], meta: { chars: 0, binary: true }, bytesRead: bytes.length };
      return { objects: [], text, meta: { chars: text.text.length, ...(text.truncated ? { truncated: true } : {}) }, bytesRead: bytes.length };
    } finally { file.stop(); }
  },
};

/** An extractor the converter host runs: its op, and the tools it needs there. */
function hosted(spec: typeof PDF_TEXT_DERIVER, op: (name: string) => ConversionOp, needs: (tools: ConverterTools, name: string) => boolean | undefined): Deriver {
  return {
    ...spec,
    converters: true,
    async derive({ name, file: opened, converters, signal }: DeriveInput): Promise<DeriveOutput> {
      const file = held(opened);
      try {
        const tools = await converters.start();
        const has = needs(tools, name);
        // A host whose tools say nothing of this extractor predates it: the job waits for an updated one.
        if (has === undefined) throw new DeriveOutdated(`the deriver does not know ${spec.name} text yet`);
        if (!has) throw new Error(`this server has no converter for ${spec.name} text`);
        if (!spec.accepts({ name, size: file.size })) throw new DeriveRefusal('too large to read');
        const result = await converters.convert(op(name), { name, size: file.size, stream: file.stream, ...(file.range ? { range: file.range } : {}) },
          signal ? { signal } : {});
        const text = result.outputs.text?.toString('utf8') ?? '';
        return { objects: [], meta: facts(result.meta), bytesRead: result.bytesRead,
          ...(text ? { text: { text, ...(result.meta.truncated === true ? { truncated: true } : {}) } } : {}) };
      } finally { file.stop(); }
    },
  };
}

/** What the host may tell of an extraction: counts, and whether it was cut. */
function facts(meta: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ['chars', 'pages', 'textless', 'ocrPages', 'skipped'] as const) if (typeof meta[key] === 'number' && Number.isFinite(meta[key])) out[key] = meta[key];
  if (meta.truncated === true) out.truncated = true;
  if (meta.converted === 'docx' || meta.converted === 'xlsx' || meta.converted === 'pptx') out.converted = meta.converted;
  return out;
}

// Version 2 records `textless` (pages with no text layer), which a host built before it cannot tell: its jobs wait for an updated one.
export const pdfTextDeriver = hosted(PDF_TEXT_DERIVER, () => 'pdf-text', (tools) => (tools.textPages ? tools.text : undefined));
export const officeTextDeriver = hosted(OFFICE_TEXT_DERIVER, () => 'office-text', (tools, name) => {
  // The binary formats (.doc, .xls, .ppt, .rtf) need LibreOffice first; OOXML and ODF only the host itself.
  const extension = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  return ['doc', 'xls', 'ppt', 'rtf'].includes(extension) ? tools.office : true;
});
export const ocrDeriver = hosted(OCR_DERIVER, () => 'ocr', (tools, name) => tools.ocr && (mediaKind(name) === 'pdf' ? tools.text && tools.pdf : tools.vips));

export const TEXT_EXTRACTORS: readonly Deriver[] = [textDeriver, pdfTextDeriver, officeTextDeriver, ocrDeriver];
