import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_AUTHORIZATION_PROFILES } from '../src/platform/authorization.js';
import { allows } from '../src/platform/capabilities.js';
import { upgradedGrant } from '../src/platform/github-capability-migration.js';
import { grantWithRepositoryCreate } from '../src/platform/repository-create-migration.js';

/**
 * A task's grant is stored as the capabilities its level had when it was
 * granted (`_authorization`, `_agentAuthorization`). When a built-in level
 * gains a capability, every Authorizer and running task granted before lacks
 * it, and an Authorizer can then no longer grant that level: its requests go
 * to people (#1438: the github tool grew Developer and Maintainer, and the
 * staging canary's avatar-chain found it a day later, Deploy run 49095669411).
 *
 * This catches that before merge. `fixtures/builtin-levels.json` is each level
 * as it was when its stored grants were last brought up to date. A level that
 * has gained a capability since fails here until a boot migration gives stored
 * grants of that level what it gained (as github-capability-migration.ts and
 * repository-create-migration.ts do) and its per-grant function is listed in
 * UPGRADES. Then refresh the fixture: UPDATE_BUILTIN_LEVELS=1 npx vitest run tests/builtin-level-grants.test.ts
 */
const UPGRADES: Array<(grant: Grant) => Grant | undefined> = [
  (grant) => upgradedGrant(grant)?.grant,
  grantWithRepositoryCreate,
];

interface Grant { level: string; capabilities: string[] }
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'builtin-levels.json');
const current = () => Object.fromEntries(DEFAULT_AUTHORIZATION_PROFILES.map((p) => [p.id, [...p.capabilities].sort()])) as Record<string, string[]>;
if (process.env.UPDATE_BUILTIN_LEVELS === '1') fs.writeFileSync(FIXTURE, `${JSON.stringify(current(), null, 1)}\n`);

/** A grant stored at `level` with `capabilities`, after every stored-grant migration. */
function afterMigrations(level: string, capabilities: string[]): string[] {
  return UPGRADES.reduce<Grant>((grant, upgrade) => upgrade(grant) ?? grant, { level, capabilities: [...capabilities] }).capabilities;
}

/** What `level` holds now that a grant stored with `capabilities`, once migrated, lacks. */
function missingAfterMigrations(level: string, capabilities: string[], now: string[]): string[] {
  const migrated = afterMigrations(level, capabilities);
  return now.filter((capability) => !allows(migrated, capability));
}

describe('grants stored at a built-in level keep up with the level', () => {
  it('every capability a level gained since the fixture reaches the grants stored before it (#1438)', () => {
    const baseline = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as Record<string, string[]>;
    for (const [level, now] of Object.entries(current())) {
      expect(baseline[level], `built-in level ${level} is new: add it to tests/fixtures/builtin-levels.json (UPDATE_BUILTIN_LEVELS=1)`).toBeDefined();
      const missing = missingAfterMigrations(level, baseline[level]!, now);
      expect(missing, `built-in level ${level} gained ${missing.join(', ')}, but grants stored before (Authorizers, running tasks) do not get it, `
        + 'so an Authorizer granted before can no longer grant this level (#1438). Add a boot migration for stored grants '
        + '(as src/platform/github-capability-migration.ts), list its per-grant function in UPGRADES in this file, then UPDATE_BUILTIN_LEVELS=1.').toEqual([]);
    }
  });

  it('would have caught #1438: grants stored before the github tool, without its migration, lack what their level holds now', () => {
    // The github tool's change, undone: `github:*` was `github:actions:*`; Developer and Maintainer had no issues/pulls/releases write.
    const before = (caps: string[]) => caps.map((c) => c === 'github:*' ? 'github:actions:*' : c)
      .filter((c) => !['github:issues:write', 'github:pulls:write', 'github:releases:write', 'github:settings:write', 'github:admin', 'repository:create'].includes(c));
    const now = current();
    const withoutGithubMigration = (level: string) => {
      const migrated = [grantWithRepositoryCreate].reduce<Grant>((g, up) => up(g) ?? g, { level, capabilities: before(now[level]!) }).capabilities;
      return now[level]!.filter((capability) => !allows(migrated, capability));
    };
    expect(withoutGithubMigration('maintainer')).toEqual(expect.arrayContaining(['github:issues:write', 'github:pulls:write']));
    expect(withoutGithubMigration('superadmin')).toContain('github:*');
    // With it, nothing is missing.
    for (const level of ['developer', 'maintainer', 'administrator', 'superadmin']) expect(missingAfterMigrations(level, before(now[level]!), now[level]!), level).toEqual([]);
  });
});
