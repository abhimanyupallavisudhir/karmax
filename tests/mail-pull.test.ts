import { memoryTransaction } from './helpers/memory-transaction.js';
import { describe, it, expect } from 'vitest';
import { ImapPuller, AgentMailPuller, MailPoller, createPuller, type PullStore, type ImapConn } from '../src/autonomy/mail-pull.js';
import { ImapMailboxProvider, AgentMailboxProvider, guessImapHost, type MailboxConfig } from '../src/autonomy/mailbox.js';
import { AgentMail } from '../src/autonomy/agent-mail.js';

/** An IMAP INBOX that answers UID searches and fetches like a server. */
function mailbox(initial: { uid: number; source: string }[]): ImapConn & { add(messages: { uid: number; source: string }[]): void } {
  const messages = [...initial];
  return {
    add: (more) => { messages.push(...more); },
    uids: async (from, to = Infinity) => messages.map(m => m.uid).filter(uid => uid >= from && uid <= to).sort((a, b) => a - b),
    fetch: async (uids) => messages.filter(m => uids.includes(m.uid)).sort((a, b) => a.uid - b.uid),
    close: async () => {},
  };
}

function store(seed: Record<string, string> = {}): PullStore & { transaction: ReturnType<typeof memoryTransaction>; kv: Map<string, string>; orgs: { id: string }[] } {
  const kv = new Map<string, string>(Object.entries(seed));
  const orgs: { id: string }[] = [];
  return { transaction: memoryTransaction(kv), kv, orgs, kvGet: (k) => kv.get(k), kvSet: (k, v) => void kv.set(k, v), appendAudit: () => 0 };
}

describe('mailbox pull providers: connect', () => {
  it('IMAP connect validates + guesses the host', () => {
    const p = new ImapMailboxProvider();
    expect(p.connect({ address: 'x@gmail.com' }).status).toBe('unavailable'); // no password
    const ok = p.connect({ address: 'Agent@Gmail.com', apiKey: 'app-pass' });
    expect(ok.status).toBe('connected');
    expect(ok.config).toMatchObject({ provider: 'imap', fixedAddress: 'agent@gmail.com', imap: { host: 'imap.gmail.com', port: 993, secure: true, user: 'agent@gmail.com' } });
    expect(guessImapHost('a@fastmail.com')).toBe('imap.fastmail.com');
    expect(p.pull).toBe(true);
  });
  it('AgentMail connect needs an inbox address and key', () => {
    const p = new AgentMailboxProvider();
    expect(p.connect({ apiKey: 'k' }).status).toBe('unavailable');
    const ok = p.connect({ apiKey: 'k', domain: 'Inbox@AgentMail.to' });
    expect(ok.config).toEqual({
      provider: 'agentmail',
      agentmailDomain: 'agentmail.to',
      agentmailAddress: 'inbox@agentmail.to',
    });
    expect(p.pull).toBe(true);
  });
});

