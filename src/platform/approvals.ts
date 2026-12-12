/**
 * An approval holds only while its approver could still give it (wiki
 * features/permission-engine § Approvals). A capability someone approved for a
 * task — a `request_permission` ask, a vault credential "for this task" — is
 * that approver's authority lent to the task, so it lasts as long as theirs
 * does: lowering, removing or disabling the approver ends what they approved,
 * at the next check, mid-turn too, as a person's own grant does (`personBound`).
 *
 * The stores that keep approvals (permission-requests.ts, vault-items.ts) and
 * the token check (tokens.ts) ask `approvalHolds`; production connects the
 * live check once (`connectLiveAuthority` → `approverHoldsNow` in
 * task-authority.ts), per store. Without a connection (standalone stores)
 * every recorded approval stands, as before.
 */
import type { Capability } from './capabilities.js';

/** What an approval approved, and which rule its approver met: holding it (a permission) or deciding the vault's request (a credential). */
export interface Approval { capability: Capability; by?: string; kind: 'permission' | 'credential' }
export interface ApprovalPlace {
  /** The task the approval is for, and its project: where the approver must still hold it. */
  taskId: string;
  projectId?: string;
  organizationId?: string;
  /** Tasks already being judged (an approval by a task's agent asks that task's authority): no cycles. */
  seen?: Set<string>;
}
export type ApprovalBound = (approval: Approval & { by: string }, place: ApprovalPlace) => Promise<boolean>;

/** Per store: the people, Authorizers and tasks an approver can be are that store's. */
const bounds = new WeakMap<object, ApprovalBound>();

/** Connect the live check for `store` (production: `connectLiveAuthority`); `undefined` disconnects it. */
export function connectApprovalBound(store: object, check: ApprovalBound | undefined): void {
  if (check) bounds.set(store, check); else bounds.delete(store);
}

/**
 * Whether an approval kept in `store` still holds. tavya's own (`system:…`)
 * and ones recorded without an approver (before approvers were kept) stand:
 * there is nobody to ask. A check that fails is a refusal.
 */
export async function approvalHolds(store: object | undefined, approval: Approval, place: ApprovalPlace): Promise<boolean> {
  const by = approval.by;
  const bound = store ? bounds.get(store) : undefined;
  if (!by || by.startsWith('system:') || !bound) return true;
  return bound({ ...approval, by }, place).catch(() => false);
}
