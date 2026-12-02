/**
 * Agent diagnostics: what a task's agents left in their homes in its world —
 * startup journals, process records, the boot they ran in, the tail of their
 * stderr and of the memory guard's log — read by one fixed program, so that
 * finding why an agent died needs `diagnostic:read`, not the `task:edit` that
 * `tavya exec` (any command) needs (GET /api/tasks/:id/agent-diagnostics,
 * `tavya diagnose`, wiki ops/diagnostics).
 *
 * The world is the agent's own: anything in it may be planted (a symlink from
 * `agent-stderr.log` to `.credentials.json`, a FIFO, a forged log). So the
 * reader takes only file names of the shapes tavya writes, opens nothing
 * through a symlink, reads only a bounded tail of regular files, and the
 * control plane keeps only well-formed fields of what it returns, with every
 * free-text line redacted ({@link redactDiagnosticText}).
 */
import { scrubSecrets } from '../platform/error-reports.js';
import type { World } from '../world/types.js';
import { agentRecordId, LEGACY_PID_FILE, REMOTE_ROOT } from './remote-process.js';

/** How much is read. A startup journal is a dozen short lines, so it is read
 * whole; stderr is a tail; a home that holds more of a kind than is shown
 * says how many it holds (`counts`). */
export const AGENT_DIAGNOSTICS_LIMITS = {
  /** Agent homes, those written most recently first. */
  homes: 8,
  /** Process records per home. */
  pidfiles: 16,
  /** Startup journals per home (newest first), each its last lines. */
  journals: 5, journalLines: 50, journalBytes: 4 * 1024,
  /** stderr logs per home (newest first), each its last lines. */
  stderrLogs: 3, tailLines: 200, tailBytes: 16 * 1024,
  /** The world's memory-guard.log. */
  guardLines: 50, guardBytes: 8 * 1024,
} as const;

/** The most the reader may print; anything larger is not its output. */
const MAX_READER_OUTPUT = 4 * 1024 * 1024;

/** The one program the diagnostics run in a world (`node -e`), given only the
 * world root, tavya's agent folder and the limits above. Never a command from
 * the request. */