describe('ImapPuller', () => {
  const config: MailboxConfig = { provider: 'imap', apiKeyHandle: 'mailbox:imap:org_a:auth', fixedAddress: 'agent@gmail.com', imap: { host: 'imap.gmail.com', port: 993, user: 'agent@gmail.com', secure: true } };
  const raw = (uid: number, to: string, code: string) => ({ uid, source:
    `Delivered-To: ${to}\r\nFrom: GitHub <noreply@github.com>\r\nTo: ${to}\r\nSubject: Verify\r\nContent-Type: text/plain\r\n\r\nYour code is ${code}\r\n` });

  it('fetches since the stored UID, routes by Delivered-To, advances the cursor', async () => {
    const s = store();
    // one org with a +tag address on the mailbox
    const mail = new AgentMail(s as any, 'gmail.com', 'agent');
    s.orgs.push({ id: 'org_a' });
    const addr = (await mail.address('org_a')); // agent+agent-<tok>@gmail.com
    const conn = mailbox([raw(5, addr, '111222'), raw(6, addr, '333444')]);
    const puller = new ImapPuller(config, {
      store: s, organizationId: 'org_a', resolveSecret: (h) => (h === config.apiKeyHandle ? 'app-pass' : undefined),
      ingest: async (m) => (await mail.ingest(m)), openImap: async () => conn,
    });
    expect(await puller.poll()).toBe(2);
    expect((await s.kvGet('agent-mail:imap-uid:org_a'))).toBe('6');
    expect((await mail.recent('org_a')).map((m) => m.code)).toContain('111222');
    // a second poll starts after uid 6 → nothing new
    expect(await puller.poll()).toBe(0);
  });

  // AU-16: new mail (a verification code) must arrive within one poll, however
  // much history the mailbox holds or however far a backlog has grown.
  it('delivers the newest mail first, skips pre-connection history and backfills later gaps', async () => {
    const s = store();
    const delivered: number[] = [];
    const conn = mailbox(Array.from({ length: 1000 }, (_, i) => raw(i + 1, 'agent@gmail.com', String(i + 1))));
    const puller = new ImapPuller(config, {
      store: s, organizationId: 'org_a', resolveSecret: () => 'app-pass', openImap: async () => conn,
      ingest: (m) => { delivered.push(Number(/code is (\d+)/.exec(m.text)?.[1])); return { delivered: true }; },
    });
    await puller.poll();
    expect(delivered).toEqual(Array.from({ length: 50 }, (_, i) => 951 + i));
    expect(await s.kvGet('agent-mail:imap-uid:org_a')).toBe('1000');
    delivered.length = 0;
    await puller.poll();
    expect(delivered).toEqual([]);
    // 120 messages arrive between polls: the newest are delivered at once.
    conn.add(Array.from({ length: 120 }, (_, i) => raw(1001 + i, 'agent@gmail.com', String(1001 + i))));
    await puller.poll();
    expect(delivered).toEqual(Array.from({ length: 50 }, (_, i) => 1071 + i));
    delivered.length = 0;
    conn.add([raw(1121, 'agent@gmail.com', '1121')]);
    await puller.poll();
    expect(delivered[0]).toBe(1121);
    expect(delivered.slice(1)).toEqual(Array.from({ length: 49 }, (_, i) => 1022 + i));
    delivered.length = 0;
    await puller.poll();
    expect(delivered).toEqual(Array.from({ length: 21 }, (_, i) => 1001 + i));
    delivered.length = 0;
    await puller.poll();
    expect(delivered).toEqual([]);
  });

  it('returns 0 (no crash) when no password is stored', async () => {
    const puller = new ImapPuller(config, { store: store(), resolveSecret: () => undefined, ingest: () => ({ delivered: true }) });
    expect(await puller.poll()).toBe(0);
  });
});

