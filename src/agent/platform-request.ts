/** Gateway access for the per-turn platform tools. */
export async function turnPlatformRequest(options: {
  token: string; method: string; path: string; body?: unknown; signal?: AbortSignal;
}): Promise<unknown> {
  if (!options.path.startsWith('/api/')) throw new Error('platform path must start with /api/');
  const base = process.env.KARMAX_GATEWAY_URL ?? 'http://127.0.0.1:4505';
  const response = await fetch(`${base}${options.path}`, {
    method: options.method,
    signal: AbortSignal.any([AbortSignal.timeout(platformRequestTimeout(options.method, options.path)), ...(options.signal ? [options.signal] : [])]),
    headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  if (reader) {
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > platformResponseLimit(options.path)) throw new Error(`platform response exceeds ${platformResponseLimit(options.path) / 1024 / 1024} MiB; narrow or paginate the request`);
        chunks.push(chunk.value);
      }
    } catch (error) { await reader.cancel().catch(() => {}); throw error; }
    finally { reader.releaseLock(); }
  }
  const text = Buffer.concat(chunks).toString('utf8');
  const value = response.headers.get('content-type')?.includes('json') && text ? JSON.parse(text) : text;
  if (!response.ok) throw new Error((value as any)?.error ?? `HTTP ${response.status}`);
  return value;
}

/** The most the agent reads of one gateway answer: an app's resource (up to 8 MB, as base64 in JSON) may be larger than anything else. */
export function platformResponseLimit(path: string): number {
  // A screenshot of a person's browser comes back whole (wiki features/browser-extension).
  return /^\/api\/connections\/[^/]+\/resources\/read$/.test(path) || path === '/api/person-browser' ? 12 * 1024 * 1024 : 2 * 1024 * 1024;
}

/**
 * How long the agent waits for the gateway. An app tool call outlasts the
 * rest: its server may work for a minute (three with progress), and may ask a
 * person, whose answer it waits for for two minutes (wiki
 * features/mcp-elicitation) — so it must not give up before the gateway does.
 */
export function platformRequestTimeout(method: string, path: string): number {
  // A person's browser may ask them first, and waits for them as an app's question does.
  return method === 'POST' && (/^\/api\/connections\/[^/]+\/execute$/.test(path) || path === '/api/person-browser') ? 360_000 : 30_000;
}