export const AGENT_DIAGNOSTICS_READER = [
  "const fs = require('fs'), path = require('path');",
  'const [root, rel, L] = JSON.parse(process.argv[1]);',
  'const C = fs.constants;',
  'const out = { bootId: null, homes: [], homesFound: 0, memoryGuard: null };',
  // A bounded tail of a regular file, never through a symlink, never blocking on a FIFO.
  'const read = (file, max, lines) => {',
  '  let fd; try { fd = fs.openSync(file, C.O_RDONLY | (C.O_NOFOLLOW || 0) | (C.O_NONBLOCK || 0)); } catch (e) { return null; }',
  '  try {',
  '    const st = fs.fstatSync(fd); if (!st.isFile()) return null;',
  '    const start = Math.max(0, st.size - max); const buf = Buffer.alloc(st.size - start);',
  '    const n = fs.readSync(fd, buf, 0, buf.length, start);',
  "    let parts = buf.subarray(0, n).toString('utf8').split('\\n');",
  "    if (start > 0) parts.shift(); if (parts.length && parts[parts.length - 1] === '') parts.pop();",
  '    const cut = parts.length > lines; if (cut) parts = parts.slice(-lines);',
  '    return { bytes: st.size, modifiedAt: Math.floor(st.mtimeMs), truncated: start > 0 || cut, lines: parts };',
  '  } catch (e) { return null; } finally { fs.closeSync(fd); }',
  '};',
  'const isDir = (p) => { try { return fs.lstatSync(p).isDirectory(); } catch (e) { return false; } };',
  'const list = (p) => { try { return fs.readdirSync(p, { withFileTypes: true }); } catch (e) { return []; } };',
  'const mtime = (p) => { try { const s = fs.lstatSync(p); return s.isFile() ? s.mtimeMs : -1; } catch (e) { return -1; } };',
  // The same identity a launcher records: boot id and the process's start time.
  "const identity = (pid) => { try { const s = fs.readFileSync('/proc/' + pid + '/stat', 'utf8'); const f = s.slice(s.lastIndexOf(') ') + 2).split(' '); return out.bootId && f[19] ? out.bootId + ':' + f[19] : null; } catch (e) { return null; } };",
  "try { out.bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch (e) {}",
  'const PID = /^karmax-agent(-[0-9a-f]{16})?\\.pid$/;',
  'const ERR = /^agent-stderr(-[0-9a-f]{16}|-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})?\\.log$/;',
  'const JOURNAL = /^startup-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\\.log$/;',
  "const segments = rel.split('/'); let at = root, real = true;",
  'for (const segment of segments) { at = path.join(at, segment); if (!isDir(at)) { real = false; break; } }',
  'if (real) {',
  '  const base = at, homes = [];',
  '  for (const provider of list(base)) {',
  '    if (!provider.isDirectory()) continue;',
  '    for (const home of list(path.join(base, provider.name))) {',
  '      if (!home.isDirectory()) continue;',
  '      const dir = path.join(base, provider.name, home.name);',
  '      const files = list(dir).filter((e) => e.isFile() && (PID.test(e.name) || ERR.test(e.name) || JOURNAL.test(e.name)))',
  '        .map((e) => ({ name: e.name, at: mtime(path.join(dir, e.name)) })).sort((a, b) => b.at - a.at);',
  '      if (files.length) homes.push({ provider: provider.name, home: home.name, dir, files });',
  '    }',
  '  }',
  '  homes.sort((a, b) => b.files[0].at - a.files[0].at); out.homesFound = homes.length;',
  '  for (const h of homes.slice(0, L.homes)) {',
  '    const of = (re) => h.files.filter((f) => re.test(f.name));',
  '    out.homes.push({ provider: h.provider, home: h.home,',
  '      counts: { pidfiles: of(PID).length, journals: of(JOURNAL).length, stderr: of(ERR).length },',
  "      pidfiles: of(PID).slice(0, L.pidfiles).map((f) => { const r = read(path.join(h.dir, f.name), 512, 4); const pid = r && r.lines.length ? Number(r.lines[0].split(' ')[0]) : NaN;",
  '        return { name: f.name, read: r, current: Number.isInteger(pid) && pid > 0 ? identity(pid) : null }; }),',
  '      journals: of(JOURNAL).slice(0, L.journals).map((f) => ({ name: f.name, read: read(path.join(h.dir, f.name), L.journalBytes, L.journalLines) })),',
  '      stderr: of(ERR).slice(0, L.stderrLogs).map((f) => ({ name: f.name, read: read(path.join(h.dir, f.name), L.tailBytes, L.tailLines) })) });',
  '  }',
  "  const guardPid = read(path.join(base, 'memory-guard.pid'), 64, 1); const gpid = guardPid && guardPid.lines.length ? Number(guardPid.lines[0]) : NaN;",
  "  let running = false; if (Number.isInteger(gpid) && gpid > 0) { try { running = fs.readFileSync('/proc/' + gpid + '/cmdline', 'utf8').includes('memory-guard.sh'); } catch (e) {} }",
  "  out.memoryGuard = { running, log: read(path.join(base, 'memory-guard.log'), L.guardBytes, L.guardLines) };",
  '}',
  'process.stdout.write(JSON.stringify(out));',
].join('\n');

/** The exact call the diagnostics make into a world: nothing else ever runs. */
export function agentDiagnosticsCommand(root: string): { cmd: string; args: string[] } {
  return { cmd: 'node', args: ['-e', AGENT_DIAGNOSTICS_READER, JSON.stringify([root, REMOTE_ROOT, AGENT_DIAGNOSTICS_LIMITS])] };
}

export interface DiagnosticLog {
  file: string;
  bytes: number;
  modifiedAt: number;
  /** Older lines were left out (see {@link AGENT_DIAGNOSTICS_LIMITS}). */
  truncated: boolean;
  lines: string[];
}

