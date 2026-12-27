/**
 * Which app an account is, and what a person reads for it (wiki
 * features/simple-permissions § What agents did as you). Pure: the catalogue is
 * tavya-kept data (app-catalogue.json).
 */
import catalogue from './app-catalogue.json' with { type: 'json' };

export interface CatalogueApp { id: string; name: string; composio: string[]; mcp: string[] }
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
/** Words that join two actions in one name (find-and-buy): the word after one is a verb again. */
const JOINS = ['and', 'then', 'or', 'plus'];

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

/** A tool name's words, without its toolkit's prefix (GMAIL_FETCH_EMAILS → fetch, emails; listIssues → list, issues). */
export function toolWords(tool: string, toolkit?: string): string[] {
  let name = tool;
  if (toolkit && name.toUpperCase().startsWith(`${toolkit.toUpperCase()}_`)) name = name.slice(toolkit.length + 1);
  return name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * Only reads, by its name (an allow-list: a name is a hint): every action in it starts with a read verb (its first
 * word, and the first after each "and", "then", "or"), and no write verb is anywhere in it. An MCP server's own name
 * at the start (`notion-search`) is no verb. Used only to keep reads out of "What agents did as you".
 */
export function readsOnly(account: { toolkit: string; mcpHost?: string }, tool: string): boolean {
  const app = appOf(account);
  const prefix = account.mcpHost || account.toolkit.startsWith('mcp:') ? undefined
    : app?.composio.find((slug) => tool.toUpperCase().startsWith(`${slug.toUpperCase()}_`)) ?? account.toolkit;
  let words = toolWords(tool, prefix);
  if (app) {
    const own = new Set([app.id, ...app.composio, ...toolWords(app.name)].map((w) => w.toLowerCase()));
    let skip = 0;
    while (skip < words.length - 1 && own.has(words[skip]!)) skip++;
    words = words.slice(skip);
  }
  if (!words.length || words.some((w) => (WRITE_VERBS as readonly string[]).includes(w))) return false;
  return words.every((w, i) => !(i === 0 || JOINS.includes(words[i - 1]!)) || (READ_VERBS as readonly string[]).includes(w));
}

/** "Send email in Gmail" — what the log says of a tool call. */
export function appWhat(account: { toolkit: string; label: string; mcpHost?: string }, tool: string): string {
  const verb = toolWords(tool, account.mcpHost ? undefined : account.toolkit).join(' ') || tool;
  return `${verb[0]!.toUpperCase()}${verb.slice(1)} in ${appOf(account)?.name ?? account.label}`.slice(0, 300);
}
