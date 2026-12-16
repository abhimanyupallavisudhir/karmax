import type { Store } from '../store/db.js';
import type { KarmaxApi } from '../platform/api.js';
import type { TokenAuthority } from '../platform/tokens.js';
import { REPAIR_TEMPLATE_ID, STORE_TASKS } from '../domain/task-store.js';
import { automationSponsor } from '../platform/automation-sponsor.js';
import { normalizeTriggers } from '../domain/triggers.js';
import { eventTypeMatches } from '../domain/project-events.js';
import type { GithubProjectWebhookEvent, GithubWebhookResult } from './github-app.js';

/**
 * GitHub into the project event inbox (wiki features/events-and-automations).
 * Every delivery for an attached repository is a project event;
 * a default-branch workflow failure — or a deployment run GitHub never created
 * (the deployment monitor) — is `github.workflow.failed`.
 *
 * Repairing those failures used to be a rail hard-coded in the gateway. It is
 * now an ordinary repeatable task, "Repair GitHub workflow", installed from the
 * task store into every project when it is created (projects from before, at
 * boot; any left without it, at their first failure): people can read, edit,
 * pause or delete it like any other task, and a project that already has a task
 * reacting to workflow failures keeps its own. Deleting it is respected.
 */

/** The marker that a project has (or had, and deleted) its recovery task. */
export const recoverySeriesKey = (projectId: string) => `github:recovery-series:${projectId}`;

/** A workflow failure's event key: one per run (or incident), whoever reports it. */
export const workflowFailureKey = (payload: Pick<GithubProjectWebhookEvent['payload'], 'repositoryId' | 'runId' | 'incidentKey'>) =>
  `workflow:${payload.repositoryId}:${payload.incidentKey ?? payload.runId}`;

// The repair task is one of the task store's automations (src/domain/task-store.ts).
export { RECOVERY_PROMPT, RECOVERY_TITLE, RECOVERY_TRIGGER } from '../domain/task-store.js';

export class GithubEvents {
  constructor(private deps: { api: Pick<KarmaxApi, 'ingestProjectEvent' | 'createTask'>; store: Store; tokens: TokenAuthority }) {}

  /** Record one webhook result's deliveries and workflow failures; returns how many were new. */
  async ingest(result: Pick<GithubWebhookResult, 'inbox' | 'projectEvents'>): Promise<number> {
    let recorded = 0;
    for (const event of result.inbox ?? []) {
      const { duplicate } = await this.deps.api.ingestProjectEvent(
        { organizationId: event.organizationId, projectId: event.projectId, source: 'github', origin: event.origin, hops: 0 },
        { type: event.type, key: event.key, ...(event.subject ? { subject: event.subject } : {}), payload: event.payload });
      if (!duplicate) recorded++;
    }
    return recorded + await this.recordFailures(result.projectEvents ?? []);
  }

  /** Workflow failures from a delivery, the deployment monitor or landing
   *  (src/integrations/shared-ci-failures.ts). The incident
   *  key collapses check_run/workflow_run deliveries and repeated monitor polls. */
  async recordFailures(events: GithubProjectWebhookEvent[]): Promise<number> {
    let recorded = 0;
    for (const event of events) {
      const incident = event.payload.incidentKey ?? String(event.payload.runId);
      // An incident the gateway's former recovery rail already handled.
      if ((await this.deps.store.kvGet(`github:workflow-recovery:${event.projectId}:${event.payload.repositoryId}:${incident}`))?.startsWith('task_')) continue;
      const project = await this.deps.store.getProject(event.projectId);
      if (!project) continue;
      const organizationId = project.organizationId ?? 'org_personal';
      await this.ensureRecoveryTask(event.projectId, organizationId);
      const { duplicate } = await this.deps.api.ingestProjectEvent(
        { organizationId, projectId: event.projectId, source: 'github', origin: 'external', hops: 0 },
        { type: event.type, key: workflowFailureKey(event.payload),
          ...(event.payload.url ? { subject: event.payload.url } : {}), payload: event.payload as unknown as Record<string, unknown> });
      if (!duplicate) recorded++;
    }
    return recorded;
  }

  /** Install the repair task into a project, once: never again after it is deleted.
   *  It is for a person, its sponsor (`automationSponsor`): `causedBy`, who made
   *  the project, else the project's owner, else the organization's. */
  async ensureRecoveryTask(projectId: string, organizationId: string, options: { causedBy?: string } = {}): Promise<void> {
    const key = recoverySeriesKey(projectId);
    if (await this.deps.store.kvGet(key)) return;
    const own = (await this.deps.store.listArmedTasks()).find((task) => task.projectId === projectId
      && normalizeTriggers(task.params).some((trigger) => trigger.kind === 'event' && eventTypeMatches(trigger.type, 'github.workflow.failed')));
    if (own) { await this.deps.store.kvSet(key, own.id); return; }
    if (!(await this.deps.store.kvClaim(key, 'creating'))) return;
    // The authority today's rail had: the whole project, as the system.
    const { token } = await this.deps.tokens.mintPrincipal('system:github-recovery', ['*'], projectId, 10 * 60_000, organizationId);
    try {
      // Exactly what installing it from the store makes (its Review route too).
      const repair = STORE_TASKS.find((entry) => entry.id === REPAIR_TEMPLATE_ID)!.task;
      // Its pull requests merge as its sponsor and it asks them, as if they had
      // installed it; its authority stays the one above, none of theirs.
      const sponsor = await automationSponsor(this.deps.store, projectId, options.causedBy);
      const task = await this.deps.api.createTask(token, { projectId, title: repair.title, prompt: repair.prompt,
        params: { ...repair.params, template: REPAIR_TEMPLATE_ID } }, undefined, sponsor ? { createdBy: { kind: 'user', userId: sponsor } } : {});
      await this.deps.store.kvSet(key, task.id);
    } catch (error) {
      await this.deps.store.kvDelete(key);
      throw error;
    } finally {
      await this.deps.tokens.revoke(token);
    }
  }
}