export interface AgentProcessRecord {
  file: string;
  /** `<task id>:<participant>` when it is one of the world's known agents. */
  agent?: string;
  /** The shared record of releases before per-agent records (an orphan if it still runs). */
  legacy?: true;
  pid?: number;
  /** When the control plane launched it (ms). */
  launchedAt?: number;
  /** The boot it was recorded in, and whether that is the world's current boot. */
  bootId?: string;
  sameBoot?: boolean;
  /** That very process (pid, boot and start time) still runs. */
  running: boolean;
}

export interface StartupJournalEntry { phase: string; pid?: number; at?: number; exitCode?: number | null; code?: string; child?: number }

export interface StartupJournal {
  file: string;
  bytes: number;
  modifiedAt: number;
  truncated: boolean;
  entries: StartupJournalEntry[];
  /** Lines that were not a journal entry tavya writes, left out. */
  omitted?: number;
}

export interface AgentHomeDiagnostics {
  /** World-relative, e.g. `.karmax-injection/agent/claude/3c16…`. */
  path: string;
  provider: string;
  processes: AgentProcessRecord[];
  startupJournals: StartupJournal[];
  stderr: Array<DiagnosticLog & { agent?: string; legacy?: true }>;
  /** How many of each the home holds (more than shown when over the limits). */
  counts: { processes: number; startupJournals: number; stderr: number };
}

