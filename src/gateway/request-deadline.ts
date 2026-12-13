/**
 * Node's `server.requestTimeout` (default 5 minutes: the time from a
 * request's first byte until its body has fully arrived) is one setting for
 * the whole server; Node has no per-route form. The Git gateway needs none
 * (a push of several GB takes longer, and it times out a *stalled* transfer
 * itself), every other route keeps it. So the server turns Node's off and
 * applies the same deadline itself to every request but the exempt ones.
 */
import http from 'node:http';

/** Node's own default for `requestTimeout`. */
export const REQUEST_DEADLINE_MS = 300_000;

const TIMED_OUT = 'HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n';

/** Ends `req`'s connection, as Node does on `requestTimeout`, when its body
 * has not fully arrived within `ms` of its start. */
export function guardRequestDeadline(req: http.IncomingMessage, res: http.ServerResponse, ms: number): void {
  if (req.complete || ms <= 0) return;
  const timer = setTimeout(() => {
    if (req.complete) return;
    const socket = req.socket;
    // Node answers 408 when nothing was sent yet, then closes the connection.
    if (!res.headersSent && socket.writable) socket.end(TIMED_OUT);
    socket.destroy();
  }, ms);
  timer.unref();
  const clear = () => clearTimeout(timer);
  req.once('end', clear);
  req.once('close', clear);
  res.once('close', clear);
}

/** An HTTP server whose requests (but `exempt` ones) must arrive within
 * `requestTimeoutMs` (default Node's 5 minutes; `KARMAX_REQUEST_TIMEOUT_MS`). */
export function serverWithRequestDeadline(handler: http.RequestListener, options: { exempt: (url: string) => boolean; requestTimeoutMs?: number }): http.Server {
  const configured = Number(process.env.KARMAX_REQUEST_TIMEOUT_MS);
  const ms = options.requestTimeoutMs ?? (Number.isFinite(configured) && configured >= 0 && process.env.KARMAX_REQUEST_TIMEOUT_MS ? configured : REQUEST_DEADLINE_MS);
  const server = http.createServer((req, res) => {
    if (!options.exempt(req.url ?? '/')) guardRequestDeadline(req, res, ms);
    handler(req, res);
  });
  // Node's own deadline would cut the exempt routes too; headersTimeout (60 s) stays.
  server.requestTimeout = 0;
  return server;
}
