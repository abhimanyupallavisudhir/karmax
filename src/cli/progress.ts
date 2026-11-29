/**
 * Progress for people, the way git and rsync show it: on a terminal, one line
 * per phase redrawn in place (counts, rate, ETA, or a spinner and the elapsed
 * time), and one summary line when the phase ends. Piped or in CI, no
 * animation: a plain line now and then, and the summary. A phase that has not
 * moved for `stallMs` says what it is waiting on, so a hang looks unlike slowness.
 */

export interface ProgressStream { write(text: string): unknown; isTTY?: boolean; columns?: number }

/** `live`: a terminal; `lines`: piped or CI; `off`: --quiet or --json. */
export type ProgressMode = 'live' | 'lines' | 'off';

export interface Counts { files?: number; bytes?: number; items?: number }

export interface ProgressOptions {
  stream: ProgressStream;
  mode: ProgressMode;
  /** Per-file detail ({@link Progress.detail}). */
  verbose?: boolean;
  now?: () => number;
  /** How often the live line is redrawn and stalls are checked; 0: only on {@link Progress.tick} (tests). */
  frameMs?: number;
  stallMs?: number;
  /** In `lines` mode, a running phase prints its counts this often. */
  lineEveryMs?: number;
}

export interface PhaseOptions {
  total?: Counts;
  /** What `items` counts (default "items"), e.g. "repositories". */
  unit?: string;
  /** What the phase waits on before anything moves, e.g. "tavya.io". */
  waitingOn?: string;
}

export function bytes(value: number | undefined): string {
  if (!value) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let index = 0; let n = value;
  while (n >= 1000 && index < units.length - 1) { n /= 1000; index++; }
  return `${n >= 10 || index === 0 ? Math.round(n) : n.toFixed(1)} ${units[index]}`;
}

const SPINNER = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const RATE_WINDOW_MS = 5_000;
const NAME_WIDTH = 12;

export function modeFor(stream: ProgressStream, options: { quiet?: boolean; json?: boolean; env?: Record<string, string | undefined> } = {}): ProgressMode {
  const env = options.env ?? process.env;
  if (options.quiet || options.json) return 'off';
  return stream.isTTY && env.CI !== 'true' && env.TERM !== 'dumb' ? 'live' : 'lines';
}

