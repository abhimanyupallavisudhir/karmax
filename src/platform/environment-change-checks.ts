/**
 * The follow-up of proposed environment changes (wiki features/project-environment
 * § Checks): tavya re-runs the Install and Boot commands a change adds in the
 * proposing task's computer, in the background, and records each result on
 * the change; a Review change confirmed while checking is applied once they
 * pass; and the build applying one started (Setup's check) is followed onto
 * it. The proposing agent hears of a failed or impossible check, with the
 * output; a failed build is told to it (waking it) and to whoever applied it.
 *
 * Nothing waits on a check: the tool returns at once. What survives a restart
 * is the record, never a process: every change still needing something is
 * listed (`environment-change-open:`), and `follow()` — at boot, on the
 * reconcile sweep and after each step — picks it up. A running check holds a
 * lease it renews (`checkBeat`); one whose lease lapsed (its process stopped:
 * a deploy, a crash) runs its remaining commands once more, and a run that
 * ends late after another took over writes nothing. Interrupted again, it is
 * `not-checked`, never left `checking`.
 */
import { randomUUID } from 'node:crypto';
import type { Store } from '../store/db.js';
import type { ExecResult, World, WorldHandle } from '../world/types.js';
import { worldRepos } from '../world/types.js';
import type { BuildConnections } from '../world/environment-build-start.js';
import {
  applyEnvironmentChange, changedFieldsWords, followEnvironmentBuild, formatDuration, openEnvironmentChanges,
  updateEnvironmentChange, environmentChange, type EnvironmentChange,
} from './environment-changes.js';

/** One command's ceiling: a re-run longer than this fails its check. */
export const ENVIRONMENT_CHECK_TIMEOUT_MS = 30 * 60_000;
/** Check runs a change may start: the first, and one more after a restart. */
export const MAX_CHECK_ATTEMPTS = 2;
/** A running check says it is alive this often; one silent for the lease is gone (its process stopped), and is run again. */
export const CHECK_HEARTBEAT_MS = 30_000;
export const CHECK_LEASE_MS = 2 * 60_000;

export interface EnvironmentChangeFollowerDeps {
  store: Store;
  /** The task's computer, kept awake while open. */
  openWorld(taskId: string, handle: WorldHandle): Promise<{ world: Pick<World, 'exec' | 'handle'>; release(): Promise<void> }>;
  /** Say something to the proposing task's agent; wakes it (src/platform/api.ts sayToTask). */
  tell(taskId: string, text: string): Promise<void>;
  /** Tell people (`user:<id>` selectors) about a task. */
  mention(taskId: string, people: string[], text: string): Promise<void>;
  /** A change moved: the console re-reads it. */
  changed(change: EnvironmentChange): Promise<void>;
  connections?: BuildConnections;
  timeoutMs?: number;
}

export class EnvironmentChangeFollower {
  /** Checks this process is running, by change id. */
  private readonly running = new Map<string, Promise<void>>();
  private following?: Promise<void>;
  private again = false;

  constructor(private readonly deps: EnvironmentChangeFollowerDeps) {}

  /** Start checking a change just proposed (in the background: returns at once). */
  start(change: EnvironmentChange): void {
    if (change.checkState === 'checking') this.background(change);
  }

  /** Once every check running here and the follow-up pass have ended (tests; a clean stop). */
  async settled(): Promise<void> {
    while (this.running.size || this.following) await Promise.allSettled([...this.running.values(), this.following]);
  }

  private background(change: EnvironmentChange): void {
    if (this.running.has(change.id)) return;
    const run = this.runChecks(change).catch((error) => console.warn(`Environment change ${change.id}: check failed:`, error))
      .finally(() => this.running.delete(change.id))
      // What passing or failing leads to: apply a confirmed change, tell of a failure.
      .then(() => this.follow());
    this.running.set(change.id, run);
  }

  /** Whether this process is running a change's checks now. */
  checking(changeId: string): boolean { return this.running.has(changeId); }

  /**
   * Do what every open change still needs. One pass at a time; a call during
   * one runs another after it, so nothing asked for is missed.
   */
  follow(): Promise<void> {
    if (this.following) { this.again = true; return this.following; }
    this.following = (async () => {
      try {
        do {
          this.again = false;
          for (const change of await openEnvironmentChanges(this.deps.store))
            await this.followOne(change).catch((error) => console.warn(`Could not follow environment change ${change.id}:`, error));
        } while (this.again);
      } finally { this.following = undefined; }
    })();
    return this.following;
  }

