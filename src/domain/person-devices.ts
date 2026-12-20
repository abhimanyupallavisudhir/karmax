/**
 * A person's own devices that agents wait on (wiki features/person-devices):
 * their browser (the tavya extension, `/ws/browser`) and their computer (the
 * browsing relay of `tavya relay` or the desktop app, `/ws/relay`). Pure: what a
 * waiter is, which device satisfies it, and what agents hear. The waiters
 * themselves are kept by src/platform/person-devices.ts.
 *
 * Owner, 2026-12-20: "every instance of relay, browser extension stuff that
 * breaks when the computer is offline or whatever, continues smoothly once the
 * computer is back online." One mechanism for every device: a refusal writes a
 * waiter, the device's hello wakes it.
 */
import { possessive } from './personal-items.js';

export type DeviceKind = 'browser' | 'computer';
export const DEVICE_KINDS: readonly DeviceKind[] = ['browser', 'computer'];

/** What a refused (or paused) task waits for: this person's device of this kind, at least this version. */
export interface DeviceNeed {
  /** The account that must connect: the device's owner (never the caller, when they differ). */
  user: string;
  kind: DeviceKind;
  /** The feature needs at least this version of it (blind fill: an extension of 1.3.0). */
  minVersion?: string;
  /** What needed it, in a few words ("person_browser", "model-login renewal"): for the log and the wake text. */
  feature?: string;
}

/** A waiter as kept: `person-device:wait:<user>:<kind>:<task>`. */
export interface DeviceWaiter {
  at: number;
  minVersion?: string;
  feature?: string;
}

/** A device that came online (or is online now). */
export interface DeviceSeen {
  user: string;
  kind: DeviceKind;
  /** The extension's or relay's version; '' when it did not say. */
  version: string;
  /** "Chrome on macOS", the computer's name. */
  label?: string;
}

/**
 * A waiter is kept this long, or until its task ends if that comes first
 * (CEO, 2026-12-20: a person away for a weekend still resumes Friday's work).
 * Past it the task is woken once to say it gave up waiting.
 */
export const DEVICE_WAIT_KEPT_MS = 7 * 86_400_000;

/** Versions compare by their numbers (1.10.0 > 1.9.2); a missing or unreadable one is older than any. */
export function versionAtLeast(version: string | undefined, min: string | undefined): boolean {
  if (!min) return true;
  const parse = (text: string) => text.trim().replace(/^v/, '').split(/[.+-]/).slice(0, 3).map((part) => Number.parseInt(part, 10));
  const have = parse(version ?? '');
  const need = parse(min);
  if (!version || have.some((n) => Number.isNaN(n))) return false;
  for (let i = 0; i < 3; i++) {
    const a = have[i] ?? 0, b = need[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

/** Whether this device satisfies a waiter: same account and kind (the key says so), version high enough. */
export const satisfies = (device: Pick<DeviceSeen, 'version'>, waiter: Pick<DeviceWaiter, 'minVersion'>): boolean =>
  versionAtLeast(device.version, waiter.minVersion);

const NOUN: Record<DeviceKind, string> = { browser: 'browser', computer: 'computer' };

/** "Ada's browser (Chrome on macOS)". */
export function deviceName(kind: DeviceKind, ownerName: string | undefined, label?: string): string {
  return `${ownerName ? possessive(ownerName) : 'The person’s'} ${NOUN[kind]}${label ? ` (${label})` : ''}`;
}

/**
 * How an agent waits for a person's device that is away, said at the end of
 * every refusal: it is woken by itself, so it never asks in a message.
 */
export function deviceMeanwhileText(kind: DeviceKind): string {
  const own = kind === 'browser' ? 'your own browser (chrome-devtools)' : 'this task’s own connection';
  return `tavya wakes this task the moment it is back: to wait for it, pause (e.g. pause {minutes: 240}); or carry on with ${own} meanwhile. `
    + 'Don’t ask the person in a message.';
}

/** The device is back: what a task waiting on it hears (it is woken with it). */
export function deviceBackText(args: { kind: DeviceKind; ownerName?: string; label?: string; since?: number; now: number }): string {
  const hhmm = (at: number) => new Date(at).toISOString().slice(11, 16);
  const away = args.since !== undefined && args.now - args.since >= 60_000 ? ` (you were refused at ${hhmm(args.since)} UTC)` : '';
  return `${deviceName(args.kind, args.ownerName, args.label)} is connected to tavya again${away}. Continue the work that needed it.`;
}

/** A device came back, but older than the feature needs: the task keeps waiting, and hears why once. */
export function deviceTooOldText(args: { kind: DeviceKind; ownerName?: string; version: string; minVersion: string }): string {
  const what = args.kind === 'browser' ? 'tavya extension' : 'tavya relay';
  return `${deviceName(args.kind, args.ownerName)} is back, but its ${what} is ${args.version || 'of an unknown version'}; this needs ${args.minVersion} or later. `
    + 'This task keeps waiting, and is woken when an updated one connects.';
}

/** A waiter kept DEVICE_WAIT_KEPT_MS without the device coming back: its task is told once, then it is dropped. */
export function deviceGaveUpText(args: { kind: DeviceKind; ownerName?: string; at: number }): string {
  return `${deviceName(args.kind, args.ownerName)} has not come back since ${new Date(args.at).toISOString().slice(0, 10)}; tavya stopped waiting for it. `
    + 'Carry on without it, or ask again if you still need it.';
}
