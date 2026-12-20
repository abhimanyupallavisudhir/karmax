/**
 * Each turn, the task computer's relay proxy (src/relay/world-proxy.mjs) is
 * told where tavya is, this turn's token and when to browse through the task's
 * person's computer (wiki features/browsing-relay). The token is the turn's own
 * platform token, which the agent already holds; it is revoked when the turn
 * ends, and with it the tunnel (the proxy then connects directly). Nothing here
 * touches workflow code: the setting is read live from the store.
 */
import type { World } from '../world/types.js';
import type { Store } from '../store/db.js';
import { browseViaOf } from '../domain/computer.js';
import type { BrowseVia } from '../domain/browsing-relay.js';
import { RELAY_SESSION_FILE } from './remote-process.js';
import { ensureWorldExcluded } from '../world/secret-exclude.js';

/** Whether this turn's agent has the browser that goes through the proxy (chrome-devtools, the default). */
export function relayBrowser(mcpConnections: string[] | undefined): boolean {
  return mcpConnections === undefined || mcpConnections.includes('browser:chrome-devtools');
}

/** This turn's mode, and the session file written beside it. The write is not
 * awaited before the agent starts (one more call into a cloud world): the proxy
 * reads the file when it appears, long before the agent's first page. */
export async function prepareRelaySession(args: { world: World; store: Pick<Store, 'effectiveTaskConfig'>; projectId: string; taskId: string;
  token: string; remote: boolean }): Promise<{ mode: BrowseVia; written: Promise<void> }> {
  const mode = browseViaOf(await args.store.effectiveTaskConfig(args.projectId, args.taskId).catch(() => undefined));
  const gateway = args.remote ? process.env.KARMAX_PUBLIC_URL ?? process.env.KARMAX_GATEWAY_URL : process.env.KARMAX_GATEWAY_URL ?? 'http://127.0.0.1:4505';
  // Where the world's root is a checkout, tavya's own folder stays out of Git (as durable jobs keep it: src/world/jobs.ts).
  const written = ensureWorldExcluded(args.world, '.karmax-injection').catch(() => undefined)
    .then(() => args.world.writeFile(RELAY_SESSION_FILE, JSON.stringify({ gateway, token: args.token, mode, taskId: args.taskId, at: Date.now() })));
  return { mode, written };
}

/** What the agent is told, in a few lines; nothing when it is off. */
export function relayPromptNote(mode: BrowseVia): string {
  if (mode === 'off') return '';
  const when = mode === 'always'
    ? 'Every site the browser opens goes through the computer of the person this task acts for (their home connection) while it is online.'
    : 'Many sites turn cloud computers away. When a page answers with a block (403, 429, a bot check), the browser reloads it through the computer of the person this task acts for (their home connection) if it is online; for a site that blocks you otherwise (a captcha, an "access denied" page), call the browser tool use_person_computer.';
  return `\n\nBrowsing: ${when} Sites then see that person's IP address, so act as they would and do not use it for bulk downloads. `
    + 'A browser call says when a site switched or their computer is offline; you are also told when it drops or comes back. '
    + 'If you need it while it is offline, call use_person_computer with ask: "person": they get one step to turn it on (shared by every task waiting on it) that ticks itself and resumes this task, so end your turn then; never ask them in a message. '
    + 'If you ever must tell a person how to start the relay, the extension, the app or the CLI, copy the exact command tavya gave you (it names their account), never a generic one. '
    + 'Never move a signed-in session to another browser or computer: sites such as Google take it for stolen and sign the account out. '
    + 'Command-line tools (curl, git, package installs) always use this computer\'s own connection.';
}
