import { describe, expect, it } from 'vitest';
import { duration, modeFor, Progress, type ProgressMode } from '../src/cli/progress.js';
import { eachLimited, tally, Transfers } from '../src/cli/resources.js';
import { gitAtOnce } from '../src/cli/commands/sync.js';
import { output } from '../src/cli/util.js';

/** A terminal (or a pipe) that records what was written, and a clock the test moves. */
function harness(mode: ProgressMode, options: { columns?: number; verbose?: boolean } = {}) {
  let now = 1_000_000;
  const writes: string[] = [];
  const stream = { write: (text: string) => { writes.push(text); return true; }, isTTY: mode === 'live', columns: options.columns ?? 120 };
  const progress = new Progress({ stream, mode, now: () => now, frameMs: 0, verbose: Boolean(options.verbose) });
  return {
    progress, writes,
    advance: (ms: number) => { now += ms; progress.tick(); },
    /** What a terminal shows: carriage returns overwrite the line, ESC[K clears the rest of it. */
    screen: () => {
      const lines: string[] = [''];
      for (const text of writes.join('').split(/(\r|\n|\x1b\[K)/)) {
        if (text === '\r') lines[lines.length - 1] = '\u0000';
        else if (text === '\n') lines.push('');
        else if (text === '\x1b[K') continue;
        else lines[lines.length - 1] = (lines.at(-1)!.startsWith('\u0000') ? '' : lines.at(-1)!) + text;
      }
      return lines.map((line) => line.replace(/^\u0000/, '')).filter((line, index, all) => line || index < all.length - 1);
    },
  };
}

describe('progress on a terminal', () => {
  it('redraws one line in place with counts, rate and ETA, and leaves one summary line', () => {
    const h = harness('live');
    const phase = h.progress.phase('Data', { total: { bytes: 100_000_000, files: 1000 } });
    for (let second = 1; second <= 4; second++) { phase.update({ bytes: second * 10_000_000, files: second * 100 }); h.advance(1000); }
    const live = h.screen().at(-1)!;
    expect(live).toMatch(/^Data\s+\S {2}40 MB \/ 100 MB \(40%\), 400 \/ 1,000 files {2}10 MB\/s {2}ETA 0:06$/);
    // One line, drawn with carriage returns: no newline yet.
    expect(h.writes.join('')).not.toContain('\n');
    phase.finish('100 MB, 1,000 files');
    expect(h.screen()).toEqual(['✓ Data         100 MB, 1,000 files  (4.0 s)']);
  });

  it('shows a spinner and the elapsed time when the total is unknown', () => {
    const h = harness('live');
    const phase = h.progress.phase('Project', { waitingOn: 'tavya.io' });
    h.advance(100);
    const first = h.screen().at(-1)!;
    h.advance(1900);
    const second = h.screen().at(-1)!;
    expect(first).toMatch(/^Project\s+⠙ {2}0:00$/);
    expect(second).toMatch(/^Project\s+⠹ {2}0:02$/);
    phase.finish('personal/thesis: 15 repositories');
    expect(h.screen()).toEqual(['✓ Project      personal/thesis: 15 repositories  (2.0 s)']);
  });

  it('says what it waits on once nothing has moved for 10 s, and stops saying it when it moves', () => {
    const h = harness('live', { columns: 200 });
    const phase = h.progress.phase('Data', { total: { bytes: 1_000_000 } });
    phase.waiting('tavya storage (pulling solib-code/experiments/results)');
    phase.update({ bytes: 1000 });
    h.advance(9_000);
    expect(h.screen().at(-1)).not.toContain('waiting on');
    h.advance(3_000);
    expect(h.screen().at(-1)).toContain('no progress for 12 s, waiting on tavya storage (pulling solib-code/experiments/results)');
    phase.update({ bytes: 2000 });
    h.advance(100);
    expect(h.screen().at(-1)).not.toContain('waiting on');
  });

  it('prints notes and warnings above the live line and redraws it', () => {
    const h = harness('live');
    const phase = h.progress.phase('Repositories', { total: { items: 15 }, unit: 'repositories' });
    phase.update({ items: 3 });
    h.progress.print('warning: cv: fetch failed');
    expect(h.screen()).toEqual(['warning: cv: fetch failed', expect.stringMatching(/^Repositories ⠋ {2}3 \/ 15 repositories {2}0:00$/)]);
  });

  it('fits the line to the terminal', () => {
    const h = harness('live', { columns: 40 });
    const phase = h.progress.phase('Data', { total: { bytes: 2_000_000_000, files: 182_435 } });
    phase.detail('solib-code/experiments/results +3');
    phase.update({ bytes: 1 });
    const line = h.screen().at(-1)!;
    expect(line.length).toBe(39);
    expect(line.endsWith('…')).toBe(true);
  });

  it('shows per-file detail only with --verbose', () => {
    const quiet = harness('live');
    quiet.progress.phase('Data');
    quiet.progress.detail('+ notyet_research/twn/img/a.png');
    expect(quiet.writes.join('')).not.toContain('a.png');
    const verbose = harness('live', { verbose: true });
    verbose.progress.phase('Data');
    verbose.progress.detail('+ notyet_research/twn/img/a.png');
    expect(verbose.screen()[0]).toBe('  + notyet_research/twn/img/a.png');
  });

  it('marks the open phase failed when the command fails, so the error follows a finished line', () => {
    const h = harness('live');
    h.progress.phase('Project', { waitingOn: 'tavya.io' });
    h.advance(600);
    h.progress.abort();
    expect(h.screen()).toEqual(['✗ Project      failed  (0.6 s)']);
  });

  it('takes the line off before the result is printed', () => {
    const h = harness('live');
    h.progress.phase('Data');
    h.progress.close();
    expect(h.writes.join('').endsWith('\r\x1b[K')).toBe(true);
    expect(h.screen()).toEqual([]);
  });
});

describe('progress without a terminal', () => {
  it('never animates: a plain line every 30 s, a stall notice once, and the summary', () => {
    const h = harness('lines');
    const phase = h.progress.phase('Data', { total: { bytes: 100_000_000, files: 1000 } });
    phase.waiting('tavya storage (pulling results)');
    for (let second = 1; second <= 31; second++) { phase.update({ bytes: second * 1_000_000, files: second * 10 }); h.advance(1000); }
    for (let second = 0; second < 15; second++) h.advance(1000);
    phase.finish('100 MB, 1,000 files');
    const text = h.writes.join('');
    expect(text).not.toMatch(/\r|\x1b/);
    expect(text.split('\n').filter(Boolean)).toEqual([
      'Data: 30 MB / 100 MB (30%), 300 / 1,000 files, 1.0 MB/s, ETA 1:10, 30 s so far',
      'Data: waiting on tavya storage (pulling results) (no progress for 10 s)',
      'Data: 100 MB, 1,000 files (46 s)',
    ]);
  });

  it('prints nothing for a short phase but its summary', () => {
    const h = harness('lines');
    h.progress.phase('Project').finish('personal/thesis');
    expect(h.writes).toEqual(['Project: personal/thesis (0.0 s)\n']);
  });
});

describe('progress modes', () => {
  it('is live on a terminal, plain lines when piped, in CI or on a dumb terminal, off with --quiet or --json', () => {
    expect(modeFor({ write: () => true, isTTY: true }, { env: {} })).toBe('live');
    expect(modeFor({ write: () => true }, { env: {} })).toBe('lines');
    expect(modeFor({ write: () => true, isTTY: true }, { env: { CI: 'true' } })).toBe('lines');
    expect(modeFor({ write: () => true, isTTY: true }, { env: { TERM: 'dumb' } })).toBe('lines');
    expect(modeFor({ write: () => true, isTTY: true }, { quiet: true, env: {} })).toBe('off');
    expect(modeFor({ write: () => true, isTTY: true }, { json: true, env: {} })).toBe('off');
  });

  it('--quiet keeps warnings and drops progress and notes', () => {
    const errors: string[] = [];
    const out = output(false, { write: () => true } as unknown as NodeJS.WritableStream, { write: (text: string) => { errors.push(text); return true; } }, { quiet: true });
    out.progress.phase('Data').finish('2.2 GB');
    out.info('Cloning…');
    out.warn('cv: fetch failed');
    expect(errors).toEqual(['warning: cv: fetch failed\n']);
  });

  it('formats durations', () => {
    expect(duration(4_200)).toBe('4.2 s');
    expect(duration(42_000)).toBe('42 s');
    expect(duration(192_000)).toBe('3:12');
    expect(duration(3_729_000)).toBe('1:02:09');
  });
});

describe('transfers', () => {
  it('adds up resources transferring at once, each scaled to its expected size', () => {
    const h = harness('live');
    const phase = h.progress.phase('Data', { total: { bytes: 3000, files: 30 } });
    const transfers = new Transfers(phase, h.progress, 'pulling');
    const big = transfers.start('solib-code/.logs', { bytes: 2000, files: 20 });
    const small = transfers.start('cv/main.pdf', { bytes: 1000, files: 10 });
    // restic counts directories as files and may total slightly differently: shares are scaled to the manifest.
    big.status({ percent: 0.5, bytesDone: 1100, totalBytes: 2200, filesDone: 12, totalFiles: 24 });
    small.status({ percent: 0.1, bytesDone: 100, totalBytes: 1000, filesDone: 1, totalFiles: 10 });
    expect(phase.done).toMatchObject({ bytes: 1100, files: 11 });
    h.advance(100);
    expect(h.screen().at(-1)).toContain('solib-code/.logs +1');
    small.done();
    expect(phase.done).toMatchObject({ bytes: 2000, files: 20 });
    big.done();
    expect(phase.done).toMatchObject({ bytes: 3000, files: 30 });
  });

  it('says a stalled pull --force is restic comparing the files in place, not the network', () => {
    const h = harness('live', { columns: 200 });
    const phase = h.progress.phase('Data', { total: { bytes: 1000, files: 10 } });
    const transfers = new Transfers(phase, h.progress, 'comparing local files of', 'restic');
    transfers.start('solib-code/experiments/results', { bytes: 1000, files: 10 });
    h.advance(11_000);
    expect(h.screen().at(-1)).toContain('waiting on restic (comparing local files of solib-code/experiments/results)');
  });

  it('runs a few at a time, starts nothing new after a failure, and throws the first error', async () => {
    let running = 0; let peak = 0; const started: number[] = [];
    await eachLimited([1, 2, 3, 4, 5, 6, 7, 8, 9], 4, async (n) => {
      started.push(n); running++; peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running--;
    });
    expect(peak).toBe(4);
    expect(started.sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const tried: number[] = [];
    await expect(eachLimited([1, 2, 3, 4, 5, 6], 2, async (n) => {
      tried.push(n);
      await new Promise((resolve) => setTimeout(resolve, n === 1 ? 1 : 10));
      if (n === 1) throw new Error('one failed');
    })).rejects.toThrow('one failed');
    expect(tried).toEqual([1, 2]);
  });

  it('tallies results', () => {
    expect(tally({ a: 'pulled', b: 'current', c: 'current', d: 'skipped' })).toBe('1 pulled, 2 up to date, 1 skipped');
  });
});

describe('git at once', () => {
  it('fetches side by side, except over ssh on a terminal with no agent to answer a passphrase', () => {
    const ssh = ['git@github.com:me/thesis.git', 'git@github.com:me/cv.git'];
    expect(gitAtOnce(ssh, { terminal: true, env: { SSH_AUTH_SOCK: '/tmp/agent' } })).toBeGreaterThan(1);
    expect(gitAtOnce(ssh, { terminal: true, env: {} })).toBe(1);
    expect(gitAtOnce(ssh, { terminal: false, env: {} })).toBeGreaterThan(1);
    expect(gitAtOnce(['https://github.com/me/thesis'], { terminal: true, env: {} })).toBeGreaterThan(1);
    expect(gitAtOnce(['ssh://git@example.com/me/x.git'], { terminal: true, env: {} })).toBe(1);
  });
});
