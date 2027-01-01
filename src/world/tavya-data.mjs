// tavya-data: fetch and drop parts of a project's on-demand data in a task
// world (wiki features/resource-storage). Installed into every world that has
// such a resource, at .karmax-injection/bin/tavya-data, and run by the agent.
// No dependencies: Node's standard library and the world's restic.
//
// A resource on demand arrives as a listing. Its parts are its top-level
// folders (and `.`, the files beside them); `get` restores parts, or any path
// inside one, and `drop` frees their space again. Neither changes the
// resource: a part this world never fetched, or dropped, is kept as it is by
// every save. Deleting files of a fetched part is what deletes them.
//
// A part fetched only in part (a sub-folder or a file of it) is read-only:
// its files and the folders leading to them cannot be written, and a save
// keeps the part as it was, so the files not fetched cannot be lost. Getting
// the whole part makes it writable.
//
// A large file attached to a message (wiki features/message-attachments) is
// kept in the project's Files, not copied here: its reference is in
// .karmax-injection/attachments/<id>.ref.json, and `get <its Files path>`
// downloads it through Files, as this task, to the path the message names
// (resumed where a cut-off download stopped).
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_PART = '.';
const here = path.dirname(fileURLToPath(import.meta.url));
const dataRoot = path.resolve(here, '../data');
const attachedRoot = path.resolve(here, '../attachments');

const HELP = `tavya-data: this task's on-demand project data

  tavya-data ls [path]            what there is, its sizes, and what is on this disk
  tavya-data get <path>...        fetch a top-level folder, any folder or file inside one, or all of it;
                                  or a file attached to a message (its path in Files)
  tavya-data drop <path>...       free their disk space again
  tavya-data drop --discard <path>...   ... also when they have unsaved changes

Only what you get is on disk. Dropping a folder, or never fetching it, never
removes it from the project: it stays as it is. Deleting files you fetched
does delete them, so free space with drop, not rm.

A top-level folder you fetched only part of is read-only; get the whole
folder (tavya-data get <resource>/<folder>) to edit it.`;

class Refusal extends Error {}

function resources() {
  if (!fs.existsSync(dataRoot)) return [];
  const found = [];
  for (const entry of fs.readdirSync(dataRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(dataRoot, entry.name);
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
      found.push({ ...manifest, dir });
    } catch { /* not one */ }
  }
  return found.sort((a, b) => a.label.localeCompare(b.label));
}

/** What lies in a resource's folder but is another place (a checkout, other
 * data, tavya's own folder): never one of its parts (resource-on-demand.ts
 * `otherPlaces`, written into its manifest). */
function elsewhere(resource, relative) {
  const others = resource.others ?? { names: [], inside: [] };
  return others.names.includes(relative.split('/')[0]) || others.inside.some((place) => relative === place || relative.startsWith(`${place}/`));
}

/** Its parts, without any named as another place. */
function ownParts(resource) {
  return Object.keys(resource.parts).filter((name) => !elsewhere(resource, name));
}

/** The files beside its folders that are its own. */
function looseFiles(resource) {
  return fs.readdirSync(resource.path).filter((entry) => !elsewhere(resource, entry) && !fs.lstatSync(path.join(resource.path, entry)).isDirectory());
}

/** Everything recorded as here: part names (held whole), and paths inside a
 * part (held in part; a top-level file as `./name`). */
function recorded(resource) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(resource.dir, 'fetched.json'), 'utf8'));
    return new Set(Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : []);
  } catch { return new Set(); }
}

/** The parts held whole. */
function fetched(resource) { return new Set([...recorded(resource)].filter((entry) => !entry.includes('/'))); }

/** What is held of a part held in part: resource-relative paths (none: not held in part). */
function partial(resource, part) {
  const entries = recorded(resource);
  if (entries.has(part)) return [];
  const prefix = part === ROOT_PART ? './' : `${part}/`;
  return [...entries].filter((entry) => entry.startsWith(prefix)).map((entry) => part === ROOT_PART ? entry.slice(2) : entry).sort();
}

function entryOf(part, relative) { return part === ROOT_PART ? `./${relative}` : relative; }

function writeRecorded(resource, entries) {
  const file = path.join(resource.dir, 'fetched.json');
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify([...new Set(entries)].sort()));
  fs.renameSync(temporary, file);
}

