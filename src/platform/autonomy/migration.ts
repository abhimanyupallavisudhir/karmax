/**
 * Phase 1 migration of Autonomy (wiki features/autonomy § Migration; the
 * CEO's never-widen rule, features/autonomy § Decisions): each person who used
 * their browser with tavya gets a table no looser anywhere than what they had.
 *
 * - The nearest preset rounded stricter, with cells kept where they were
 *   stricter: “Other sites: Ask me first” → Read: Ask me; “Actions on ordinary
 *   sites: Ask first” → Act: Ask me (Careful when nothing else is looser).
 * - “Browser requests answered by: Your Authorizer…” → kept as Ask me (it
 *   answered browser cards only; Authorizer cells would widen apps and the
 *   vault), counted.
 * - Per-site rules → exceptions, each as narrow as it was: a block → Blocked
 *   (every row); an allow → opening the site (`open`; Sensitive only when the
 *   rule is as specific as its sites.json entry); approvals by the Authorizer
 *   → its actions (never payments) to the Authorizer; downloads / uploads →
 *   that kind only.
 * - A person whose Act becomes Do (a stored “Don't ask”) keeps downloads
 *   asking everywhere (`*`): downloads were cancelled unless allowed per site.
 * - The owner gets Balanced (their own request; their site rules kept).
 *
 * `legacySettings` is also the read path's fallback: a person with browser
 * settings and no table yet is judged by it, so nothing is ever looser while
 * the migration has not run.
 */
import type { Store } from '../../store/db.js';
import { sensitive } from '../../../browser-extension/lib/policy.js';
import sites from '../../../browser-extension/lib/sites.json' with { type: 'json' };
import { getDomain } from 'tldts';
import {
  defaultSettings, nearestStricterPreset, normalizeSettings, PRESETS, ROWS, strictestTable, tableOf,
  type ActionKind, type AutonomySettings, type Exception, type Preset, type Row, type Table,
} from '../../domain/autonomy.js';
import { tableKey, type AutonomyTables } from './tables.js';

export const AUTONOMY_MIGRATION_KEY = 'migration:autonomy:phase1:v1';
/** tavya.io's owner: Balanced (features/autonomy § Migration). */
export const OWNER_BALANCED = ['rnw6LK4lWEoSSMKl2PLMqw4MadjJSzBz'];
const SETTINGS = 'person-browser:settings:';
const siteOf = (host: string) => getDomain(host, { allowPrivateDomains: true }) ?? host;

/** The browser settings as stored before Autonomy (any of them may be absent). */
export interface LegacyBrowser {
  otherSites?: 'ask' | 'allow';
  ordinaryActions?: 'ask' | 'allow';
  answeredBy?: string;
  sites?: Record<string, { access?: string; approvals?: string; downloads?: boolean; uploads?: boolean; by?: string; at?: number }>;
}

export interface Mapped { settings: AutonomySettings; answeredByAuthorizer: boolean; exceptions: number }

/** One person's table from their stored browser settings (`raw`: absent = never stored, the old defaults). */
/** The action kinds an old per-site `approvals: 'avatar'` sent to the Authorizer (a purchase stayed the person's). */
const APPROVAL_KINDS: ActionKind[] = ['send', 'post', 'delete', 'upload', 'account'];

export function legacySettings(userId: string, raw: LegacyBrowser | undefined,
  { owner = false, at = Date.now(), table }: { owner?: boolean; at?: number; table?: Table } = {}): Mapped {
  const scope = { kind: 'user' as const, id: userId };
  const stored = !!raw;
  const value = raw ?? {};
  // What the old settings gave, row by row (Balanced is what nobody's settings were looser than).
  const old: Table = { ...PRESETS.balanced };
  if (stored && value.otherSites !== 'allow') old.read = 'ask';
  // A stored record without `ordinaryActions` (from before #1597) asked: actionAsks reads anything but 'allow' as ask.
  if (stored && value.ordinaryActions !== 'allow') old.act = 'ask';
  const answeredByAuthorizer = !!value.answeredBy && value.answeredBy !== 'me';
  let preset: Preset;
  let cells: Partial<Table> = {};
  if (owner) preset = 'balanced';
  else {
    preset = nearestStricterPreset(old);
    const table = strictestTable(PRESETS[preset], old);
    for (const row of ROWS) if (table[row] !== PRESETS[preset][row]) cells[row] = table[row];
  }
  // `table`: one site's rule mapped onto a table that already exists (setSite).
  const base = table ?? tableOf({ preset, cells });
  const exceptions: Exception[] = [];
  const add = (key: string, rows: Row[] | '*', cell: Exception['cell'], kinds?: Exception['kinds']) =>
    exceptions.push({ id: `mig_${exceptions.length + 1}`, rows, place: { kind: 'site', key }, cell, ...(kinds ? { kinds } : {}), at, by: `user:${userId}`, via: 'migration' });
  for (const [key, rule] of Object.entries(value.sites ?? {})) {
    if (!rule || typeof rule !== 'object') continue;
    if (rule.access === 'blocked') { add(key, '*', 'block'); continue; }
    const host = key.replace(/:\d+$/, '');
    const risky = sensitive(sites, host, siteOf);
    // An allow reached a sensitive entry only when at least as specific as it (siteAccess).
    const reachesSensitive = !!risky && key.length >= risky.entry.length;
    if (rule.access === 'allowed') add(key, reachesSensitive ? ['read', 'sensitive'] : ['read'], 'do', ['open']);
    const acts: Row[] = risky ? ['act', 'sensitive'] : ['act'];
    // The longest rule decided a host alone (its downloads, uploads and who answered its cards): what a shorter rule
    // covering it gave, this one did not, so here it is taken back (an ask, the person's).
    const shorter = Object.entries(value.sites ?? {}).filter(([other, o]) => other !== key && o?.access === 'allowed' && !other.includes(':')
      && !key.includes(':') && host.endsWith(`.${other}`)).map(([, o]) => o);
    // Its actions that asked went to the Authorizer; payments stayed the person's.
    const toAuthorizer = (['act', 'sensitive', 'security'] as Row[]).filter((row) => base[row] === 'ask');
    if (toAuthorizer.length && rule.approvals === 'avatar') add(key, toAuthorizer, 'authorizer', APPROVAL_KINDS);
    else if (toAuthorizer.length && shorter.some((o) => o?.approvals === 'avatar')) add(key, toAuthorizer, 'ask', APPROVAL_KINDS);
    for (const [flag, kind] of [['downloads', 'download'], ['uploads', 'upload']] as const) {
      if (rule[flag] === true) add(key, acts, 'do', [kind]);
      else if (shorter.some((o) => o?.[flag] === true)) add(key, ['act', 'sensitive'], 'ask', [kind]);
    }
  }
  // Downloads were cancelled unless allowed for the site: where Act is now Do, they still ask (never wider; the owner's
  // Balanced included: the ruling chose the preset, not downloads everywhere).
  if (!table && base.act === 'do') add('*', ['act', 'sensitive'], 'ask', ['download']);
  const settings = normalizeSettings({ ...defaultSettings(scope, preset), cells, exceptions, burstBrake: true, version: 0, updatedAt: at, updatedBy: 'migration' }, scope);
  return { settings, answeredByAuthorizer, exceptions: exceptions.length };
}

