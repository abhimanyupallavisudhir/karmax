import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AgentSpec, Message, Provider } from '../domain/types.js';
import { forkSourceRole } from '../domain/forks.js';
import type { Store } from '../store/db.js';
import type { TurnCommit } from '../world/fork.js';
import { worldRepos, worldRepoSource, type World } from '../world/types.js';
import { cutClaudeTranscript } from './claude-history.js';
import { cutMessagesSession, isMessagesSession, lastMessagesPoint } from './messages-session.js';
import { prepareCodexHistory, selectCodexHistoryCopy, validCodexSessionId } from './codex-history.js';
import { localCodexCopies, localCodexFiles, publishLocalCodexHistory } from './codex-history-files.js';
import { claudeCwdSlug, findProviderSession } from './fork.js';
import { localProviderCli } from './provider-cli.js';
import { acpHomeEnv } from './provider-registry.js';
import { formatSize, readStoredSession, saveSessionContent, SESSION_CUT_BYTES, storedSession } from './session-store.js';
import { validAcpSessionId } from './remote-process.js';
import { SessionCutError, cutOpenCodeSession, cutSessionId, lastSessionPoint } from './session-cut.js';

/** What a turn left behind, kept under the turn's id, which its reply names
 * (`Message.sourceActivity.turnId`): where its session and code stood. */
export interface TurnEnd {
  provider: Provider;
  model?: string;
  effort?: AgentSpec['effort'];
  /** The Responses loop's last response id; the Messages loop's session (messages-session.ts). */
  session?: string;
  home?: string;
  /** The last record the harness wrote (`lastSessionPoint`). */
  point?: string;
  /** Every checkout's commit, when none had anything uncommitted. */
  commits?: TurnCommit[];
  endedAt: number;
}

/** Deleted with the task (Store's task deletion lists the prefix). */
const turnEndKey = (taskId: string, participant: string, turnId: string) => `turnend:${taskId}:${participant}:${turnId}`;

export async function saveTurnEnd(store: Pick<Store, 'kvSet'>, taskId: string, participant: string, turnId: string, end: TurnEnd): Promise<void> {
  await store.kvSet(turnEndKey(taskId, participant, turnId), JSON.stringify(end));
}

export async function readTurnEnd(store: Pick<Store, 'kvGet'>, taskId: string, participant: string, message: Message | undefined): Promise<TurnEnd | undefined> {
  const turnId = message?.sourceActivity?.turnId;
  const saved = turnId ? await store.kvGet(turnEndKey(taskId, participant, turnId)) : undefined;
  try { return saved ? JSON.parse(saved) : undefined; } catch { return undefined; }
}

/** The agent that ran `last`'s turn: as the turn recorded it, else as the
 * agent's session now says. Only it can take that turn's session as it is. */
export async function turnAgent(store: Pick<Store, 'kvGet'>, taskId: string, participant: string,
  last: Message | undefined): Promise<Pick<AgentSpec, 'provider' | 'model' | 'effort'> | undefined> {
  let ran: Partial<TurnEnd> | undefined = await readTurnEnd(store, taskId, participant, last);
  if (!ran) {
    const meta = await store.kvGet(`sessionmeta:${taskId}:${participant}`);
    try { ran = meta ? JSON.parse(meta) : undefined; } catch { /* legacy metadata */ }
  }
  return ran?.provider ? { provider: ran.provider, ...(ran.model ? { model: ran.model } : {}), ...(ran.effort ? { effort: ran.effort } : {}) } : undefined;
}

/** The agent that last ran the session a fork of `resumeFrom` reads, as its
 * session records it (`turnAgent`): what a fork naming no model runs on
 * (`inheritForkAgent`). A Reviewer's session belongs to its task's first attempt. */
export async function forkSourceRan(store: Pick<Store, 'kvGet' | 'getTask'>, resumeFrom: { taskId?: string; role?: string } | undefined,
  role: string): Promise<Pick<AgentSpec, 'provider' | 'model' | 'effort'> | undefined> {
  if (!resumeFrom?.taskId) return undefined;
  const sourceRole = forkSourceRole(resumeFrom, role);
  const sessionTask = sourceRole === 'confirm' ? (await store.getTask(resumeFrom.taskId))?.intentId ?? resumeFrom.taskId : resumeFrom.taskId;
  return turnAgent(store, sessionTask, sourceRole, undefined);
}