/** A folder's stamp: what resource-stamp.ts's stampCopy takes of it, so a
 * save tells a part fetched and only read from its snapshot without a
 * restic run (keep the two the same; tests/resource-on-demand.test.ts). */
function stampOf(dir) {
  const ran = spawnSync('bash', ['-c', `set -o pipefail; cd -- "$1" && find . -printf '%y %m %U %G %s %T@ %C@ %l %P\\0' | LC_ALL=C sort -z | sha256sum`,
    'stamp', dir], { encoding: 'utf8' });
  return ran.status === 0 ? /^([0-9a-f]{64})\b/.exec(ran.stdout.trim())?.[1] : undefined;
}

/** Record that part `name` is its snapshot as of now (none: forget it). */
function setStamp(resource, name, snapshot) {
  const file = path.join(resource.dir, 'stamps.json');
  let stamps = {};
  try { stamps = JSON.parse(fs.readFileSync(file, 'utf8')) ?? {}; } catch { /* none yet */ }
  const digest = snapshot && stampOf(path.join(resource.path, name));
  if (digest) stamps[name] = { snapshot, digest }; else delete stamps[name];
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(stamps));
  fs.renameSync(temporary, file);
}

/** Record part `name` as held whole (and none of its paths in part), or not at all. */
function setWhole(resource, name, held) {
  const prefix = name === ROOT_PART ? './' : `${name}/`;
  const entries = [...recorded(resource)].filter((entry) => entry !== name && !entry.startsWith(prefix));
  writeRecorded(resource, held ? [...entries, name] : entries);
}

/** The resource and what a path names in it: the whole resource (`relative`
 * empty), a whole part (`relative` is the part's name, `.` for its top-level
 * files), or a path inside a part. */
