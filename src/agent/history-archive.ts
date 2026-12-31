/**
 * Agent conversation records in the managed object store (wiki
 * features/agent-history-archive).
 *
 * Claude Code and Codex keep each session's history as files in the login's
 * config home on the app host: Claude `projects/<cwd>/<id>.jsonl` (with its
 * `<id>/` directory of sub-agents and tool results), Codex
 * `sessions/…/rollout-…-<id>.jsonl` (and `archived_sessions/`). Resume, fork,
 * Fork from here, the conversation download and the Codex export all read
 * them there. They grow without end, so the histories of tasks finished
 * long ago move to the object store:
 *
 * - **Which.** A session is archived once nothing wrote its files for
 *   `KARMAX_AGENT_HISTORY_ARCHIVE_DAYS` (default 30) and no task that has not
 *   ended that long ago (running, waiting, failed, or finished since) has it
 *   as an agent's current session, and nothing used it in the last day. A
 *   Codex session another kept one is built on (`history_base`) stays too.
 * - **How.** Each file is cut into parts of at most 64 MiB, each gzip'd and
 *   sealed under the organization's resource key (`sealCompressed`, the
 *   envelope of world checkpoints and data chunks), so deleting the
 *   organization shreds them. Every part is read back and the file's SHA-256
 *   compared before anything local goes. Then, in one transaction under the
 *   session's lock, the archive's row is written and the files are removed,
 *   unless something used the session meanwhile or the files changed.
 * - **Back.** Everything that reads a session calls `restore(session)` first
 *   (`useAgentHistory`: it marks the session used under the same lock). Files
 *   missing locally are fetched, checked and written back where they were,
 *   with their old modification time, and Codex sessions they are built on
 *   with them. The local copy is then the cache; the next archive of it
 *   uploads nothing if it did not change.
 *
 * Nothing is ever deleted that is not first verified in the store; an
 * archive's objects go only when a newer archive of the session replaces it,
 * or with its organization (the bucket reconciliation, `agent-histories/`).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CredentialBroker } from '../autonomy/broker.js';
import type { Store } from '../store/db.js';
import type { ObjectStore } from '../store/objects.js';
import type { AgentHistoryArchive, ArchivedHistoryFile } from '../store/agent-histories.js';
import { openCompressed, organizationKey, sealCompressed } from '../world/chunk-store.js';
import { concurrentMap } from '../util/concurrent-map.js';

const DAY = 24 * 60 * 60_000;
export const HISTORY_PREFIX = 'agent-histories';
/** Plain bytes per sealed part: bounds the memory one archive or restore takes. */
export const HISTORY_PART_BYTES = 64 * 1024 * 1024;
/** A session used this recently stays on the host. */
export const HISTORY_USE_HOLD_MS = DAY;
const GATEWAY_HOMES = 'gateway-homes';
const SESSION_ID = /^[a-zA-Z0-9_-]{8,160}$/;
const CODEX_ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
/** File reads in flight while scanning or hashing: enough to keep the disk
 * busy, few enough not to fill libuv's four threads for everyone else. */
const SCAN_CONCURRENCY = 16;

/** Days without a write after which a finished task's history moves to the
 * object store; 0 turns archiving off. */
export function historyArchiveDays(env: NodeJS.ProcessEnv = process.env): number {
  const configured = env.KARMAX_AGENT_HISTORY_ARCHIVE_DAYS?.trim();
  if (!configured) return 30;
  const days = Number(configured);
  if (!Number.isFinite(days) || days < 0)
    throw new Error(`KARMAX_AGENT_HISTORY_ARCHIVE_DAYS must be a number of days, not ${JSON.stringify(configured)}`);
  return days;
}

/** One session's files in one config home. */
interface LocalSession {
  home: string; // relative to the config-homes root
  provider: 'claude' | 'codex';
  session: string;
  files: Array<{ path: string; bytes: number; mtimeMs: number }>;
  /** Codex: the sessions its history is built on. */
  bases: string[];
}

