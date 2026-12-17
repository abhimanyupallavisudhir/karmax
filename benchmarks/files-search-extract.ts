/** Text for search from PDFs, Office files and scans (C5b; wiki planned/files-drive
 * D10; features/project-files § Search), through the real pipeline: files
 * already in a real restic data resource (imported, so nothing was queued at
 * write time: what a deploy finds), the project's Search inside files turned
 * on, the indexer's feed queueing them at backfill priority from the name
 * index, the derivation worker (2 at a time, as in production) reading them
 * through the converter host — the deriver container when --socket names its
 * socket, else one started here — and search finding them.
 *
 * Corpus (generated, seeded): PDFs with a text layer (1–20 pages, ~500 words
 * a page of real prose — passages of the books in --text, two Project
 * Gutenberg novels; without them a Zipf-distributed made-up vocabulary), Office files made by LibreOffice (Word, Excel, PowerPoint, OpenDocument
 * and the binary .doc/.xls/.ppt), and scans (PDFs of 1–3 grayscale JPEG pages at
 * 200 dpi, no text layer).
 *
 * Measured, per kind: converter CPU-s per file (the host's process tree, its
 * converters included), the app's CPU, wall time; index bytes per file (the
 * texts' table with its full-text index: PostgreSQL's relation sizes, SQLite's
 * pages); then time to searchable after an upload through Files, with the
 * queue idle and while a backfill of scans runs.
 *
 * Usage: tsx benchmarks/files-search-extract.ts [--pdfs 1000] [--office 200] [--scans 200] [--postgres <url> | --sqlite]
 *   [--socket <sock>] [--out <file.json>] */
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { projectFilesFixture, capsOf } from '../tests/helpers/project-files-fixture.js';
import { Derivations } from '../src/platform/derivations.js';
import type { FilesActivity } from '../src/platform/files-activity.js';
import { Converters } from '../src/world/derive/converters.js';
import type { ProjectFiles } from '../src/world/project-files.js';
import { deriveQueueStats } from '../src/store/derivatives.js';

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const PDFS = Number(arg('--pdfs') ?? 1_000), OFFICE = Number(arg('--office') ?? 200), SCANS = Number(arg('--scans') ?? 200);
const postgres = process.argv.includes('--sqlite') ? undefined : arg('--postgres') ?? process.env.KARMAX_TEST_POSTGRES_URL;
const socket = arg('--socket');
const out = arg('--out');
const round = (value: number, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits;
const pct = (values: number[], p: number) => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]! : 0; };

const cleanups: Array<() => Promise<void> | void> = [];
const results: Record<string, unknown> = { at: new Date().toISOString(), text: 'passages of Pride and Prejudice and Moby-Dick (Project Gutenberg), else made-up words', host: { cpus: os.cpus().length, model: os.cpus()[0]?.model, memoryGb: Math.round(os.totalmem() / 2 ** 30) },
  converters: socket ? 'deriver container (socket)' : 'local host (same tools as the deriver image)', database: postgres ? 'PostgreSQL' : 'SQLite', corpus: { pdfs: PDFS, office: OFFICE, scans: SCANS } };

// ── the corpus ───────────────────────────────────────────────────────────────