function resolve(argument, all) {
  const absolute = path.resolve(process.cwd(), argument);
  const inside = (candidate) => absolute.startsWith(`${candidate.path}/`) ? absolute.slice(candidate.path.length + 1).replace(/\/+$/, '') : '';
  // The deepest resource holding the path, and never one whose folder only holds the place it lies in (a checkout beside top-level data).
  let resource = all.filter((candidate) => (absolute === candidate.path || absolute.startsWith(`${candidate.path}/`)) && !elsewhere(candidate, inside(candidate)))
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (!resource) resource = all.find((candidate) => argument.replace(/\/+$/, '') === candidate.label || argument === candidate.name);
  if (!resource) throw new Refusal(`${argument} is not in on-demand data (${all.map((candidate) => candidate.label).join(', ') || 'there is none here'})`);
  const relative = inside(resource);
  // `<resource>/.` names the files beside its folders.
  if (!relative && /(^|\/)\.\/*$/.test(argument)) return { resource, relative: ROOT_PART, part: ROOT_PART, whole: true };
  if (!relative) return { resource, relative: '' };
  const first = relative.split('/')[0];
  // A top-level folder is a part; a top-level file belongs to the part of top-level files.
  const folder = (resource.parts[first] && first !== ROOT_PART) || relative.includes('/')
    || fs.statSync(path.join(resource.path, first), { throwIfNoEntry: false })?.isDirectory();
  if (!folder) return { resource, relative, part: ROOT_PART, whole: false };
  return { resource, relative, part: first, whole: relative === first };
}

function files(count) { return `${count.toLocaleString('en-US')} file${count === 1 ? '' : 's'}`; }

function size(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes; let unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
  return `${unit ? value.toFixed(value < 10 ? 1 : 0) : value} ${units[unit]}`;
}

function grant(resource) {
  let value;
  try { value = JSON.parse(fs.readFileSync(path.join(resource.dir, 'grant.json'), 'utf8')); }
  catch { throw new Refusal(`no access to ${resource.label} right now: it is renewed when this task's world is next opened (your next turn)`); }
  if (Number(value.expiresAt) < Date.now()) throw new Refusal(`access to ${resource.label} expired: it is renewed when this task's world is next opened (your next turn)`);
  return value.env;
}

function restic(resource, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(resource.restic, args, { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp',
      RESTIC_CACHE_DIR: path.join(dataRoot, '..', 'restic-cache'), ...grant(resource) },
      stdio: ['ignore', options.capture ? 'pipe' : 'inherit', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8192); });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolvePromise(stdout)
      : reject(new Error(`restic failed (exit ${code}): ${stderr.trim().split('\n').slice(-3).join('; ')}`)));
  });
}

/** restic's pattern for exactly `file` (anchored at the snapshot's root). */
function pattern(file) {
  return `/${file.replace(/[\\*?[]/g, (c) => `\\${c}`).replace(/\$/g, '$$$$').replace(/\s/g, (c) => `[${c}]`)}`;
}

/**
 * A part's files: [type, size, mtime ns, link target, path, mode], cached per
 * snapshot. `under`: only those paths of it (and what is inside them), read
 * without walking the rest of the part, however large it is.
 */
async function listing(resource, part, under) {
  const snapshot = resource.parts[part].snapshot;
  const key = under?.length ? crypto.createHash('sha256').update(JSON.stringify([...under].sort())).digest('hex').slice(0, 12) : 'all';
  const cache = path.join(resource.dir, `listing-${snapshot.slice(0, 16)}-${key}.v2.json`);
  if (fs.existsSync(cache)) return JSON.parse(fs.readFileSync(cache, 'utf8'));
  const out = await restic(resource, ['ls', '--json', '--no-lock', ...(under?.length ? ['--recursive', snapshot, ...under.map((file) => `/${file}`)] : [snapshot])],
    { capture: true });
  const entries = [];
  for (const line of out.split('\n')) {
    if (!line.startsWith('{')) continue;
    const node = JSON.parse(line);
    if (node.struct_type !== 'node') continue;
    entries.push([node.type, Number(node.size ?? 0), String(mtimeNs(node.mtime)), node.linktarget ?? '', String(node.path).replace(/^\/+/, ''),
      Number(node.mode ?? 0) & 0o7777]);
  }
  fs.writeFileSync(cache, JSON.stringify(entries));
  return entries;
}

/** The nodes of `folders` themselves (not what they hold), as {@link listing} gives them. */
async function folderNodes(resource, part, folders) {
  if (!folders.length) return [];
  const out = await restic(resource, ['ls', '--json', '--no-lock', resource.parts[part].snapshot, ...folders.map((file) => `/${file}`)], { capture: true });
  const wanted = new Set(folders);
  const nodes = [];
  for (const line of out.split('\n')) {
    if (!line.startsWith('{')) continue;
    const node = JSON.parse(line);
    const file = String(node.path ?? '').replace(/^\/+/, '');
    if (node.struct_type === 'node' && wanted.has(file)) nodes.push([node.type, 0, String(mtimeNs(node.mtime)), '', file, Number(node.mode ?? 0) & 0o7777]);
  }
  return nodes;
}

function mtimeNs(text) {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/.exec(String(text ?? ''));
  if (!match) return -1n;
  return BigInt(Date.parse(`${match[1]}${match[3]}`)) * 1_000_000n + BigInt((match[2] ?? '').padEnd(9, '0').slice(0, 9));
}

function within(file, under) { return file === under || file.startsWith(`${under}/`); }

/** The folders inside a part that lead to `paths` (not the resource's own folder). */
function leadingFolders(part, paths) {
  if (part === ROOT_PART) return [];
  const out = new Set();
  for (const relative of paths) {
    const segments = relative.split('/');
    for (let i = 1; i < segments.length; i++) out.add(segments.slice(0, i).join('/'));
  }
  return [...out].sort();
}

function shown(resource, name) { return name === ROOT_PART ? './ (top-level files)' : `${name}/`; }

async function list(argument) {
  const all = resources();
  const attached = attachedFiles();
  if (!argument && attached.size) {
    console.log('Files attached to messages (kept in the project\'s Files)');
    for (const ref of [...attached.values()].sort((a, b) => a.data.path.localeCompare(b.data.path))) {
      const here = fs.statSync(attachedTarget(ref), { throwIfNoEntry: false })?.size === ref.bytes;
      console.log(`  ${ref.data.path}  ${size(ref.bytes)}${here ? `  here: ${attachedTarget(ref)}` : ''}`);
    }
    if (!all.length) return;
  }
  if (!all.length) { console.log('This world has no on-demand data.'); return; }
  const chosen = argument ? [resolve(argument, all)] : all.map((resource) => ({ resource, relative: '' }));
  for (const { resource, relative, part, whole } of chosen) {
    const held = fetched(resource);
    if (!relative) {
      const names = ownParts(resource).sort((a, b) => a === ROOT_PART ? 1 : b === ROOT_PART ? -1 : a.localeCompare(b));
      const total = names.reduce((sum, name) => sum + resource.parts[name].bytes, 0);
      const local = names.filter((name) => held.has(name)).reduce((sum, name) => sum + resource.parts[name].bytes, 0);
      const someOf = names.filter((name) => !held.has(name) && partial(resource, name).length);
      console.log(`${resource.label}  ${size(total)} in ${names.length} part${names.length === 1 ? '' : 's'}, ${size(local)} on this disk`
        + `${someOf.length ? ` (and some of ${someOf.length} more)` : ''}${resource.access === 'read' ? ' (read-only)' : ''}`);
      const width = Math.max(4, ...names.map((name) => shown(resource, name).length));
      for (const name of names) {
        const value = resource.parts[name];
        const some = partial(resource, name);
        const state = held.has(name) ? '  here' : some.length ? `  partly here, read-only: ${some.slice(0, 3).join(', ')}${some.length > 3 ? ', …' : ''}` : '';
        console.log(`  ${shown(resource, name).padEnd(width)}  ${size(value.bytes).padStart(8)}  ${files(value.files).padStart(12)}${state}`);
      }
      const extra = [...held].filter((name) => !resource.parts[name]);
      if (extra.length) console.log(`  new here, not saved yet: ${extra.map((name) => shown(resource, name)).join(', ')}`);
      continue;
    }
    if (!resource.parts[part]) throw new Refusal(`${relative} is not in ${resource.label}${held.has(part) ? ' yet (it is new here)' : ''}`);
    const inside = part === ROOT_PART ? '' : relative;
    const entries = inside && !whole ? await listing(resource, part, [inside]) : await listing(resource, part, part === ROOT_PART ? undefined : [part]);
    const prefix = inside ? `${inside}/` : '';
    const children = new Map();
    for (const [type, bytes, , , file] of entries) {
      if (inside && file === inside && type !== 'dir') { children.set(path.basename(file), { bytes, files: 1, dir: false }); continue; }
      if (prefix && !file.startsWith(prefix)) continue;
      if (part === ROOT_PART && file.includes('/')) continue;
      const rest = file.slice(prefix.length);
      if (!rest) continue;
      const name = rest.split('/')[0];
      const child = children.get(name) ?? { bytes: 0, files: 0, dir: rest.includes('/') || type === 'dir' };
      if (type !== 'dir') { child.bytes += bytes; child.files++; }
      if (rest.includes('/')) child.dir = true;
      children.set(name, child);
    }
    if (!children.size && inside && !whole) throw new Refusal(`${relative} is not in ${resource.label}`);
    const some = partial(resource, part);
    const state = held.has(part) ? '  (here)'
      : some.some((entry) => within(relative, entry)) ? `  (here, read-only: ${resource.label}/${part} is partly fetched)`
        : `  (not on this disk: tavya-data get ${path.posix.join(resource.label, relative === ROOT_PART ? '.' : relative)})`;
    console.log(`${resource.label}/${relative}${state}`);
    for (const [name, child] of [...children].sort((a, b) => a[0].localeCompare(b[0])))
      console.log(`  ${(child.dir ? `${name}/` : name).padEnd(30)}  ${size(child.bytes).padStart(8)}${child.dir ? `  ${files(child.files)}` : ''}`);
  }
}

/** Move what `from` has and `to` lacks into it, descending into folders both
 * have (a read-only folder takes them, and is read-only again after). */
function merge(from, to) {
  fs.mkdirSync(to, { recursive: true });
  writing(to, () => {
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const source = path.join(from, entry.name); const target = path.join(to, entry.name);
      let existing;
      try { existing = fs.lstatSync(target); } catch { existing = undefined; }
      if (!existing) fs.renameSync(source, target);
      else if (entry.isDirectory() && existing.isDirectory()) merge(source, target);
    }
  });
}

function freeBytes(target) {
  let dir = target;
  while (!fs.existsSync(dir)) dir = path.dirname(dir);
  const stats = fs.statfsSync(dir);
  return Number(stats.bavail) * Number(stats.bsize);
}

function roomFor(resource, what, needed) {
  const free = freeBytes(resource.path);
  if (needed > free - 256 * 1024 * 1024)
    throw new Refusal(`${what.join(', ')} need${what.length === 1 ? 's' : ''} ${size(needed)}; this disk has ${size(free)} free. `
      + 'Drop parts you no longer need (tavya-data drop), or get a bigger disk.');
}

function scratchFor(resource, name) {
  const scratch = path.join(resource.dir, `fetch-${crypto.createHash('sha256').update(name).digest('hex').slice(0, 12)}`);
  fs.rmSync(scratch, { recursive: true, force: true });
  return scratch;
}

/** Files attached to this task's messages and kept in Files, by their Files path. */
function attachedFiles() {
  const found = new Map();
  let names = [];
  try { names = fs.readdirSync(attachedRoot).filter((name) => name.endsWith('.ref.json')); } catch { return found; }
  for (const name of names) {
    try {
      const ref = JSON.parse(fs.readFileSync(path.join(attachedRoot, name), 'utf8'));
      if (ref?.data?.path && /^[a-f0-9]{64}$/.test(ref.id)) found.set(ref.data.path, ref);
    } catch { /* not one */ }
  }
  return found;
}

/** The attached file an argument names: its Files path, or where it is downloaded to. */
function attachedFor(argument, attached) {
  const plain = argument.replace(/^\/+/, '').replace(/\/+$/, '');
  if (attached.has(plain)) return attached.get(plain);
  const absolute = path.resolve(process.cwd(), argument);
  return [...attached.values()].find((ref) => attachedTarget(ref) === absolute);
}

function attachedTarget(ref) { return path.join(attachedRoot, `${ref.id}-${ref.name}`); }

/** Download an attached file through Files, as this task (its token), resuming a cut-off download. */
async function getAttached(ref) {
  const target = attachedTarget(ref);
  const existing = fs.statSync(target, { throwIfNoEntry: false });
  if (existing && existing.size === ref.bytes) { console.log(`${ref.data.path} is already here: ${target}`); return; }
  const gateway = process.env.KARMAX_GATEWAY_URL, token = process.env.KARMAX_TOKEN;
  if (!gateway || !token) throw new Refusal(`${ref.data.path} is fetched through tavya, which this shell can't reach (KARMAX_GATEWAY_URL and KARMAX_TOKEN are unset). Read it with read_project_files instead.`);
  const partial = `${target}.part`;
  let have = fs.statSync(partial, { throwIfNoEntry: false })?.size ?? 0;
  if (have > ref.bytes) { fs.rmSync(partial, { force: true }); have = 0; }
  const free = freeBytes(attachedRoot);
  if (ref.bytes - have > free - 256 * 1024 * 1024)
    throw new Refusal(`${ref.data.path} needs ${size(ref.bytes - have)}; this disk has ${size(free)} free. Free some space, or get a bigger disk.`);
  const url = `${gateway.replace(/\/+$/, '')}/api/projects/${encodeURIComponent(ref.data.projectId)}/files/raw?path=${encodeURIComponent(ref.data.path)}`;
  console.log(`fetching ${ref.data.path} (${size(ref.bytes)})…`);
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, { headers: { authorization: `Bearer ${token}`, ...(have ? { range: `bytes=${have}-` } : {}) } });
      if (response.status === 404) throw new Refusal(`${ref.data.path} is no longer in the project's Files (moved or deleted)`);
      if (response.status === 401 || response.status === 403) throw new Refusal(`this task may not read ${ref.data.path} (${response.status})`);
      if (response.status !== 200 && response.status !== 206) throw new Error(`HTTP ${response.status}`);
      // A server that sends the whole file again (no ranges): start over.
      if (response.status === 200) have = 0;
      const out = fs.createWriteStream(partial, { flags: have ? 'a' : 'w' });
      let shown = Date.now();
      try {
        for await (const chunk of response.body) {
          if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve));
          have += chunk.length;
          if (Date.now() - shown > 10_000) { shown = Date.now(); console.log(`  ${size(have)} of ${size(ref.bytes)}`); }
        }
      } finally { await new Promise((resolve) => out.end(resolve)); }
      if (have !== ref.bytes) throw new Error(`got ${have} of ${ref.bytes} bytes`);
      fs.renameSync(partial, target);
      fs.chmodSync(target, 0o444);
      console.log(`fetched ${ref.data.path}: ${target}`);
      return;
    } catch (error) {
      if (error instanceof Refusal || attempt >= 5) throw error instanceof Refusal ? error
        : new Error(`${ref.data.path}: ${error instanceof Error ? error.message : String(error)}; run it again to go on from ${size(have)}`);
      have = fs.statSync(partial, { throwIfNoEntry: false })?.size ?? 0;
      await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
    }
  }
}