export interface HistoryArchiveReport {
  /** Sessions on the host, and their bytes. */
  local: { sessions: number; bytes: number };
  /** Moved to the object store in this run (or, dry, that would be). */
  archived: { sessions: number; bytes: number; storedBytes: number };
  /** Kept on the host, by reason. */
  kept: Record<string, { sessions: number; bytes: number }>;
  failed: Array<{ home: string; session: string; error: string }>;
}

export class HistoryArchive {
  private readonly now: () => number;

  constructor(private deps: { store: Store; objects: ObjectStore; broker: CredentialBroker; root: string; now?: () => number;
    log?: (line: string) => void }) {
    this.now = deps.now ?? Date.now;
  }

  // ── Back from the store ────────────────────────────────────────────────────

  /**
   * Make `session` (and, for Codex, every session it is built on) whole on
   * the host again, wherever it was archived from, and mark it used so no
   * archive removes it while the caller reads it. Returns how many files
   * were written back. Throws when an archived file cannot be read back:
   * the caller would otherwise go on without the conversation.
   */
  async restore(session: string | undefined): Promise<number> {
    if (!session || !SESSION_ID.test(session)) return 0;
    let restored = 0;
    const seen = new Set<string>();
    const pending = [session];
    while (pending.length) {
      const id = pending.pop()!;
      if (seen.has(id) || !SESSION_ID.test(id)) continue;
      seen.add(id);
      for (const archive of await this.deps.store.useAgentHistory(id, this.now())) {
        restored += await this.restoreArchive(archive);
        pending.push(...archive.bases);
      }
    }
    return restored;
  }

  /** The provider of `session` when it is kept in the store: whether it can
   * be had, without fetching it (a task page listing what it can download). */
  async archivedProvider(session: string | undefined): Promise<'claude' | 'codex' | undefined> {
    if (!session || !SESSION_ID.test(session)) return undefined;
    return (await this.deps.store.agentHistoryArchives(session))[0]?.provider;
  }

  private async restoreArchive(archive: AgentHistoryArchive): Promise<number> {
    const home = this.homePath(archive.home);
    let written = 0;
    for (const file of archive.files) {
      const target = safeJoin(home, file.path);
      // A copy on the host is the newer one: it was restored and used since.
      if (fs.existsSync(target)) continue;
      await this.fetchFile(archive, file, target);
      written++;
    }
    if (written) {
      await this.deps.store.markAgentHistoryRestored(archive.id, this.now());
      this.deps.log?.(`restored ${archive.provider} session ${archive.session} (${written} file(s), ${archive.bytes} bytes) from the object store`);
    }
    return written;
  }

