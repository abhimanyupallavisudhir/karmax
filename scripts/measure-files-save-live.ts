#!/usr/bin/env -S npx tsx
// A Files save's steps on a live tavya (task #1579): saves into ONE throwaway
// project as the console's editor does and reads each answer's Server-Timing
// (src/util/phases.ts). Prints and writes p50/p95 per step, like
// scripts/bench-files-save.ts. It deletes nothing: the project is left for a
// person to delete (its first run makes it; later runs pass --project).
//
//   KARMAX_TOKEN=… npx tsx scripts/measure-files-save-live.ts --url https://tavya.io --organization <id> [--project <id>]
//     [--fresh: the project has no data yet, so its first save is measured as `first`] [--runs 40] [--sizes 200,1500,8000,65536] [--label tavya-before] [--out …]
//
// The token needs project:create in the organization (only without --project) and project:settings:write in the project.
// Scenarios: `first` (the project's first file: its data is made; only when the run makes the project), `edit` (a small
// text file saved with the version it was opened at), `new` (a new file, `expect: null`). One save at a time, --gap ms apart.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { parseServerTiming, type PhaseTotal } from '../src/util/phases.js';

const { values } = parseArgs({ options: {
  url: { type: 'string', default: 'https://tavya.io' }, organization: { type: 'string' }, runs: { type: 'string', default: '40' },
  sizes: { type: 'string', default: '200,1500,8000,65536' }, label: { type: 'string', default: 'live' },
  out: { type: 'string' }, project: { type: 'string' }, fresh: { type: 'boolean', default: false }, gap: { type: 'string', default: '300' },
} });
const token = process.env.KARMAX_TOKEN ?? process.env.TAVYA_TOKEN;
if (!token) throw new Error('KARMAX_TOKEN (or TAVYA_TOKEN) is required');
if (!values.organization) throw new Error('--organization <id> is required');
const base = values.url!.replace(/\/+$/, '');
const sizes = values.sizes!.split(',').map(Number);
const gap = Number(values.gap);

async function api(method: string, route: string, body?: unknown): Promise<{ status: number; json: any; timing: Record<string, PhaseTotal>; ms: number }> {
  const started = performance.now();
  const response = await fetch(`${base}${route}`, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  const ms = performance.now() - started;
  let json: any;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = text; }
  return { status: response.status, json, timing: parseServerTiming(response.headers.get('server-timing')), ms };
}

const text = (size: number, seed: number) => `${'line of notes '.repeat(Math.ceil(size / 14))}${seed}\n`.slice(-size);
type Sample = { ms: number; size: number; at: number; steps: Record<string, PhaseTotal> };
const samples: Record<'first' | 'edit' | 'new', Sample[]> = { first: [], edit: [], new: [] };


async function project(name: string): Promise<string> {
  const created = await api('POST', `/api/organizations/${values.organization}/projects`, { name });
  if (created.status >= 300) throw new Error(`making a project: ${created.status} ${JSON.stringify(created.json)}`);
  const id = String(created.json?.project?.id ?? created.json?.id);
  console.log(`made project ${id} (${name}): leave it for a person to delete`);
  return id;
}

async function save(projectId: string, change: Record<string, unknown>, size: number, into: Sample[]): Promise<void> {
  const result = await api('POST', `/api/projects/${projectId}/files/changes`, { changes: [change] });
  if (result.status !== 200) throw new Error(`a save answered ${result.status}: ${JSON.stringify(result.json)}`);
  into.push({ ms: result.ms, size, at: Date.now(), steps: result.timing });
  await new Promise((resolve) => setTimeout(resolve, gap));
}

async function version(projectId: string, file: string): Promise<string> {
  const entry = await api('GET', `/api/projects/${projectId}/files?path=${encodeURIComponent(file)}`);
  if (typeof entry.json?.version !== 'string') throw new Error(`no version for ${file}: ${JSON.stringify(entry.json).slice(0, 300)}`);
  return entry.json.version;
}

const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
let id = values.project;
const file = `measure-${stamp}.md`;
if (!id) {
  id = await project('files-save-measure (task #1579)');
  await save(id, { op: 'write', path: file, text: text(800, 0), expect: null }, 800, samples.first);
} else await save(id, { op: 'write', path: file, text: text(800, 0), expect: null }, 800, values.fresh ? samples.first : []);
for (let i = 0; i < Number(values.runs); i++) {
  const size = sizes[i % sizes.length]!;
  await save(id, { op: 'write', path: file, text: text(size, i + 1), expect: await version(id, file) }, size, samples.edit);
  if (i % 3 === 0) await save(id, { op: 'write', path: `new-${stamp}/${i}.md`, text: text(size, i), expect: null }, size, samples.new);
}

const percentile = (sorted: number[], q: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]! : NaN;
const round = (value: number) => Math.round(value * 10) / 10;
const row = (list: number[]) => { const sorted = [...list].sort((a, b) => a - b); return { p50: round(percentile(sorted, 0.5)), p95: round(percentile(sorted, 0.95)), max: round(sorted.at(-1) ?? NaN) }; };
function summarize(list: Sample[]) {
  const names = new Set(list.flatMap((sample) => Object.keys(sample.steps)));
  const total = row(list.map((sample) => sample.steps.total?.ms ?? sample.ms)).p50;
  const steps = Object.fromEntries([...names].map((name) => {
    const values = list.map((sample) => sample.steps[name]?.ms ?? 0);
    const counts = list.map((sample) => sample.steps[name]?.count ?? 0);
    const stat = row(values);
    return [name, { ...stat, count: round(counts.reduce((a, b) => a + b, 0) / list.length), share: round((stat.p50 / total) * 100) }];
  }).sort((a, b) => (b[1] as { p50: number }).p50 - (a[1] as { p50: number }).p50));
  return { n: list.length, client: row(list.map((sample) => sample.ms)), steps };
}
// Each save as it was answered (client ms, size, when, each step's ms), to tell a steady tail from a burst.
const raw = (list: Sample[]) => list.map((sample) => ({ at: new Date(sample.at).toISOString(), size: sample.size, ms: round(sample.ms),
  steps: Object.fromEntries(Object.entries(sample.steps).map(([name, total]) => [name, round(total.ms)])), queries: sample.steps.db?.count ?? 0 }));
const report = { label: values.label, at: new Date().toISOString(), url: base, project: id, first: summarize(samples.first), edit: summarize(samples.edit), new: summarize(samples.new),
  samples: { first: raw(samples.first), edit: raw(samples.edit), new: raw(samples.new) } };
const out = values.out ?? path.join(import.meta.dirname, '..', 'benchmarks', 'results', `files-save-${values.label}.json`);
fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
for (const scenario of ['first', 'edit', 'new'] as const) {
  const summary = report[scenario];
  console.log(`${scenario}: n=${summary.n} client p50 ${summary.client.p50} ms, p95 ${summary.client.p95} ms`);
  for (const [name, stat] of Object.entries(summary.steps).slice(0, 14)) console.log(`  ${name.padEnd(28)} ${JSON.stringify(stat)}`);
}
console.log(`wrote ${out}`);
