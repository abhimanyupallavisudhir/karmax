/**
 * What an error says to whoever asked (a person or an agent, over the API or a
 * tool): its cause in plain words, never the command that failed nor where the
 * server keeps things. A Node child-process failure reads "Command failed:
 * git -C /var/lib/karmax/content/wiki/project/proj_… rev-parse …" followed by
 * the tool's own complaint; only the complaint is kept, and a path under one of
 * the server's own folders is shortened to its last name. The full error still
 * reaches the logs and error reports.
 *
 * Pure (no Node imports): the gateway and the MCP servers share it.
 */
export function publicErrorMessage(message: string, serverRoots: readonly string[] = []): string {
  if (!message) return message;
  let text = message;
  // The command line Node puts first, wherever the message embeds it.
  const hadCommand = /Command failed: /.test(text);
  text = text.replace(/Command failed: [^\n]*(?:\n|$)(?:\s*(?:fatal|error): )?/g, '');
  // Git's and the shell's own prefixes say nothing to a reader.
  text = text.replace(/^\s*(?:fatal|error): /gim, '');
  for (const root of [...new Set(serverRoots)].filter(usableRoot).sort((a, b) => b.length - a.length)) {
    const pattern = new RegExp(`${escapeRegExp(root.replace(/\/+$/, ''))}(?:/[^\\s'"\`,;:()\\]]*)?`, 'g');
    text = text.replace(pattern, (whole) => {
      const name = whole.slice(root.replace(/\/+$/, '').length).split('/').filter(Boolean).pop();
      return name ? `…/${name}` : '…';
    });
  }
  text = text.split('\n').map((line) => line.trim()).filter(Boolean).join('\n').trim();
  if (!hadCommand) return text;
  if (!text) return 'A command tavya ran failed';
  // "… failed:" with the command gone and nothing after it.
  return /:\s*$/.test(text) ? `${text.replace(/:\s*$/, '')}: a command tavya ran failed` : text;
}

/** A folder worth hiding: absolute, and more than the file system's root. */
function usableRoot(root: string | undefined): root is string {
  return typeof root === 'string' && root.startsWith('/') && root.replace(/\/+$/, '').length > 1;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
