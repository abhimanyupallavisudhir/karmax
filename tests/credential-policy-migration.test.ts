import { describe, expect, it } from 'vitest';
import { storeBackends } from './helpers/store-backends.js';
import { enumerateCredentials, resolveCredentials, type CredPolicy } from '../src/platform/credentials.js';
import { credPolicyKey, readPolicyLayers } from '../src/platform/credential-sources.js';
import {
  EXPLAINER_ONLY_MIGRATION_KEY, retireExplainerOnly, retireExplainerOnlyPolicies,
} from '../src/platform/credential-policy-migration.js';

/**
 * `explainerOnly` has read as plain `off` since db1a9a99 (2026-11-06). The
 * migration writes each row that still holds it as it has read since, so the
 * field can go and no agent's credentials change (#1633, found by #1627/#1630).
 */

/** How db1a9a99 read a stored policy, kept here as the reference the rewrite must match. */
function readAsBefore(raw: string | undefined): CredPolicy | undefined {
  if (!raw) return undefined;
  const value = JSON.parse(raw) as Record<string, unknown>;
  const list = (field: unknown) => Array.isArray(field) ? field.filter((item): item is string => typeof item === 'string') : undefined;
  const order = list(value.order), on = list(value.on), legacy = list(value.explainerOnly) ?? [];
  const off = [...new Set([...(list(value.off) ?? []), ...legacy.filter((key) => !on?.includes(key))])];
  return { ...(order ? { order } : {}), ...(on ? { on } : {}), ...(off.length || value.off !== undefined ? { off } : {}) };
}

const KEY = 'key:handle:openrouter:mats';
const credentials = enumerateCredentials({
  logins: [
    { provider: 'claude', account: 'personal', path: '/h/cp', loggedIn: true },
    { provider: 'codex', account: 'personal', path: '/h/xp', loggedIn: true },
  ],
  ambient: {}, envKeys: {}, handles: ['openrouter:mats', 'claude:spare'],
});

// The rows tavya.io held on 2026-12-20 (#1630), plus rows the migration must leave alone.
const ORGANIZATION = credPolicyKey.organization('org_personal');
const PROJECT = credPolicyKey.project('proj_tavya');
const TASK_OFF = credPolicyKey.task('task_off');
const TASK_ON = credPolicyKey.task('task_on');
const TASK_GONE = credPolicyKey.task('task_gone');
const BEFORE: Record<string, string> = {
  [ORGANIZATION]: JSON.stringify({ order: ['login:claude:personal', 'login:codex:personal', KEY], on: [KEY], off: [] }),
  [PROJECT]: JSON.stringify({ on: ['login:claude:personal', 'login:codex:personal'], off: [], explainerOnly: [KEY] }),
  [TASK_OFF]: JSON.stringify({ on: [], off: [KEY], explainerOnly: [] }),
  [TASK_ON]: JSON.stringify({ on: [KEY], off: [], explainerOnly: [] }),
  [TASK_GONE]: JSON.stringify({ on: [], off: [KEY], explainerOnly: [] }),
};
/** Every scope an agent resolves its credentials in, over these rows. */
const SCOPES: Array<{ organizationId: string; projectId?: string; taskId?: string }> = [
  { organizationId: 'org_personal' },
  { organizationId: 'org_personal', projectId: 'proj_tavya' },
  ...['task_off', 'task_on', 'task_gone', 'task_plain'].flatMap((taskId) => [
    { organizationId: 'org_personal', projectId: 'proj_tavya', taskId },
    { organizationId: 'org_personal', projectId: 'proj_other', taskId },
  ]),
];

describe('retireExplainerOnly', () => {
  it('moves explainer-only keys into off, keeps one the same row turns on, and drops the field', () => {
    expect(retireExplainerOnly({ order: ['a'], on: ['b'], explainerOnly: ['a', 'b', 'c'] })).toEqual({ order: ['a'], on: ['b'], off: ['a', 'c'] });
    expect(retireExplainerOnly({ off: ['c'], explainerOnly: ['c', 'd'] })).toEqual({ off: ['c', 'd'] });
    expect(retireExplainerOnly({ on: [], explainerOnly: [] })).toEqual({ on: [] });
    expect(retireExplainerOnly({ on: ['b'], explainerOnly: ['b'] })).toEqual({ on: ['b'] });
  });
  it('reads exactly as db1a9a99 read the row it replaces', () => {
    for (const raw of [...Object.values(BEFORE), '{"explainerOnly":["x"],"off":"junk"}', '{"explainerOnly":["x"],"on":["x"],"off":["y","y"]}'])
      expect(retireExplainerOnly(JSON.parse(raw))).toEqual(readAsBefore(raw));
  });
});