/** 42 s, 8.2 s, 3:07, 1:02:09. */
export function duration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)} s`;
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const whole = Math.round(seconds);
  const h = Math.floor(whole / 3600); const m = Math.floor((whole % 3600) / 60); const s = whole % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

/** A clock for ETAs: 0:42, 3:07. */
function clock(ms: number): string {
  const whole = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(whole / 3600); const m = Math.floor((whole % 3600) / 60); const s = whole % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

const count = (value: number) => value.toLocaleString('en-US');

export class Phase {
  readonly started: number;
  private counts: Required<Counts> = { files: 0, bytes: 0, items: 0 };
  private moved: number;
  private samples: Array<[number, number]> = [];
  private stallReported = false;
  private lastLine: number;
  private note?: string;
  private waitingFor?: string;
  ended = false;

  constructor(private readonly progress: Progress, readonly name: string, private options: PhaseOptions) {
    this.started = progress.now();
    this.moved = this.started;
    this.lastLine = this.started;
    this.waitingFor = options.waitingOn;
  }

  get total(): Counts { return this.options.total ?? {}; }
  get done(): Required<Counts> { return { ...this.counts }; }

  /** Set the totals once they are known (or grow them). */
  setTotal(total: Counts): void { this.options = { ...this.options, total: { ...this.options.total, ...total } }; }

  /** The counts so far (absolute). Anything that grew counts as progress. */
  update(counts: Counts): void {
    const now = this.progress.now();
    let grew = false;
    for (const key of ['files', 'bytes', 'items'] as const) {
      const value = counts[key];
      if (value === undefined) continue;
      if (value > this.counts[key]) grew = true;
      this.counts[key] = value;
    }
    if (grew) { this.moved = now; this.stallReported = false; }
    if (counts.bytes !== undefined) {
      this.samples.push([now, this.counts.bytes]);
      while (this.samples.length > 2 && this.samples[0]![0] < now - RATE_WINDOW_MS) this.samples.shift();
    }
  }

  /** What it waits on now (shown once nothing has moved for a while). */
  waiting(what: string | undefined): void { this.waitingFor = what; }

  /** A short note after the counts, e.g. the item in progress. */
  detail(text: string | undefined): void { this.note = text; }

  /** Bytes a second over the last few seconds; undefined until there is a second of samples. */
  rate(now = this.progress.now()): number | undefined {
    const first = this.samples[0];
    const last = this.samples.at(-1);
    if (!first || !last) return undefined;
    // Once samples stop coming, the stillness counts too: a stalled transfer slows to zero.
    const span = (now - last[0] > 2000 ? now : last[0]) - first[0];
    if (span < 1000) return undefined;
    return (last[1] - first[1]) / (span / 1000);
  }

  stalledFor(now = this.progress.now()): number { return now - this.moved; }

  /** End the phase with a one-line summary (and how long it took). */
  finish(summary: string): void { this.end('✓', summary); }
  fail(summary: string): void { this.end('✗', summary); }

  private end(mark: string, summary: string): void {
    if (this.ended) return;
    this.ended = true;
    this.progress.ended(this, mark, summary);
  }

  /** The counts as text: "412 MB / 2.2 GB (19%), 1,204 / 182,435 files". */
  describe(): string {
    const total = this.total;
    const parts: string[] = [];
    if (total.bytes) parts.push(`${bytes(this.counts.bytes)} / ${bytes(total.bytes)} (${Math.min(100, Math.floor(this.counts.bytes / total.bytes * 100))}%)`);
    else if (this.counts.bytes) parts.push(bytes(this.counts.bytes));
    if (total.files) parts.push(`${count(this.counts.files)} / ${count(total.files)} files`);
    else if (this.counts.files) parts.push(`${count(this.counts.files)} files`);
    const unit = this.options.unit ?? 'items';
    if (total.items) parts.push(`${count(this.counts.items)} / ${count(total.items)} ${unit}`);
    else if (this.counts.items) parts.push(`${count(this.counts.items)} ${unit}`);
    return parts.join(', ');
  }

  /** Rate and ETA, or what it waits on when stalled. */
  pace(now: number): string {
    const stalled = this.stalledFor(now);
    if (stalled >= this.progress.stallMs) {
      // The duration first: a narrow terminal cuts the end of the line.
      return `no progress for ${duration(stalled).replace(/\.\d/, '')}${this.waitingFor ? `, waiting on ${this.waitingFor}` : ''}`;
    }
    const rate = this.rate(now);
    const total = this.total.bytes;
    const parts: string[] = [];
    if (rate !== undefined && this.counts.bytes) parts.push(`${bytes(rate)}/s`);
    if (rate && total && total > this.counts.bytes && now - this.started >= 3000) parts.push(`ETA ${clock((total - this.counts.bytes) / rate * 1000)}`);
    if (!total) parts.push(clock(now - this.started));
    return parts.join('  ');
  }

  line(now: number, frame: number): string {
    const spinner = SPINNER[frame % SPINNER.length]!;
    // Stalled, the pace says what it waits on, which names what the note would.
    const note = this.stalledFor(now) >= this.progress.stallMs ? undefined : this.note;
    return [`${this.name.padEnd(NAME_WIDTH)} ${spinner}`, this.describe(), this.pace(now), note].filter(Boolean).join('  ');
  }

  /** In `lines` mode: what to print now, if anything (a periodic line, or a stall notice once). */
  periodic(now: number, everyMs: number): string | undefined {
    const stalled = this.stalledFor(now);
    if (stalled >= this.progress.stallMs && !this.stallReported) {
      this.stallReported = true;
      this.lastLine = now;
      return `${this.name}: ${this.waitingFor ? `waiting on ${this.waitingFor}` : 'waiting'} (no progress for ${duration(stalled).replace(/\.\d/, '')})`;
    }
    if (now - this.lastLine < everyMs) return undefined;
    this.lastLine = now;
    const rate = this.rate(now);
    const total = this.total.bytes;
    const pace = [rate !== undefined && this.counts.bytes ? `${bytes(rate)}/s` : '',
      rate && total && total > this.counts.bytes ? `ETA ${clock((total - this.counts.bytes) / rate * 1000)}` : '',
      `${duration(now - this.started)} so far`].filter(Boolean).join(', ');
    return `${this.name}: ${[this.describe(), pace].filter(Boolean).join(', ')}`;
  }
}

export class Progress {
  readonly mode: ProgressMode;
  readonly verbose: boolean;
  readonly stallMs: number;
  readonly now: () => number;
  private readonly stream: ProgressStream;
  private readonly frameMs: number;
  private readonly lineEveryMs: number;
  private current?: Phase;
  private shown = false;
  private frame = 0;
  private timer?: ReturnType<typeof setInterval>;

  constructor(options: ProgressOptions) {
    this.stream = options.stream;
    this.mode = options.mode;
    this.verbose = Boolean(options.verbose);
    this.now = options.now ?? (() => Date.now());
    this.frameMs = options.frameMs ?? (options.mode === 'live' ? 100 : 1000);
    this.stallMs = options.stallMs ?? 10_000;
    this.lineEveryMs = options.lineEveryMs ?? 30_000;
  }

  /** Start a phase (ending any other one still open, without a summary). */
  phase(name: string, options: PhaseOptions = {}): Phase {
    if (this.current && !this.current.ended) { this.current.ended = true; this.clear(); }
    const phase = new Phase(this, name, options);
    this.current = phase;
    if (this.mode !== 'off' && this.frameMs > 0 && !this.timer) {
      this.timer = setInterval(() => this.tick(), this.frameMs);
      this.timer.unref?.();
    }
    if (this.mode === 'live') this.draw();
    return phase;
  }

  /** Redraw (live) or print a periodic line (lines); the timer calls it. */
  tick(): void {
    const phase = this.current;
    if (!phase || phase.ended) return;
    if (this.mode === 'live') { this.frame++; this.draw(); }
    else if (this.mode === 'lines') {
      const line = phase.periodic(this.now(), this.lineEveryMs);
      if (line) this.stream.write(`${line}\n`);
    }
  }

  /** A message for people (info, warnings): above the live line, which is redrawn under it. */
  print(text: string): void {
    this.clear();
    this.stream.write(text.endsWith('\n') ? text : `${text}\n`);
    if (this.mode === 'live' && this.current && !this.current.ended) this.draw();
  }

  /** Per-file detail, only with --verbose. */
  detail(text: string): void { if (this.verbose && this.mode !== 'off') this.print(`  ${text}`); }

  /** Take the live line off the terminal (before a command's result is printed). */
  clear(): void {
    if (this.shown) { this.stream.write('\r\x1b[K'); this.shown = false; }
  }

  /** A command failed: a phase still open ends marked failed (the error follows it). */
  abort(): void {
    if (this.current && !this.current.ended) this.current.fail('failed');
    this.close();
  }

  /** Stop the timer and the line; a phase still open ends without a summary. */
  close(): void {
    if (this.current && !this.current.ended) this.current.ended = true;
    this.clear();
    this.stopTimer();
  }

  ended(phase: Phase, mark: string, summary: string): void {
    if (this.current === phase) { this.current = undefined; this.stopTimer(); }
    if (this.mode === 'off') return;
    const took = duration(this.now() - phase.started);
    this.clear();
    if (this.mode === 'live') this.stream.write(`${mark} ${phase.name.padEnd(NAME_WIDTH)} ${summary}  (${took})\n`);
    else this.stream.write(`${phase.name}: ${summary} (${took})\n`);
  }

  private draw(): void {
    const phase = this.current;
    if (!phase) return;
    const width = Math.max(20, (this.stream.columns || 80) - 1);
    const line = phase.line(this.now(), this.frame);
    this.stream.write(`\r${line.length > width ? `${line.slice(0, width - 1)}…` : line}\x1b[K`);
    this.shown = true;
  }

  private stopTimer(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
  }
}