  private async followOne(change: EnvironmentChange): Promise<void> {
    if (change.status === 'pending' && change.checkState === 'checking') {
      // Running here, or alive elsewhere (an overlapping process in a deploy): it carries on. Else a restart cut it short.
      if (!this.running.has(change.id) && Date.now() - (change.checkBeat ?? 0) >= CHECK_LEASE_MS) this.background(change);
      return;
    }
    if (change.status === 'pending' && (change.checkState === 'failed' || change.checkState === 'not-checked')) return this.tellFailure(change);
    if (change.status === 'pending' && change.checkState === 'passed' && change.confirmed) {
      const applied = await applyEnvironmentChange(this.deps.store, change, change.confirmed.by,
        { connections: this.deps.connections, onBuildFinished: () => void this.follow() });
      await this.deps.changed(applied);
      return;
    }
    if (change.status === 'applied' && change.applied?.build) {
      const next = (await followEnvironmentBuild(this.deps.store, change)) ?? change;
      if (next.applied?.build?.state !== change.applied.build.state) await this.deps.changed(next);
      if (next.applied?.build?.state === 'failed' && !next.applied.build.reported) await this.reportBuildFailure(next);
    }
  }

  /** Run a change's remaining checks, one command after another, each result saved as it comes. */
  private async runChecks(proposed: EnvironmentChange): Promise<void> {
    const { store } = this.deps;
    const run = randomUUID();
    const claimed = await updateEnvironmentChange(store, proposed.taskId, proposed.id, (current) =>
      current.status === 'pending' && current.checkState === 'checking'
        ? { ...current, checkRun: run, checkBeat: Date.now(), checkAttempts: (current.checkAttempts ?? 0) + 1 } : undefined);
    if (!claimed) return;
    const beat = setInterval(() => void updateEnvironmentChange(store, claimed.taskId, claimed.id, (current) =>
      current.checkRun === run && current.checkState === 'checking' ? { ...current, checkBeat: Date.now() } : undefined).catch(() => undefined), CHECK_HEARTBEAT_MS);
    beat.unref?.();
    try { await this.runClaimed(claimed, run); } finally { clearInterval(beat); }
  }

  private async runClaimed(claimed: EnvironmentChange, run: string): Promise<void> {
    const { store } = this.deps;
    if ((claimed.checkAttempts ?? 0) > MAX_CHECK_ATTEMPTS)
      return void await this.finish(claimed, run, 'not-checked', 'tavya restarted while checking it, twice');
    const handle = (await store.currentWorld(claimed.taskId)) as WorldHandle | undefined;
    if (!handle) return void await this.finish(claimed, run, 'not-checked', 'the task has no computer to run them in');
    let access: Awaited<ReturnType<EnvironmentChangeFollowerDeps['openWorld']>>;
    try { access = await this.deps.openWorld(claimed.taskId, handle); }
    catch (error) { return void await this.finish(claimed, run, 'not-checked', `its computer could not be opened: ${message(error)}`); }
    try {
      const repos = worldRepos(access.world.handle);
      for (let index = 0; index < claimed.checks.length; index++) {
        const current = await environmentChange(store, claimed.taskId, claimed.id);
        // Replaced, withdrawn or decided meanwhile, or a newer run took over: stop.
        if (!current || current.status !== 'pending' || current.checkRun !== run) return;
        const check = current.checks[index]!;
        if (check.exitCode !== undefined) continue;
        const repo = check.repository ? repos.find((candidate) => candidate.name === check.repository) : undefined;
        if (check.repository && !repo) return void await this.finish(current, run, 'not-checked', `there is no repository "${check.repository}" in its computer now`);
        const started = Date.now();
        let result: ExecResult;
        try {
          result = await access.world.exec('bash', ['-lc', check.command],
            { ...(repo ? { cwd: repo.root } : {}), timeoutMs: this.deps.timeoutMs ?? ENVIRONMENT_CHECK_TIMEOUT_MS });
        } catch (error) {
          return void await this.finish(current, run, 'not-checked', `its computer stopped answering: ${message(error)}`);
        }
        const durationMs = Date.now() - started;
        const output = result.code === 0 ? undefined : `${result.stderr || ''}${result.stdout ? `\n${result.stdout}` : ''}`.trim().slice(-1500);
        const saved = await updateEnvironmentChange(store, current.taskId, current.id, (latest) => {
          if (latest.checkRun !== run || latest.status !== 'pending') return undefined;
          const checks = latest.checks.map((candidate, at) => at === index
            ? { ...candidate, exitCode: result.code, durationMs, ranAt: started, ...(output ? { output } : {}) } : candidate);
          return { ...latest, checks };
        });
        if (!saved) return;
        await this.deps.changed(saved);
        if (result.code !== 0) return void await this.finish(saved, run, 'failed',
          `\`${check.command}\`${check.repository ? ` (in ${check.repository})` : ''} exited ${result.code} after ${formatDuration(durationMs)}`);
      }
      const current = await environmentChange(store, claimed.taskId, claimed.id);
      if (current) await this.finish(current, run, 'passed');
    } finally { await access.release().catch(() => undefined); }
  }

