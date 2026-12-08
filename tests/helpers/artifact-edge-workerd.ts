import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { bundleArtifactEdge } from '../../src/ops/artifact-edge-deploy.js';
import { COMPATIBILITY_DATE } from '../../src/ops/repository-edge-deploy.js';
import { findFreePortFrom } from '../../src/util/ports.js';

/**
 * The artifact edge Worker (src/edge/artifact-worker.ts), bundled as it is
 * deployed, served by workerd — Cloudflare's own runtime, the pinned `workerd`
 * package — on 127.0.0.1. It decides the headers a browser receives, which a
 * Response object in Node does not (task #1319: Node kept Content-Length on a
 * streamed body; workerd sends it chunked without one).
 *
 * The R2 binding is in memory, inside workerd: each object streams in 64 KiB
 * chunks of unknown length, as a worst case. `wholeChunkDelayMs` slows reads of
 * a whole object (not of ranges), so a test can tell a page that waited for
 * the whole file from one that read ranges.
 */
export interface ArtifactEdgeServer {
  /** e.g. http://127.0.0.1:18700 */
  url: string;
  close(): void;
}

export async function startArtifactEdge(options: { objects: Record<string, Buffer>; key: string; origin: string; wholeChunkDelayMs?: number }): Promise<ArtifactEdgeServer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-edge-workerd-'));
  const port = await findFreePortFrom(18_700);
  const names = Object.keys(options.objects);
  names.forEach((_, i) => fs.writeFileSync(path.join(dir, `object-${i}.bin`), options.objects[names[i]!]!));
  fs.writeFileSync(path.join(dir, 'artifact.js'), await bundleArtifactEdge());
  fs.writeFileSync(path.join(dir, 'harness.js'), `
import worker from './artifact.js';
${names.map((_, i) => `import object${i} from './object-${i}.bin';`).join('\n')}
const OBJECTS = { ${names.map((name, i) => `${JSON.stringify(name)}: new Uint8Array(object${i})`).join(', ')} };
const DELAY = ${Math.max(0, options.wholeChunkDelayMs ?? 0)};
const BUCKET = {
  async head(key) { return OBJECTS[key] ? { size: OBJECTS[key].length } : null; },
  async get(key, options) {
    const bytes = OBJECTS[key];
    if (!bytes) return null;
    const range = options && options.range;
    const slice = range ? bytes.subarray(range.offset, range.offset + range.length) : bytes;
    let at = 0;
    return { size: bytes.length, body: new ReadableStream({ async pull(controller) {
      if (at >= slice.length) return controller.close();
      if (!range && DELAY) await new Promise((resolve) => setTimeout(resolve, DELAY));
      controller.enqueue(slice.slice(at, at + 65536)); at += 65536;
    } }) };
  },
};
export default { fetch: (request, env) => worker.fetch(request, { BUCKET, URL_KEY: env.URL_KEY, ORIGIN: env.ORIGIN }) };
`);
  fs.writeFileSync(path.join(dir, 'config.capnp'), `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [ (name = "main", worker = .edge) ],
  sockets = [ (name = "http", address = "127.0.0.1:${port}", http = (), service = "main") ],
);
const edge :Workerd.Worker = (
  modules = [
    (name = "harness.js", esModule = embed "harness.js"),
    (name = "artifact.js", esModule = embed "artifact.js"),
${names.map((_, i) => `    (name = "object-${i}.bin", data = embed "object-${i}.bin"),`).join('\n')}
  ],
  compatibilityDate = "${COMPATIBILITY_DATE}",
  bindings = [ (name = "URL_KEY", text = ${JSON.stringify(options.key)}), (name = "ORIGIN", text = ${JSON.stringify(options.origin)}) ],
);
`);
  const binary = path.join(path.dirname(createRequire(import.meta.url).resolve('workerd/package.json')), 'bin', 'workerd');
  const child = spawn(binary, ['serve', path.join(dir, 'config.capnp')], { stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (chunk) => { log += chunk; });
  child.stderr.on('data', (chunk) => { log += chunk; });
  const close = () => { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); };
  const url = `http://127.0.0.1:${port}`;
  for (let attempt = 0; ; attempt++) {
    const ready = await new Promise<boolean>((resolve) => http.get(`${url}/`, (response) => { response.resume(); resolve(response.statusCode === 200); })
      .on('error', () => resolve(false)));
    if (ready) return { url, close };
    if (attempt > 150 || child.exitCode !== null) { close(); throw new Error(`workerd did not start:\n${log}`); }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** A valid PDF of `pages` pages, each a line of text over an incompressible
 * 600×600 grey image (≈ 360 KB a page), its cross-reference table at the end
 * (not linearized): a reader must fetch the end first. */
export function largePdf(pages: number): Buffer {
  const objects: Buffer[] = [];
  const add = (body: Buffer | string) => objects.push(Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1'));
  add(''); add(''); // catalog, pages: filled below
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const kids: number[] = [];
  for (let i = 0; i < pages; i++) {
    const image = Buffer.alloc(600 * 600);
    for (let j = 0, x = i * 7919 + 1; j < image.length; j++) { x = (x * 1103515245 + 12345) >>> 0; image[j] = x >>> 24; }
    add(Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width 600 /Height 600 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ${image.length} >>\nstream\n`, 'latin1'), image, Buffer.from('\nendstream', 'latin1')]));
    const text = `BT /F1 28 Tf 72 740 Td (Page ${i + 1} of ${pages}) Tj ET q 400 0 0 400 106 250 cm /Im0 Do Q`;
    add(`<< /Length ${text.length} >>\nstream\n${text}\nendstream`);
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> /XObject << /Im0 ${objects.length - 1} 0 R >> >> /Contents ${objects.length} 0 R >>`);
    kids.push(objects.length);
  }
  objects[0] = Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1');
  objects[1] = Buffer.from(`<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${pages} >>`, 'latin1');
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let offset = parts[0]!.length;
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(offset);
    const part = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]);
    parts.push(part); offset += part.length;
  });
  parts.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(parts);
}
