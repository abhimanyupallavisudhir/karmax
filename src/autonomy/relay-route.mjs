// Routing a handed-over site through the person's computer, for the sign-in
// handover helper (session-handover.mjs) on a task's computer: shipped beside
// it (src/autonomy/world-handover.ts). Node built-ins only.

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Route the site's connections through the person's computer (src/relay/world-proxy.mjs `/route`).
 * The proxy says where the relay stands as a plain state (`relay: "online"`); a tunnel still
 * connecting (a new turn's session) is given a few seconds, so the reload that carries the
 * restored cookies goes the way this reports.
 */
export async function routeThroughRelay(site, port, { settleMs = 5_000 } = {}) {
  const base = `http://127.0.0.1:${port}`;
  const stateOf = (answer) => typeof answer?.relay === 'string' ? answer.relay : answer?.relay?.state;
  try {
    const response = await fetch(`${base}/route`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ site, through: 'relay' }), signal: AbortSignal.timeout(5_000) });
    const answer = await response.json().catch(() => ({}));
    let relay = stateOf(answer);
    for (const end = Date.now() + settleMs; response.ok && relay === 'connecting' && Date.now() < end;) {
      await wait(200);
      relay = stateOf(await fetch(`${base}/status`, { signal: AbortSignal.timeout(2_000) }).then((r) => r.json()).catch(() => ({}))) ?? relay;
    }
    return { routed: response.ok && answer?.ok !== false, ...(relay ? { relay } : {}), ...(answer?.message ? { note: String(answer.message) } : {}) };
  } catch { return { routed: false, relay: 'no proxy' }; }
}

