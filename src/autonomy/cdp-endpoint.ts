/**
 * The loopback Chrome DevTools port that karmax's browser MCP launcher
 * (`chrome-cdp-launcher.mjs`) opens Chrome on, so a zero-exposure credential,
 * card or passkey fill (wiki plans/PLAN-passwords §5B/§8) lands in the very
 * page the agent is driving. Which browser a fill uses is task-browser.ts's
 * decision, never the agent's. Override the port with KARMAX_CDP_PORT.
 *
 * tavya's own port, not Chrome's conventional 9222: agents start their own
 * browsers (Playwright scripts, a signed-in Chrome in a job) on 9222 by habit,
 * and one there left every turn of its task without browser tools (#1456,
 * 2026-12-15). The agent's guide (src/agent/prompt.ts) says to keep off it.
 */
export const DEFAULT_CDP_PORT = Number(process.env.KARMAX_CDP_PORT) || 19222;

/** What an agent with the browser tools in a cloud world is told, so a browser of its own never takes theirs. */
export const BROWSER_PORT_NOTE = `\n\nYour browser tools drive a browser on port ${DEFAULT_CDP_PORT} of this computer, with a profile of its own. `
  + 'A browser you start yourself (a Playwright script, a signed-in Chrome in a job) must use another --remote-debugging-port '
  + 'and another --user-data-dir: on either of theirs it keeps your browser tools from starting. '
  + 'A file a page downloads there (an invoice, an export) lands in ~/Downloads of this computer, without a word: look there after the click.';
