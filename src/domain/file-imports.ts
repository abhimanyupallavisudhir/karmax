/**
 * Imports into Files from Google Drive and Dropbox (wiki planned/files-drive §
 * Phase 3; features/project-files § Imports): the pure part — which accounts
 * are which provider, what Google's own documents become, how names from a
 * provider become Files names, and what a caller is shown of an import.
 */

export const IMPORT_PROVIDERS = ['google-drive', 'dropbox'] as const;
export type ImportProvider = typeof IMPORT_PROVIDERS[number];

export const PROVIDER_NAMES: Record<ImportProvider, string> = { 'google-drive': 'Google Drive', dropbox: 'Dropbox' };

/** The Composio toolkit a person connects for each provider (the Connect flow's default). */
export const PROVIDER_TOOLKITS: Record<ImportProvider, string> = { 'google-drive': 'googledrive', dropbox: 'dropbox' };

/**
 * Which provider an app connection reaches, if any: a Composio toolkit by its
 * slug, a native MCP account by its server's host (Google's Drive MCP server;
 * Dropbox's). Its OAuth token is then good for the provider's own REST API.
 */
export function connectionProvider(connection: { toolkit?: string; mcp?: { url: string } }): ImportProvider | undefined {
  const toolkit = (connection.toolkit ?? '').toLowerCase();
  if (/^google_?drive$/.test(toolkit)) return 'google-drive';
  if (toolkit === 'dropbox') return 'dropbox';
  if (!connection.mcp?.url) return undefined;
  let host: string;
  try { host = new URL(connection.mcp.url).hostname.toLowerCase(); } catch { return undefined; }
  if (host === 'drivemcp.googleapis.com') return 'google-drive';
  if (host === 'dropbox.com' || host.endsWith('.dropbox.com') || host.endsWith('.dropboxapi.com')) return 'dropbox';
  return undefined;
}

/**
 * What Google's own documents are exported as (they have no bytes of their
 * own): Docs → .docx, Sheets → .xlsx, Slides → .pptx, Drawings → .pdf. The
 * rest (Forms, Sites, Maps, Apps Script, Jamboards) cannot be exported as a
 * file and are listed as not imported; shortcuts are skipped (their target is
 * imported where it lives).
 */
export const GOOGLE_EXPORTS: Readonly<Record<string, { mime: string; extension: string }>> = {
  'application/vnd.google-apps.document': { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', extension: 'docx' },
  'application/vnd.google-apps.spreadsheet': { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', extension: 'xlsx' },
  'application/vnd.google-apps.presentation': { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', extension: 'pptx' },
  'application/vnd.google-apps.drawing': { mime: 'application/pdf', extension: 'pdf' },
};
export const GOOGLE_FOLDER = 'application/vnd.google-apps.folder';
export const GOOGLE_SHORTCUT = 'application/vnd.google-apps.shortcut';
const GOOGLE_UNEXPORTABLE: Readonly<Record<string, string>> = {
  'application/vnd.google-apps.form': 'Google Forms',
  'application/vnd.google-apps.site': 'Google Sites',
  'application/vnd.google-apps.map': 'Google My Maps',
  'application/vnd.google-apps.script': 'Apps Script projects',
  'application/vnd.google-apps.jam': 'Jamboards',
  'application/vnd.google-apps.fusiontable': 'Fusion Tables',
};

/** Why a Google file without bytes of its own is not imported (undefined: it is exported, or has bytes). */
export function googleUnimportable(mime: string): string | undefined {
  if (GOOGLE_EXPORTS[mime] || !mime.startsWith('application/vnd.google-apps.')) return undefined;
  if (mime === GOOGLE_SHORTCUT) return 'A shortcut: what it points to is imported where it lives.';
  return `${GOOGLE_UNEXPORTABLE[mime] ?? 'This kind of Google file'} can’t be exported as a file.`;
}

/** A file's name with the extension its export adds (a Doc "Plan" → "Plan.docx"; "Plan.docx" stays). */
export function exportedName(name: string, extension: string): string {
  return name.toLowerCase().endsWith(`.${extension}`) ? name : `${name}.${extension}`;
}

/** Longest name kept (bytes of UTF-8 are what file systems limit; 255 is theirs). */
const NAME_MAX = 240;

/**
 * A provider's name as a Files name: Drive allows "/" and names of only dots
 * or spaces, which no folder can hold, so those become "_"; control
 * characters go; very long names are cut, keeping the extension.
 */
export function safeName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  let name = String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/[/\\]/g, '_').trim();
  if (!name || /^\.+$/.test(name)) name = name ? name.replace(/\./g, '_') : '_';
  if (Buffer.byteLength(name) > NAME_MAX) {
    const dot = name.lastIndexOf('.');
    const extension = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : '';
    let stem = name.slice(0, name.length - extension.length);
    while (Buffer.byteLength(stem + extension) > NAME_MAX) stem = stem.slice(0, -1);
    name = stem.trimEnd() + extension;
  }
  return name;
}

/** The `n`th name tried for a file or folder whose name is taken: "a.pdf", "a (2).pdf", "a (3).pdf"… (a folder: no extension). */
export function candidateName(name: string, n: number, folder = false): string {
  if (n <= 1) return name;
  const dot = folder ? -1 : name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
}

export type ImportState = 'queued' | 'running' | 'paused' | 'done' | 'cancelled' | 'failed';
/** Why an import waits: the organization's storage is full; the account must be signed in again; the provider is limiting requests. */
export type ImportPause = 'quota' | 'reconnect' | 'limited' | 'unavailable';

export const ACTIVE_IMPORT_STATES: readonly ImportState[] = ['queued', 'running', 'paused'];

/** What a caller sees of one import. */
export interface ImportView {
  id: string;
  projectId: string;
  provider: ImportProvider;
  connectionId: string;
  /** The account's name, as Connected apps shows it. */
  account: string;
  source: { id: string; name: string };
  /** The Files folder it lands in (the source's own folder, inside where it was asked to go). */
  destination: string;
  state: ImportState;
  /** Paused or limited: why, in plain words, and what lets it go on. */
  reason?: ImportPause;
  message?: string;
  /** Files and bytes found so far (the walk may still be going: `walking`). */
  files: { found: number; done: number; skipped: number; failed: number };
  /** Folders left out (the account may not read them). */
  folders: { failed: number };
  bytes: { found: number; done: number };
  walking: boolean;
  /** Who started it: user:<id> | task:<id>. */
  by: string;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
}

/** One file an import left out, and why (the tray's errors list). */
export interface ImportError { path: string; error: string }
