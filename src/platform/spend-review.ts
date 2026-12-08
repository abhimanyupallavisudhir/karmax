import type { TaskView } from '../domain/types.js';
import type { Store } from '../store/db.js';
import { avatarDecision, type AvatarDecision } from './avatar-decisions.js';

const WAITING = new Set(['pending_approval', 'needs_funding']);

/**
 * A spend's Approve/Deny buttons (and its funding link) are asked once: from
 * the moment its request is decided they are marked `resolved`, whatever the
 * workflow's copy of the review info still says, so no page offers them again
 * (#960: approved twice). They stay in the list so action indices never shift.
 */
export async function withSpendResolutions(
  store: { getPaymentSpendRequest(id: string): Promise<{ taskId?: string; status?: string; resolvedBy?: string } | undefined> }
    & Partial<Pick<Store, 'kvGet' | 'getTask'>>,
  taskId: string, view: TaskView,
): Promise<TaskView> {
  const actions = view.reviewInfo?.actions;
  const ids = [...new Set((actions ?? []).map((action) => action.requestId).filter((id): id is string => !!id))];
  if (!actions || !ids.length) return view;
  const resolved = new Map<string, 'approved' | 'denied'>();
  // An authorized agent called in to decide it (a person's card whose owner lets their authorized agent decide, avatar-decisions.ts).
  const avatars = new Map<string, AvatarDecision>();
  for (const id of ids) {
    const request = await store.getPaymentSpendRequest(id);
    if (!request || request.taskId !== taskId) continue;
    const waiting = WAITING.has(String(request.status));
    if (store.kvGet && store.getTask) {
      const decision = await avatarDecision(store as Pick<Store, 'kvGet' | 'getTask'>, { taskId, requestId: id },
        { open: waiting, ...(request.resolvedBy ? { by: String(request.resolvedBy) } : {}), declined: request.status === 'denied' }).catch(() => undefined);
      if (decision) avatars.set(id, decision);
    }
    if (!waiting) resolved.set(id, request.status === 'denied' ? 'denied' : 'approved');
  }
  if (!resolved.size && !avatars.size) return view;
  return { ...view, reviewInfo: { ...view.reviewInfo, actions: actions.map((action) => {
    const outcome = action.requestId ? resolved.get(action.requestId) : undefined;
    const avatar = action.requestId && action.kind === 'payment' && action.operation === 'approve' ? avatars.get(action.requestId) : undefined;
    return outcome || avatar ? { ...action, ...(outcome ? { resolved: outcome } : {}), ...(avatar ? { avatarDecision: avatar } : {}) } : action;
  }) } };
}
