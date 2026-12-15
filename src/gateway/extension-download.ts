/**
 * `/download/browser-extension.zip`: the tavya browser extension (wiki
 * features/browser-extension § Install), zipped from this installation's own
 * copy, so it always speaks this server's protocol. Load it unpacked in Chrome
 * or Edge (chrome://extensions → Developer mode → Load unpacked); the store
 * listings are the other way in. Its manifest's key keeps its ID — and so its
 * sign-in address — the same for every copy. `storeFiles` is the same extension
 * packaged for the Chrome Web Store and Edge Add-ons (wiki ops/chrome-web-store):
 * at the zip's root and without the key, since a store gives its listing an ID
 * of its own (scripts/extension-store-zip.ts writes it).
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type http from 'node:http';
import { fileURLToPath } from 'node:url';

export const EXTENSION_DOWNLOAD_PATH = '/download/browser-extension.zip';
const ROOT = fileURLToPath(new URL('../../browser-extension/', import.meta.url));
/** What the extension needs at run time: not its store listing or type declarations. */
const SKIPPED = (relative: string) => relative.startsWith('store/') || relative.endsWith('.d.ts') || relative.endsWith('.md');

export function extensionFiles(root = ROOT): Array<{ name: string; data: Buffer }> {
  const out: Array<{ name: string; data: Buffer }> = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const relative = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) walk(full);
      else if (!SKIPPED(relative)) out.push({ name: `tavya-extension/${relative}`, data: fs.readFileSync(full) });
    }
  };
  walk(root);
  return out;
}

/** What a store's upload holds: the same files at the zip's root, the manifest without its `key`. */
export function storeFiles(root = ROOT): Array<{ name: string; data: Buffer }> {
  return extensionFiles(root).map(({ name, data }) => {
    const relative = name.replace(/^tavya-extension\//, '');
    if (relative !== 'manifest.json') return { name: relative, data };
    const { key: _key, ...manifest } = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
    return { name: relative, data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`) };
  });
}

/** A plain zip (deflate), enough for every unzip tool and the stores' uploads. */
export function zip(files: Array<{ name: string; data: Buffer }>): Buffer {
  const local: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  // A fixed date: the same files give the same bytes.
  const time = 0, date = ((2026 - 1980) << 9) | (1 << 5) | 1;
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const deflated = zlib.deflateRawSync(file.data);
    const crc = zlib.crc32(file.data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x0800, 6); header.writeUInt16LE(8, 8);
    header.writeUInt16LE(time, 10); header.writeUInt16LE(date, 12); header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(deflated.length, 18); header.writeUInt32LE(file.data.length, 22); header.writeUInt16LE(name.length, 26);
    local.push(header, name, deflated);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(0x0800, 8); entry.writeUInt16LE(8, 10);
    entry.writeUInt16LE(time, 12); entry.writeUInt16LE(date, 14); entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(deflated.length, 20);
    entry.writeUInt32LE(file.data.length, 24); entry.writeUInt16LE(name.length, 28); entry.writeUInt32LE(offset, 42);
    central.push(entry, name);
    offset += header.length + name.length + deflated.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

let cached: Buffer | undefined;
export function serveExtensionDownload(req: http.IncomingMessage, res: http.ServerResponse, p: string): boolean {
  if (p !== EXTENSION_DOWNLOAD_PATH || (req.method !== 'GET' && req.method !== 'HEAD')) return false;
  cached ??= zip(extensionFiles());
  res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(cached.length),
    'content-disposition': 'attachment; filename="tavya-extension.zip"', 'cache-control': 'public, max-age=600' });
  res.end(req.method === 'HEAD' ? undefined : cached);
  return true;
}