/** How much of a history's end is read for its newest record. */
const TAIL_BYTES = 8 * 1024 * 1024;

/** Where the host's copy of a session stands now that its turn has ended.
 * `said` is the turn's last message: saving a cloud session to the host is
 * best effort, and a copy without it is from before this turn. */
export function currentSessionPoint(provider: Provider, session: string, home: string | undefined, said: string): string | undefined {
  const pointIn = (content: Buffer) => content.includes(said) ? lastSessionPoint(provider, content) : undefined;
  // The Messages loop writes its session on this host as the turn ends: its last turn end.
  if (provider === 'claude' && isMessagesSession(session)) return lastMessagesPoint(session);
  try {
    if (provider === 'opencode') {
      // The copy's meta, never its body (it can be hundreds of MB): the ids of
      // its last turn and of its last message, recorded as it was saved.
      const stored = storedSession(provider, session);
      return stored?.tail?.includes(said) ? stored.lastPoint : undefined;
    }
    const file = provider === 'claude' ? findProviderSession({ provider, session, srcHome: home ?? path.join(os.homedir(), '.claude') })
      : provider === 'codex' && validCodexSessionId(session)
        ? localCodexFiles(home ?? path.join(os.homedir(), '.codex')).filter((candidate) => candidate.endsWith(`${session}.jsonl`))
          .sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)[0]
        : undefined;
    return file && pointIn(readTail(file));
  } catch { return undefined; }
}

function readTail(file: string): Buffer {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES));
    fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer;
  } finally { fs.closeSync(fd); }
}

/** Every checkout's commit, or undefined when one has uncommitted changes (the
 * commits are then not all there was) or cannot be read. */
export async function turnCommits(world: World): Promise<TurnCommit[] | undefined> {
  const commits = await Promise.all(worldRepos(world.handle).map(async (repo) => {
    const read = await world.exec('sh', ['-c', 'git rev-parse HEAD && git status --porcelain | head -n 1'], { cwd: repo.root, timeoutMs: 20_000 });
    const [sha, changed] = read.stdout.trim().split('\n');
    return read.code === 0 && /^[0-9a-f]{40,64}$/.test(sha ?? '') && !changed
      ? { source: worldRepoSource(repo), name: repo.name, sha: sha! } : undefined;
  }));
  return commits.length && commits.every((commit) => commit) ? commits as TurnCommit[] : undefined;
}

/**
 * Put the session as it was at the end of `last`'s turn where this turn's
 * harness finds it, under a new id, and return that id to fork natively. The
 * turn's own record says where it ended; a turn from before they were kept is
 * found by the message its reply came from. Undefined: this session cannot be
 * cut there (an agent whose sessions cannot be, or a history that is gone), so
 * the fork starts from the conversation's text. Never from the whole session.
 */
export async function materializeForkAt(opts: { provider: Provider; last: Message; end?: TurnEnd;
  /** The agent's current session, which keeps its records when it was rewritten under a new id. */
  session?: string; srcHome?: string; forkHome: string; worldPath: string; remote: boolean;
  /** The task and agent forking: a retry makes the same copy. */
  seed: string;
  /** The fork's Claude runs on an API key (the Messages loop), which continues
   * only its own sessions; Claude Code only its own. */
  messagesApi?: boolean }): Promise<{ session: string } | { reason: string }> {
  const points = [
    ...(opts.end?.point ? [{ through: opts.end.point, exact: true }] : []),
    ...(opts.last.sourceActivity?.id ? [{ through: opts.last.sourceActivity.id, exact: false }] : []),
  ];
  const sessions = [...new Set([opts.end?.session, opts.session])].filter((id): id is string => !!id);
  if (!points.length || !sessions.length) return { reason: 'no record of that turn' };
  let reason = 'its history is not kept';
  for (const session of sessions) for (const point of points) {
    try {
      const cut = await cutInto({ ...opts, session, srcHome: opts.end?.home || opts.srcHome, ...point });
      if (cut) return { session: cut };
    } catch (error) {
      if (!(error instanceof SessionCutError)) throw error;
      reason = error.message;
    }
  }
  return { reason };
}