async function get(argumentsList) {
  if (!argumentsList.length) throw new Refusal('usage: tavya-data get <path>...');
  const attached = attachedFiles();
  const named = argumentsList.map((argument) => attachedFor(argument, attached));
  for (const ref of named) if (ref) await getAttached(ref);
  argumentsList = argumentsList.filter((_, at) => !named[at]);
  if (!argumentsList.length) return;
  const all = resources();
  const wanted = new Map();
  for (const argument of argumentsList) {
    const { resource, relative, part, whole } = resolve(argument, all);
    const entry = wanted.get(resource.attachmentId) ?? { resource, names: new Set(), paths: new Map() };
    if (!relative) for (const name of ownParts(resource)) entry.names.add(name);
    else if (whole) {
      if (!resource.parts[part]) throw new Refusal(`${argument} is not in ${resource.label}`);
      entry.names.add(part);
    } else {
      if (!resource.parts[part]) throw new Refusal(`${argument} is not in ${resource.label}`);
      entry.paths.set(relative, part);
    }
    wanted.set(resource.attachmentId, entry);
  }
  for (const { resource, names, paths } of wanted.values()) {
    const held = fetched(resource);
    for (const name of [...names].filter((name) => held.has(name))) console.log(`${label(resource, name)} is already here`);
    const todo = [...names].filter((name) => !held.has(name));
    if (todo.length) {
      roomFor(resource, todo.map((name) => label(resource, name)), todo.reduce((sum, name) => sum + resource.parts[name].bytes, 0));
      for (const name of todo) await getWhole(resource, name);
    }
    // Paths inside parts not fetched whole.
    for (const [relative, part] of [...paths].sort()) {
      if (names.has(part) || fetched(resource).has(part)) { if (!names.has(part)) console.log(`${resource.label}/${relative} is already here`); continue; }
      const some = partial(resource, part);
      if (some.some((entry) => within(relative, entry))) { console.log(`${resource.label}/${relative} is already here`); continue; }
      await getPath(resource, part, relative, some);
    }
  }
}

