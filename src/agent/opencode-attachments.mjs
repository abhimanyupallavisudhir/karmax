/**
 * tavya's OpenCode plugin: a file a tool attaches must be what it says it is.
 *
 * OpenCode's `read` attaches a `.pdf` or an image by its name. A download that
 * got an error page (`curl -o x.pdf` answered with an HTML "Access Denied")
 * went to the model as `application/pdf`, and every vendor refused the whole
 * request, ending the turn: "[Google] Request contains an invalid argument"
 * (admin_docs #8, task #1130; Claude and GPT through OpenRouter refuse it too).
 *
 * The attachment is dropped and the tool says what the file really holds, so
 * the agent reads it as text instead. Its only export is the plugin (OpenCode
 * may load every export of a plugin module as one). Dependency-free: it runs from the
 * world's injection directory in a sandbox, as the work-environment plugin does.
 */

const HEAD_BYTES = 1024;

/** Each type's signature at the start of the file (a PDF's anywhere in its
 * first 1 KiB, as readers allow). Types not listed pass unchecked. */
const SIGNATURES = {
  'application/pdf': (b) => b.includes(Buffer.from('%PDF-')),
  'image/png': (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/jpg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/gif': (b) => /^GIF8[79]a/.test(b.subarray(0, 6).toString('latin1')),
  'image/webp': (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
  'image/avif': (b) => b.subarray(4, 8).toString('latin1') === 'ftyp',
};

const KIND = { 'application/pdf': 'a PDF' };

function head(url) {
  const match = /^data:([^;,]+)(;base64)?,/i.exec(typeof url === 'string' ? url : '');
  if (!match || !match[2]) return undefined;
  const start = match[0].length;
  // 4 base64 characters hold 3 bytes.
  return Buffer.from(url.slice(start, start + Math.ceil(HEAD_BYTES / 3) * 4), 'base64');
}

/** What the bytes look like, in a few words the agent can act on. */
function describe(bytes) {
  // The head may end inside a character; that is not binary data.
  const text = bytes.toString('utf8').replace(/\ufffd+$/, '');
  const printable = !/[\u0000-\u0008\u000e-\u001f�]/.test(text);
  if (!printable) return 'other binary data';
  const plain = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
  const html = /^\s*(<!doctype html|<html|<head|<body|<\?xml|<!--|<[a-z])/i.test(text);
  return `${html ? 'an HTML page' : 'text'}${plain ? ` ("${plain}${plain.length === 100 ? '…' : ''}")` : ''}`;
}

/** The note for an attachment whose bytes are not its type, else undefined. */
function attachmentProblem(attachment, path) {
  const mime = String(attachment?.mime ?? '').toLowerCase();
  const check = SIGNATURES[mime];
  const bytes = check && head(attachment.url);
  if (!bytes || check(bytes)) return undefined;
  const name = path || attachment.filename || 'The file';
  return `${name} is not ${KIND[mime] ?? `a ${mime.replace(/^image\//, '').toUpperCase()} image`}: it holds ${describe(bytes)}, `
    + 'often an error or "access denied" page a download saved under that name. It was not attached; '
    + 'read it as text if you need it (e.g. `head -c 2000` in bash).';
}

export default async () => ({
  'tool.execute.after': async (input, output) => {
    const attachments = output?.attachments;
    if (!Array.isArray(attachments) || !attachments.length) return;
    const path = input?.args?.filePath ?? input?.args?.path;
    const notes = [];
    const kept = attachments.filter((attachment) => {
      const problem = attachmentProblem(attachment, path);
      if (problem) notes.push(problem);
      return !problem;
    });
    if (!notes.length) return;
    output.attachments = kept;
    output.output = notes.join('\n');
    if (output.metadata && typeof output.metadata === 'object') output.metadata.preview = output.output;
  },
});