  private async fetchFile(archive: AgentHistoryArchive, file: ArchivedHistoryFile, target: string): Promise<void> {
    const key = await organizationKey(this.deps.broker, archive.organizationId, false);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const temporary = `${target}.${crypto.randomBytes(6).toString('hex')}.karmax-tmp`;
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      const hash = crypto.createHash('sha256');
      let bytes = 0;
      for (const part of file.parts) {
        const plain = await openCompressed(key, part.key, await this.deps.objects.get(part.key), HISTORY_PART_BYTES);
        hash.update(plain);
        fs.writeSync(fd, plain);
        bytes += plain.length;
      }
      fs.fsyncSync(fd);
      if (bytes !== file.bytes || hash.digest('hex') !== file.sha256)
        throw new Error(`archived history ${archive.session} (${file.path}) does not match its record`);
      fs.closeSync(fd);
      fs.utimesSync(temporary, new Date(file.mtimeMs), new Date(file.mtimeMs));
      fs.renameSync(temporary, target);
    } catch (error) {
      try { fs.closeSync(fd); } catch { /* closed above */ }
      throw error;
    } finally { fs.rmSync(temporary, { force: true }); }
  }

  // ── To the store ───────────────────────────────────────────────────────────

  /**
   * Archive every session that qualifies (see the module comment), at most
   * `maxBytes` of them in this run. `dryRun` only reports.
   */
  async run(options: { days?: number; maxBytes?: number; dryRun?: boolean } = {}): Promise<HistoryArchiveReport> {
    const days = options.days ?? historyArchiveDays();
    const now = this.now();
    const report: HistoryArchiveReport = { local: { sessions: 0, bytes: 0 }, archived: { sessions: 0, bytes: 0, storedBytes: 0 },
      kept: {}, failed: [] };
    if (!(days > 0)) return report;
    await this.settleSetAside();
    const idleBefore = now - days * DAY;
    const usedBefore = now - HISTORY_USE_HOLD_MS;
    await this.deps.store.pruneAgentHistoryUses(usedBefore);
    const held = await this.deps.store.heldAgentSessions(idleBefore);
    const used = await this.deps.store.agentHistoriesUsedSince(usedBefore);
    const sessions = await this.localSessions();
    const keep = (reason: string, unit: LocalSession) => {
      const entry = report.kept[reason] ??= { sessions: 0, bytes: 0 };
      entry.sessions++; entry.bytes += sizeOf(unit);
    };
    const candidates: LocalSession[] = [];
    for (const unit of sessions) {
      report.local.sessions++; report.local.bytes += sizeOf(unit);
      if (unit.files.some((file) => file.mtimeMs >= idleBefore)) keep('written recently', unit);
      else if (held.has(unit.session)) keep('its task has not ended long enough', unit);
      else if (used.has(unit.session)) keep('used since', unit);
      else candidates.push(unit);
    }
    // A Codex session stays while one built on it stays (in its home).
    const chosen = new Map(candidates.map((unit) => [`${unit.provider}:${unit.home}:${unit.session}`, unit]));
    const staying = sessions.filter((unit) => unit.provider === 'codex' && !chosen.has(`codex:${unit.home}:${unit.session}`));
    while (staying.length) {
      const unit = staying.pop()!;
      for (const base of unit.bases) {
        const id = `codex:${unit.home}:${base}`;
        const kept = chosen.get(id);
        if (!kept) continue;
        chosen.delete(id); keep('a newer session is built on it', kept); staying.push(kept);
      }
    }
    const maxBytes = options.maxBytes ?? Number.POSITIVE_INFINITY;
    for (const unit of [...chosen.values()].sort((a, b) => newest(a) - newest(b))) {
      if (report.archived.bytes + sizeOf(unit) > maxBytes && report.archived.sessions > 0) { keep('left for the next run', unit); continue; }
      if (options.dryRun) { report.archived.sessions++; report.archived.bytes += sizeOf(unit); continue; }
      try {
        const stored = await this.archive(unit, usedBefore);
        if (stored === false) { keep('used since', unit); continue; }
        report.archived.sessions++; report.archived.bytes += sizeOf(unit); report.archived.storedBytes += stored;
      } catch (error) {
        report.failed.push({ home: unit.home, session: unit.session, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return report;
  }

  /** Upload, verify, then record and remove. Returns the stored bytes, or
   * `false` when the session was used or changed meanwhile. */
  private async archive(unit: LocalSession, usedBefore: number): Promise<number | false> {
    const home = this.homePath(unit.home);
    const organizationId = homeOrganization(unit.home);
    const files: ArchivedHistoryFile[] = [];
    const previous = await this.deps.store.agentHistoryArchive(unit.home, unit.session);
    const id = `ah_${crypto.randomBytes(12).toString('hex')}`;
    let reused = !!previous;
    const hashes = await concurrentMap(unit.files, 4, async (file) => ({ ...file, sha256: await fileSha256(safeJoin(home, file.path)) }));
    if (previous) {
      const before = new Map(previous.files.map((file) => [file.path, file]));
      reused = hashes.length === previous.files.length
        && hashes.every((file) => before.get(file.path)?.sha256 === file.sha256 && before.get(file.path)?.bytes === file.bytes);
    }
    let storedBytes = 0;
    const written: string[] = [];
    if (reused) {
      // Restored and unchanged: the stored copy is still the whole history.
      files.push(...previous!.files.map((file) => ({ ...file, mtimeMs: hashes.find((h) => h.path === file.path)!.mtimeMs })));
      storedBytes = previous!.storedBytes;
    } else {
      const key = await organizationKey(this.deps.broker, organizationId);
      try {
        for (const [index, file] of hashes.entries()) {
          const parts: ArchivedHistoryFile['parts'] = [];
          for await (const [n, plain] of fileParts(safeJoin(home, file.path))) {
            const objectKey = `${HISTORY_PREFIX}/${organizationId}/${id}/${index}-${n}.bin`;
            const sealed = await sealCompressed(key, objectKey, plain);
            written.push(objectKey);
            await this.deps.objects.put(objectKey, sealed, 'application/octet-stream');
            parts.push({ key: objectKey, bytes: sealed.length });
            storedBytes += sealed.length;
          }
          files.push({ path: file.path, bytes: file.bytes, sha256: file.sha256, mtimeMs: file.mtimeMs, parts });
        }
        // Read every part back: nothing local goes before the copy is proven.
        for (const file of files) {
          const hash = crypto.createHash('sha256');
          let bytes = 0;
          for (const part of file.parts) {
            const plain = await openCompressed(key, part.key, await this.deps.objects.get(part.key), HISTORY_PART_BYTES);
            hash.update(plain); bytes += plain.length;
          }
          if (bytes !== file.bytes || hash.digest('hex') !== file.sha256)
            throw new Error(`the stored copy of ${file.path} does not read back as written`);
        }
      } catch (error) {
        await this.discard(written);
        throw error;
      }
    }
    const archive: AgentHistoryArchive = { id: reused ? previous!.id : id, organizationId, home: unit.home, provider: unit.provider,
      session: unit.session, files, bases: unit.bases, bytes: sizeOf(unit), storedBytes, archivedAt: this.now() };
    const aside = path.join(home, ASIDE, archive.id);
    let replaced: AgentHistoryArchive | undefined | false;
    try {
      replaced = await this.deps.store.commitAgentHistoryArchive(archive, usedBefore, () => moveAsideIfUnchanged(home, aside, unit));
    } catch (error) {
      await putBack(home, aside);
      if (!reused) await this.discard(written);
      throw error;
    }
    if (replaced === false) {
      await putBack(home, aside);
      if (!reused) await this.discard(written);
      return false;
    }
    await fs.promises.rm(aside, { recursive: true, force: true });
    await removeEmptySessionDirectories(home, unit);
    if (replaced) await this.discard(replaced.files.flatMap((file) => file.parts.map((part) => part.key)));
    return reused ? 0 : storedBytes;
  }

  /** Files an interrupted archive set aside: gone for good once its record
   * committed (and was not restored since), else put back. */
  async settleSetAside(): Promise<void> {
    for (const home of await this.homes()) {
      const root = path.join(this.deps.root, home, ASIDE);
      for (const entry of await readEntries(root)) {
        if (!entry.isDirectory()) continue;
        const archive = await this.deps.store.agentHistoryArchiveById(entry.name);
        const aside = path.join(root, entry.name);
        if (archive && archive.home === home && archive.restoredAt === undefined) await fs.promises.rm(aside, { recursive: true, force: true });
        else await putBack(path.join(this.deps.root, home), aside);
      }
    }
  }

  private async discard(keys: string[]): Promise<void> {
    for (const key of keys) await this.deps.objects.delete(key).catch(() => undefined);
  }

  // ── The host's histories ───────────────────────────────────────────────────

  private homePath(home: string): string {
    const resolved = path.resolve(this.deps.root, home);
    if (!resolved.startsWith(path.resolve(this.deps.root) + path.sep)) throw new Error(`invalid config home ${home}`);
    return resolved;
  }

  /** Every config home: `<root>/<home>`, `<root>/organizations/<org>/<home>`, `<root>/gateway-homes/<org>/<provider>`. */
  private async homes(): Promise<string[]> {
    const list = async (relative: string) =>
      (await readEntries(path.join(this.deps.root, relative))).filter((e) => e.isDirectory()).map((e) => e.name);
    const homes: string[] = [];
    for (const name of await list('')) {
      if (name === 'organizations' || name === GATEWAY_HOMES) {
        for (const organization of await list(name)) for (const home of await list(path.join(name, organization)))
          homes.push(path.join(name, organization, home));
      } else homes.push(name);
    }
    return homes;
  }

  /** The sessions on the host, grouped by home and session id. Asynchronous
   * on purpose: it runs right after a deploy, when the host's disk is busiest,
   * and its synchronous walk held tavya.io's new app still for 2.3 s (#1897). */
  async localSessions(): Promise<LocalSession[]> {
    const units: LocalSession[] = [];
    for (const home of await this.homes()) {
      const root = path.join(this.deps.root, home);
      const byId = new Map<string, LocalSession>();
      const unit = (provider: 'claude' | 'codex', session: string) => {
        const id = `${provider}:${session}`;
        let found = byId.get(id);
        if (!found) byId.set(id, found = { home, provider, session, files: [], bases: [] });
        return found;
      };
      // Claude: projects/<cwd>/<id>.jsonl and projects/<cwd>/<id>/**.
      const claude: Array<[LocalSession, string]> = [];
      for (const project of await readEntries(path.join(root, 'projects'))) {
        if (!project.isDirectory()) continue;
        const directory = path.join(root, 'projects', project.name);
        for (const entry of await readEntries(directory)) {
          const id = entry.isFile() && entry.name.endsWith('.jsonl') ? entry.name.slice(0, -'.jsonl'.length)
            : entry.isDirectory() ? entry.name : undefined;
          if (!id || !SESSION_ID.test(id)) continue;
          const into = unit('claude', id);
          if (entry.isFile()) claude.push([into, path.join(directory, entry.name)]);
          else for (const file of await walkFiles(path.join(directory, entry.name))) claude.push([into, file]);
        }
      }
      // Codex: rollouts named by their thread id, active or archived.
      const codex: Array<[LocalSession, string]> = [];
      for (const top of ['sessions', 'archived_sessions'])
        for (const file of await walkFiles(path.join(root, top))) {
          const id = CODEX_ID.exec(path.basename(file))?.[1];
          if (id) codex.push([unit('codex', id), file]);
        }
      const measured = await concurrentMap([...claude, ...codex], SCAN_CONCURRENCY, async ([into, file]) => {
        const stat = await fs.promises.lstat(file).catch(() => undefined);
        const base = into.provider === 'codex' && stat?.isFile() ? await codexBase(file) : undefined;
        return { into, file, stat, base };
      });
      // In walk order, as before: a session's files keep their order.
      for (const { into, file, stat, base } of measured) {
        if (stat?.isFile() && !file.endsWith('.karmax-tmp'))
          into.files.push({ path: path.relative(root, file), bytes: stat.size, mtimeMs: Math.floor(stat.mtimeMs) });
        if (base && !into.bases.includes(base)) into.bases.push(base);
      }
      // A Claude session directory without its transcript is not a session to move.
      units.push(...[...byId.values()].filter((each) => each.files.length
        && (each.provider === 'codex' || each.files.some((file) => file.path.endsWith(`${each.session}.jsonl`)))));
    }
    return units;
  }
}

/** The organization a config home belongs to (its key seals the archive). */
export function homeOrganization(home: string): string {
  const parts = home.split(/[\\/]/);
  return parts[0] === 'organizations' || parts[0] === GATEWAY_HOMES ? parts[1]! : 'org_personal';
}

function safeJoin(home: string, relative: string): string {
  const parts = relative.split(/[\\/]/);
  if (!['projects', 'sessions', 'archived_sessions'].includes(parts[0]!) || parts.some((part) => !part || part === '.' || part === '..'))
    throw new Error(`invalid history path ${relative}`);
  return path.join(home, ...parts);
}

const sizeOf = (unit: LocalSession) => unit.files.reduce((sum, file) => sum + file.bytes, 0);
const newest = (unit: LocalSession) => Math.max(...unit.files.map((file) => file.mtimeMs));

async function readEntries(directory: string): Promise<fs.Dirent[]> {
  try { return await fs.promises.readdir(directory, { withFileTypes: true }); } catch { return []; }
}

/** Every file under `directory`, depth first in directory order. */
async function walkFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readEntries(directory)) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walkFiles(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

async function fileSha256(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  const handle = await fs.promises.open(file, 'r');
  try {
    const buffer = Buffer.alloc(4 * 1024 * 1024);
    for (let bytes; (bytes = (await handle.read(buffer, 0, buffer.length, null)).bytesRead) > 0;) hash.update(buffer.subarray(0, bytes));
  } finally { await handle.close(); }
  return hash.digest('hex');
}

async function* fileParts(file: string): AsyncGenerator<[number, Buffer]> {
  const handle = await fs.promises.open(file, 'r');
  try {
    for (let n = 0; ; n++) {
      const buffer = Buffer.alloc(HISTORY_PART_BYTES);
      let filled = 0;
      for (let bytes; filled < buffer.length && (bytes = (await handle.read(buffer, filled, buffer.length - filled, null)).bytesRead) > 0;) filled += bytes;
      if (filled === 0 && n > 0) return;
      yield [n, buffer.subarray(0, filled)];
      if (filled < buffer.length) return;
    }
  } finally { await handle.close(); }
}

/** A Codex rollout's `history_base` thread, from its first line. */
async function codexBase(file: string): Promise<string | undefined> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(file, 'r');
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead: bytes } = await handle.read(buffer, 0, buffer.length, 0);
    const line = buffer.subarray(0, bytes);
    const end = line.indexOf(10);
    const record = JSON.parse(line.subarray(0, end < 0 ? bytes : end).toString('utf8'));
    const base = record?.type === 'session_meta' ? record.payload?.history_base?.thread_id : undefined;
    return typeof base === 'string' && SESSION_ID.test(base) ? base : undefined;
  } catch { return undefined; } finally { await handle?.close(); }
}