  private async finish(change: EnvironmentChange, run: string, state: 'passed' | 'failed' | 'not-checked', note?: string) {
    const saved = await updateEnvironmentChange(this.deps.store, change.taskId, change.id, (current) => {
      if (current.checkRun !== run || current.status !== 'pending' || current.checkState !== 'checking') return undefined;
      const { checkNote: _note, held: _held, ...rest } = current;
      return { ...rest, checkState: state, ...(note ? { checkNote: note } : {}),
        // Confirmed while checking: say now why it was not applied.
        ...(current.confirmed && state !== 'passed' ? { held: `Not applied: ${state === 'failed' ? `a check failed: ${note}` : `its commands could not be checked (${note})`}.` } : {}) };
    });
    if (saved) await this.deps.changed(saved);
  }

  /** Tell the proposing agent its change failed its check, or could not be checked, with the output. Once. */
  private async tellFailure(change: EnvironmentChange): Promise<void> {
    const task = await this.deps.store.taskMetadataAsync(change.taskId);
    // A cancelled task applies nothing and is not woken.
    if (task && task.lastView?.status !== 'cancelled') {
      const failed = change.checks.find((check) => check.exitCode !== undefined && check.exitCode !== 0);
      const text = change.checkState === 'failed'
        ? `Your environment change (${changedFieldsWords(change)}) failed its check: ${change.checkNote ?? 'a command failed'}.`
          + `${failed?.output ? `\n\n\`\`\`\n${failed.output}\n\`\`\`` : ''}`
          + '\n\nIt will not be applied. Fix the command (or what it needs) and propose the change again with propose_environment_change; that replaces this one.'
        : `Your environment change (${changedFieldsWords(change)}) could not be checked: ${change.checkNote ?? 'its commands did not run'}.`
          + ' It will not be applied. Propose it again with propose_environment_change to check it again.';
      await this.deps.tell(change.taskId, text);
    }
    await updateEnvironmentChange(this.deps.store, change.taskId, change.id, (current) => current.told ? undefined : { ...current, told: true });
  }

  /** Setup's check failed: the image build applying the change started. Tell the proposing task and whoever applied it. Once. */
  private async reportBuildFailure(change: EnvironmentChange): Promise<void> {
    const build = change.applied!.build!;
    const what = `The environment change (${changedFieldsWords(change)}) was applied, but building the project's image on ${build.provider} failed`
      + `${build.error ? `:\n\n\`\`\`\n${build.error.slice(-1500)}\n\`\`\`` : '.'}`;
    const task = await this.deps.store.taskMetadataAsync(change.taskId);
    if (task && task.lastView?.status !== 'cancelled')
      await this.deps.tell(change.taskId, `${what}\n\nNew tasks start without it until a build succeeds. Find the failing Setup command, fix it, and propose the corrected Setup with propose_environment_change.`);
    const by = change.resolution?.by;
    if (by?.startsWith('user:'))
      await this.deps.mention(change.taskId, [by], `${what}\n\nProject Settings → Environment → Build now retries it.`).catch(() => undefined);
    await updateEnvironmentChange(this.deps.store, change.taskId, change.id, (current) => {
      const now = current.applied?.build;
      return now && !now.reported ? { ...current, applied: { ...current.applied, build: { ...now, reported: true } } } : undefined;
    });
  }
}

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}
