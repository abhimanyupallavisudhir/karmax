import { expect, it } from 'vitest';
import WebSocket from 'ws';
import { eventSocketEndOf, type GatewayMetrics } from '../src/gateway/metrics.js';
import { stubGateway } from './helpers/stub-gateway.js';

/**
 * #1666: the owner saw "Reconnecting — live updates paused" again and again
 * while tavya.io was slow, and nothing on the server could say how often pages
 * reconnected, why their sockets ended, or whether the gateway refused them.
 */
function connect(url: string, headers?: Record<string, string>) {
  const ws = new WebSocket(url, { headers });
  return { ws, result: new Promise<'open' | 'rejected'>((resolve) => {
    ws.once('open', () => resolve('open')); ws.once('error', () => resolve('rejected'));
  }) };
}
const metricsOf = (gateway: unknown) => (gateway as { operationalMetrics: GatewayMetrics }).operationalMetrics.prometheus();
const counter = (text: string, series: string) => Number(text.match(new RegExp(`^${series.replace(/[{}"=]/g, '\\$&')} (\\d+)$`, 'm'))?.[1] ?? NaN);

it('counts event sockets opened, reconnects among them, how they ended and upgrades refused (#1666)', async () => {
  const h = await stubGateway();
  const sockets: WebSocket[] = [];
  try {
    const url = h.base.replace('http:', 'ws:') + '/ws';
    const token = (await h.tokens.mintPrincipal('user:test', ['*'])).token;
    const auth = { authorization: `Bearer ${token}` };
    const fresh = connect(url, auth); sockets.push(fresh.ws);
    expect(await fresh.result).toBe('open');
    // A page back after a drop names where it stopped: a reconnect.
    const resumed = connect(`${url}?after=0&notices=${encodeURIComponent('g:1')}`, auth); sockets.push(resumed.ws);
    expect(await resumed.result).toBe('open');
    const anonymous = connect(url); sockets.push(anonymous.ws);
    expect(await anonymous.result).toBe('rejected');
    await new Promise<void>((resolve) => { fresh.ws.once('close', () => resolve()); fresh.ws.close(); });
    await expect.poll(() => counter(metricsOf(h.gateway), 'karmax_event_sockets_ended_total{by="client"}')).toBe(1);
    const text = metricsOf(h.gateway);
    expect(counter(text, 'karmax_event_sockets_opened_total{resumed="false"}')).toBe(1);
    expect(counter(text, 'karmax_event_sockets_opened_total{resumed="true"}')).toBe(1);
    expect(counter(text, 'karmax_event_socket_upgrades_refused_total{reason="unauthorized"}')).toBe(1);
    for (const by of ['heartbeat', 'behind', 'refused', 'lost']) expect(counter(text, `karmax_event_sockets_ended_total{by="${by}"}`)).toBe(0);
    // Too many sockets for one person: the 33rd is refused, and counted so.
    for (let n = 1; n < 32; n++) { const c = connect(url, auth); sockets.push(c.ws); expect(await c.result).toBe('open'); }
    const over = connect(url, auth); sockets.push(over.ws);
    expect(await over.result).toBe('rejected');
    expect(counter(metricsOf(h.gateway), 'karmax_event_socket_upgrades_refused_total{reason="limit"}')).toBe(1);
  } finally { for (const ws of sockets) ws.terminate(); await h.close(); }
});

it('names an ending by its close code', () => {
  expect(eventSocketEndOf(1006)).toBe('lost');
  expect(eventSocketEndOf(1013)).toBe('behind');
  expect(eventSocketEndOf(4401)).toBe('refused');
  expect(eventSocketEndOf(4403)).toBe('refused');
  expect(eventSocketEndOf(1000)).toBe('client');
  expect(eventSocketEndOf(1005)).toBe('client');
});

/**
 * A gateway that stood still while admitting a socket (a 4–5 s freeze, #1666)
 * used to refuse it as it woke: the 5 s bound was a plain timer, which fires in
 * the timers phase before the poll phase reads the answer that had arrived. The
 * page then backed off and said live updates were paused. The bound now
 * counts only time the gateway ran.
 */
it('admits a socket whose decision was held up by a gateway that stood still (#1666)', async () => {
  const h = await stubGateway();
  const sockets: WebSocket[] = [];
  try {
    const token = (await h.tokens.mintPrincipal('user:test', ['*'])).token;
    const verify = h.tokens.verify.bind(h.tokens);
    let froze = false;
    h.tokens.verify = (async (...args: Parameters<typeof verify>) => {
      if (!froze) {
        froze = true;
        await new Promise((resolve) => setImmediate(resolve));
        const until = Date.now() + 5_500;
        while (Date.now() < until) { /* the gateway stands still */ }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return verify(...args);
    }) as typeof h.tokens.verify;
    const connection = connect(h.base.replace('http:', 'ws:') + '/ws', { authorization: `Bearer ${token}` });
    sockets.push(connection.ws);
    expect(await connection.result).toBe('open');
    expect(froze).toBe(true);
    expect(counter(metricsOf(h.gateway), 'karmax_event_socket_upgrades_refused_total{reason="timeout"}')).toBe(0);
  } finally { for (const ws of sockets) ws.terminate(); await h.close(); }
}, 20_000);