describe('AgentMailPuller', () => {
  const config: MailboxConfig = {
    provider: 'agentmail',
    agentmailDomain: 'agentmail.to',
    agentmailAddress: 'inbox@agentmail.to',
    apiKeyHandle: 'mailbox:agentmail:org_a:auth',
  };
  it('lists the organization inbox, routes messages, and advances the timestamp cursor', async () => {
    const s = store();
    const mail = new AgentMail(s as any, 'agentmail.to', undefined, config.agentmailAddress);
    s.orgs.push({ id: 'org_a' });
    const addr = (await mail.address('org_a'));
    const calls: string[] = [];
    let messageId = 'm1';
    const fetchFn: any = async (url: string, init: any) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.includes('/messages')) return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ messages: [{ message_id: messageId, timestamp: '2026-07-25T12:00:00Z', from: 'noreply@github.com', to: [addr], subject: 'Verify', text: 'code 909090' }] }) };
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({}) };
    };
    const puller = new AgentMailPuller(config, { store: s, organizationId: 'org_a', resolveSecret: (h) => (h === config.apiKeyHandle ? 'am-key' : undefined), ingest: async (m) => (await mail.ingest(m)), fetchFn });
    expect(await puller.poll()).toBe(1);
    expect(calls.some((c) => c.includes(`/inboxes/${encodeURIComponent(addr)}/messages`))).toBe(true);
    expect((await mail.recent('org_a'))[0]!.code).toBe('909090');
    expect((await s.kvGet(`agent-mail:am-cursor:${addr}`))).toBe('2026-07-25T12:00:00Z');
    calls.length = 0;
    expect(await puller.poll()).toBe(0);
    expect((await mail.recent('org_a'))).toHaveLength(1);
    expect(calls.some((c) => c.includes('after=2026-07-25T12%3A00%3A00Z'))).toBe(true);
    // Distinct emails can have identical timestamps and bodies.
    messageId = 'm2';
    expect(await puller.poll()).toBe(1);
    expect((await mail.recent('org_a'))).toHaveLength(2);
  });

  // tavya-error 4e7de1aa6db8ae4c: hello@tavya.io forwards (ImprovMX) into the
  // AgentMail inbox, and forwarded mail keeps its original To header. Every
  // message of the inbox is the inbox's, whatever its headers say.
  function inbox(messages: any[], calls: string[] = []): any {
    return async (url: string) => {
      calls.push(url);
      if (/\/messages\?/.test(url)) return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ messages }) };
      return { ok: true, status: 404, headers: { get: () => 'application/json' }, json: async () => ({}) };
    };
  }
  it('files mail forwarded into the inbox under another To address, keeping that address and its arrival time', async () => {
    const s = store();
    const mail = new AgentMail(s as any, 'agentmail.to', undefined, config.agentmailAddress);
    await mail.address('org_a');
    const fetchFn = inbox([
      { message_id: 'g1', timestamp: '2026-12-27T06:21:00.000Z', from: 'Chrome Web Store <chromewebstore-noreply@google.com>', to: ['hello@tavya.io'],
        subject: 'Confirm your contact email address', text: 'Confirm: https://chrome.google.com/webstore/devconsole/verify?token=abc' },
      { message_id: 'g2', timestamp: '2026-12-27T06:30:00.000Z', from: 'x@y.com', to: ['Someone <someone@else.com>'], cc: ['Inbox+shop@agentmail.to'], subject: 'cc', text: 'hi' },
    ]);
    const puller = new AgentMailPuller(config, { store: s, organizationId: 'org_a', resolveSecret: () => 'am-key', ingest: (m) => mail.ingest(m, 'org_a'), fetchFn });
    expect(await puller.poll()).toBe(2);
    const [cc, forwarded] = await mail.recent('org_a', { since: Date.parse('2026-12-27T06:00:00Z') });
    expect(forwarded).toMatchObject({ to: 'hello@tavya.io', from: 'chromewebstore-noreply@google.com', subject: 'Confirm your contact email address', receivedAt: Date.parse('2026-12-27T06:21:00.000Z') });
    expect(forwarded!.link).toContain('verify?token=abc');
    // The inbox's own address among the recipients is the one shown, +tag kept.
    expect(cc!.to).toBe('inbox+shop@agentmail.to');
    expect(await mail.recent('org_a', { match: 'Confirm your contact' })).toHaveLength(1);
  });
  it('once, replays the last 30 days a header-routed poller had already passed, filing only what it dropped', async () => {
    const s = store();
    const mail = new AgentMail(s as any, 'agentmail.to', undefined, config.agentmailAddress);
    const addr = await mail.address('org_a');
    const day = 86_400_000;
    const cursor = '2026-12-27T06:30:00.000Z';
    s.kv.set(`agent-mail:am-cursor:${addr}`, cursor);
    // Filed before by the old poller (same source id, so the replay dedupes it).
    await mail.ingest({ sourceId: `agentmail:${addr}:kept`, to: addr, from: 'a@b.c', subject: 'kept', text: 'kept', receivedAt: Date.parse(cursor) - 2 * day });
    const calls: string[] = [];
    const fetchFn = inbox([
      { message_id: 'kept', timestamp: new Date(Date.parse(cursor) - 2 * day).toISOString(), from: 'a@b.c', to: [addr], subject: 'kept', text: 'kept' },
      { message_id: 'lost', timestamp: new Date(Date.parse(cursor) - day).toISOString(), from: 'services@formations.example', to: ['hello@tavya.io'], subject: 'Order Fulfilment', text: 'done' },
    ], calls);
    const puller = new AgentMailPuller(config, { store: s, organizationId: 'org_a', resolveSecret: () => 'am-key', ingest: (m) => mail.ingest(m, 'org_a'), fetchFn });
    expect(await puller.poll()).toBe(1);
    expect(calls[0]).toContain(`after=${encodeURIComponent(new Date(Date.parse(cursor) - 30 * day).toISOString())}`);
    // Filed in its place by arrival time, not as the newest message.
    expect((await mail.recent('org_a')).map((m) => m.subject)).toEqual(['Order Fulfilment', 'kept']);
    calls.length = 0;
    await puller.poll();
    expect(calls[0]).toContain(`after=${encodeURIComponent(new Date(Date.parse(cursor) - day).toISOString())}`);
    // A fresh connection has nothing to replay.
    const fresh = store();
    const freshMail = new AgentMail(fresh as any, 'agentmail.to', undefined, config.agentmailAddress);
    await freshMail.address('org_a');
    const freshCalls: string[] = [];
    await new AgentMailPuller(config, { store: fresh, organizationId: 'org_a', resolveSecret: () => 'am-key', ingest: (m) => freshMail.ingest(m, 'org_a'), fetchFn: inbox([], freshCalls) }).poll();
    expect(freshCalls[0]).not.toContain('after=');
  });
});

