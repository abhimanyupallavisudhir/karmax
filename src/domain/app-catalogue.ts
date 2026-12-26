/**
 * Apps for decide() (wiki features/autonomy § Surfaces): which app an account is, and which row a tool call of it is.
 * Pure: the catalogue is tavya-kept data (app-catalogue.json); sites.json
 * stays the one source of "sensitive" for the browser and apps alike.
 *
 * - A known app's tool: its catalogue pattern's row (a glob over the tool's
 *   name, first match); a read verb (list, get, search, fetch, read, find…)
 *   with no write verb anywhere in the name (find-and-replace is a write),
 *   that no exact entry names, is a read; a message to someone (send, reply,
 *   forward, email, message…) is Sensitive; any other tool is Sensitive when
 *   the app's sites are sensitive (Gmail: email), else Act.
 * - An unknown server's or app's tool: Act, whatever its name or MCP
 *   annotations (`readOnlyHint`…) say — both are its own, untrusted, and only
 *   ever make it stricter: a message to someone is Sensitive there too.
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
export const READ_VERBS = ['list', 'get', 'search', 'fetch', 'read', 'find', 'query', 'retrieve', 'view', 'lookup'] as const;
/** Words that make a tool a write wherever they are in its name (find-and-replace is a write). */
export const WRITE_VERBS = ['create', 'update', 'delete', 'remove', 'replace', 'send', 'post', 'reply', 'forward', 'write', 'set', 'add', 'insert',
  'upload', 'edit', 'modify', 'patch', 'put', 'move', 'rename', 'archive', 'trash', 'share', 'invite', 'approve', 'merge', 'close', 'cancel',
  'publish', 'submit', 'pay', 'transfer', 'mark', 'draft', 'enable', 'disable', 'revoke', 'grant', 'assign', 'schedule', 'execute', 'trigger',
  'restore', 'upsert', 'append', 'clear', 'empty', 'purge', 'destroy', 'tweet', 'comment', 'react', 'star', 'unstar', 'subscribe', 'unsubscribe'] as const;
/** Words of a message to someone: a write with one is Sensitive, in any app (its name only ever makes it stricter). */
export const MESSAGE_WORDS = ['send', 'reply', 'forward', 'email', 'emails', 'mail', 'message', 'messages', 'sms', 'tweet', 'dm', 'publish', 'broadcast', 'notify'] as const;
/** Where a message's recipients are in its args, when the catalogue names none. */
const RECIPIENT_ARGS = ['to', 'recipient', 'recipients', 'recipient_email', 'to_email', 'email', 'cc', 'bcc', 'channel', 'channel_id', 'chat_id', 'phone_number', 'user', 'users'];
const has = (words: string[], list: readonly string[]) => words.some((w) => (list as readonly string[]).includes(w));
/** Words that join two actions in one name (find-and-buy): the word after one is a verb again. */
const JOINS = ['and', 'then', 'or', 'plus'];
/**
 * A read by its name — an allow-list, since a name is a hint: every action in it starts with a read verb (its first
 * word, and the first after each "and", "then", "or"), and no write verb is anywhere in it. So find-and-buy, run,
 * sync, deploy… are no reads, nor "search issues and pull requests" (stricter than it is: "pull" may be a verb).
 */
function readByName(words: string[]): boolean {
  if (!words.length || has(words, WRITE_VERBS)) return false;
  for (let i = 0; i < words.length; i++) {
    const starts = i === 0 || JOINS.includes(words[i - 1]!);
    if (starts && !(READ_VERBS as readonly string[]).includes(words[i]!)) return false;
  }
  return true;
}

/** The app an account is: by its Composio toolkit, or its MCP server's host (a subdomain of a known host counts). */
export function appOf(account: { toolkit?: string; mcpHost?: string }): CatalogueApp | undefined {
  if (account.mcpHost) {
    const host = account.mcpHost.toLowerCase().replace(/:\d+$/, '');
    for (let h = host; h.includes('.'); h = h.slice(h.indexOf('.') + 1)) { const app = BY_HOST.get(h); if (app) return app; }
    return undefined;
  }
  return account.toolkit ? BY_TOOLKIT.get(account.toolkit.toLowerCase()) : undefined;
}
/** Apps whose slug says too little, or that share a catalogue entry with others (Google Sheets is of Google Drive). */
const APP_NAMES: Record<string, string> = { googledocs: 'Google Docs', googlesheets: 'Google Sheets', googleslides: 'Google Slides', jira: 'Jira', confluence: 'Confluence' };
const titled = (slug: string) => slug.split(/[_\s-]+/).filter(Boolean).map((word) => word[0]!.toUpperCase() + word.slice(1)).join(' ');
/** What a person reads for an account's app (Settings, Profile): the app's own name, never a slug or an API's host.
 * An MCP server tavya does not know keeps its registry title, else is named by its domain: whose server it is. */