describe.each(storeBackends)('explainerOnly credential policies ($name)', ({ open }) => {
  it('rewrites each legacy row once, as it read, and no agent’s credentials change', async () => {
    const store = await open();
    for (const [key, value] of Object.entries(BEFORE)) await store.kvSet(key, value);
    /** Each scope's policy layers and enabled credentials, reading the stored rows with `read`. */
    const effective = (read: (raw: string | undefined) => CredPolicy | undefined) => Promise.all(SCOPES.map(async (scope) => {
      const layers = await readPolicyLayers(async (key) => {
        const policy = read(await store.kvGet(key));
        return policy && JSON.stringify(policy);
      }, scope);
      return { scope, layers, enabled: resolveCredentials(credentials, layers).map((credential) => credential.key) };
    }));
    const before = await effective(readAsBefore);

    const report = await retireExplainerOnlyPolicies(store);
    expect(report?.failures).toEqual([]);
    expect(report?.rows.map((row) => row.key).sort()).toEqual([PROJECT, TASK_GONE, TASK_OFF, TASK_ON].sort());
    expect(Object.fromEntries(await Promise.all(Object.keys(BEFORE).map(async (key) => [key, JSON.parse((await store.kvGet(key))!)])))).toEqual({
      [ORGANIZATION]: JSON.parse(BEFORE[ORGANIZATION]!),
      [PROJECT]: { on: ['login:claude:personal', 'login:codex:personal'], off: [KEY] },
      [TASK_OFF]: { on: [], off: [KEY] },
      [TASK_ON]: { on: [KEY], off: [] },
      [TASK_GONE]: { on: [], off: [KEY] },
    });
    for (const row of report!.rows) expect(row.before).toBe(BEFORE[row.key]);
    expect(JSON.parse((await store.kvGet(EXPLAINER_ONLY_MIGRATION_KEY))!)).toMatchObject({ rows: report!.rows, failures: [] });

    // Today's reader on the rewritten rows gives every scope the layers, and so the credentials, db1a9a99's gave on the old ones.
    const today = await effective((raw) => raw ? JSON.parse(raw) : undefined);
    expect(today).toEqual(before);
    // The project keeps the OpenRouter key from its agents; the task that turned it on keeps it.
    expect(today.find((entry) => entry.scope.projectId === 'proj_tavya' && !entry.scope.taskId)!.enabled).not.toContain(KEY);
    expect(today.find((entry) => entry.scope.taskId === 'task_on' && entry.scope.projectId === 'proj_tavya')!.enabled).toContain(KEY);

    // Once: a second boot changes nothing, and neither does a run with its mark removed.
    expect(await retireExplainerOnlyPolicies(store)).toBeUndefined();
    await store.kvDelete(EXPLAINER_ONLY_MIGRATION_KEY);
    expect((await retireExplainerOnlyPolicies(store))?.rows).toEqual([]);
    expect(JSON.parse((await store.kvGet(PROJECT))!)).toEqual({ on: ['login:claude:personal', 'login:codex:personal'], off: [KEY] });
  });

  it('leaves a row saved after it was read alone', async () => {
    const store = await open();
    await store.kvSet(PROJECT, BEFORE[PROJECT]!);
    const kvCompareAndSet = store.kvCompareAndSet.bind(store);
    // A person saves the project's policy between the migration's read and its write.
    store.kvCompareAndSet = async (key, expected, next) => {
      await store.kvSet(key, JSON.stringify({ on: [KEY] }));
      return kvCompareAndSet(key, expected, next);
    };
    expect((await retireExplainerOnlyPolicies(store))?.rows).toEqual([]);
    expect(JSON.parse((await store.kvGet(PROJECT))!)).toEqual({ on: [KEY] });
  });
});
