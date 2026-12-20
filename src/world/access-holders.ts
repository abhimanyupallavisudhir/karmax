import { AsyncLocalStorage } from 'node:async_hooks';
import { Context } from '@temporalio/activity';

/**
 * Who holds a world's access, in words a person can follow to the code: the
 * gateway route a request came in on (`GET /api/tasks/:id/files`), else the
 * Temporal activity it runs in (`activity runAgentTurn`), else `unnamed`.
 * A park that waits for an access, or gives up because of one, names these
 * (tavya#1599: two missed parks on tavya.io whose holder nothing recorded).
 */
const caller = new AsyncLocalStorage<string>();

/** Run `work` with accesses it takes labelled `label`. */
export function withAccessCaller<T>(label: string, work: () => T): T { return caller.run(label, work); }

/** The label of an access taken now. */
export function accessCaller(): string {
  const label = caller.getStore();
  if (label) return label;
  try { return `activity ${Context.current().info.activityType}`; }
  catch { return 'unnamed'; }
}

/** A request's route with its ids taken out, so one label names one route. */
export function routeLabel(method: string | undefined, pathname: string): string {
  const route = pathname
    .replace(/\/[A-Za-z]+_[A-Za-z0-9]{6,}(?=\/|$)/g, '/:id')
    .replace(/\/[0-9a-fA-F-]{16,}(?=\/|$)/g, '/:id');
  return `${method ?? 'GET'} ${route}`.slice(0, 160);
}