export function appDisplayName(account: { toolkit: string; label: string; mcp?: { url: string } }): string {
  if (!account.mcp) return APP_NAMES[account.toolkit.toLowerCase()] ?? appOf(account)?.name ?? titled(account.toolkit);
  let host: string;
  try { host = new URL(account.mcp.url).hostname; } catch { return account.label; }
  const known = appOf({ mcpHost: host })?.name;
  if (known) return known;
  const google = /^([a-z]+?)-?mcp\.googleapis\.com$/.exec(host)?.[1];
  if (google) return `Google ${titled(google)}`;
  return account.label && !/^[\w.-]+\.[\w-]+(\/.*)?$/.test(account.label) ? account.label : host.replace(/^(mcp|api|www)\./, '');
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
const OWN_WORDS = new Map<string, Set<string>>();
/** An app's own name's words (an MCP server's tools often start with it). */
function ownWords(app: CatalogueApp): Set<string> {
  let words = OWN_WORDS.get(app.id);
  if (!words) { words = new Set([app.id, ...app.composio, ...toolWords(app.name)].map((w) => w.toLowerCase())); OWN_WORDS.set(app.id, words); }
  return words;
}

/** Verbs that say what a call does, before the nouns of what it does it to (delete an email is a delete, not a send). */
const DELETE_VERBS = ['delete', 'trash', 'remove', 'archive', 'destroy', 'purge', 'empty', 'clear'];
const SEND_VERBS = ['send', 'reply', 'forward', 'invite', 'tweet', 'sms', 'dm', 'broadcast', 'notify'];
function inferredKind(words: string[], row: Row): ActionKind | undefined {
  if (row === 'read') return undefined;
  if (row === 'money') return 'purchase';
  if (has(words, DELETE_VERBS)) return 'delete';
  if (has(words, SEND_VERBS)) return 'send';
  if (has(words, ['upload'])) return 'upload';
  if (has(words, ['download', 'export'])) return 'download';
  if (has(words, ['share', 'permission', 'permissions'])) return 'share';
  // Only the nouns of a message left (POST_MESSAGE, COMPOSE_EMAIL): a send.
  if (has(words, ['message', 'messages', 'email', 'emails', 'mail'])) return 'send';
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
    // Unknown: its own name for its tool, and its annotations, are hints tavya does not trust — they only ever make it
    // stricter: a message to someone is Sensitive; anything else Act (a "read" never loosens it).
    const words = toolWords(tool, account.mcpHost || account.toolkit.startsWith('mcp:') ? undefined : account.toolkit);
    const place = { kind: 'app' as const, key: account.toolkit.toLowerCase().slice(0, 120) };
    if (!readByName(words) && has(words, MESSAGE_WORDS)) return messageAction(undefined, place, words, args);
    return { row: 'act', kind: inferredKind(words, 'act') ?? 'post', place, read: false };
  }
  const category = appCategory(app);
  const place = { kind: 'app' as const, key: app.id, ...(category ? { category } : {}) };
  const named = toolWords(tool, account.mcpHost ? undefined : app.composio.find((slug) => tool.toUpperCase().startsWith(`${slug.toUpperCase()}_`)));
  // (An MCP server's tools named after it, `notion-search`: its name is no verb.)
  const own = ownWords(app);
  let skip = 0;
  while (skip < named.length - 1 && own.has(named[skip]!)) skip++;
  const words = named.slice(skip);
  const readVerb = readByName(words);
  let rule: AppToolRule | undefined;
  for (const [pattern, value] of Object.entries(app.tools)) {
    if (!glob(pattern).test(tool)) continue;
    // A glob is about writes: a read its pattern also matches (GITHUB_LIST_REPOSITORY_SECRETS) stays a read; an exact name is meant.
    if (readVerb && pattern.includes('*')) break;
    rule = typeof value === 'string' ? { row: value } : value;
    break;
  }
  // A message the catalogue does not name: Sensitive, with its recipients where they usually are.
  if (!rule && !readVerb && has(words, MESSAGE_WORDS)) return messageAction({ id: app.id, name: app.name }, place, words, args);
  const row: Row = rule?.row ?? (readVerb ? 'read' : category ? 'sensitive' : 'act');
  const recipients = rule?.recipients ? recipientsOf(args, Array.isArray(rule.recipients) ? rule.recipients : [rule.recipients]) : [];
  const kind = rule?.kind ?? inferredKind(words, row);
  return { app: { id: app.id, name: app.name }, row, ...(kind ? { kind } : {}), place, ...(recipients.length ? { recipients } : {}), read: row === 'read' };
}

function messageAction(app: AppAction['app'], place: AppAction['place'], words: string[], args?: Record<string, unknown>): AppAction {
  const kind = inferredKind(words, 'sensitive') ?? 'send';
  // (Recipients only for what goes to someone: deleting an email sends nothing.)
  const recipients = kind === 'send' ? recipientsOf(args, RECIPIENT_ARGS) : [];
  return { ...(app ? { app } : {}), row: 'sensitive', kind, place, ...(recipients.length ? { recipients } : {}), read: false };
}

/** "in Gmail" — an app place as a card and Profile name it. */
export function appPlaceName(key: string): string {
  return appById(key)?.name ?? key.replace(/^mcp:/, '');
}
