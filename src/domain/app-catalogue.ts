/**
 * Apps for decide() (wiki features/autonomy § Apps; design planned/autonomy §
 * Classifiers): which app an account is, and which row a tool call of it is.
 * Pure: the catalogue is tavya-kept data (app-catalogue.json); sites.json
 * stays the one source of "sensitive" for the browser and apps alike.
 *
 * - A known app's tool: its catalogue pattern's row (a glob over the tool's
 *   name, first match); a read verb (list, get, search, fetch, read, find)
 *   that no exact entry names is a read; any other tool is Sensitive when the
 *   app's sites are sensitive (Gmail: email), else Act.
 * - An unknown server's tool: Act, whatever its name or MCP annotations
 *   (`readOnlyHint`…) say — both are the server's own, untrusted.
 * - Its place is the app (`{kind: 'app', key: <app id>}`; an unknown one: its
 *   toolkit, `mcp:<server>` or the Composio slug), so "Always allow this in
 *   Gmail" is one exception.
 */
import catalogue from './app-catalogue.json' with { type: 'json' };
import sites from '../../browser-extension/lib/sites.json' with { type: 'json' };
import { sensitive } from '../../browser-extension/lib/policy.js';
import type { ActionKind, Place, Row } from './autonomy.js';

export interface AppToolRule { row: Row; recipients?: string | string[]; kind?: ActionKind }
export interface CatalogueApp {
  id: string; name: string; domains: string[]; composio: string[]; mcp: string[];
  tools: Record<string, Row | AppToolRule>;
}
export const APPS: readonly CatalogueApp[] = (catalogue as unknown as { apps: CatalogueApp[] }).apps;
const BY_TOOLKIT = new Map<string, CatalogueApp>();
const BY_HOST = new Map<string, CatalogueApp>();
for (const app of APPS) {
  for (const slug of app.composio) BY_TOOLKIT.set(slug.toLowerCase(), app);
  for (const host of app.mcp) BY_HOST.set(host.toLowerCase(), app);
}
export const READ_VERBS = ['list', 'get', 'search', 'fetch', 'read', 'find'] as const;

/** The app an account is: by its Composio toolkit, or its MCP server's host (a subdomain of a known host counts). */
export function appOf(account: { toolkit?: string; mcpHost?: string }): CatalogueApp | undefined {
  if (account.mcpHost) {
    const host = account.mcpHost.toLowerCase().replace(/:\d+$/, '');
    for (let h = host; h.includes('.'); h = h.slice(h.indexOf('.') + 1)) { const app = BY_HOST.get(h); if (app) return app; }
    return undefined;
  }
  return account.toolkit ? BY_TOOLKIT.get(account.toolkit.toLowerCase()) : undefined;
}
export const appById = (id: string): CatalogueApp | undefined => APPS.find((app) => app.id === id);

/** The sites.json category of an app's sites (the most specific of them), if any. */
export function appCategory(app: CatalogueApp): string | undefined {
  for (const domain of app.domains) { const hit = sensitive(sites, domain); if (hit) return hit.category; }
  return undefined;
}

const globs = new Map<string, RegExp>();
function glob(pattern: string): RegExp {
  let re = globs.get(pattern);
  if (!re) { re = new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i'); globs.set(pattern, re); }
  return re;
}
/** A tool name's words, without its toolkit's prefix (GMAIL_FETCH_EMAILS → fetch, emails; listIssues → list, issues). */
export function toolWords(tool: string, toolkit?: string): string[] {
  let name = tool;
  if (toolkit && name.toUpperCase().startsWith(`${toolkit.toUpperCase()}_`)) name = name.slice(toolkit.length + 1);
  return name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}
function inferredKind(words: string[], row: Row): ActionKind | undefined {
  if (row === 'read') return undefined;
  if (row === 'money') return 'purchase';
  if (words.some((w) => ['send', 'reply', 'forward', 'message', 'invite'].includes(w))) return 'send';
  if (words.some((w) => ['delete', 'trash', 'remove', 'archive', 'destroy'].includes(w))) return 'delete';
  if (words.some((w) => ['upload'].includes(w))) return 'upload';
  if (words.some((w) => ['download', 'export'].includes(w))) return 'download';
  if (words.some((w) => ['share', 'permission', 'permissions'].includes(w))) return 'share';
  return row === 'security' ? 'account' : 'post';
}

/** One tool call of an app account, as decide() reads it. */
export interface AppAction {
  app?: { id: string; name: string };
  row: Row;
  kind?: ActionKind;
  place: Place & { category?: string };
  /** Addresses or ids the call sends to (a send's recipients from its args), lower-cased; absent when none. */
  recipients?: string[];
  /** A read (opening the place through the account the person connected). */
  read: boolean;
}

/** Values of the named args, as strings (an address list split on commas; objects' `email`/`id`). */
function recipientsOf(args: Record<string, unknown> | undefined, names: string[]): string[] {
  const out = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === 'string') { for (const part of value.split(/[,;]/)) { const v = part.trim().toLowerCase(); if (v) out.add(v.slice(0, 200)); } }
    else if (typeof value === 'number') out.add(String(value));
    else if (Array.isArray(value)) value.slice(0, 100).forEach(add);
    else if (value && typeof value === 'object') { const o = value as Record<string, unknown>; add(o.email ?? o.emailAddress ?? o.address ?? o.id); }
  };
  for (const name of names) add(args?.[name]);
  return [...out];
}

/**
 * The row, kind, place and recipients of one tool call. `account`: the
 * account's toolkit (`mcp:<name>` for a native server) and, for a native
 * server, its host.
 */
export function classifyAppTool(account: { toolkit: string; mcpHost?: string }, tool: string, args?: Record<string, unknown>): AppAction {
  const app = appOf(account);
  if (!app) {
    // Unknown: its own name for its tool, and its annotations, are hints tavya does not trust.
    return { row: 'act', kind: 'post', place: { kind: 'app', key: account.toolkit.toLowerCase().slice(0, 120) }, read: false };
  }
  const category = appCategory(app);
  const place = { kind: 'app' as const, key: app.id, ...(category ? { category } : {}) };
  const words = toolWords(tool, account.mcpHost ? undefined : app.composio.find((slug) => tool.toUpperCase().startsWith(`${slug.toUpperCase()}_`)));
  const readVerb = (READ_VERBS as readonly string[]).includes(words[0] ?? '');
  let rule: AppToolRule | undefined;
  for (const [pattern, value] of Object.entries(app.tools)) {
    if (!glob(pattern).test(tool)) continue;
    // A glob is about writes: a read its pattern also matches (GITHUB_LIST_REPOSITORY_SECRETS) stays a read; an exact name is meant.
    if (readVerb && pattern.includes('*')) break;
    rule = typeof value === 'string' ? { row: value } : value;
    break;
  }
  const row: Row = rule?.row ?? (readVerb ? 'read' : category ? 'sensitive' : 'act');
  const recipients = rule?.recipients ? recipientsOf(args, Array.isArray(rule.recipients) ? rule.recipients : [rule.recipients]) : [];
  const kind = rule?.kind ?? inferredKind(words, row);
  return { app: { id: app.id, name: app.name }, row, ...(kind ? { kind } : {}), place, ...(recipients.length ? { recipients } : {}), read: row === 'read' };
}

/** "in Gmail" — an app place as a card and Profile name it. */
export function appPlaceName(key: string): string {
  return appById(key)?.name ?? key.replace(/^mcp:/, '');
}