export interface AutonomyMigrationReport {
  at: number;
  people: number;
  byPreset: Partial<Record<Preset, number>>;
  customized: number;
  exceptions: number;
  /** People whose browser cards their Authorizer answered: now Ask me. */
  answeredByAuthorizer: number;
  /** People who already had a table (written since): kept. */
  kept: number;
  byOrganization: Record<string, { people: number; byPreset: Partial<Record<Preset, number>>; answeredByAuthorizer: number }>;
}

/** Everyone with a trace of the browser (as person-browser-migration.ts finds them), and the owner. */
async function people(store: Pick<Store, 'kvEntries'>): Promise<Set<string>> {
  const out = new Set<string>(OWNER_BALANCED);
  for (const row of await store.kvEntries(SETTINGS)) out.add(row.key.slice(SETTINGS.length));
  for (const row of await store.kvEntries('app-grant:')) {
    try { const grant = JSON.parse(row.value) as { kind?: string; userId?: string }; if (grant.kind === 'browser' && grant.userId) out.add(grant.userId); } catch { /* not a grant */ }
  }
  for (const prefix of ['person-browser:grant:', 'person-browser:log:', 'person-browser:asked:'])
    for (const row of await store.kvEntries(prefix)) { const userId = row.key.slice(prefix.length).split(':')[0]; if (userId) out.add(userId); }
  return out;
}

/**
 * Run it once (the marker holds its report); later boots return undefined.
 * `dryRun`: writes nothing and reports what it would do (src/scripts/autonomy-migration-report.ts).
 */
export async function migrateAutonomyPhase1(store: Pick<Store, 'kvGet' | 'kvSet' | 'kvEntries' | 'listOrganizations'>, tables: AutonomyTables | undefined,
  { owners = OWNER_BALANCED, dryRun = false }: { owners?: string[]; dryRun?: boolean } = {}): Promise<AutonomyMigrationReport | undefined> {
  if (!dryRun && await store.kvGet(AUTONOMY_MIGRATION_KEY)) return undefined;
  if (!dryRun && !tables) throw new Error('the migration writes through the tables');
  const report: AutonomyMigrationReport = { at: Date.now(), people: 0, byPreset: {}, customized: 0, exceptions: 0, answeredByAuthorizer: 0, kept: 0, byOrganization: {} };
  for (const userId of await people(store)) {
    const scope = { kind: 'user' as const, id: userId };
    if (await store.kvGet(tableKey(scope))) { report.kept++; continue; }
    const rawText = await store.kvGet(`${SETTINGS}${userId}`);
    let raw: LegacyBrowser | undefined;
    try { raw = rawText ? JSON.parse(rawText) : undefined; } catch { raw = { otherSites: 'ask', ordinaryActions: 'ask' }; }
    const owner = owners.includes(userId);
    const mapped = legacySettings(userId, raw, { owner, at: report.at });
    // The migration only ever writes what it computed (never loosening a table someone wrote meanwhile: kept above).
    // Only over no table at all: one written meanwhile (version ≥ 1) is the person's and is kept.
    const written = dryRun || await tables!.change(scope, () => mapped.settings, { by: 'migration', via: 'migration', mayLoosen: true, force: true, expectVersion: 0 })
      .then(() => true, () => false);
    if (!written) { report.kept++; continue; }
    report.people++;
    report.byPreset[mapped.settings.preset] = (report.byPreset[mapped.settings.preset] ?? 0) + 1;
    if (Object.keys(mapped.settings.cells).length) report.customized++;
    report.exceptions += mapped.exceptions;
    if (mapped.answeredByAuthorizer) report.answeredByAuthorizer++;
    for (const organization of await store.listOrganizations(userId)) {
      const counts = report.byOrganization[organization.id] ??= { people: 0, byPreset: {}, answeredByAuthorizer: 0 };
      counts.people++;
      counts.byPreset[mapped.settings.preset] = (counts.byPreset[mapped.settings.preset] ?? 0) + 1;
      if (mapped.answeredByAuthorizer) counts.answeredByAuthorizer++;
    }
  }
  if (!dryRun) await store.kvSet(AUTONOMY_MIGRATION_KEY, JSON.stringify(report));
  return report;
}
