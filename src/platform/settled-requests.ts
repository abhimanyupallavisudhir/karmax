import type { Store } from '../store/db.js';
import { PermissionRequests } from './permission-requests.js';
import { AuthorizationRequests } from './authorization-requests.js';
import { VaultItems, releaseReferenceCopies } from '../autonomy/vault-items.js';
import { CONNECTION_PREFIX, OPEN_CONNECTION, ignoreTaskConnectionRequests } from '../integrations/connection-requests.js';
import { tasksWithPendingRepositoryAccess, withdrawRepositoryAccessRequests } from '../integrations/repository-access.js';
import { ELICITATION_PREFIX, type McpElicitation } from './mcp-elicitations.js';
import { relayRequests, saveRelayBinding, withdrawRelayRequest } from './relays.js';

/** Who ignored a request whose task settled. */
export const TASK_SETTLED = 'system:task-settled';

/**
 * Statuses after which a task's requests stop asking (PL-10). Not `failed`:
 * reconcile fails every task a crash stopped, and recovery resumes them still
 * waiting on their requests.
 */
export const SETTLES_REQUESTS = new Set<string>(['done', 'cancelled']);

/**
 * A task that is done or cancelled asks nobody anything any more: no decision
 * could reach it. Its permission requests are withdrawn; its credential,
 * authorization and app-connection requests are ignored, as a person's Ignore
 * would, so they stay answerable but notify nobody. Each change is announced
 * with the event that discharges its inbox rows.
 */
export async function settleTaskRequests(store: Store, organizationId: string, taskId: string, status: string): Promise<void> {
  const reason = `task ${status}`;
  for (const request of (await new PermissionRequests(store, organizationId).withdrawForTask(taskId, reason)))
    (await store.appendEvent({ taskId, type: 'permission.approval-resolved', ts: Date.now(),
      payload: { requestId: request.id, action: 'withdraw', reason } }));
  for (const request of (await withdrawRepositoryAccessRequests(store, organizationId, taskId)))
    (await store.appendEvent({ taskId, type: 'repository-access.approval-resolved', ts: Date.now(),
      payload: { requestId: request.id, action: 'withdraw', reason } }));
  for (const request of (await new VaultItems(store, undefined, undefined, organizationId).ignoreTaskRequests(taskId, TASK_SETTLED)))
    (await store.appendEvent({ taskId, type: 'credential.approval-dismissed', ts: Date.now(), payload: { requestId: request.id } }));
  for (const request of (await new AuthorizationRequests(store, organizationId).ignoreTaskRequests(taskId, TASK_SETTLED))) {
    (await store.appendEvent({ taskId, type: 'authorization.approval-dismissed', ts: Date.now(), payload: { requestId: request.id } }));
  }
  (await ignoreTaskConnectionRequests(store, taskId, TASK_SETTLED));
  // Browsing through a person's computer: its asks are withdrawn, and the computer it was bound to forgotten.
  for (const request of await relayRequests(store, { taskId })) {
    if (!(await withdrawRelayRequest(store, request.id, TASK_SETTLED, reason))) continue;
    (await store.appendEvent({ taskId, type: 'relay.approval-resolved', ts: Date.now(),
      payload: { requestId: request.id, ownerUserId: request.owner, action: 'withdraw', reason } }));
  }
  await saveRelayBinding(store, taskId, undefined);
  // Its copies of password-manager values, kept only to hide them from what it showed.
  (await releaseReferenceCopies(store, taskId));
  // An MCP server's open questions expire: no call is left to answer.
  for (const row of (await store.kvEntries(`${ELICITATION_PREFIX}${taskId}:`))) {
    let r: McpElicitation;
    try { r = JSON.parse(row.value); } catch { continue; }
    if (r.status !== 'open') continue;
    if (await store.kvCompareAndSet(row.key, row.value, JSON.stringify({ ...r, status: 'expired' })))
      (await store.appendEvent({ taskId, type: 'mcp.elicitation-resolved', ts: Date.now(), payload: { requestId: r.id, action: 'expired', reason } }));
  }
}

/** Every task with a request still asking someone, of any kind. */
export async function tasksWithOpenRequests(store: Store): Promise<Set<string>> {
  const tasks = new Set<string>();
  const organizations = new Set(['org_personal', ...(await store.listOrganizations()).map((organization) => organization.id)]);
  for (const organizationId of organizations) {
    for (const request of (await new PermissionRequests(store, organizationId).requests({ status: 'pending' }))) tasks.add(request.taskId);
    for (const request of (await new VaultItems(store, undefined, undefined, organizationId).requests({ status: 'pending' })))
      if (!request.dismissed) tasks.add(request.taskId);
    for (const request of (await new AuthorizationRequests(store, organizationId).requests({ status: 'pending' })))
      if (!request.dismissed && request.target.kind === 'task') tasks.add(request.target.taskId);
    for (const taskId of (await tasksWithPendingRepositoryAccess(store, organizationId))) tasks.add(taskId);
  }
  for (const { value } of (await store.kvEntries(CONNECTION_PREFIX))) {
    try {
      const c = JSON.parse(value);
      if (OPEN_CONNECTION.includes(c.status) && !c.dismissed && c.taskId) tasks.add(c.taskId);
    } catch { /* an unreadable record is left alone */ }
  }
  for (const request of await relayRequests(store)) if (request.status === 'pending' && !request.dismissed) tasks.add(request.taskId);
  return tasks;
}

/**
 * How many requests of one task still wait on someone, of every kind (wiki
 * features/task-status § One label): the same rule as the task's label and
 * Status card (`openRequests`), so what holds the agent is what people see
 * asked. Such a request is an ask, so a Do turn that ends with one open waits
 * for its answer rather than going to Review (software-dev EXPLICIT_ASKS);
 * its decision reaches the agent as a message. One put off (Ignore / Not now)
 * asks nobody and holds nothing; it stays decidable on the Status card.
 * A failed read throws (strict), so the activity retries rather than reading
 * it as none and sending a task with a request pending to Review.
 */
export async function openTaskRequests(store: Store, organizationId: string, taskId: string): Promise<number> {
  // Imported when used: task-needs reads every request module, some of which import this one.
  const { openRequests } = await import('./task-needs.js');
  return (await openRequests(store, organizationId, taskId, { strict: true })).length;
}
