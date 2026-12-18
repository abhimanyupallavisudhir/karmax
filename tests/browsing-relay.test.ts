/**
 * Route browsing through a person's computer (wiki features/browsing-relay):
 * the tunnel module — which destinations a relay refuses, framing and flow
 * control, the relay's caps. Cheap: no Temporal, no network beyond loopback.
 */
import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { destinationAddresses, isPublicAddress, Mux, parseLanAllow, Throttle, encodeFrame, decodeFrame, FRAME, normalizeCaps, WINDOW } from '../src/relay/tunnel.mjs';
import { siteOf } from '../src/relay/world-proxy.mjs';
import { chooseRelay, pickComputer, relayBackText, relayOnlineTitle, sameNetwork, relayDropText, relayStatusText, relaySwitchText, type RelayComputer } from '../src/domain/browsing-relay.js';
import { DEFAULT_SHARING } from '../src/domain/personal-items.js';

describe('which addresses a relay reaches', () => {
  const refused = [
    // IPv4: loopback, private (RFC 1918), CGNAT, link-local (incl. cloud metadata), "this" network, multicast, reserved, broadcast,
    // documentation and benchmarking ranges, IETF protocol assignments.
    '127.0.0.1', '127.255.255.254', '10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.255', '192.168.0.1', '192.168.1.254',
    '100.64.0.1', '100.127.255.254', '169.254.169.254', '169.254.0.1', '0.0.0.0', '0.1.2.3', '224.0.0.1', '239.255.255.250',
    '240.0.0.1', '255.255.255.255', '192.0.2.1', '198.51.100.7', '203.0.113.9', '198.18.0.1', '192.0.0.8',
    // IPv6: unspecified, loopback, unique local, link-local, site-local, multicast, documentation, discard, Teredo.
    '::', '::1', 'fc00::1', 'fd12:3456:789a::1', 'fe80::1', 'fe80::1%eth0', 'febf::1', 'fec0::1', 'ff02::1', 'ff05::1:3', '2001:db8::1',
    '100::1', '2001:0:4136:e378::1',
    // IPv4 inside IPv6: mapped, compatible, NAT64 (well-known and local-use), 6to4 — all of a private IPv4.
    '::ffff:127.0.0.1', '::ffff:192.168.1.1', '::ffff:7f00:1', '::ffff:a00:1', '::192.168.1.1', '64:ff9b::c0a8:101', '64:ff9b::10.0.0.1',
    '64:ff9b:1::a00:1', '2002:c0a8:101::1', '2002:0a00:0001::',
    // Not an address at all.
    'localhost', '', 'not-an-ip',
  ];
  it.each(refused)('refuses %s', (address) => { expect(isPublicAddress(address)).toBe(false); });

  const allowed = ['1.1.1.1', '8.8.8.8', '93.184.216.34', '100.63.255.255', '100.128.0.1', '172.15.255.255', '172.32.0.1', '192.167.255.255',
    '2606:4700:4700::1111', '2a00:1450:4001:80b::200e', '::ffff:8.8.8.8', '64:ff9b::808:808', '2002:0808:0808::1'];
  it.each(allowed)('reaches %s', (address) => { expect(isPublicAddress(address)).toBe(true); });

  const lookupOf = (records: Record<string, string[]>) => async (host: string) => {
    const found = records[host];
    if (!found) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
    return found.map((address) => ({ address, family: net.isIP(address) }));
  };

  it('checks the addresses a name resolves to, not the name', async () => {
    const lookup = lookupOf({ 'router.example.com': ['192.168.1.1'], 'internal.example.com': ['10.1.2.3', 'fd00::5'],
      'metadata.example.com': ['169.254.169.254'], 'six.example.com': ['::ffff:127.0.0.1'], 'site.example.com': ['93.184.216.34'] });
    for (const host of ['router.example.com', 'internal.example.com', 'metadata.example.com', 'six.example.com'])
      await expect(destinationAddresses(host, 443, { lookup })).rejects.toMatchObject({ code: 'refused-private' });
    await expect(destinationAddresses('site.example.com', 443, { lookup })).resolves.toEqual(['93.184.216.34']);
  });

  it('refuses IP literals on private networks, in any notation', async () => {
    for (const host of ['127.0.0.1', '192.168.1.1', '[::1]', '::ffff:10.0.0.1', '[fe80::1]', '169.254.169.254'])
      await expect(destinationAddresses(host, 443)).rejects.toMatchObject({ code: 'refused-private' });
  });

  it('defeats DNS rebinding: it connects to exactly the addresses it checked, and drops private ones', async () => {
    // A rebinding name answers a public address first, then a private one; the
    // relay resolves once and never looks the name up again.
    let calls = 0;
    const rebinding = async () => (++calls === 1 ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]);
    await expect(destinationAddresses('rebind.example', 443, { lookup: rebinding })).resolves.toEqual(['93.184.216.34']);
    expect(calls).toBe(1);
    // Public and private answers at once: only the public one is used.
    const mixed = lookupOf({ 'mixed.example': ['192.168.0.10', '93.184.216.34', '::1'] });
    await expect(destinationAddresses('mixed.example', 443, { lookup: mixed })).resolves.toEqual(['93.184.216.34']);
    // Only private answers (the second answer of a rebinding name): refused.
    await expect(destinationAddresses('rebind.example', 443, { lookup: rebinding })).rejects.toMatchObject({ code: 'refused-private' });
  });

  it('carries only web ports', async () => {
    for (const port of [22, 25, 465, 587, 3306, 6379]) await expect(destinationAddresses('93.184.216.34', port)).rejects.toMatchObject({ code: 'refused-port' });
    for (const port of [80, 443, 8080, 8443]) await expect(destinationAddresses('93.184.216.34', port)).resolves.toEqual(['93.184.216.34']);
    await expect(destinationAddresses('93.184.216.34', 0)).rejects.toMatchObject({ code: 'bad-port' });
    await expect(destinationAddresses('a b', 443)).rejects.toMatchObject({ code: 'bad-host' });
  });

  it('reaches a LAN host only when the person allowed exactly it', async () => {
    const lookup = lookupOf({ 'printer.local': ['192.168.1.20'], 'nas.local': ['192.168.1.30'] });
    const allow = parseLanAllow(['printer.local', '10.0.0.0/24:8080', '[fd00::7]:443']);
    await expect(destinationAddresses('printer.local', 443, { lookup, allow })).resolves.toEqual(['192.168.1.20']);
    await expect(destinationAddresses('nas.local', 443, { lookup, allow })).rejects.toMatchObject({ code: 'refused-private' });
    await expect(destinationAddresses('10.0.0.9', 8080, { allow })).resolves.toEqual(['10.0.0.9']);
    await expect(destinationAddresses('10.0.0.9', 443, { allow })).rejects.toMatchObject({ code: 'refused-private' });
    await expect(destinationAddresses('10.0.1.9', 8080, { allow })).rejects.toMatchObject({ code: 'refused-private' });
    await expect(destinationAddresses('fd00::7', 443, { allow })).resolves.toEqual(['fd00::7']);
    // A LAN port beyond the web ports needs that port named.
    await expect(destinationAddresses('printer.local', 631, { lookup, allow: parseLanAllow(['printer.local:631']) })).resolves.toEqual(['192.168.1.20']);
  });

  it('a site name for routing', () => {
    expect(siteOf('www.shop.example.com')).toBe('example.com');
    expect(siteOf('news.bbc.co.uk')).toBe('bbc.co.uk');
    expect(siteOf('Example.COM.')).toBe('example.com');
    expect(siteOf('93.184.216.34')).toBe('93.184.216.34');
  });
});