/** mulberry32: a seeded generator with a long period (an LCG in doubles loses precision and repeats within a few hundred files). */
let seed = 42;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};
const syllables = ['ka', 'lo', 'mi', 'ra', 'ten', 'vo', 'su', 'pe', 'dar', 'nis', 'ol', 'qua', 'zen', 'ber', 'ti', 'gor', 'wel', 'an', 'cho', 'fy'];
const vocabulary = Array.from({ length: 20_000 }, () => Array.from({ length: 2 + Math.floor(random() * 3) }, () => syllables[Math.floor(random() * syllables.length)]).join(''));
/** A word by Zipf's law (rank r with probability ∝ 1/r), as prose has them. */
const harmonic = vocabulary.reduce((sum, _word, rank) => sum + 1 / (rank + 1), 0);
const cumulative: number[] = [];
vocabulary.reduce((sum, _word, rank) => { const next = sum + 1 / (rank + 1) / harmonic; cumulative.push(next); return next; }, 0);
const word = () => { const target = random(); let lo = 0, hi = cumulative.length - 1; while (lo < hi) { const mid = (lo + hi) >> 1; if (cumulative[mid]! < target) lo = mid + 1; else hi = mid; } return vocabulary[lo]!; };
/** Real prose when --text names a folder of plain-text books (benchmarks used two Project Gutenberg novels): passages from a random place, as documents read. */
const textDir = arg('--text') ?? path.join(os.homedir(), 'karmax/scratch/bench-text');
const prose = fs.existsSync(textDir) ? fs.readdirSync(textDir).filter((name) => name.endsWith('.txt'))
  .flatMap((name) => fs.readFileSync(path.join(textDir, name), 'latin1').replace(/[^A-Za-z0-9.,;:'!?-]+/g, ' ').split(' ').filter(Boolean)) : [];
let cursor = 0;
const line = (words: number) => {
  if (prose.length < 1_000) return Array.from({ length: words }, word).join(' ');
  if (random() < 0.02 || cursor + words >= prose.length) cursor = Math.floor(random() * (prose.length - words));
  const passage = prose.slice(cursor, cursor + words).join(' ');
  cursor += words;
  return passage;
};

/** A PDF with a text layer: Helvetica, ~50 lines of ~10 words a page. */
function textPdf(pages: string[][]): Buffer {
  const objects: Buffer[] = [];
  const pageIds = pages.map((_page, index) => 4 + index * 2);
  objects.push(Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'), Buffer.from(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'));
  pages.forEach((lines, index) => {
    const stream = `BT /F1 10 Tf 12 TL 50 760 Td ${lines.map((text) => `(${text}) Tj T*`).join(' ')} ET`;
    objects.push(Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + index * 2} 0 R >>`),
      Buffer.from(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`));
  });
  return pdfOf(objects);
}

/** A scanner's PDF: each page one grayscale JPEG, no text layer. */
function scanPdf(pages: Array<{ jpeg: Buffer; width: number; height: number }>, dpi: number): Buffer {
  const objects: Buffer[] = [Buffer.from('<< /Type /Catalog /Pages 2 0 R >>')];
  const kids = pages.map((_page, index) => `${3 + index * 3} 0 R`).join(' ');
  objects.push(Buffer.from(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`));
  pages.forEach((page, index) => {
    const w = (page.width * 72) / dpi, h = (page.height * 72) / dpi, draw = `q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} 0 0 cm /Im0 Do Q`;
    const at = 3 + index * 3;
    objects.push(Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w.toFixed(2)} ${h.toFixed(2)}] /Resources << /XObject << /Im0 ${at + 1} 0 R >> >> /Contents ${at + 2} 0 R >>`),
      Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpeg.length} >>\nstream\n`), page.jpeg, Buffer.from('\nendstream')]),
      Buffer.from(`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`));
  });
  return pdfOf(objects);
}

function pdfOf(objects: Buffer[]): Buffer {
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n')];
  const offsets: number[] = [];
  let at = parts[0]!.length;
  objects.forEach((object, index) => {
    const chunk = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), object, Buffer.from('\nendobj\n')]);
    offsets.push(at); parts.push(chunk); at += chunk.length;
  });
  parts.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`));
  return Buffer.concat(parts);
}

/** LibreOffice converts every file of `sources` to `format` in one process (its output beside them). */
function soffice(dir: string, sources: string[], format: string, extra: string[] = []): void {
  for (let at = 0; at < sources.length; at += 50)
    execFileSync('soffice', ['--headless', ...extra, '--convert-to', format, '--outdir', dir, ...sources.slice(at, at + 50)], { env: { ...process.env, HOME: dir }, stdio: 'ignore', timeout: 600_000 });
}

