/**
 * The world's own loopback, as review actions name it. A `run` action with
 * `server: true` declares the ports it serves by its `openUrls`
 * (`http://localhost:<port>/…`): tavya opens them through an authenticated
 * preview and frees them before each start (src/gateway/review-actions.ts).
 */

/** Hostnames that mean "this machine" (as `new URL().hostname` spells them). */
export const LOOPBACK_HOSTS: readonly string[] = ['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '::1'];

/** The port of a URL on the world's own loopback, or undefined. */
export function loopbackPort(value: string): number | undefined {
  try {
    const url = new URL(value);
    if (!LOOPBACK_HOSTS.includes(url.hostname)) return undefined;
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : undefined;
  } catch { return undefined; }
}

/** The distinct loopback ports a list of URLs names. */
export function loopbackPorts(values: readonly string[] | undefined): number[] {
  return [...new Set((values ?? []).map(loopbackPort).filter((port): port is number => port !== undefined))];
}

/**
 * A value every machine shares and no one can keep secret: a loopback or
 * unspecified address, or `localhost`. A secret that holds one (a database
 * host of `127.0.0.1`) is still delivered, but it is never scrubbed from what
 * a task shows: scrubbing it turned an action's `http://127.0.0.1:8765/` into
 * `http://[redacted]:8765/`, which named no port to free and no page to open
 * (xatra #18, 2026-12-23).
 */
export function publicAddress(value: string): boolean {
  const v = value.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  return v === 'localhost' || v === 'localhost.localdomain' || v === '0.0.0.0' || v === '::' || v === '::1'
    || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v);
}