describe('tunnel frames and streams', () => {
  it('encodes and decodes frames', () => {
    const frame = decodeFrame(encodeFrame(FRAME.OPEN, 0xfffffffe, { host: 'a', port: 1 }));
    expect(frame.type).toBe(FRAME.OPEN);
    expect(frame.id).toBe(0xfffffffe);
    expect(JSON.parse(frame.payload.toString())).toEqual({ host: 'a', port: 1 });
  });

  /** Two muxes joined back to back, with an optional delay on each frame. */
  function pairMuxes(onOpen: ConstructorParameters<typeof Mux>[0]['onOpen'], counts = { maxInFlight: 0 }) {
    let b: Mux;
    let inFlight = 0;
    const a = new Mux({ odd: true, send: (frame) => {
      const { type, payload } = decodeFrame(frame);
      if (type === FRAME.DATA) { inFlight += payload.length; counts.maxInFlight = Math.max(counts.maxInFlight, inFlight); }
      setImmediate(() => b.receive(frame));
    } });
    b = new Mux({ odd: false, onOpen, send: (frame) => {
      const { type, payload } = decodeFrame(frame);
      if (type === FRAME.ACK) inFlight -= payload.readUInt32BE(0);
      setImmediate(() => a.receive(frame));
    } });
    return { a, b };
  }

  it('carries bytes both ways with half-close, never more than the window in flight to a slow reader', async () => {
    const counts = { maxInFlight: 0 };
    const received: Buffer[] = [];
    const { a } = pairMuxes((stream) => {
      stream.accept({});
      // A slow reader: 64 KB at a time, paused in between.
      stream.pause();
      const drain = () => { let chunk; while ((chunk = stream.read(64 * 1024)) !== null) received.push(chunk); };
      const timer = setInterval(drain, 2);
      stream.on('end', () => { clearInterval(timer); drain(); stream.end(Buffer.from('bye')); });
      stream.on('readable', () => {});
    }, counts);
    const stream = a.open({ host: 'x', port: 1 });
    await new Promise((resolve) => stream.once('opened', resolve));
    const payload = Buffer.alloc(4 * 1024 * 1024, 7);
    const reply: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => reply.push(chunk));
    const ended = new Promise((resolve) => stream.on('end', resolve));
    stream.end(payload);
    await ended;
    expect(Buffer.concat(received).equals(payload)).toBe(true);
    expect(Buffer.concat(reply).toString()).toBe('bye');
    expect(counts.maxInFlight).toBeLessThanOrEqual(WINDOW);
  });

  it('a refusal reaches the opener as an error with its code, and the tunnel closing ends every stream', async () => {
    const { a } = pairMuxes((stream, meta) => { if (meta.host === 'no') stream.refuse('refused-private', 'private'); else stream.accept({}); });
    const refused = a.open({ host: 'no', port: 1 });
    await expect(new Promise((_, reject) => refused.once('close', () => reject(refused.errored)))).rejects.toMatchObject({ code: 'refused-private' });
    const open = a.open({ host: 'yes', port: 1 });
    await new Promise((resolve) => open.once('opened', resolve));
    const closed = new Promise((resolve) => open.once('close', () => resolve(open.errored)));
    a.destroy('relay-offline', 'gone');
    await expect(closed).resolves.toMatchObject({ code: 'relay-offline' });
    expect(a.streams.size).toBe(0);
  });
});