function corpus(dir: string) {
  const files: Record<'pdf' | 'office' | 'scan', Array<{ path: string; data: Buffer }>> = { pdf: [], office: [], scan: [] };
  for (let i = 0; i < PDFS; i++) {
    // Most documents are short: 1–20 pages, a mean of ~6.
    const pages = Math.max(1, Math.min(20, Math.round(-6 * Math.log(1 - random() * 0.95))));
    files.pdf.push({ path: `papers/${String(i % 40).padStart(2, '0')}/doc-${i}.pdf`, data: textPdf(Array.from({ length: pages }, () => Array.from({ length: 50 }, () => line(10)))) });
  }
  // Office: by LibreOffice from text, CSV and flat ODP, as people's files are; 60 % Word, 20 % Excel, 15 % PowerPoint, 5 % the binary formats.
  const office = path.join(dir, 'office');
  fs.mkdirSync(office);
  const words = Math.round(OFFICE * 0.6), sheets = Math.round(OFFICE * 0.2), decks = Math.round(OFFICE * 0.15), legacy = Math.max(0, OFFICE - words - sheets - decks);
  const make = (count: number, extension: string, body: () => string) => Array.from({ length: count }, (_value, i) => {
    const file = path.join(office, `${extension}-${i}.${extension}`);
    fs.writeFileSync(file, body());
    return file;
  });
  const texts = make(words + legacy, 'txt', () => Array.from({ length: 4 + Math.floor(random() * 40) }, () => line(80)).join('\n\n'));
  const csvs = make(sheets + Math.ceil(legacy / 2), 'csv', () => Array.from({ length: 20 + Math.floor(random() * 300) }, () => Array.from({ length: 6 }, (_v, c) => c % 2 ? String(Math.floor(random() * 1e6)) : line(3)).join(',')).join('\n'));
  const fodps = make(decks + Math.ceil(legacy / 3), 'fodp', () => `<?xml version="1.0" encoding="UTF-8"?><office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" office:version="1.2" office:mimetype="application/vnd.oasis.opendocument.presentation"><office:body><office:presentation>${Array.from({ length: 5 + Math.floor(random() * 20) }, (_v, p) => `<draw:page draw:name="p${p}"><draw:frame svg:x="1cm" svg:y="1cm" svg:width="24cm" svg:height="15cm"><draw:text-box>${Array.from({ length: 6 }, () => `<text:p>${line(8)}</text:p>`).join('')}</draw:text-box></draw:frame></draw:page>`).join('')}</office:presentation></office:body></office:document>`);
  const docxCount = Math.round(words * 0.8);
  soffice(office, texts.slice(0, docxCount), 'docx');
  soffice(office, texts.slice(docxCount, words), 'odt');
  soffice(office, csvs.slice(0, Math.round(sheets * 0.8)), 'xlsx');
  soffice(office, csvs.slice(Math.round(sheets * 0.8), sheets), 'ods');
  soffice(office, fodps.slice(0, Math.round(decks * 0.8)), 'pptx');
  soffice(office, fodps.slice(Math.round(decks * 0.8), decks), 'odp');
  const legacyDocs = Math.ceil(legacy / 2), legacySheets = Math.floor(legacy / 3) || 0, legacyDecks = legacy - legacyDocs - legacySheets;
  soffice(office, texts.slice(words, words + legacyDocs), 'doc');
  soffice(office, csvs.slice(sheets, sheets + legacySheets), 'xls');
  soffice(office, fodps.slice(decks, decks + legacyDecks), 'ppt');
  for (const name of fs.readdirSync(office))
    if (/\.(docx|odt|xlsx|ods|pptx|odp|doc|xls|ppt)$/.test(name)) files.office.push({ path: `documents/${name}`, data: fs.readFileSync(path.join(office, name)) });
  // Scans: pages of text rendered at 200 dpi, grayscale JPEG (a scanner's), 1–3 pages each.
  const scans = path.join(dir, 'scans');
  fs.mkdirSync(scans);
  const pageImages: Array<{ jpeg: Buffer; width: number; height: number }> = [];
  for (let i = 0; i < Math.min(SCANS, 40); i++) {
    const source = path.join(scans, `page-${i}.pdf`);
    fs.writeFileSync(source, textPdf([Array.from({ length: 50 }, () => line(10))]));
    execFileSync('pdftoppm', ['-r', '200', '-gray', '-singlefile', '-png', source, path.join(scans, `page-${i}`)]);
    execFileSync('vips', ['colourspace', path.join(scans, `page-${i}.png`), path.join(scans, `page-${i}.v`), 'b-w']);
    execFileSync('vips', ['jpegsave', path.join(scans, `page-${i}.v`), path.join(scans, `page-${i}.jpg`), '--Q', '75']);
    const width = Number(execFileSync('vipsheader', ['-f', 'width', path.join(scans, `page-${i}.png`)]).toString());
    const height = Number(execFileSync('vipsheader', ['-f', 'height', path.join(scans, `page-${i}.png`)]).toString());
    pageImages.push({ jpeg: fs.readFileSync(path.join(scans, `page-${i}.jpg`)), width, height });
  }
  for (let i = 0; i < SCANS; i++) {
    const count = 1 + Math.floor(random() * 3);
    // Unique bytes per scan (its own pages in its own order, and a trailer comment): never the same source twice.
    const pages = Array.from({ length: count }, (_v, p) => pageImages[(i * 7 + p * 13) % pageImages.length]!);
    files.scan.push({ path: `scans/scan-${i}.pdf`, data: Buffer.concat([scanPdf(pages, 200), Buffer.from(`%${i}\n`)]) });
  }
  return files;
}