export interface AgentDiagnostics {
  taskId: string;
  world: { id: string; kind: string; state: 'running' };
  readAt: number;
  /** The world's current boot (/proc/sys/kernel/random/boot_id). */
  bootId?: string;
  homes: AgentHomeDiagnostics[];
  /** Homes found; only the newest {@link AGENT_DIAGNOSTICS_LIMITS}.homes are shown. */
  homesFound: number;
  memoryGuard?: { running: boolean; log?: DiagnosticLog };
  limits: typeof AGENT_DIAGNOSTICS_LIMITS;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SEGMENT = /^[A-Za-z0-9._-]{1,64}$/;
const RECORD_ID = /-([0-9a-f]{16})\.(?:pid|log)$/;
/** An environment assignment or JSON field whose name says it holds a secret. */
const SECRET_NAME = String.raw`[A-Za-z0-9_.-]*(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API[_-]?KEY|_KEY|CREDENTIAL|COOKIE|AUTHORIZATION)[A-Za-z0-9_.-]*`;
// Eight characters or more: a secret is long, a count (`input_tokens: 1234`) is not.
const SECRET_ASSIGNMENT = new RegExp(String.raw`\b(${SECRET_NAME})(\s*[=:]\s*)("?)[^\s"',;]{8,}`, 'gi');
const SECRET_JSON_FIELD = new RegExp(String.raw`("${SECRET_NAME}"\s*:\s*")[^"]*`, 'gi');
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
// eslint-disable-next-line no-control-regex
const TERMINAL_CONTROL = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[\u0000-\u0008\u000b-\u001f\u007f\u009b]/g;

/**
 * Free text from a world, made safe to show: what the task itself received
 * (`scrub`, its TaskSecrets), recognisable credentials, anything assigned to a
 * name that says it is a secret (an environment dump, a JSON token field) and
 * JWTs are redacted, and terminal control sequences are removed (a log must
 * not drive the reader's terminal).
 */
export function redactDiagnosticText(text: string, scrub: (text: string) => string = (value) => value): string {
  return scrubSecrets(scrub(text.replace(TERMINAL_CONTROL, '')))
    .replace(JWT, '[redacted]')
    .replace(SECRET_JSON_FIELD, '$1[redacted]')
    .replace(SECRET_ASSIGNMENT, (_match, name: string, separator: string, quote: string) => `${name}${separator}${quote}[redacted]`);
}

/** The participants an agent's files may be named for (`<task id>:<key>`)
 * besides those a task's view lists: every role, and numbered agents. */
export const AGENT_DIAGNOSTIC_ROLES: readonly string[] = ['do', 'merge', 'resolve', 'confirm', 'responder',
  ...Array.from({ length: 8 }, (_, at) => `agent-${at + 2}`), ...Array.from({ length: 4 }, (_, at) => `confirm-${at + 2}`)];

/** The agents that may have worked in a world, by the id their files carry. */
export function agentLabels(agents: Iterable<string>): Map<string, string> {
  const labels = new Map<string, string>();
  for (const agent of agents) labels.set(agentRecordId(agent), agent);
  return labels;
}

/** Read the agent diagnostics of a running world: one run of the fixed
 * reader, shaped and redacted here. */
export async function readAgentDiagnostics(world: World, options: {
  taskId: string;
  /** Known agents (`<task id>:<participant>`), to name process records. */
  agents?: Iterable<string>;
  scrub?: (text: string) => string;
  now?: number;
}): Promise<AgentDiagnostics> {
  const { cmd, args } = agentDiagnosticsCommand(world.handle.root);
  const result = await world.exec(cmd, args, { cwd: world.handle.root, timeoutMs: 30_000 });
  if (result.code !== 0) throw new Error(`could not read the world's agent diagnostics: ${redactDiagnosticText(firstLine(result.stderr || result.stdout), options.scrub)}`);
  if (result.stdout.length > MAX_READER_OUTPUT) throw new Error("the world's agent diagnostics were larger than they can be");
  let raw: unknown;
  try { raw = JSON.parse(result.stdout); } catch { throw new Error("the world's agent diagnostics were not readable"); }
  return shapeAgentDiagnostics(raw, { ...options, world });
}

/** Keep only well-formed fields of what the reader printed (it ran in a world
 * the agent controls), with names attached and free text redacted. */
export function shapeAgentDiagnostics(raw: unknown, options: { taskId: string; world: Pick<World, 'handle'>;
  agents?: Iterable<string>; scrub?: (text: string) => string; now?: number }): AgentDiagnostics {
  const labels = agentLabels(options.agents ?? []);
  const redact = (text: string) => redactDiagnosticText(text, options.scrub);
  const input = record(raw);
  const bootId = typeof input.bootId === 'string' && UUID.test(input.bootId) ? input.bootId : undefined;
  const homes: AgentHomeDiagnostics[] = [];
  for (const home of array(input.homes).slice(0, AGENT_DIAGNOSTICS_LIMITS.homes).map(record)) {
    if (typeof home.provider !== 'string' || !SEGMENT.test(home.provider) || typeof home.home !== 'string' || !SEGMENT.test(home.home)) continue;
    const counts = record(home.counts);
    const owner = (file: string) => {
      const id = RECORD_ID.exec(file)?.[1];
      const agent = id ? labels.get(id) : undefined;
      return agent ? { agent } : {};
    };
    const processes = array(home.pidfiles).slice(0, AGENT_DIAGNOSTICS_LIMITS.pidfiles).map(record).flatMap((entry): AgentProcessRecord[] => {
      if (typeof entry.name !== 'string' || !/^karmax-agent(?:-[0-9a-f]{16})?\.pid$/.test(entry.name)) return [];
      const line = String(array(record(entry.read).lines)[0] ?? '').trim();
      const [pid, launched, identity] = line.split(/\s+/);
      const recorded = identity && /^[0-9a-f-]{36}:\d+$/.test(identity) ? identity : undefined;
      const current = typeof entry.current === 'string' ? entry.current : undefined;
      const recordedBoot = recorded?.split(':')[0];
      return [{ file: entry.name, ...owner(entry.name), ...(entry.name === LEGACY_PID_FILE ? { legacy: true as const } : {}),
        ...(pid && /^\d{1,10}$/.test(pid) ? { pid: Number(pid) } : {}),
        ...(launched && /^\d{10,16}$/.test(launched) ? { launchedAt: Number(launched) } : {}),
        ...(recordedBoot ? { bootId: recordedBoot, ...(bootId ? { sameBoot: recordedBoot === bootId } : {}) } : {}),
        running: !!recorded && current === recorded }];
    });
    const startupJournals = array(home.journals).slice(0, AGENT_DIAGNOSTICS_LIMITS.journals).map(record).flatMap((entry): StartupJournal[] => {
      const read = record(entry.read);
      if (typeof entry.name !== 'string' || !/^startup-[0-9a-f-]{36}\.log$/.test(entry.name) || !Array.isArray(read.lines)) return [];
      const entries: StartupJournalEntry[] = [];
      let omitted = 0;
      for (const line of read.lines.slice(-AGENT_DIAGNOSTICS_LIMITS.journalLines)) {
        const parsed = journalEntry(line);
        if (parsed) entries.push(parsed); else omitted++;
      }
      return [{ file: entry.name, ...fileFacts(read), entries, ...(omitted ? { omitted } : {}) }];
    });
    const stderr = array(home.stderr).slice(0, AGENT_DIAGNOSTICS_LIMITS.stderrLogs).map(record).flatMap((entry) => {
      const read = record(entry.read);
      if (typeof entry.name !== 'string' || !/^agent-stderr(?:-[0-9a-f-]{16,36})?\.log$/.test(entry.name) || !Array.isArray(read.lines)) return [];
      return [{ file: entry.name, ...owner(entry.name), ...(entry.name === 'agent-stderr.log' ? { legacy: true as const } : {}),
        ...logOf(read, AGENT_DIAGNOSTICS_LIMITS.tailLines, redact) }];
    });
    homes.push({ path: `${REMOTE_ROOT}/${home.provider}/${home.home}`, provider: home.provider, processes, startupJournals, stderr,
      counts: { processes: count(counts.pidfiles, processes.length), startupJournals: count(counts.journals, startupJournals.length),
        stderr: count(counts.stderr, stderr.length) } });
  }
  const guard = input.memoryGuard === null || input.memoryGuard === undefined ? undefined : record(input.memoryGuard);
  const guardLog = guard && Array.isArray(record(guard.log).lines) ? { file: `${REMOTE_ROOT}/memory-guard.log`,
    ...logOf(record(guard.log), AGENT_DIAGNOSTICS_LIMITS.guardLines, redact) } : undefined;
  return {
    taskId: options.taskId,
    world: { id: options.world.handle.id, kind: options.world.handle.kind, state: 'running' },
    readAt: options.now ?? Date.now(),
    ...(bootId ? { bootId } : {}),
    homes,
    homesFound: count(input.homesFound, homes.length),
    ...(guard ? { memoryGuard: { running: guard.running === true, ...(guardLog ? { log: guardLog } : {}) } } : {}),
    limits: AGENT_DIAGNOSTICS_LIMITS,
  };
}

/** A line of a startup journal, as the launcher and relays write it (constant
 * phase labels, numbers, an error code), or nothing. */
function journalEntry(line: unknown): StartupJournalEntry | undefined {
  if (typeof line !== 'string' || line.length > 512) return undefined;
  let value: Record<string, unknown>;
  try { value = record(JSON.parse(line)); } catch { return undefined; }
  if (typeof value.phase !== 'string' || !/^[a-z][a-z-]{0,47}$/.test(value.phase)) return undefined;
  const int = (key: string) => Number.isSafeInteger(value[key]) ? { [key]: value[key] as number } : {};
  return { phase: value.phase, ...int('pid'), ...int('at'), ...int('child'),
    ...(value.exitCode === null ? { exitCode: null } : int('exitCode')),
    ...(typeof value.code === 'string' && /^[A-Z][A-Z0-9_]{0,39}$/.test(value.code) ? { code: value.code } : {}) };
}

function logOf(read: Record<string, unknown>, maxLines: number, redact: (text: string) => string): Omit<DiagnosticLog, 'file'> {
  const lines = (read.lines as unknown[]).slice(-maxLines).map((line) => redact(String(line)).slice(0, 4096));
  return { ...fileFacts(read), lines };
}

function fileFacts(read: Record<string, unknown>): { bytes: number; modifiedAt: number; truncated: boolean } {
  return { bytes: count(read.bytes, 0), modifiedAt: count(read.modifiedAt, 0), truncated: read.truncated === true };
}

function count(value: unknown, fallback: number): number {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : fallback;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function array(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }

function firstLine(text: string): string { return text.trim().split('\n')[0]?.slice(0, 300) ?? ''; }