describe('caps', () => {
  it('a token bucket holds traffic to its rate', () => {
    let now = 0;
    const throttle = new Throttle(1_000_000, () => now);
    expect(throttle.take(250_000)).toBe(0); // the burst
    expect(throttle.take(500_000)).toBe(500);
    now += 1000;
    // A second refills 1 MB of which only the burst is kept.
    expect(throttle.take(250_000)).toBe(0);
    expect(throttle.take(100_000)).toBe(100);
  });
  it('limits are kept in range', () => {
    expect(normalizeCaps({})).toEqual({ maxConnections: 48, mbps: 20, dailyGb: 2 });
    expect(normalizeCaps({ maxConnections: 0, mbps: 1e9, dailyGb: 'x' })).toEqual({ maxConnections: 48, mbps: 20, dailyGb: 2 });
    expect(normalizeCaps({ maxConnections: 8, mbps: 5, dailyGb: 0.5 })).toEqual({ maxConnections: 8, mbps: 5, dailyGb: 0.5 });
  });
});

describe('the step that asks to turn a relay on', () => {
  it('names the account it means: a relay serves only the account it is signed in as (pramana#292)', () => {
    expect(relayOnlineTitle({ name: 'Ada', yours: true })).toBe('Turn on browsing through your computer (as Ada)');
    expect(relayOnlineTitle({ name: 'Ada', yours: false })).toBe('Turn on browsing through Ada’s computer');
    expect(relayOnlineTitle()).toBe('Turn on browsing through your computer');
  });
});