/** Fetch a whole part; what of it is here already (held in part) stays, and becomes writable. */
async function getWhole(resource, name) {
  const some = partial(resource, name);
  const scratch = scratchFor(resource, name);
  console.log(`fetching ${label(resource, name)} (${size(resource.parts[name].bytes)})…`);
  // Restored beside the resource and moved in once complete: an interrupted
  // fetch never leaves half a part where the resource is.
  await restic(resource, ['restore', resource.parts[name].snapshot, '--target', scratch, '--no-lock',
    ...some.flatMap((relative) => ['--exclude', pattern(relative)])]);
  writing(resource.path, () => merge(scratch, resource.path));
  fs.rmSync(scratch, { recursive: true, force: true });
  if (resource.access === 'read') {
    const targets = name === ROOT_PART ? looseFiles(resource) : [name];
    for (const target of targets) makeReadOnly(path.join(resource.path, target));
  } else if (some.length) {
    // What was fetched in part gets back the permissions it was saved with.
    const lead = leadingFolders(name, some);
    const nodes = [...await listing(resource, name, some), ...await folderNodes(resource, name, lead)];
    for (const [, , , , file, mode] of nodes) {
      const target = path.join(resource.path, file);
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (stat && !stat.isSymbolicLink()) fs.chmodSync(target, mode);
    }
  }
  setWhole(resource, name, true);
  // A folder fetched whole is its snapshot (what was here of it in part may not be).
  if (resource.access === 'write' && name !== ROOT_PART) setStamp(resource, name, some.length ? undefined : resource.parts[name].snapshot);
  console.log(`${label(resource, name)} is here`);
}