describe('MailPoller loop', () => {
  it('is inert for push providers and delivers for pull providers; never throws', async () => {
    const s = store();
    const poller = (config: MailboxConfig, ingestCount: { n: number }, fail = false) => new MailPoller({
      store: s,
      readConfigs: () => [{ organizationId: 'org_a', config }],
      resolveSecret: () => 'secret',
      makeIngest: () => (_m) => { if (fail) throw new Error('boom'); ingestCount.n++; return { delivered: true }; },
    });
    // push provider → createPuller returns undefined → 0
    expect(await poller({ provider: 'self-managed', domain: 'x.com' }, { n: 0 }).sweep()).toBe(0);
    // a provider whose poll throws is caught and audited, not thrown
    const c = { n: 0 };
    await expect((async () => poller({ provider: 'imap', fixedAddress: 'a@b.com', imap: { host: 'h', port: 993, user: 'a@b.com', secure: true } }, c, true).sweep())()).resolves.toBeTypeOf('number');
  });
  it('createPuller picks the right backend', () => {
    const deps = { store: store(), resolveSecret: () => undefined, ingest: () => ({ delivered: false }) };
    expect(createPuller({ provider: 'imap', apiKeyHandle: 'imap-key', imap: { host: 'h', port: 993, user: 'u', secure: true }, fixedAddress: 'a@b.com' }, deps)).toBeInstanceOf(ImapPuller);
    expect(createPuller({ provider: 'agentmail', apiKeyHandle: 'am-key', agentmailDomain: 'agentmail.to', agentmailAddress: 'x@agentmail.to' }, deps)).toBeInstanceOf(AgentMailPuller);
    expect(createPuller({ provider: 'self-managed', domain: 'x.com' }, deps)).toBeUndefined();
  });
});

it('verifies that an AgentMail key can access the requested inbox (AU-1)', async () => {
  const { verifyAgentMailInbox } = await import('../src/autonomy/mail-pull.js');
  const denied = async () => new Response('{}', { status: 403 });
  await expect(verifyAgentMailInbox('key', 'victim@example.com', denied as typeof fetch)).rejects.toThrow();
  const mismatch = async () => new Response(JSON.stringify({ inbox_id: 'other@example.com' }));
  await expect(verifyAgentMailInbox('key', 'victim@example.com', mismatch as typeof fetch)).rejects.toThrow();
  const allowed = async () => new Response(JSON.stringify({ inbox_id: 'victim@example.com' }));
  await expect(verifyAgentMailInbox('key', 'victim@example.com', allowed as typeof fetch)).resolves.toBeUndefined();
});

it('refuses hosted IMAP access to private addresses before opening a connection (AU-16)', async () => {
  const old = process.env.KARMAX_DEPLOYMENT;
  process.env.KARMAX_DEPLOYMENT = 'hosted';
  let opened = false;
  try {
    const puller = new ImapPuller({ provider: 'imap', apiKeyHandle: 'key', imap: { host: '127.0.0.1', port: 993, secure: true, user: 'u' } }, {
      store: store(), resolveSecret: () => 'secret', ingest: () => ({ delivered: false }),
      openImap: async () => { opened = true; return mailbox([]); },
    });
    await expect(puller.poll()).rejects.toThrow(/private|public/);
    expect(opened).toBe(false);
  } finally { if (old === undefined) delete process.env.KARMAX_DEPLOYMENT; else process.env.KARMAX_DEPLOYMENT = old; }
});