describe('whose relay serves a task', () => {
  const own = { owner: 'ada', sharing: { ...DEFAULT_SHARING }, online: true, member: true };
  it('the task’s person’s own, by default', () => {
    expect(chooseRelay({ person: 'ada', candidates: [own] })).toEqual({ owner: 'ada', via: 'own', others: [] });
  });
  it('nobody’s for a task acting for nobody, or in an organization that turned relays off', () => {
    expect(chooseRelay({ candidates: [own] })).toMatchObject({ refusal: 'nobody' });
    expect(chooseRelay({ person: 'ada', candidates: [own], disabled: true })).toMatchObject({ refusal: 'disabled' });
  });
  it('another person’s only once they allowed it: for that task, or always for that person', () => {
    expect(chooseRelay({ person: 'bob', candidates: [own] })).toEqual({ refusal: 'none', others: ['ada'] });
    expect(chooseRelay({ person: 'bob', candidates: [own], grantedOwner: 'ada' })).toEqual({ owner: 'ada', via: 'granted', others: [] });
    expect(chooseRelay({ person: 'bob', candidates: [{ ...own, sharing: { ...own.sharing, people: { bob: 'use' } } }] })).toEqual({ owner: 'ada', via: 'always-for', others: [] });
  });
  it('a private relay is not offered to others, and an owner who left the organization serves none of it', () => {
    expect(chooseRelay({ person: 'bob', candidates: [{ ...own, sharing: { ...own.sharing, visibility: 'private' } }] })).toEqual({ refusal: 'none', others: [] });
    expect(chooseRelay({ person: 'bob', candidates: [{ ...own, member: false }], grantedOwner: 'ada' })).toEqual({ refusal: 'none', others: [] });
    expect(chooseRelay({ person: 'bob', candidates: [{ ...own, sharing: { ...own.sharing, visibility: 'private' } }], grantedOwner: 'ada' })).toMatchObject({ refusal: 'none' });
  });
  it('an offline own relay leaves the others it could ask for; an online "always" relay of someone else goes first', () => {
    const bobOff = { owner: 'bob', sharing: { ...DEFAULT_SHARING }, online: false, member: true };
    expect(chooseRelay({ person: 'bob', candidates: [own, bobOff] })).toEqual({ owner: 'bob', via: 'own', others: ['ada'] });
    const always = { ...own, sharing: { ...own.sharing, people: { bob: 'use' as const } } };
    expect(chooseRelay({ person: 'bob', candidates: [always, bobOff] })).toEqual({ owner: 'ada', via: 'always-for', others: [] });
  });
  it('an owner who asks before their own tasks use it must approve each task', () => {
    const asking = { ...own, sharing: { ...own.sharing, ownTasks: 'ask' as const } };
    expect(chooseRelay({ person: 'ada', candidates: [asking] })).toMatchObject({ refusal: 'not-allowed', owner: 'ada' });
    expect(chooseRelay({ person: 'ada', candidates: [asking], grantedOwner: 'ada' })).toEqual({ owner: 'ada', via: 'granted', others: [] });
  });
});

