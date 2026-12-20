import { spawn } from 'node:child_process';

/**
 * When each entry of a Git folder last changed (wiki features/project-files
 * § Columns, sort and views): the commit time of the newest commit, reachable
 * from the commit shown, that touched it.
 *
 * One `git log --name-only` walks the folder's history newest first and stops
 * as soon as every entry has a date, after `maxCommits` commits, or after
 * `budgetMs`; whatever it has not reached by then stays undated. Never one
 * command per file.
 *
 * A listing never waits long for it: `of` answers after at most `waitMs` with
 * the dates found so far and whether the walk is complete; on a mirror that
 * outlives the listing the walk goes on in the background (holding the mirror,
 * at most `concurrency` at once) and its result is kept. A scratch mirror
 * (none outlives the listing) gets the same `waitMs`: then its walk is stopped,
 * the dates found so far are final for that listing (`complete`, so the page
 * does not ask again), and nothing is kept, so a later listing walks again. Measured: diffing a 5,000-entry folder at each of 20,000
 * commits takes git ~5 s, which no listing should wait for (GitHub loads its
 * "last commit" column the same way, after the names).
 *
 * A folder's tree is immutable, so its dates are kept by (repository, folder,
 * tree id) in a least-recently-used cache bounded by the names it holds: a
 * commit elsewhere leaves this folder's tree, and so its dates, as they were.
 * (A change undone later — the same tree again — keeps the older dates: the
 * walk that found them is not repeated.)
 */

export interface GitTimesOptions {
  /** Commits walked at most per folder (`--max-count`). */
  maxCommits?: number;
  /** Wall-clock bound on one walk. */
  budgetMs?: number;
  /** Names the cache holds at most, across folders. */
  maxNames?: number;
  /** How long a listing waits for its folder's walk before answering without the rest. */
  waitMs?: number;
  /** Walks running at once (more wait their turn). */
  concurrency?: number;
}

/** Bounds measured on a 5,000-entry folder with 20,000 commits of history (wiki features/project-files). */
export const GIT_TIMES_DEFAULTS: Required<GitTimesOptions> = { maxCommits: 50_000, budgetMs: 30_000, maxNames: 200_000, waitMs: 300, concurrency: 2 };

/** Where a walk reads: a mirror, and (for one that outlives the listing) a hold on it while it does. */
export interface WalkSource {
  mirror: string;
  /** Keeps the mirror from eviction until released; none = the walk cannot outlive the listing, so it is stopped at `waitMs`. */
  hold?: () => Promise<(() => void) | undefined>;
}

export interface FolderTimes {
  /** Epoch ms by entry name; a name not (yet) reached is absent. */
  times: ReadonlyMap<string, number>;
  /** False while the walk still runs: ask again for the rest. */
  complete: boolean;
}

interface Walk {
  times: Map<string, number>; settled: Promise<void>; finished: boolean; names: number;
  /** Stops a walk on a scratch mirror and drops it from the cache (its dates are partial). */
  cut?: () => void;
}

export class GitTimes {
  /** Walks started (cache misses), for tests and measurements. */
  walks = 0;
  private readonly cache = new Map<string, Walk>();
  /** Walks not finished yet, cached or not. */
  private readonly unfinished = new Set<Promise<void>>();
  private held = 0;
  private running = 0;
  private readonly queue: Array<() => void> = [];
  private readonly options: Required<GitTimesOptions>;

  constructor(options: GitTimesOptions = {}) { this.options = { ...GIT_TIMES_DEFAULTS, ...options }; }

  /** Names the cache holds now. */
  get size(): number { return this.held; }

  /** Resolves once no walk runs or waits: each releases its hold on its mirror
   * by then. A walk is bounded (`budgetMs`), so this always resolves; whoever
   * removes the mirrors (a test's teardown) waits for it first. */
  async settled(): Promise<void> {
    while (this.unfinished.size) await Promise.allSettled(this.unfinished);
  }