/** Where an archive sets a session's files aside until its record commits. */
const ASIDE = '.karmax-archived';

/** Move the session's files aside, keeping their paths, if every one is
 * still as it was measured (size and modification time). */
function moveAsideIfUnchanged(home: string, aside: string, unit: LocalSession): boolean {
  for (const file of unit.files) {
    const stat = fs.statSync(safeJoin(home, file.path), { throwIfNoEntry: false });
    if (!stat || stat.size !== file.bytes || Math.floor(stat.mtimeMs) !== file.mtimeMs) return false;
  }
  for (const file of unit.files) {
    const target = path.join(aside, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.renameSync(safeJoin(home, file.path), target);
  }
  return true;
}

/** Put set-aside files back where they were, unless a copy is there again. */
async function putBack(home: string, aside: string): Promise<void> {
  for (const file of await walkFiles(aside)) {
    const target = safeJoin(home, path.relative(aside, file));
    if (await exists(target)) continue;
    await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fs.promises.rename(file, target);
  }
  await fs.promises.rm(aside, { recursive: true, force: true });
}

/** A Claude session's `projects/<cwd>/<id>/` directory, once empty. */
async function removeEmptySessionDirectories(home: string, unit: LocalSession): Promise<void> {
  if (unit.provider !== 'claude') return;
  for (const file of unit.files) {
    const parts = file.path.split(/[\\/]/);
    if (parts.length <= 3) continue;
    const directory = path.join(home, ...parts.slice(0, 3));
    if (await exists(directory) && (await walkFiles(directory)).length === 0) await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

const exists = (target: string) => fs.promises.access(target).then(() => true, () => false);
