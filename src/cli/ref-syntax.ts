/**
 * How a tavya reference is written (`acme/site#12`, a console URL) and the
 * slug the console puts in URLs. The server shares it (task refs, console
 * links), so it imports nothing: a server import reaching the rest of the CLI
 * would pull in files the server image does not carry (`cli/package.json`).
 */

/** The same slug the console puts in URLs (web/app.js `slugify`). */
export function slug(value: string): string {
  return String(value || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'item';
}

export interface ParsedRef { server?: string; organization?: string; project?: string; task?: string; attempt?: number }

/**
 * `acme/site`, `acme/site#123`, `site#123`, `#123` (in a workspace), a task
 * or project id, or any console URL (`https://tavya.io/acme/site/tasks/123`,
 * `…/tasks/123?attempt=2`).
 */
export function parseRef(ref: string): ParsedRef {
  const value = ref.trim();
  if (/^https?:\/\//.test(value)) {
    const url = new URL(value);
    const segments = decodeURIComponent(url.pathname).split('/').filter(Boolean);
    const at = segments.indexOf('tasks');
    const head = at >= 0 ? segments.slice(0, at) : segments.slice(0, 2);
    const task = at >= 0 ? segments[at + 1] : undefined;
    const attempt = task && /^[1-9]\d{0,8}$/.test(url.searchParams.get('attempt') ?? '') ? Number(url.searchParams.get('attempt')) : undefined;
    const named = { ...(task ? { task } : {}), ...(attempt ? { attempt } : {}) };
    if (head[0] === 'projects') return { server: url.origin, project: head[1], ...named };
    return { server: url.origin, organization: head[0], project: head[1], ...named };
  }
  const [path, task] = value.split('#') as [string, string | undefined];
  if (/^task[_-]/.test(path)) return { task: path };
  const parts = path.split('/').filter(Boolean);
  const parsed: ParsedRef = parts.length >= 2 ? { organization: parts[0], project: parts.slice(1).join('/') }
    : parts.length === 1 ? (/^\d+$/.test(parts[0]!) && task === undefined ? { task: parts[0] } : { project: parts[0] }) : {};
  return task ? { ...parsed, task } : parsed;
}
