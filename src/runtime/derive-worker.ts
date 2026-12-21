import type { Store } from '../store/db.js';
import type { ObjectStore } from '../store/objects.js';
import type { ProjectFiles } from '../world/project-files.js';
import type { GitBrokerCredential } from '../world/git-broker.js';
import type { Derivations } from '../platform/derivations.js';
import type { Converters } from '../world/derive/converters.js';
import type { FilesActivity } from '../platform/files-activity.js';

/**
 * Files' derivations for one process (wiki ops/deriver, features/project-files
 * § Thumbnails and previews): what serves listings and derived objects, and
 * the queue's worker, which only one process of an installation runs.
 *
 * The queue runs where the activity worker runs, holding the home's worker
 * lock (src/util/instance.ts): in process mode (`KARMAX_WORKER_MODE=process`,
 * hosted's default) that is the worker child, which serves no HTTP; in one
 * combined process, that process. Its jobs open files through the native
 * restic reader and Git: index loads, zstd and JSON parsing that held the
 * gateway's only thread for seconds on 2026-12-20 (#1666). So the gateway
 * never starts it in process mode: it reads derived files and queues jobs,
 * and the child claims them (tests/derive-worker.test.ts).
 */
export interface ProcessDerivations {
  derivations: Derivations;
  converters?: Converters;
  /** Where a project's places are, as derivations and file events read them. */
  activity: FilesActivity;
  /** Stop the queue (if it runs here) and the converter host this process started; never waits past `withinMs`. */
  stop(withinMs?: number): Promise<void>;
}

/** How long stopping the queue may wait for its jobs to hand back (a conversion hangs up at once; a Git clone in an open does not). */
export const DERIVE_STOP_MS = 10_000;

export async function processDerivations(input: {
  store: Store;
  objects?: ObjectStore;
  files: ProjectFiles;
  gitCredential: (projectId: string, sshUrl: string) => Promise<GitBrokerCredential>;
  hosted: boolean;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}): Promise<ProcessDerivations> {
  const env = input.env ?? process.env;
  const { Derivations } = await import('../platform/derivations.js');
  const { Converters } = await import('../world/derive/converters.js');
  const { FilesActivity } = await import('../platform/files-activity.js');
  const log = input.log ?? ((line: string) => console.warn(`[derive] ${line}`));
  // A client of the deriver container's socket, or a host started here on first use (KARMAX_DERIVE=local, off hosted): nothing runs until a job asks.
  const converters = Converters.fromEnv(env, { hosted: input.hosted, log });
  const activity = new FilesActivity({ store: input.store, files: input.files, git: input.gitCredential });
  const derivations = new Derivations({ store: input.store, ...(input.objects ? { objects: input.objects } : {}), files: input.files,
    ...(converters ? { converters } : {}), log, activity, concurrency: Math.max(1, Number(env.KARMAX_DERIVE_CONCURRENCY) || 2) });
  let stopped: Promise<void> | undefined;
  return {
    derivations,
    activity,
    ...(converters ? { converters } : {}),
    stop(withinMs = DERIVE_STOP_MS) {
      return stopped ??= (async () => {
        // stop() takes effect at once (nothing more is claimed or started here); waiting only lets jobs in hand defer themselves.
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([derivations.stop().catch(() => undefined), new Promise<void>((resolve) => { timer = setTimeout(resolve, withinMs); timer.unref?.(); })]);
        clearTimeout(timer);
        converters?.close();
      })();
    },
  };
}