/** Fetch a path inside a part, read-only: the part is then held in part. */
async function getPath(resource, part, relative, some) {
  const nodes = await listing(resource, part, [relative]);
  if (!nodes.length) throw new Refusal(`${resource.label}/${relative} is not in ${resource.label}`);
  const bytes = nodes.reduce((sum, [type, value]) => sum + (type === 'file' ? value : 0), 0);
  roomFor(resource, [`${resource.label}/${relative}`], bytes);
  const scratch = scratchFor(resource, `${part}\0${relative}`);
  console.log(`fetching ${resource.label}/${relative} (${size(bytes)})…`);
  await restic(resource, ['restore', resource.parts[part].snapshot, '--target', scratch, '--no-lock', '--include', pattern(relative)]);
  writing(resource.path, () => merge(scratch, resource.path));
  fs.rmSync(scratch, { recursive: true, force: true });
  // Read-only, with the folders leading to it: the rest of the part is not here.
  const held = [...some.filter((entry) => !within(entry, relative)), relative];
  makeReadOnly(path.join(resource.path, relative));
  for (const folder of leadingFolders(part, held)) {
    const target = path.join(resource.path, folder);
    fs.chmodSync(target, fs.statSync(target).mode & ~0o222);
  }
  const prefix = part === ROOT_PART ? './' : `${part}/`;
  const entries = [...recorded(resource)].filter((entry) => !(entry.startsWith(prefix) && within(part === ROOT_PART ? entry.slice(2) : entry, relative)));
  writeRecorded(resource, [...entries, entryOf(part, relative)]);
  console.log(`${resource.label}/${relative} is here, read-only: ${label(resource, part)} is partly fetched; `
    + `run \`tavya-data get ${resource.label}/${part === ROOT_PART ? '.' : part}\` to edit`);
}

