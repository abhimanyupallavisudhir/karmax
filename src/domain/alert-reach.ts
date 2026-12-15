import type { Urgency } from './types.js';

/**
 * What can interrupt one person for an ask at one urgency, in one organization,
 * right now (wiki features/push-and-voice § Who an ask can alert). The inbox
 * row and an open console page are always there; these are the channels that
 * reach a person who is not looking at tavya.
 */
export interface AlertReach {
  userId: string;
  name?: string;
  urgency: Urgency;
  /** The person asked for this level to interrupt them (its Push box in Profile → Notifications). */
  wanted: boolean;
  /** Devices this ask is pushed to: their devices when the level is pushed, else 0. */
  pushDevices: number;
  /** Devices they have at all (some with the level off). */
  devices: number;
  /** Email goes out for this level, and this installation sends email. */
  email: boolean;
}

/** The first urgent ask that could not interrupt a person: the console's
 * one-time tip (`GET /api/inbox/unalerted`), until they dismiss it or a device
 * of theirs gets push. */
export interface MissedAlert {
  at: number;
  urgency: Urgency;
  organizationId: string;
  inboxId: string;
  taskId: string;
  seenAt?: number;
}

/** Per person first, so a device of theirs clears every organization's at once. */
export const missedAlertPrefix = (userId: string): string => `unalerted:${userId}:`;
export const missedAlertKey = (organizationId: string, userId: string): string => `${missedAlertPrefix(userId)}${organizationId}`;

export function readMissedAlert(raw: string | undefined): MissedAlert | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<MissedAlert>;
    return typeof value?.at === 'number' && typeof value.inboxId === 'string' && typeof value.organizationId === 'string'
      && typeof value.taskId === 'string' && typeof value.urgency === 'string' ? value as MissedAlert : undefined;
  } catch { return undefined; }
}

/** Something will interrupt them: a pushed device or an email. */
export function alerts(reach: AlertReach): boolean {
  return reach.pushDevices > 0 || reach.email;
}

/** One person's line in an agent's tool result: who it reached, and through what. */
export function reachLine(reach: AlertReach): string {
  const who = reach.name || `user:${reach.userId}`;
  const via = [
    ...(reach.pushDevices ? [`push to ${reach.pushDevices} device${reach.pushDevices === 1 ? '' : 's'}`] : []),
    ...(reach.email ? ['email'] : []),
  ];
  if (via.length) return `${who}: ${via.join(' and ')}`;
  if (!reach.wanted) return `${who}: in their inbox only (they don't get alerts for ${reach.urgency} asks)`;
  const missing = reach.devices ? 'push is off for this level on their devices' : 'no device of theirs has push on';
  return `${who}: nothing can alert them (${missing}; email off): they see it only when they open tavya`;
}

/** The note an agent reads when an urgent ask can ring nobody it went to. */
export function unreachableNote(reaches: AlertReach[]): string | undefined {
  const silent = reaches.filter((reach) => reach.wanted && !alerts(reach));
  if (!silent.length || silent.length < reaches.filter((reach) => reach.wanted).length) return undefined;
  return 'No device can alert them now: they see this when they next open tavya, which then shows them how to turn alerts on. '
    + 'If it cannot wait, plan for a late answer.';
}