// ── measuring ────────────────────────────────────────────────────────────────

/** The converters' CPU seconds so far: this host's converter host and every converter it waited for. */
function converterCpu(): number {
  let total = 0;
  for (const pid of execFileSync('pgrep', ['-f', 'converter-host.mjs --socket'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)) {
    try { const fields = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]!.split(' '); total += (Number(fields[11]) + Number(fields[12]) + Number(fields[13]) + Number(fields[14])) / 100; } catch { /* gone */ }
  }
  return total;
}
const appCpu = () => { const usage = process.cpuUsage(); return (usage.user + usage.system) / 1e6; };

async function freshSchema(url: string): Promise<string> {
  const schema = `karmax_bench_${crypto.randomBytes(5).toString('hex')}`;
  const admin = async (sql: string) => { const client = new pg.Client({ connectionString: url }); await client.connect(); try { await client.query(sql); } finally { await client.end(); } };
  await admin(`CREATE SCHEMA ${schema}`);
  cleanups.push(() => admin(`DROP SCHEMA ${schema} CASCADE`));
  const scoped = new URL(url);
  scoped.searchParams.set('options', `-c search_path=${schema}`);
  return scoped.toString();
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'extract-bench-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const made = performance.now();
  const files = corpus(dir);
  results.corpusSeconds = round((performance.now() - made) / 1000, 1);
  results.corpusBytes = Object.fromEntries(Object.entries(files).map(([kind, list]) => [kind, { files: list.length, mb: round(list.reduce((sum, file) => sum + file.data.length, 0) / 2 ** 20, 1) }]));
  console.log('corpus', results.corpusBytes);

  const store = postgres ? await freshSchema(postgres) : path.join(dir, 'karmax.sqlite');
  const f = await projectFilesFixture(cleanups, { store });
  const converters = socket ? new Converters({ socket }) : new Converters({ home: path.join(dir, 'home') });
  cleanups.push(() => converters.close());
  results.tools = await converters.start();
  const gateway = f.gateway as unknown as { projectFiles(): ProjectFiles; filesActivity(): FilesActivity; derivationsService?: Derivations;
    filesSearch(): { indexer: { runUntilIdle(): Promise<number>; start(idleMs?: number): void; stop(): Promise<void>; wake(): Promise<void> } } };
  const derivations = new Derivations({ store: f.store, objects: f.objects, files: gateway.projectFiles(), activity: gateway.filesActivity(), converters, concurrency: 2, pollMs: 100,
    log: (text) => console.warn(`[derive] ${text}`) });
  gateway.derivationsService = derivations;
  const indexer = gateway.filesSearch().indexer;
  const token = await f.tokenFor(capsOf('maintainer') as string[]);
  const api = (route: string, init: RequestInit = {}) => fetch(`${f.server.url}/api/projects/${f.project.id}${route}`, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } });
  const settings = (contents: string) => api('/files/search/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ contents }) });
  const search = async (q: string) => (await (await api(`/files/search?q=${encodeURIComponent(q)}&limit=50`)).json() as { results: Array<{ path: string }> }).results;
  const db = f.store.db;
  const textBytes = async (): Promise<number> => {
    if (postgres) return Number((await db.prepare("SELECT pg_total_relation_size('file_texts') AS n").get() as { n: unknown }).n);
    // The texts' table, its key and its FTS5 index's shadow tables, page by page (its segments merged first, as FTS5 does over time).
    await db.prepare("INSERT INTO file_texts_fts (file_texts_fts) VALUES ('optimize')").run();
    return Number((await db.prepare("SELECT SUM(pgsize) AS n FROM dbstat WHERE name LIKE 'file_texts%' OR name LIKE 'sqlite_autoindex_file_texts%'").get() as { n: unknown }).n);
  };
  const drained = async () => { for (;;) { const stats = await deriveQueueStats(db); if (!stats.queued && !stats.running) return; await new Promise((resolve) => setTimeout(resolve, 200)); } };

  // The files are there before the extractors (imported: no activity, nothing queued), and indexed by name with contents off.
  await settings('off');
  const place = f.data.id;
  // One import: an import is the resource's whole new version.
  const everything = [...files.pdf, ...files.office, ...files.scan].map((file) => ({ path: file.path, data: file.data }));
  await f.resources.importFiles(place, everything);
  await search('x');
  await indexer.runUntilIdle();
  console.log('indexed', (await db.prepare('SELECT COUNT(*) AS n FROM file_index_entries').get() as { n: unknown }).n, 'files by name');
  results.distinctSources = await db.prepare("SELECT COUNT(*) AS files, COUNT(DISTINCT source) AS sources FROM file_index_entries WHERE name LIKE '%.pdf'").get();
  console.log('pdf sources', results.distinctSources);

  // ── the backfill, one kind at a time (so each kind's CPU is its own) ──
  const backfill: Record<string, unknown> = {};
  const kinds: Array<{ kind: 'pdf' | 'office' | 'scan'; folder: string }> = [{ kind: 'pdf', folder: 'papers/' }, { kind: 'office', folder: 'documents/' }, { kind: 'scan', folder: 'scans/' }];
  // The feed reads the whole index each time contents are turned on; files of a kind not yet wanted are kept out by name for this measurement.
  const shown = new Set<string>();
  const { EXTRACTORS } = await import('../src/domain/derivatives.js');
  const accepts = EXTRACTORS.map((extractor) => extractor.accepts);
  EXTRACTORS.forEach((extractor, index) => {
    (extractor as { accepts: (file: { name: string; size?: number }) => boolean }).accepts = (file) => shown.has(file.name) && accepts[index]!(file);
  });
  await settings('auto');
  for (const { kind } of kinds) {
    for (const file of files[kind]) shown.add(path.basename(file.path));
    const bytes0 = await textBytes(), cpu0 = converterCpu(), app0 = appCpu(), timings0 = derivations.timings.length;
    const started = performance.now();
    await (await import('../src/store/file-search.js')).restartFeed(db, f.project.id, (await import('../src/domain/derivatives.js')).extractorsSignature(), Date.now());
    // As turning contents on does (FilesSearch.setContents): the feed restarted, the indexer woken.
    void indexer.wake();
    derivations.start();
    // Fed and drained: the feed tops the queue up as the deriver drains it.
    for (;;) {
      await drained();
      const feed = await db.prepare('SELECT done, fed, read FROM file_text_feeds WHERE projectId = ?').get(f.project.id) as { done: unknown; fed: unknown; read: unknown };
      if (Number(feed.done)) {
        const fedAt = performance.now();
        await drained();
        console.log(`${kind}: fed in ${round((fedAt - started) / 1000, 1)} s, drained ${round((performance.now() - fedAt) / 1000, 1)} s later`);
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const wall = (performance.now() - started) / 1000;
    await derivations.stop();
    const cpu = converterCpu() - cpu0, app = appCpu() - app0;
    const runs = derivations.timings.slice(timings0);
    const texts = await db.prepare(`SELECT extractor, COUNT(*) AS n, SUM(chars) AS chars, SUM(truncated) AS cut FROM file_texts GROUP BY extractor`).all();
    const failed = await db.prepare("SELECT deriver, error FROM derive_jobs WHERE state = 'failed'").all();
    const count = files[kind].length;
    const byDeriver: Record<string, { jobs: number; p50Ms: number; p95Ms: number; ok: number }> = {};
    for (const run of runs) {
      const entry = byDeriver[run.deriver] ??= { jobs: 0, p50Ms: 0, p95Ms: 0, ok: 0 };
      entry.jobs++; if (run.ok) entry.ok++;
    }
    for (const [deriver, entry] of Object.entries(byDeriver)) {
      const times = runs.filter((run) => run.deriver === deriver).map((run) => run.ms);
      entry.p50Ms = round(pct(times, 0.5), 0); entry.p95Ms = round(pct(times, 0.95), 0);
    }
    const added = (await textBytes()) - bytes0;
    backfill[kind] = { files: count, wallSeconds: round(wall, 1), converterCpuSeconds: round(cpu, 1), converterCpuPerFile: round(cpu / count, 3), appCpuSeconds: round(app, 1),
      appCpuPerFile: round(app / count, 4), filesPerSecond: round(count / wall, 2), indexBytesAdded: added, indexBytesPerFile: Math.round(added / count), jobs: byDeriver,
      texts, failed: failed.length, ...(failed.length ? { failures: failed.slice(0, 5) } : {}) };
    console.log(kind, backfill[kind]);
  }
  results.backfill = backfill;
  const pages = files.scan.reduce((sum, file) => sum + (file.data.toString('latin1').match(/\/Type \/Page /g)?.length ?? 0), 0);
  (results.backfill as Record<string, Record<string, unknown>>).scan!.pages = pages;
  (results.backfill as Record<string, Record<string, unknown>>).scan!.ocrCpuPerPage = round(((backfill.scan as { converterCpuSeconds: number }).converterCpuSeconds) / pages, 2);
  EXTRACTORS.forEach((extractor, index) => { (extractor as { accepts: unknown }).accepts = accepts[index]; });

  // ── time to searchable after an upload ──
  const write = async (file: string, data: Buffer) => {
    const staged = await api('/files/uploads', { method: 'POST', body: new Uint8Array(data) });
    const upload = (await staged.json() as { upload: string }).upload;
    const changed = await api('/files/changes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ changes: [{ op: 'write', path: `site/data/raw/${file}`, upload }] }) });
    if (changed.status !== 200) throw new Error(`changes: ${changed.status} ${await changed.text()}`);
  };
  const searchable = async (file: string, data: Buffer, q: string) => {
    const started = performance.now();
    await write(file, data);
    const uploaded = performance.now() - started;
    for (;;) {
      if ((await search(q)).some((result) => result.path === `site/data/raw/${file}`)) return { uploadMs: round(uploaded, 0), searchableMs: round(performance.now() - started, 0) };
      if (performance.now() - started > 15 * 60_000) return { uploadMs: round(uploaded, 0), searchableMs: -1 };
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  // Fresh files with a word nobody has (letters only: OCR reads them as typed), each made before its clock starts.
  // Nine digits: what OCR reads most surely in a typed page (a made-up word of letters it may misread).
  const unique = () => String(100_000_000 + Math.floor(Math.random() * 899_999_999));
  const fresh = path.join(dir, 'fresh');
  fs.mkdirSync(fresh);
  const scanOf = (marker: string) => {
    const source = path.join(fresh, `${marker}.pdf`);
    fs.writeFileSync(source, textPdf([[`Receipt number ${marker} paid`, ...Array.from({ length: 49 }, () => line(10))]]));
    execFileSync('pdftoppm', ['-r', '200', '-gray', '-singlefile', '-png', source, path.join(fresh, marker)]);
    execFileSync('vips', ['colourspace', path.join(fresh, `${marker}.png`), path.join(fresh, `${marker}.v`), 'b-w']);
    execFileSync('vips', ['jpegsave', path.join(fresh, `${marker}.v`), path.join(fresh, `${marker}.jpg`), '--Q', '75']);
    const size = (field: string) => Number(execFileSync('vipsheader', ['-f', field, path.join(fresh, `${marker}.png`)]).toString());
    return scanPdf([{ jpeg: fs.readFileSync(path.join(fresh, `${marker}.jpg`)), width: size('width'), height: size('height') }], 200);
  };
  const docxOf = (marker: string) => {
    const source = path.join(fresh, `${marker}.txt`);
    fs.writeFileSync(source, `Dear ${marker},\n\n${line(200)}\n`);
    soffice(fresh, [source], 'docx');
    return fs.readFileSync(path.join(fresh, `${marker}.docx`));
  };
  derivations.start();
  const idle: Record<string, unknown> = {};
  for (const [kind, extension, make] of [['pdf', 'pdf', (marker: string) => textPdf([[`${marker} ${line(8)}`, ...Array.from({ length: 49 }, () => line(10))]])],
    ['docx', 'docx', docxOf], ['scan', 'pdf', scanOf]] as const) {
    const marker = unique();
    // Named without the word: found by what it says, never by its name.
    idle[kind] = await searchable(`fresh/${kind}-${Object.keys(idle).length}.${extension}`, make(marker), marker);
  }
  results.searchableIdle = idle;
  console.log('searchable (queue idle)', idle);
  // While OCR is busy (both slots on scans: 20 just uploaded through Files, each OCR's at its priority, behind every other job), a PDF is uploaded:
  // its text layer's job goes first once a slot is free.
  const busy = Array.from({ length: 20 }, (_value, i) => ({ path: `busy/scan-${i}.pdf`, data: scanOf(unique()) }));
  {
    const changes = [];
    for (const file of busy) {
      const staged = await api('/files/uploads', { method: 'POST', body: new Uint8Array(file.data) });
      changes.push({ op: 'write', path: `site/data/raw/${file.path}`, upload: (await staged.json() as { upload: string }).upload });
    }
    const changed = await api('/files/changes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ changes }) });
    if (changed.status !== 200) throw new Error(`changes: ${changed.status} ${await changed.text()}`);
  }
  for (let waited = 0; waited < 60_000; waited += 100) {
    if (Number((await db.prepare("SELECT COUNT(*) AS n FROM derive_jobs WHERE deriver = 'ocr' AND state = 'running'").get() as { n: unknown }).n) >= 2) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const marker = unique();
  const busyNow = await db.prepare("SELECT deriver, state, COUNT(*) AS n FROM derive_jobs GROUP BY deriver, state").all();
  console.log('queue when the PDF is uploaded', busyNow);
  results.queueAtBusyUpload = busyNow;
  results.searchableDuringOcrBackfill = await searchable('fresh/during-backfill.pdf', textPdf([[`${marker} ${line(8)}`]]), marker);
  console.log('searchable (during an OCR backfill)', results.searchableDuringOcrBackfill);
  await derivations.stop();

  const output = out ?? path.join('benchmarks/results', `files-search-extract-${postgres ? 'pg' : 'sqlite'}-${new Date().toISOString().slice(0, 10)}.json`);
  fs.writeFileSync(output, `${JSON.stringify(results, null, 2)}\n`);
  console.log(`wrote ${output}`);
}

main().then(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); process.exit(0); },
  async (error) => { console.error(error); for (const cleanup of cleanups.reverse()) await cleanup(); process.exit(1); });