/** Run `work` with `dir` writable by its owner, then give it back its mode: a
 * read-only resource's folder (chmod a-w) still takes and gives up its parts. */
function writing(dir, work) {
  const mode = fs.statSync(dir).mode & 0o7777;
  if (mode & 0o200) return work();
  fs.chmodSync(dir, mode | 0o200);
  try { return work(); } finally { fs.chmodSync(dir, mode); }
}

function makeReadOnly(target) {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink()) return;
  if (stat.isDirectory()) for (const entry of fs.readdirSync(target)) makeReadOnly(path.join(target, entry));
  fs.chmodSync(target, stat.mode & ~0o222);
}

function makeWritable(target) {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink()) return;
  fs.chmodSync(target, stat.mode | 0o200);
  if (stat.isDirectory()) for (const entry of fs.readdirSync(target)) makeWritable(path.join(target, entry));
}

function label(resource, name) { return name === ROOT_PART ? `${resource.label}/. (top-level files)` : `${resource.label}/${name}`; }

/** What differs on disk from the part as last saved, by size and modification
 * time as restic itself judges (a few paths). `only`: just these paths of it,
 * plus anything else the part's folder holds (a part held in part). */
async function changes(resource, name, only) {
  if (!resource.parts[name]) return ['all of it (it was never saved)'];
  const saved = new Map();
  for (const [type, bytes, mtime, link, file] of await listing(resource, name, only ?? (name === ROOT_PART ? undefined : [name])))
    if (type !== 'dir') saved.set(file, { type, bytes, mtime: BigInt(mtime), link });
  const changed = [];
  const visit = (relative) => {
    if (relative && elsewhere(resource, relative)) return;
    const absolute = path.join(resource.path, relative);
    const stat = fs.lstatSync(absolute, { bigint: true });
    if (stat.isDirectory()) {
      if (name === ROOT_PART && relative) return;
      for (const entry of fs.readdirSync(absolute)) {
        if (name === ROOT_PART && !relative && fs.lstatSync(path.join(absolute, entry)).isDirectory()) continue;
        visit(relative ? `${relative}/${entry}` : entry);
      }
      return;
    }
    const prior = saved.get(relative);
    saved.delete(relative);
    if (!prior) changed.push(`${relative} (new)`);
    else if (stat.isSymbolicLink() ? prior.type !== 'symlink' || fs.readlinkSync(absolute) !== prior.link
      : prior.type !== 'file' || BigInt(prior.bytes) !== stat.size || prior.mtime !== stat.mtimeNs) changed.push(`${relative} (changed)`);
  };
  if (name === ROOT_PART) visit(''); else if (fs.existsSync(path.join(resource.path, name))) visit(name);
  for (const file of saved.keys()) changed.push(`${file} (deleted)`);
  return changed;
}

