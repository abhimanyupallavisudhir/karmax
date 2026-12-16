/**
 * Start a build of a project's environment recipe on the computer it runs
 * on: the Build now button (POST /api/projects/:id/environment/build) and a
 * confirmed environment change (src/platform/environment-changes.ts) share it.
 * The build runs in the background; its record (ready, failed) is what
 * Project Settings → Environment shows.
 */
import type { Store } from '../store/db.js';
import type { Project } from '../domain/types.js';

/** What starting a build needs of the organization's provider accounts (src/world/connections.ts). */
export interface BuildConnections {
  reachable?(organizationId: string): Promise<Array<{ provider: string; managed?: boolean; features: { environmentBuilds: boolean } }>>;
  resolve?(organizationId: string | undefined, provider: string): Promise<{ apiKey?: string; config?: unknown } | undefined>;
}

/** The providers whose worlds start from a built image; VM and host worlds run setup live. */
export const BUILDING_PROVIDERS = new Set(['e2b', 'daytona', 'container']);

/** The computer a build is for: the one asked, else the project's, with "Any" read as the
 * first of the organization's that bakes environments (E2B, Daytona). */
export async function buildProvider(store: Store, project: Project, connections: BuildConnections | undefined,
  asked?: string): Promise<string> {
  const config = await store.effectiveProjectConfig(project);
  const provider = String(asked ?? config.worldProvider ?? 'worktree');
  if (provider !== 'any') return provider;
  const reach = (await connections?.reachable?.(project.organizationId ?? 'org_personal')) ?? [];
  const ordered = [...reach].sort((a, b) => Number(!!a.managed) - Number(!!b.managed));
  const chosen = ordered.find((view) => view.features.environmentBuilds) ?? ordered[0];
  if (!chosen) throw new Error('connect a computer in Settings → Computers first');
  return chosen.provider;
}

/** Start building the recipe as it is now; returns at once with what is being built. `onFinished`
 * runs once its record says ready or failed (in this process: a restart mid-build leaves the record building). */
export async function startEnvironmentBuild(store: Store, project: Project, connections: BuildConnections | undefined,
  asked?: string, onFinished?: () => Promise<void> | void): Promise<{ provider: string; digest: string; buildId: string }> {
  const { ProjectEnvironment, beginEnvironmentBuild, finishEnvironmentBuild, environmentBuildIsActive, recordEnvironmentBuilder }
    = await import('../store/project-environment.js');
  const environments = new ProjectEnvironment(store);
  const spec = await environments.spec(project.id);
  if (!spec) throw new Error('accept or configure an environment proposal first');
  const provider = await buildProvider(store, project, connections, asked);
  const digest = environments.digest(spec);
  const connection = ['e2b', 'daytona'].includes(provider) ? await connections?.resolve?.(project.organizationId, provider) : undefined;
  const config = connection?.config as { apiUrl?: string; target?: string; template?: string } | undefined;
  const scope = { organizationId: project.organizationId ?? 'org_personal',
    transferGeneration: (await store.kvGet(`project-transfer-current:${project.id}`)) ?? '' };
  const { buildEnvironment } = await import('./environment-build.js');
  const attempt = await beginEnvironmentBuild(store, project.id, scope, provider, digest);
  void buildEnvironment({ provider, projectId: project.id, digest, spec, buildId: attempt.buildId,
    resources: (await store.effectiveProjectConfig(project)).resources,
    onBuilderCreated: (id) => recordEnvironmentBuilder(store, attempt, id),
    assertActive: async () => { if (!await environmentBuildIsActive(store, attempt)) throw new Error('Environment build was invalidated.'); },
    ...(connection ? { connection: { apiKey: connection.apiKey, apiUrl: config?.apiUrl, target: config?.target, template: config?.template } } : {}) })
    .then((result) => finishEnvironmentBuild(store, attempt, { ref: result.ref, ...(result.base ? { base: result.base } : {}), status: 'ready' }),
      (error) => finishEnvironmentBuild(store, attempt,
        { status: 'failed', error: String(error instanceof Error ? error.message : error).slice(0, 800) }))
    .then(() => onFinished?.())
    .catch((error) => console.error('Failed to persist environment build completion', error));
  return { provider, digest, buildId: attempt.buildId };
}