describe('the turn’s relay session (src/agent/relay-session.ts)', () => {
  it('is written where the proxy reads it, stays out of the checkout’s Git, and says the mode', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { gitOrThrow, ensureIdentity } = await import('../src/world/git.js');
    const { WorktreeProvider } = await import('../src/world/worktree.js');
    const { prepareRelaySession, relayPromptNote } = await import('../src/agent/relay-session.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-session-'));
    try {
      const repo = path.join(dir, 'repo'); fs.mkdirSync(repo);
      await gitOrThrow(repo, ['init', '-q', '-b', 'main']); await ensureIdentity(repo);
      await gitOrThrow(repo, ['commit', '--allow-empty', '-qm', 'base']);
      const world = await new WorktreeProvider(path.join(dir, 'worlds')).create({ taskId: 'task_relay', repos: [repo], base: 'main' });
      const store = { effectiveTaskConfig: async () => ({ browseVia: 'always' as const }) };
      const session = await prepareRelaySession({ world, store: store as any, projectId: 'p', taskId: 'task_relay', token: 'tok', remote: false });
      await session.written;
      expect(session.mode).toBe('always');
      expect(JSON.parse(await world.readFile('.karmax-injection/agent/relay/session.json'))).toMatchObject({ token: 'tok', mode: 'always', taskId: 'task_relay' });
      expect((await world.exec('git', ['status', '--porcelain'])).stdout.trim()).toBe('');
      expect(relayPromptNote('off')).toBe('');
      expect(relayPromptNote('blocked')).toMatch(/use_person_computer[\s\S]*Command-line tools \(curl, git, package installs\) always use this computer's own connection/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('which of a person’s computers carries a task (standby relays, #1481)', () => {
  const laptop: RelayComputer = { id: 'laptop', service: false, ip: '198.51.100.7', since: 300, label: 'ThinkPad' };
  const server: RelayComputer = { id: 'server', service: true, ip: '198.51.100.7', since: 100, label: 'home-server' };
  const phoneHotspot: RelayComputer = { id: 'away', service: false, ip: '192.0.2.44', since: 500, label: 'ThinkPad' };

  it('a new session: the installed relay over an interactive one on the same public IP; otherwise the most recently online', () => {
    expect(pickComputer([laptop, server])?.id).toBe('server');
    expect(pickComputer([server, phoneHotspot])?.id).toBe('away');
    expect(pickComputer([laptop])?.id).toBe('laptop');
    expect(pickComputer([])).toBeUndefined();
  });

  it('sticky: the bound computer while online, even when a preferred one came online later', () => {
    expect(pickComputer([laptop, server, phoneHotspot], { relay: 'laptop', ip: laptop.ip })?.id).toBe('laptop');
  });

  it('its computer gone: one on the same public IP first (sites see no change), else the usual choice', () => {
    const desktop: RelayComputer = { id: 'desktop', service: false, ip: '192.0.2.44', since: 50 };
    expect(pickComputer([server, desktop, phoneHotspot], { relay: 'gone', ip: '192.0.2.44' })?.id).toBe('away');
    expect(pickComputer([server], { relay: 'gone', ip: '192.0.2.44' })?.id).toBe('server');
  });

  it('a session bound to its person’s computer never moves to another member’s, even one that serves them always', () => {
    const own = { owner: 'ada', sharing: DEFAULT_SHARING, online: false, member: true };
    const bobs = { owner: 'bob', sharing: { ...DEFAULT_SHARING, people: { ada: 'use' as const } }, online: true, member: true };
    expect(chooseRelay({ person: 'ada', candidates: [own, bobs] })).toEqual({ owner: 'bob', via: 'always-for', others: [] });
    expect(chooseRelay({ person: 'ada', candidates: [own, bobs], boundOwner: 'ada' })).toEqual({ owner: 'ada', via: 'own', others: ['bob'] });
    // An approval the agent asked for is its own choice, not a failover.
    expect(chooseRelay({ person: 'ada', candidates: [own, bobs], boundOwner: 'ada', grantedOwner: 'bob' })).toMatchObject({ owner: 'bob', via: 'granted' });
  });

  it('one network: IPv4 exactly, a mapped IPv4 as its plain form, IPv6 by its /64 (privacy addresses differ per machine and rotate)', () => {
    expect(sameNetwork('198.51.100.7', '198.51.100.7')).toBe(true);
    expect(sameNetwork('198.51.100.7', '198.51.100.8')).toBe(false);
    expect(sameNetwork('::ffff:198.51.100.7', '198.51.100.7')).toBe(true);
    expect(sameNetwork('::FFFF:198.51.100.7', '0:0:0:0:0:ffff:c633:6407')).toBe(true);
    expect(sameNetwork('::ffff:198.51.100.7', '198.51.100.8')).toBe(false);
    // Two machines on one home network: one /64, different interface ids.
    expect(sameNetwork('2001:db8:1:2:a1b2:c3ff:fe4d:5e6f', '2001:db8:1:2::5')).toBe(true);
    expect(sameNetwork('2001:0db8:0001:0002::1', '[2001:db8:1:2:ffff::9%eth0]')).toBe(true);
    // Another /64 is another place, even under the same /48.
    expect(sameNetwork('2001:db8:1:2::5', '2001:db8:1:3::5')).toBe(false);
    expect(sameNetwork('2001:db8:1:2::5', '198.51.100.7')).toBe(false);
    // An address tavya could not read compares as it is.
    expect(sameNetwork('', '')).toBe(true);
    expect(sameNetwork('unknown', '198.51.100.7')).toBe(false);
  });

  it('the choice compares networks: the installed relay beside the laptop on IPv6, a same-/64 standby first', () => {
    const laptop6: RelayComputer = { id: 'laptop', service: false, ip: '2001:db8:1:2:a1b2:c3ff:fe4d:5e6f', since: 300 };
    const server6: RelayComputer = { id: 'server', service: true, ip: '2001:db8:1:2::5', since: 100 };
    const cafe6: RelayComputer = { id: 'cafe', service: false, ip: '2001:db8:9:9::1', since: 50 };
    expect(pickComputer([laptop6, server6])?.id).toBe('server');
    expect(pickComputer([cafe6, server6], { relay: 'gone', ip: '2001:db8:1:2:dead::1' })?.id).toBe('server');
    expect(pickComputer([cafe6, laptop6], { relay: 'gone', ip: '::ffff:198.51.100.7' })?.id).toBe('laptop');
  });

  it('what agents are told', () => {
    expect(relayDropText({ ownerName: 'Abhimanyu', label: 'manyu-ThinkPad-T480', cause: 'unreachable', at: Date.UTC(2026, 11, 15, 2, 10) }))
      .toBe('Abhimanyu’s computer (“manyu-ThinkPad-T480”) went offline at 02:10 UTC: it stopped answering, so their computer may be asleep (a closed laptop lid) or off the network. '
        + 'Browsing goes through this task’s own connection meanwhile. If you need theirs, ask with the browser tool use_person_computer {site, ask: "person"}: '
        + 'they get a "Turn on browsing through your computer" step that ticks itself and resumes this task when it is back.');
    expect(relayDropText({ cause: 'stopped', at: 0 })).toMatch(/^The person’s computer went offline at 00:00 UTC: they turned it off\./);
    expect(relaySwitchText({ ownerName: 'Ada', from: 'ThinkPad', to: 'home-server', ipChanged: false }))
      .toBe('Ada’s computer (“ThinkPad”) went offline; browsing now goes through “home-server”, on the same network.');
    expect(relayBackText({ ownerName: 'Ada', label: 'home-server', ipChanged: true, waited: true }))
      .toBe('Ada’s computer (“home-server”) is online again: browsing through it works now. Its public IP address changed, so sites may treat the session as moved: re-check sign-ins before acting. Continue the work that needed it.');
    // Offline: how to ask, never "ask them in a message".
    expect(relayStatusText({ state: 'offline', ownTask: true })).toBe('The person’s relay is offline. If you need it, ask with use_person_computer {site, ask: "person"}: '
      + 'they get a step to turn it on that ticks itself and resumes this task when it is online, so end your turn after asking; never ask for it in a message.');
  });
});