async function drop(argumentsList) {
  const discard = argumentsList.includes('--discard');
  const targets = argumentsList.filter((argument) => argument !== '--discard');
  if (!targets.length) throw new Refusal('usage: tavya-data drop [--discard] <path>...');
  const all = resources();
  for (const argument of targets) {
    const { resource, relative, part, whole } = resolve(argument, all);
    const names = !relative ? [...new Set([...ownParts(resource), ...fetched(resource)])] : [part];
    if (relative && !whole && !partial(resource, part).includes(relative) && !fetched(resource).has(part))
      throw new Refusal(`drop works on what was fetched: ${resource.label}/${relative} is not (tavya-data ls shows what is here)`);
    for (const name of names) {
      const held = fetched(resource);
      // Held in part: the paths fetched, else only what this world wrote into a part it never fetched (saved onto it).
      const some = held.has(name) ? [] : partial(resource, name).length ? partial(resource, name) : written(resource, name);
      if (!held.has(name) && !some.length) { if (names.length === 1) console.log(`${label(resource, name)} is not on this disk`); continue; }
      const changed = await changes(resource, name, held.has(name) ? undefined : some);
      if (changed.length && !discard)
        throw new Refusal(`${label(resource, name)} has changes that are not saved yet (${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ', …' : ''}). `
          + 'They are saved when the task parks or its Review is finished; drop it after that, or drop --discard to lose them.');
      const freed = held.has(name) ? resource.parts[name]?.bytes ?? 0 : 0;
      const entries = name === ROOT_PART ? looseFiles(resource)
        : fs.existsSync(path.join(resource.path, name)) ? [name] : [];
      for (const entry of entries) removeOwn(resource, entry);
      setWhole(resource, name, false);
      if (name !== ROOT_PART) setStamp(resource, name, undefined);
      console.log(`dropped ${label(resource, name)}${held.has(name) ? `: ${size(freed)} freed` : ' (what was here of it)'}; it is still in the project`);
    }
  }
}

/** The files of part `name` on this disk (a part never fetched: what the world wrote into it), another place's left out. */
function written(resource, name) {
  const found = [];
  const visit = (relative) => {
    if (elsewhere(resource, relative)) return;
    const stat = fs.lstatSync(path.join(resource.path, relative), { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory()) { found.push(relative); return; }
    for (const entry of fs.readdirSync(path.join(resource.path, relative))) visit(`${relative}/${entry}`);
  };
  if (name === ROOT_PART) found.push(...looseFiles(resource));
  else visit(name);
  return found;
}

/** Remove `relative` from the resource's folder, but not another place inside it (data deeper in a part). */
function removeOwn(resource, relative) {
  const target = path.join(resource.path, relative);
  const holds = (resource.others?.inside ?? []).some((place) => place.startsWith(`${relative}/`));
  if (!holds) {
    makeWritable(target);
    writing(path.dirname(target), () => fs.rmSync(target, { recursive: true, force: true }));
    return;
  }
  for (const entry of fs.readdirSync(target)) {
    const child = `${relative}/${entry}`;
    if (!elsewhere(resource, child)) removeOwn(resource, child);
  }
}

const [command = 'ls', ...rest] = process.argv.slice(2);
try {
  if (command === 'ls' || command === 'list') await list(rest[0]);
  else if (command === 'get' || command === 'fetch') await get(rest);
  else if (command === 'drop') await drop(rest);
  else if (command === '-h' || command === '--help' || command === 'help') console.log(HELP);
  else throw new Refusal(`unknown command ${command}\n\n${HELP}`);
} catch (error) {
  console.error(`tavya-data: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(error instanceof Refusal ? 2 : 1);
}