async function cutInto(opts: { provider: Provider; session: string; srcHome?: string; forkHome: string; worldPath: string;
  remote: boolean; seed: string; through: string; exact: boolean; messagesApi?: boolean }): Promise<string | undefined> {
  if (opts.provider === 'claude' && isMessagesSession(opts.session) !== !!opts.messagesApi) throw new SessionCutError(opts.messagesApi
    ? 'it was a Claude Code session, and this agent runs on an API key' : 'it was on an API key, and this agent runs on a Claude login');
  // Its turn ends are its points: only an exact one is found.
  if (opts.provider === 'claude' && isMessagesSession(opts.session)) return cutMessagesSession(opts.session, opts.through, opts.seed);
  if (opts.provider === 'claude') {
    const file = findProviderSession({ provider: 'claude', session: opts.session, srcHome: opts.srcHome, forkHome: opts.forkHome });
    if (!file) return undefined;
    const next = cutSessionId(opts.seed, opts.session, opts.through);
    await cutClaudeTranscript(file, path.join(opts.forkHome, 'projects', claudeCwdSlug(opts.worldPath), `${next}.jsonl`), { ...opts, next });
    return next;
  }
  if (opts.provider === 'codex') {
    const homes = [...new Set([opts.forkHome, opts.srcHome].filter((home): home is string => !!home))];
    const copies = (id: string) => homes.flatMap((home) => localCodexCopies(home, id));
    if (!validCodexSessionId(opts.session) || !copies(opts.session).length) return undefined;
    const cut = await prepareCodexHistory(opts.session, async (id) => selectCodexHistoryCopy(copies(id), id), { through: opts.through });
    publishLocalCodexHistory(opts.forkHome, { file: cut!.filename, content: cut!.content }, cut!.session);
    return cut!.session;
  }
  // Freehand's model edits its own context, and a later edit may hold what
  // came after the message (its own rewind keeps such edits): never cut.
  if (opts.provider === 'freehand') throw new SessionCutError('Freehand edits its own context, so an earlier point of it is not kept');
  if (opts.provider !== 'opencode' || !validAcpSessionId(opts.session)) return undefined;
  // A cloud world's sessions are kept as exports. In a world on this machine
  // OpenCode keeps them in a database of its own; a cloud turn's control plane
  // holds none, and never runs an agent's program to look.
  // The cut rewrites the session's ids, so it reads the session whole: only
  // up to SESSION_CUT_BYTES. A fork from the latest point reads nothing here.
  const stored = storedSession('opencode', opts.session);
  if (stored && stored.bytes > SESSION_CUT_BYTES)
    throw new SessionCutError(`its session is ${formatSize(stored.bytes)}, too large to fork at an earlier point (at most ${formatSize(SESSION_CUT_BYTES)}); `
      + 'fork it as a new task from its latest point instead, which works at any size');
  const exported = stored ? await readStoredSession(stored, SESSION_CUT_BYTES)
    : opts.remote ? undefined : await exportLocalOpenCodeSession(opts.srcHome, opts.session);
  if (!exported) return undefined;
  const cut = cutOpenCodeSession(exported, opts);
  if (opts.remote) {
    await saveSessionContent('opencode', cut.session, cut.content);
    return cut.session;
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-session-'));
  try {
    const file = path.join(directory, `${cut.session}.json`);
    fs.writeFileSync(file, cut.content, { mode: 0o600 });
    await openCode(opts.forkHome, ['import', file], opts.worldPath);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  return cut.session;
}

const run = promisify(execFile);

function openCode(home: string | undefined, args: string[], cwd?: string) {
  return run(process.env.KARMAX_OPENCODE_CMD ?? localProviderCli('opencode'), args, {
    ...(cwd ? { cwd } : {}), maxBuffer: 256 * 1024 * 1024, timeout: 120_000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, OPENCODE_DISABLE_AUTOUPDATE: '1',
      // Without a login's home, this machine's own (sessionmeta keeps '').
      ...(home && fs.existsSync(path.join(home, 'data')) ? acpHomeEnv('opencode', home)
        : process.env.XDG_DATA_HOME ? { XDG_DATA_HOME: process.env.XDG_DATA_HOME } : {}) } });
}

/** A session of this machine's OpenCode, as `opencode export` prints it. */
export async function exportLocalOpenCodeSession(home: string | undefined, session: string): Promise<Buffer | undefined> {
  if (!validAcpSessionId(session)) return undefined;
  try { return Buffer.from((await openCode(home, ['export', session])).stdout); } catch { return undefined; }
}