  /** When each of `names` (entries directly in `dir`, `/`-separated, '' = the
   * root, whose tree at `commit` is `tree`) last changed. Call it while the
   * listing holds `source.mirror`. */
  async of(repository: string, source: WalkSource, commit: string, dir: string, tree: string, names: string[]): Promise<FolderTimes> {
    const key = `${repository}\0${dir}\0${tree}`;
    let walk = this.cache.get(key);
    if (walk) { this.cache.delete(key); this.cache.set(key, walk); }
    else walk = this.start(key, source, commit, dir, names);
    if (!walk.finished) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([walk.settled, new Promise<void>((resolve) => { timer = setTimeout(resolve, this.options.waitMs); })]);
      clearTimeout(timer);
    }
    // A walk that cannot outlive this listing (a scratch mirror) ends with it: what it found is all there is.
    if (!walk.finished && walk.cut) { walk.cut(); return { times: new Map(walk.times), complete: true }; }
    return { times: new Map(walk.times), complete: walk.finished };
  }

  private start(key: string, source: WalkSource, commit: string, dir: string, names: string[]): Walk {
    this.walks++;
    const wanted = new Set(names);
    const walk: Walk = { times: new Map(), finished: false, names: names.length, settled: Promise.resolve() };
    const cacheable = names.length <= this.options.maxNames;
    if (cacheable) this.keep(key, walk);
    const forget = () => { if (this.cache.get(key) === walk) { this.cache.delete(key); this.held -= walk.names; } };
    const stop = new AbortController();
    if (!source.hold) walk.cut = () => { forget(); stop.abort(); };
    walk.settled = (async () => {
      // The hold is taken now, while the listing still holds the mirror, so it cannot be evicted in between.
      const release = source.hold ? await source.hold() : undefined;
      if (source.hold && !release) { forget(); return; }
      try {
        await this.slot();
        try { if (!stop.signal.aborted) await walkHistory(source.mirror, commit, dir, wanted, walk.times, this.options, stop.signal); }
        finally { this.release(); }
      } catch { forget(); }
      finally { release?.(); }
    })().finally(() => { walk.finished = true; this.unfinished.delete(walk.settled); });
    this.unfinished.add(walk.settled);
    return walk;
  }

  private keep(key: string, walk: Walk): void {
    this.cache.set(key, walk);
    this.held += walk.names;
    for (const [oldest, value] of this.cache) {
      if (this.held <= this.options.maxNames) break;
      if (oldest === key) continue;
      this.cache.delete(oldest);
      this.held -= value.names;
    }
  }

  private slot(): Promise<void> {
    if (this.running < this.options.concurrency) { this.running++; return Promise.resolve(); }
    return new Promise((resolve) => this.queue.push(() => { this.running++; resolve(); }));
  }

  private release(): void {
    this.running--;
    this.queue.shift()?.();
  }
}

/** The one every reader shares (a process holds one host mirror per repository). */
export const GIT_TIMES = new GitTimes();

/** Fill `found` (entry → time) from one `git log` of `dir`'s history, newest first. */
function walkHistory(mirror: string, commit: string, dir: string, wanted: Set<string>, found: Map<string, number>,
  options: Required<GitTimesOptions>, signal: AbortSignal): Promise<void> {
  if (!wanted.size) return Promise.resolve();
  const prefix = dir ? `${dir}/` : '';
  return new Promise((resolve, reject) => {
    // `%x01` marks a commit's time; with -z, names follow it NUL-separated, the first after a newline.
    const child = spawn('git', ['--literal-pathspecs', '-c', 'log.showSignature=false', 'log', '--no-renames', '-z', '--name-only',
      '--format=%x01%ct', `--max-count=${options.maxCommits}`, commit, '--', ...(dir ? [dir] : [])],
    { cwd: mirror, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    let rest = '', time = 0, stopped = false, stderr = '';
    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      child.kill('SIGTERM');
      resolve();
    };
    const timer = setTimeout(stop, options.budgetMs);
    signal.addEventListener('abort', stop, { once: true });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stopped) return;
      const tokens = (rest + chunk).split('\0');
      rest = tokens.pop()!;
      for (const token of tokens) {
        if (token.charCodeAt(0) === 1) { time = Number(token.slice(1)) * 1000; continue; }
        const name = token.charCodeAt(0) === 10 ? token.slice(1) : token;
        if (!name.startsWith(prefix)) continue;
        const slash = name.indexOf('/', prefix.length);
        const entry = name.slice(prefix.length, slash < 0 ? undefined : slash);
        if (!wanted.has(entry) || found.has(entry)) continue;
        found.set(entry, time);
        if (found.size === wanted.size) return stop();
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { if (stderr.length < 4096) stderr += chunk; });
    child.on('error', (error) => { if (!stopped) { stopped = true; clearTimeout(timer); reject(error); } });
    child.on('close', (code) => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `git log exited ${code}`));
    });
  });
}
