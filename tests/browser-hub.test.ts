import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BARRIER_TASK, BrowserHub, type BrowserConnection } from '../src/gateway/browser-hub.js';

/**
 * The hub's policy versions (wiki features/autonomy § Old extensions): a browser holds a policy
 * only once it says so — a decide-protocol extension's `policy-ack` for that very version, an
 * older one's answer to the barrier command sent right behind the policy. Silence (a barrier that
 * times out, a disconnect) is never an acknowledgement: until one comes, its actions ask.
 */
class FakeSocket extends EventEmitter {
  readyState = 1;
  sent: Record<string, any>[] = [];
  send(raw: string) {
    const message = JSON.parse(raw);
    this.sent.push(message);
    // Alive: it answers pings (but nothing else unless a test says so).
    if (message.type === 'ping') queueMicrotask(() => this.from({ type: 'pong' }));
  }
  close() { this.readyState = 3; this.emit('close'); }
  terminate() { this.close(); }
  from(message: Record<string, unknown>) { this.emit('message', Buffer.from(JSON.stringify(message))); }
}

async function connect(decides: boolean) {
  let connection!: BrowserConnection;
  const hub = new BrowserHub({ hello: async (c) => { connection = c; }, message: async () => {}, grantLive: async () => true });
  const ws = new FakeSocket();
  hub.accept(ws as never, { id: 'grant_1', userId: 'ada' });
  ws.from({ type: 'hello', device: { id: 'd1', browser: 'Chrome', version: '1' }, ...(decides ? { policy: { decide: 1 } } : {}) });
  await vi.waitFor(() => expect(connection).toBeDefined());
  return { hub, ws, connection };
}

describe('policy acknowledgements', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('an older extension: its barrier timing out is no acknowledgement; its answer is', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { hub, ws, connection } = await connect(false);
    const version = hub.pushPolicy(connection, { otherSites: 'ask' });
    const barrier = ws.sent.find((m) => m.type === 'command' && m.task?.id === BARRIER_TASK)!;
    expect(barrier).toBeDefined();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connection.policy.acked).toBeLessThan(version);
    expect(await hub.policyHeld(connection, 0)).toBe(false);
    // A newer policy; its barrier answered (even with a refusal: the browser read the policy before it).
    const next = hub.pushPolicy(connection, { otherSites: 'allow' });
    const second = ws.sent.filter((m) => m.type === 'command' && m.task?.id === BARRIER_TASK).at(-1)!;
    ws.from({ type: 'result', id: second.id, ok: false, error: 'no pages', code: 'bad_request' });
    await vi.waitFor(() => expect(connection.policy.acked).toBe(next));
  });

  it('an older extension that disconnects before answering never held it', async () => {
    const { hub, ws, connection } = await connect(false);
    const version = hub.pushPolicy(connection, { otherSites: 'ask' });
    ws.close();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(connection.policy.acked).toBeLessThan(version);
  });

  it('a decide-protocol extension: only its policy-ack for that version counts; no barrier is sent', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { hub, ws, connection } = await connect(true);
    const version = hub.pushPolicy(connection, { otherSites: 'ask' });
    expect(ws.sent.some((m) => m.type === 'command')).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connection.policy.acked).toBeLessThan(version);
    ws.from({ type: 'policy-ack', version: version + 1 });
    ws.from({ type: 'policy-ack' });
    expect(connection.policy.acked).toBeLessThan(version);
    ws.from({ type: 'policy-ack', version });
    expect(connection.policy.acked).toBe(version);
  });
});
