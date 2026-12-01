/**
 * A Streamable HTTP session's own stream: the GET the SDK's client opens in
 * the background once it has connected. A server that does not tie its
 * question to the call (the SDK's plain `elicitInput`) sends it there, and
 * drops it when the stream is not open yet: nobody is asked, and the call
 * hangs until it times out. So a session that may be asked something waits
 * for the server to answer that GET before its first call (wiki
 * features/mcp-elicitation). The task's runner bundles this file.
 */

/** A server that answers the GET only with its first message is not waited for longer than this. */
const STREAM_WAIT_MS = 3_000;

/** `fetch` for the session's transport; `ready` (after connecting) resolves once its GET was answered: opened, or refused (405: no stream). */
export function sessionStream(inner: typeof fetch, waitMs = STREAM_WAIT_MS): { fetch: typeof fetch; ready: () => Promise<void> } {
  let opening: Promise<unknown> | undefined;
  return {
    fetch: (input, init) => {
      const response = inner(input, init);
      if ((init?.method ?? (input instanceof Request ? input.method : 'GET')) === 'GET') opening ??= response.catch(() => undefined);
      return response;
    },
    async ready() {
      // The SDK starts the GET just after connect() resolves, if it opens one at all.
      await new Promise((resolve) => setImmediate(resolve));
      if (!opening) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([opening, new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
      clearTimeout(timer);
    },
  };
}
