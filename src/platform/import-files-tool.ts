/**
 * The import_files tool (wiki features/project-files § Imports): one tool for
 * an agent to see its Drive/Dropbox accounts, pick a folder, and start, watch,
 * cancel or resume an import — each a request to the same routes the console
 * uses, so the permission engine decides as it does for people.
 */

export const IMPORT_FILES = "Import a folder of a connected Google Drive or Dropbox account into a project's Files, and watch or stop it. It runs on tavya's servers, file by file, and goes on after this turn ends; Google Docs/Sheets/Slides become .docx/.xlsx/.pptx (Drawings .pdf), folders and modified times are kept, and a re-run skips files already there. Needs project:settings:write in the project (who may change its data) and an account this task may use (list them with action accounts; ask for a missing one with request_connection({toolkit: \"googledrive\" | \"dropbox\"}) or Google's Drive MCP). Actions: accounts; folders (connection, folder?: a folder id, omitted for the top); start (connection, folder?: what to import, to?: the Files folder it lands in, default the project's top level; it lands in a folder named after the source); status (import); list; cancel (import: what it wrote stays); resume (import). A paused import says why: reason quota (the organization's storage is full: it goes on once there is room) or reconnect (the account's sign-in was refused: ask for it with request_connection({reconnect: <connection>})).";

export type ImportFilesAction = 'accounts' | 'folders' | 'start' | 'status' | 'list' | 'cancel' | 'resume';

/** The platform request an import_files call makes: method, path, body. */
export function importFilesRequest(a: { action: ImportFilesAction; projectId: string; connection?: string; folder?: string; to?: string; import?: string })
  : ['GET' | 'POST', string, unknown?] {
  const base = `/api/projects/${encodeURIComponent(a.projectId)}/files/imports`;
  const need = (value: string | undefined, what: string) => { if (!value) throw new Error(`${a.action} needs ${what}`); return encodeURIComponent(value); };
  switch (a.action) {
    case 'accounts': return ['GET', `${base}/accounts`];
    case 'folders': return ['GET', `${base}/folders?connection=${need(a.connection, 'connection')}${a.folder ? `&folder=${encodeURIComponent(a.folder)}` : ''}`];
    case 'start': return ['POST', base, { connection: a.connection ?? '', ...(a.folder ? { source: a.folder } : {}), ...(a.to ? { to: a.to } : {}) }];
    case 'status': return ['GET', `${base}/${need(a.import, 'import')}`];
    case 'list': return ['GET', base];
    case 'cancel': case 'resume': return ['POST', `${base}/${need(a.import, 'import')}/${a.action}`, {}];
  }
  throw new Error('action must be accounts, folders, start, status, list, cancel or resume');
}
