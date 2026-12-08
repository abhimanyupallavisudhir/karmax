/**
 * An authorized agent called in to decide a request (KarmaxApi.callAvatar, wiki
 * features/avatars § Calling one in) is a task of its own, which can end
 * without deciding: it failed (its computer never came, its model refused),
 * someone cancelled it, or its agent finished without deciding. The request
 * must not stay pending with nobody asked (#1208: an organization's authorized agent's
 * decide task failed in Setup, and its authorization request waited for good).
 * Each call is recorded until its task ends; then it is called once more if it
 * failed, and otherwise — or if that one ends undecided too — the request goes
 * to the people who can decide it, as the console's summon would send it.
 */

/** The request an authorized agent was called in to decide: one of the asking task's,
 * by its kind (src/domain/decision-kinds.ts) and id. */
export interface AvatarCallSubject {
  kind: 'authorization' | 'permission' | 'credential' | 'connection' | 'spend' | 'relay' | 'elicitation';
  id: string;
}

/** A decide call under way: everything needed to make it again. */
export interface AvatarCall {
  /** The task that decides (a fork of the authorized agent). */
  forkTaskId: string;
  avatarId: string;
  role: 'decide';
  title: string;
  prompt: string;
  /** Where a failure to call it is recorded: the asking task. */
  failure: { taskId: string; type: string; payload: Record<string, unknown> };
  /** Judged as this person (a person's own authorized agent deciding for their items). */
  person?: string;
  subject: AvatarCallSubject;
  organizationId: string;
  /** 1 for the first call, 2 for the call made again. */
  attempt: number;
  /** Whether it ran without a computer. */
  computerless: boolean;
  at: number;
}

export const AVATAR_CALL_PREFIX = 'avatar-call:';
export const avatarCallKey = (forkTaskId: string) => `${AVATAR_CALL_PREFIX}${forkTaskId}`;

/** How many times an authorized agent is called for one request before people are asked. */
export const AVATAR_CALL_ATTEMPTS = 2;

/** How a decide call's task ended: its view's status, or `missing` once it was deleted. */
export type AvatarCallEnd = 'done' | 'cancelled' | 'failed' | 'missing';

/**
 * What follows the end of a call whose request is (`open`) or is not still
 * waiting: nothing (it was decided, withdrawn or ignored), the authorized agent called
 * again (its task failed: a fault, not a choice), or the request left to
 * people (cancelled or deleted by someone, finished without deciding — the
 * authorized agent's own way of leaving it to people — or failed twice).
 */
export function afterAvatarCall(call: Pick<AvatarCall, 'attempt'>, end: AvatarCallEnd, open: boolean): 'forget' | 'call-again' | 'people' {
  if (!open) return 'forget';
  if (end === 'failed' && call.attempt < AVATAR_CALL_ATTEMPTS) return 'call-again';
  return 'people';
}

/** The decision kinds (task-asks.ts taskRequests) a subject's request is listed under. */
export function subjectKinds(subject: AvatarCallSubject): string[] {
  return subject.kind === 'connection' ? ['connection', 'account', 'project-account'] : [subject.kind];
}
