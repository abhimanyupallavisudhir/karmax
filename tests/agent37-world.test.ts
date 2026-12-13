import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProviderCapacityFull } from '../src/agent/limits.js';
import { Agent37Driver, agent37AccessKey, agent37BootScript, agent37ComputeDollarsPerHour, agent37Shape } from '../src/world/agent37.js';
import { VmWorldProvider } from '../src/world/vm/provider.js';
import { listPriceMicrosPerHour, diskGrowsAtStart } from '../src/domain/computer-limits.js';
import { listRate } from '../src/world/managed-compute.js';
import type { ResolvedWorldProviderConnection } from '../src/world/connections.js';
import type { ProviderUsageEvent, WorldHandle } from '../src/world/types.js';
import { serviceHomeLabel } from '../src/world/services.js';
import { FakeAgent37 } from './helpers/fake-agent37.js';
import { execFileSync } from 'node:child_process';
import { ensureIdentity, gitOrThrow } from '../src/world/git.js';
import { VM_BOOT_SCRIPT, VM_ETC, bootFilesScript, machineIdentityScript } from '../src/world/vm/provision.js';
import { generateSshKeyPair } from '../src/world/vm/ssh.js';
import { ReadyImageUnusable } from '../src/world/types.js';
import { readyImageName } from '../src/domain/ready-image.js';
import { sshdAvailable } from './helpers/local-sshd.js';

const connection = (token: string, region?: string): ResolvedWorldProviderConnection => ({ organizationId: 'org_a', provider: 'agent37', apiKey: token,
  config: region ? { region } : {} });

describe('Agent37 sizes, prices and keys', () => {
  it('gives a Computer the smallest of Agent37’s vm shapes that covers it', () => {
    expect(agent37Shape(undefined)).toEqual({ cpu: 2, memory: 4 });
    expect(agent37Shape({ cpu: 2, memoryMb: 2048 })).toEqual({ cpu: 2, memory: 4 });
    expect(agent37Shape({ cpu: 1, memoryMb: 6000 })).toEqual({ cpu: 4, memory: 8 });
    expect(agent37Shape({ cpu: 4, memoryMb: 16_384 })).toEqual({ cpu: 4, memory: 16 });
    expect(agent37Shape({ cpu: 2, memoryMb: 20_000 })).toEqual({ cpu: 4, memory: 32 });
    // A vm's fifth shape (verified live 2026-11-18: 8 CPUs, 62 GB free).
    expect(agent37Shape({ cpu: 8, memoryMb: 4096 })).toEqual({ cpu: 8, memory: 64 });
    expect(agent37Shape({ cpu: 4, memoryMb: 65_536 })).toEqual({ cpu: 8, memory: 64 });
    expect(() => agent37Shape({ cpu: 16, memoryMb: 4096 })).toThrow(/at most 8 CPUs and 64 GB/);
    expect(() => agent37Shape({ cpu: 8, memoryMb: 131_072 })).toThrow(/at most 8 CPUs and 64 GB/);
    expect(new Agent37Driver().shape(undefined)).toEqual({ cpu: 2, memoryMb: 4096, diskGb: 20 });
    expect(() => new Agent37Driver().shape({ diskGb: 150 })).toThrow(/at most 100 GB/);
  });

  it('gives a disk the smallest shape whose range holds it: a 2/4 vm takes at most 60 GB (tavya-error 0c739e7379819d38)', () => {
    // agent37.com/docs instance-sizing: "2-60 GB of disk on the 2 vCPU / 4 GB shape and 2-100 GB on every larger one".
    expect(agent37Shape({ cpu: 2, memoryMb: 4096, diskGb: 60 })).toEqual({ cpu: 2, memory: 4 });
    expect(agent37Shape({ cpu: 2, memoryMb: 4096, diskGb: 61 })).toEqual({ cpu: 4, memory: 8 });
    expect(new Agent37Driver().shape({ cpu: 2, memoryMb: 4096, diskGb: 70 })).toEqual({ cpu: 4, memoryMb: 8192, diskGb: 70 });
    expect(new Agent37Driver().shape({ cpu: 2, memoryMb: 2048, diskGb: 59.5 })).toEqual({ cpu: 2, memoryMb: 4096, diskGb: 60 });
    expect(new Agent37Driver().shape({ cpu: 4, memoryMb: 16_384, diskGb: 100 })).toEqual({ cpu: 4, memoryMb: 16_384, diskGb: 100 });
    // Ranked at the machine it gets, and held at it.
    expect(listPriceMicrosPerHour('agent37', { cpu: 2, memoryMb: 4096, diskGb: 70 }))
      .toBe(listPriceMicrosPerHour('agent37', { cpu: 4, memoryMb: 8192, diskGb: 70 }));
    expect(listRate('agent37', { cpu: 2, memoryMb: 4096, diskGb: 70 })).toEqual(listRate('agent37', { cpu: 4, memoryMb: 8192, diskGb: 70 }));
    expect(listPriceMicrosPerHour('agent37', { cpu: 2, memoryMb: 4096, diskGb: 60 }))
      .toBeLessThan(listPriceMicrosPerHour('agent37', { cpu: 4, memoryMb: 8192, diskGb: 60 })!);
  });

  it('prices a vm at 2.5× Agent37’s published default rate, the same in the router', () => {
    // agent37.com/docs/agents-api/vm-instances: a 2 vCPU / 4 GB vm is $11.36 a month with 4 GB of disk.
    expect(agent37ComputeDollarsPerHour({ cpu: 2, memoryMb: 4096 }) * 730 + 4 * 0.09).toBeCloseTo(11.36, 2);
    expect(listPriceMicrosPerHour('agent37', { cpu: 2, memoryMb: 4096, diskGb: 0 }))
      .toBe(Math.round(agent37ComputeDollarsPerHour({ cpu: 2, memoryMb: 4096 }) * 1e6));
    // Ranked at the shape it is billed at: 2 GB is a 2/4, 8 CPU / 16 GB an 8/64.
    expect(listPriceMicrosPerHour('agent37', { cpu: 2, memoryMb: 2048, diskGb: 20 }))
      .toBe(listPriceMicrosPerHour('agent37', { cpu: 2, memoryMb: 4096, diskGb: 20 }));
    expect(listPriceMicrosPerHour('agent37', { cpu: 8, memoryMb: 16_384, diskGb: 0 }))
      .toBe(Math.round(agent37ComputeDollarsPerHour({ cpu: 8, memoryMb: 65_536 }) * 1e6));
    expect(diskGrowsAtStart('agent37')).toBe(true);
    expect(diskGrowsAtStart('fly')).toBe(false);
  });

  it('names ready images as Agent37 template names must be (lowercase, hyphens, ≤ 63, a letter first)', () => {
    for (const home of ['91ed573c737e', 'live-ABC_123', 'x'])
      expect(readyImageName(home, 'rimg_0123456789abcdef')).toMatch(/^[a-z][a-z0-9-]{1,62}$/);
  });

  it('derives one tunnel key per workspace from its API key, with nothing stored', () => {
    const a = agent37AccessKey('sk_live_a');
    expect(agent37AccessKey('sk_live_a').publicKey).toBe(a.publicKey);
    expect(agent37AccessKey(' sk_live_a\n').publicKey).toBe(a.publicKey);
    expect(agent37AccessKey('sk_live_b').publicKey).not.toBe(a.publicKey);
    expect(a.publicKey).toMatch(/^ssh-ed25519 AAAA\S+ tavya$/);
  });

  it('re-keys a machine made from an image at its first boot: nothing of the builder’s identity survives', () => {
    // The real boot files and identity script, run on a copy of a builder's root (paths moved under a temp dir).
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'a37-rekey-'));
    try {
      const builder = { host: generateSshKeyPair('karmax-host'), client: generateSshKeyPair('karmax-builder') };
      const world = { host: generateSshKeyPair('karmax-host'), client: generateSshKeyPair('karmax-task') };
      const at = (file: string) => path.join(root, file);
      fs.mkdirSync(at(VM_ETC), { recursive: true });
      fs.mkdirSync(at('/etc/ssh'), { recursive: true });
      fs.writeFileSync(at(`${VM_ETC}/ssh_host_ed25519_key`), builder.host.privateKey);
      fs.writeFileSync(at(`${VM_ETC}/authorized_keys`), `${builder.client.publicKey}\n`);
      fs.writeFileSync(at('/etc/ssh/ssh_host_ed25519_key'), 'the builder’s OpenSSH host key');
      fs.writeFileSync(at('/etc/machine-id'), 'b'.repeat(32));
      const moved = (script: string) => script.replaceAll(VM_ETC, at(VM_ETC)).replaceAll(path.posix.dirname(VM_BOOT_SCRIPT), at(path.posix.dirname(VM_BOOT_SCRIPT)));
      execFileSync('sh', ['-ec', `${moved(bootFilesScript({ hostPrivateKey: world.host.privateKey, authorizedKey: world.client.publicKey }))}\n${machineIdentityScript(root)}`]);
      expect(fs.readFileSync(at(`${VM_ETC}/ssh_host_ed25519_key`), 'utf8')).toBe(world.host.privateKey);
      expect(fs.readFileSync(at(`${VM_ETC}/authorized_keys`), 'utf8')).toBe(`${world.client.publicKey}\n`);
      expect(fs.readFileSync(at('/etc/ssh/ssh_host_ed25519_key'), 'utf8')).not.toContain('builder');
      expect(fs.readFileSync(at('/etc/ssh/ssh_host_ed25519_key'), 'utf8')).toContain('OPENSSH PRIVATE KEY');
      expect(fs.readFileSync(at('/etc/machine-id'), 'utf8')).toMatch(/^[0-9a-f]{32}\n$/);
      expect(fs.readFileSync(at('/etc/machine-id'), 'utf8')).not.toContain('b'.repeat(32));
      // Docker images ship an empty machine id: it stays empty (nothing to replace), and the script is idempotent.
      fs.writeFileSync(at('/etc/machine-id'), '');
      execFileSync('sh', ['-ec', machineIdentityScript(root)]);
      expect(fs.readFileSync(at('/etc/machine-id'), 'utf8')).toBe('');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
    // Only a new machine's first boot runs it; every boot writes karmax's keys.
    const keys = { hostPrivateKey: 'HOST', authorizedKey: 'ssh-ed25519 AAAA world' };
    expect(agent37BootScript(keys, 2222, { first: true })).toContain(machineIdentityScript());
    expect(agent37BootScript(keys)).not.toContain('machine-id');
  });

  it('boots karmax’s own sshd, gives the VM user Docker and checks sshd answers', () => {
    const script = agent37BootScript({ hostPrivateKey: 'HOST', authorizedKey: 'ssh-ed25519 AAAA world' });
    expect(script).toContain('sh /var/lib/cloud/scripts/per-boot/karmax-boot.sh');
    expect(script).toContain('usermod -aG docker user');
    expect(script).toContain(":2222 '");
    expect(script).toContain(Buffer.from('HOST').toString('base64'));
  });
});

describe.skipIf(!sshdAvailable)('Agent37 worlds (fake Sandbox API, real tunnel and sshd)', () => {
  let agent37: FakeAgent37;
  let provider: VmWorldProvider;
  let stamp: string;

  beforeEach(async () => {
    agent37 = await new FakeAgent37().start();
    stamp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vm-stamp-')), 'provisioned');
    provider = new VmWorldProvider(new Agent37Driver(agent37.options()), async () => connection(agent37.token), undefined, {
      user: os.userInfo().username, home: agent37.home, reconnectDelaysMs: [10, 10], connectTimeoutMs: 5_000,
      provision: { stamp, script: `echo provisioned > ${stamp}`, sudo: false }, bootMarker: null,
    });
  });
  afterEach(async () => { await agent37.close(); });

  it('creates a world on a vm with its disk as the home, reached through the workspace’s tunnel', async () => {
    const world = await provider.create({ taskId: 'task_a37', base: 'main', generation: 1, organizationId: 'org_a',
      resources: { cpu: 2, memoryMb: 2048, diskGb: 30 } });
    const [instance] = [...agent37.instances.values()];
    expect(instance).toMatchObject({ type: 'vm', template: 'agent37-ubuntu', region: 'eu', mount_path: '/home/user',
      resources: { cpu: 2, memory: 4, disk: 30 }, env: { AGENT37_DOCKER_DATA: '/home/user/.karmax-docker' } });
    expect(instance!.name).toMatch(new RegExp(`^kx-${serviceHomeLabel().slice(0, 10)}-[0-9a-f]{12}$`));
    expect(instance!.metadata).toMatchObject({ karmaxTaskId: 'task_a37', karmaxGeneration: '1', karmaxOrganizationId: 'org_a',
      karmaxHome: serviceHomeLabel() });
    expect(agent37.requests.find((request) => request.method === 'POST' && request.path === '/instances')!.body.auto_sleep).toBe(false);
    // One workspace key, registered once; the world's own key is karmax's sshd's.
    expect([...agent37.keys.values()].map((key) => key.public_key)).toEqual([agent37AccessKey(agent37.token).publicKey]);
    expect(agent37.boots()).toBe(1);
    expect(fs.readFileSync(stamp, 'utf8')).toBe('provisioned\n');
    expect(world.handle).toMatchObject({ kind: 'agent37', meta: { machine: { cpu: 2, memoryMb: 4096, diskGb: 30 } } });
    expect(world.handle.sealedProviderRef).not.toContain('PRIVATE KEY');
    expect((await world.exec('sh', ['-c', 'echo hi > note.txt; cat note.txt'])).stdout).toBe('hi\n');
    // A second world registers nothing more.
    await provider.create({ taskId: 'task_a37b', base: 'main', generation: 1, organizationId: 'org_a' });
    expect(agent37.keys.size).toBe(1);
  });

  it('parks to a stopped instance and wakes it with every file, booting karmax’s sshd again', async () => {
    const world = await provider.create({ taskId: 'task_park', base: 'main', generation: 1, organizationId: 'org_a' });
    await world.writeFile('node_modules/big/index.js', 'ignored but kept');
    const handle = world.handle as WorldHandle;
    await provider.park(handle);
    expect([...agent37.instances.values()][0]!.status).toBe('stopped');
    expect(await provider.probe(handle)).toBe('parked');
    const woken = await provider.open(handle);
    expect(agent37.boots()).toBe(2);
    expect(await woken.readFile('node_modules/big/index.js')).toBe('ignored but kept');
    expect(await provider.probe(handle)).toBe('ready');
  });

  it('grows the disk and applies a new size at the next start, never under a running agent', async () => {
    const world = await provider.create({ taskId: 'task_grow', base: 'main', generation: 1, organizationId: 'org_a', resources: { diskGb: 20 } });
    await world.writeFile('data.bin', 'x'.repeat(1000));
    const handle = world.handle as WorldHandle;
    const grown = await provider.resize(handle, { cpu: 2, memoryMb: 4096, diskGb: 40 });
    expect(grown).toEqual({ disk: 'unchanged', restart: true, machine: { cpu: 2, memoryMb: 4096, diskGb: 40 } });
    // Nothing touched the running machine.
    expect(agent37.requests.some((request) => request.path.endsWith('/resize'))).toBe(false);
    expect((await world.exec('true', [])).code).toBe(0);
    await provider.park(handle);
    const resized = { ...handle, meta: { ...handle.meta, machine: grown.machine, computer: { cpu: 4, memoryMb: 8192, diskGb: 40 } } };
    const woken = await provider.open(resized);
    expect(agent37.requests.filter((request) => request.path.endsWith('/resize')).map((request) => request.body))
      .toEqual([{ cpu: 4, memory: 8, disk: 40 }]);
    expect([...agent37.instances.values()][0]!.resources).toEqual({ cpu: 4, memory: 8, disk: 40 });
    expect((await woken.readFile('data.bin')).length).toBe(1000);
  });

  it('makes a 2/4 Computer with more disk than that shape holds on the next shape up, and grows into one the same way', async () => {
    // Production 2026-11-24 (tavya-error 0c739e7379819d38): Any chose Agent37 for 2 CPU / 4 GB / 70 GB,
    // and every create was refused "Disk for the 2 vCPU / 4 GB shape must be a whole number between 2 and 60 GB."
    const world = await provider.create({ taskId: 'task_big', base: 'main', generation: 1, organizationId: 'org_a',
      resources: { cpu: 2, memoryMb: 4096, diskGb: 70 } });
    expect(agent37.requests.find((request) => request.method === 'POST' && request.path === '/instances')?.body)
      .toMatchObject({ resources: { cpu: 4, memory: 8, disk: 70 } });
    expect(world.handle).toMatchObject({ meta: { machine: { cpu: 4, memoryMb: 8192, diskGb: 70 } } });

    // A 2/4 world asked for 80 GB: its next start moves it to 4/8 with the disk, in one resize.
    const small = await provider.create({ taskId: 'task_small', base: 'main', generation: 1, organizationId: 'org_a',
      resources: { cpu: 2, memoryMb: 4096, diskGb: 40 } });
    const handle = small.handle as WorldHandle;
    const grown = await provider.resize(handle, { diskGb: 80 });
    expect(grown).toEqual({ disk: 'unchanged', restart: true, machine: { cpu: 4, memoryMb: 8192, diskGb: 80 } });
    await provider.park(handle);
    const before = agent37.requests.length;
    await provider.open({ ...handle, meta: { ...handle.meta, machine: grown.machine, computer: { cpu: 2, memoryMb: 4096, diskGb: 80 } } });
    expect(agent37.requests.slice(before).filter((request) => request.path.endsWith('/resize')).map((request) => request.body))
      .toEqual([{ cpu: 4, memory: 8, disk: 80 }]);
    expect([...agent37.instances.values()].at(-1))
      .toMatchObject({ resources: { cpu: 4, memory: 8, disk: 80 } });
  });

  it('starts karmax’s sshd again when the machine booted without it (Agent37 moved or rebooted it)', async () => {
    const world = await provider.create({ taskId: 'task_moved', base: 'main', generation: 1, organizationId: 'org_a' });
    const handle = world.handle as WorldHandle;
    const fresh = new VmWorldProvider(new Agent37Driver(agent37.options()), async () => connection(agent37.token), undefined, {
      user: os.userInfo().username, home: agent37.home, reconnectDelaysMs: [10, 10], connectTimeoutMs: 5_000,
      provision: { stamp, script: 'true', sudo: false }, bootMarker: null,
    });
    agent37.killMachineSshd();
    const reopened = await fresh.open(handle);
    expect((await reopened.exec('echo', ['back'])).stdout).toBe('back\n');
    expect(agent37.boots()).toBe(1); // the restart command, not a second full boot
  });

  it('reconnects when the tunnel drops under a working world, instead of waiting on it for ever', async () => {
    const world = await provider.create({ taskId: 'task_drop', base: 'main', generation: 1, organizationId: 'org_a' });
    expect((await world.exec('echo', ['one'])).stdout).toBe('one\n');
    const before = agent37.tunnels;
    agent37.dropTunnels();
    const again = await Promise.race([world.exec('echo', ['two']),
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('the world never noticed its tunnel was gone')), 20_000))]);
    expect(again.stdout).toBe('two\n');
    expect(agent37.tunnels).toBeGreaterThan(before);
  });

  it('lists its instances for the orphan reaper and destroys a world with its disk', async () => {
    const world = await provider.create({ taskId: 'task_list', base: 'main', generation: 1, organizationId: 'org_a' });
    const listed = await provider.listSandboxes('org_a');
    expect(listed.map((entry) => entry.taskId)).toEqual(['task_list']);
    expect(listed[0]!.matches?.(world.handle)).toBe(true);
    await provider.destroy(world.handle as WorldHandle);
    expect([...agent37.instances.values()][0]!.status).toBe('deleted');
    expect(await provider.listSandboxes('org_a')).toEqual([]);
  });

  it('says it is full when Agent37 has no room or the workspace’s memory limit is reached, leaving nothing behind', async () => {
    agent37.refuseCreate = { status: 503, code: 'no_capacity', message: 'no host in eu has room' };
    await expect(provider.create({ taskId: 'task_full', base: 'main', generation: 1, organizationId: 'org_a' }))
      .rejects.toBeInstanceOf(ProviderCapacityFull);
    agent37.refuseCreate = { status: 409, code: 'instance_limit_reached', message: 'memory limit 40 GB' };
    await expect(provider.create({ taskId: 'task_full', base: 'main', generation: 1, organizationId: 'org_a' }))
      .rejects.toThrow(/as much memory as its top-ups allow/);
    expect(agent37.instances.size).toBe(0);
  });

  it('deletes the instance when booting it fails', async () => {
    const driver = new Agent37Driver({ ...agent37.options(), bootScript: () => 'echo no sshd here >&2; exit 3' });
    const failing = new VmWorldProvider(driver, async () => connection(agent37.token), undefined, {
      user: os.userInfo().username, home: agent37.home, provision: { stamp, script: 'true', sudo: false }, bootMarker: null });
    await expect(failing.create({ taskId: 'task_boot', base: 'main', generation: 1, organizationId: 'org_a' }))
      .rejects.toThrow(/booting the Agent37 machine failed \(status 1\): no sshd here/);
    expect([...agent37.instances.values()].map((instance) => instance.status)).toEqual(['deleted']);
  });

  it('refuses a tunnel with a key Agent37 does not know', async () => {
    const world = await provider.create({ taskId: 'task_key', base: 'main', generation: 1, organizationId: 'org_a' });
    const stranger = new VmWorldProvider(new Agent37Driver(agent37.options()), async () => connection('sk_live_other'), undefined, {
      user: os.userInfo().username, home: agent37.home, reconnectDelaysMs: [10], connectTimeoutMs: 2_000, reachableMs: 1_000,
      provision: { stamp, script: 'true', sudo: false }, bootMarker: null });
    await expect(stranger.open(world.handle as WorldHandle)).rejects.toThrow();
  });

  it('books each instance-day Agent37 charged as compute at its rate and the rest as disk, to its task', async () => {
    const kept = new Map<string, string>();
    const ledger = { kvEntries: async (prefix: string) => [...kept].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
      kvSet: (key: string, value: string) => { kept.set(key, value); }, kvDelete: (key: string) => { kept.delete(key); } };
    const booked = new VmWorldProvider(new Agent37Driver(agent37.options()), async () => connection(agent37.token), undefined, {
      user: os.userInfo().username, home: agent37.home, provision: { stamp, script: 'true', sudo: false }, bootMarker: null, ledger });
    const world = await booked.create({ taskId: 'task_bill', base: 'main', generation: 1, organizationId: 'org_a' });
    const id = [...agent37.instances.keys()][0]!;
    const day = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
    // 60 awake minutes of a 2/4 vm, plus a day of its 20 GB disk.
    const compute = Math.round(agent37ComputeDollarsPerHour({ cpu: 2, memoryMb: 4096 }) * 1e6);
    agent37.usage.set(day(2), [{ id, compute_micros: compute + 2_466, awake_minutes: 60 }, { id: 'someone-else', compute_micros: 9, awake_minutes: 1 }]);
    agent37.usage.set(day(0), [{ id, compute_micros: 500, awake_minutes: 5 }]);
    // A day is booked once Agent37 has settled it (two hours after it ended): not today.
    expect((await booked.listUsageEvents('org_a')).events).toEqual([
      expect.objectContaining({ id: `${id}:${day(2)}`, taskId: 'task_bill', organizationId: 'org_a', activeMs: 3_600_000, cpu: 2, memoryMb: 4096, costMicros: compute }),
      expect.objectContaining({ id: `${id}:${day(2)}:disk`, kind: 'disk', diskGb: 20, costMicros: 2_466 }),
    ]);
    // Deleting it takes it out of the instance list, and its owner with it: what
    // it used today is read just before and kept for the feed.
    await booked.destroy(world.handle as WorldHandle);
    expect((await booked.listUsageEvents('org_a')).events).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: `${id}:${day(0)}`, taskId: 'task_bill', activeMs: 300_000, costMicros: 500 }),
    ]));
  });

  it('books what Agent37 settles after a delete once that day is settled, also for a world it had settled nothing of', async () => {
    const kept = new Map<string, string>();
    const ledger = { kvEntries: async (prefix: string) => [...kept].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
      kvSet: (key: string, value: string) => { kept.set(key, value); }, kvDelete: (key: string) => { kept.delete(key); } };
    const booked = new VmWorldProvider(new Agent37Driver(agent37.options()), async () => connection(agent37.token), undefined, {
      user: os.userInfo().username, home: agent37.home, provision: { stamp, script: 'true', sudo: false }, bootMarker: null, ledger });
    const day = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
    const rate = agent37ComputeDollarsPerHour({ cpu: 2, memoryMb: 4096 });
    const micros = (minutes: number) => Math.round(minutes / 60 * rate * 1e6);
    // Two worlds deleted today: Agent37 had settled 5 awake minutes of the first, nothing of the second.
    const first = await booked.create({ taskId: 'task_rest', base: 'main', generation: 1, organizationId: 'org_a' });
    const a = [...agent37.instances.keys()].at(-1)!;
    const second = await booked.create({ taskId: 'task_none', base: 'main', generation: 1, organizationId: 'org_b' });
    const b = [...agent37.instances.keys()].at(-1)!;
    agent37.usage.set(day(0), [{ id: a, compute_micros: micros(5), awake_minutes: 5 }]);
    await booked.destroy(first.handle as WorldHandle);
    // The second through the open world, as a task that ends awake deletes it:
    // its record must be kept as well (production, 2026-11-17).
    await second.destroy();
    const today = (await booked.listUsageEvents('org_a')).events;
    expect(today.map((event) => event.id)).toEqual([`${a}:${day(0)}`]);
    // Two days later (the deletes' records moved back): Agent37 has settled the
    // whole day, 8 and 3 awake minutes and their disks. The rest is booked once,
    // as rows of their own, and the day before the delete (booked whole while
    // the instance was listed) is not booked again.
    const shift = 2 * 86_400_000;
    for (const [key, value] of kept) {
      const entry = JSON.parse(value) as { at: number; events: ProviderUsageEvent[] };
      kept.set(key, JSON.stringify({ at: entry.at - shift, events: entry.events.map((event) => ({ ...event,
        id: event.id.replace(day(0), day(2)), startedAt: event.startedAt - shift, endedAt: event.endedAt - shift })) }));
    }
    agent37.usage.set(day(2), [{ id: a, compute_micros: micros(8) + 3_000, awake_minutes: 8 }, { id: b, compute_micros: micros(3) + 1_000, awake_minutes: 3 }]);
    agent37.usage.set(day(4), [{ id: a, compute_micros: 777, awake_minutes: 1 }]);
    const later = (await booked.listUsageEvents('org_a')).events;
    expect(later).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: `${a}:${day(2)}`, costMicros: micros(5) }),
      expect.objectContaining({ id: `${a}:${day(2)}:rest`, taskId: 'task_rest', organizationId: 'org_a', activeMs: 180_000, costMicros: micros(8) - micros(5) }),
      expect.objectContaining({ id: `${a}:${day(2)}:disk:rest`, kind: 'disk', diskGb: 20, costMicros: 3_000 }),
    ]));
    expect(later).toHaveLength(3);
    expect(later.some((event) => event.record || event.id.includes(day(4)))).toBe(false);
    // Each organization's deleted worlds are read with its own feed.
    expect((await booked.listUsageEvents('org_b')).events).toEqual([
      expect.objectContaining({ id: `${b}:${day(2)}:rest`, taskId: 'task_none', organizationId: 'org_b', activeMs: 180_000, costMicros: micros(3) }),
      expect.objectContaining({ id: `${b}:${day(2)}:disk:rest`, kind: 'disk', costMicros: 1_000 }),
    ]);
  });

  describe('ready images (wiki features/ready-images)', () => {
    const SOURCE = 'git@example:remote.git';
    /** A Git origin the "machine" reaches as `git@example:` (Git's insteadOf, in every session). */
    async function origin() {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'a37-origin-'));
      const source = path.join(root, 'source');
      fs.mkdirSync(source);
      await gitOrThrow(source, ['init', '-q', '-b', 'main']);
      await ensureIdentity(source);
      fs.writeFileSync(path.join(source, '.gitignore'), 'node_modules/\n');
      fs.writeFileSync(path.join(source, 'package-lock.json'), '{}\n');
      await gitOrThrow(source, ['add', '-A']);
      await gitOrThrow(source, ['commit', '-qm', 'base']);
      const remote = path.join(root, 'remote.git');
      await gitOrThrow(root, ['clone', '-q', '--bare', source, remote]);
      agent37.sessionEnv = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.file://${root}/.insteadOf`, GIT_CONFIG_VALUE_0: 'git@example:' };
      const commit = async (file: string, content: string) => {
        fs.writeFileSync(path.join(source, file), content);
        await gitOrThrow(source, ['add', '-A']);
        await gitOrThrow(source, ['commit', '-qm', file]);
        await gitOrThrow(source, ['push', '-q', remote, 'main']);
      };
      return { root, commit };
    }
    /** A provider whose provisioning stamp is on the machine's root, as on Agent37 (it is saved with the image). */
    function imageProvider() {
      const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'a37-provisions-')), 'log');
      const stamp = path.join(agent37.machine, 'provisioned');
      const imaging = new VmWorldProvider(new Agent37Driver(agent37.options()), async () => connection(agent37.token), undefined, {
        user: os.userInfo().username, home: agent37.home, reconnectDelaysMs: [10, 10], connectTimeoutMs: 5_000,
        provision: { stamp, script: `echo once >> ${log}; touch ${stamp}`, sudo: false }, bootMarker: null,
      });
      return { imaging, provisions: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length : 0 };
    }

    it('saves a world as a revision-pinned template, and starts a world of another shape from it: files kept, fetched not cloned, provisioning skipped', async () => {
      const git = await origin();
      const { imaging, provisions } = imageProvider();
      const builder = await imaging.create({ taskId: 'ready-image-rimg_1', base: 'main', repo: SOURCE, generation: 1, organizationId: 'org_a',
        resources: { cpu: 2, memoryMb: 4096, diskGb: 20 } });
      const checkout = builder.handle.repos![0]!.root;
      await builder.exec('sh', ['-c', 'mkdir -p node_modules/left-pad && echo installed > node_modules/left-pad/index.js'], { cwd: checkout });
      await builder.exec('sh', ['-c', `git checkout -q --detach && git branch -qD ${builder.handle.repos![0]!.branch}`], { cwd: checkout });
      expect(provisions()).toBe(1);
      agent37.savingReads = 2;
      const captured = await imaging.captureImage!(builder, 'tavya-ready-test-rimg1');
      expect(captured).toEqual({ ref: 'tavya-ready-test-rimg1@1' });
      // Saved from the running machine, its disks flushed first; ready before the builder may go.
      expect(agent37.requests.filter((request) => request.path.includes('/snapshot')).map((request) => request.body))
        .toEqual([{ name: 'tavya-ready-test-rimg1', description: expect.any(String) }]);
      expect(agent37.templates.get('tavya-ready-test-rimg1')?.status).toBe('ready');
      await builder.destroy();
      await git.commit('README.md', 'a commit after the image\n');

      const before = agent37.boots();
      const world = await imaging.create({ taskId: 'task_from_image', base: 'main', repo: SOURCE, generation: 1, organizationId: 'org_a',
        resources: { cpu: 4, memoryMb: 16_384, diskGb: 30 }, environment: { snapshot: captured.ref },
        readyImage: { repos: [{ source: SOURCE, root: checkout }] } });
      const created = agent37.requests.filter((request) => request.method === 'POST' && request.path === '/instances').at(-1)!.body;
      expect(created).toMatchObject({ template: 'tavya-ready-test-rimg1@1', type: 'vm', region: 'eu', resources: { cpu: 4, memory: 16, disk: 30 } });
      expect(agent37.boots()).toBe(before + 1);
      expect(provisions()).toBe(1); // the stamp came with the image
      expect(world.handle.meta?.reprovisioned).toBeUndefined();
      const repo = world.handle.repos![0]!;
      expect(repo).toMatchObject({ root: checkout, branch: 'tavya/task_from_image', fetchedCommits: 1 });
      expect((await world.exec('cat', ['node_modules/left-pad/index.js'], { cwd: checkout })).stdout).toBe('installed\n');
      expect((await world.exec('cat', ['README.md'], { cwd: checkout })).stdout).toBe('a commit after the image\n');
      // Its own keys only: the boot rewrote what the image held of the builder's.
      const sealed = (handle: WorldHandle) => JSON.parse(Buffer.from(handle.sealedProviderRef!.slice(5), 'base64url').toString('utf8'));
      expect(fs.readFileSync(path.join(agent37.machine, 'authorized_keys'), 'utf8')).toBe(`${sealed(world.handle).clientKey}\n`);
      expect(sealed(world.handle).clientKey).not.toBe(sealed(builder.handle).clientKey);
      expect(sealed(world.handle).hostKey).not.toBe(sealed(builder.handle).hostKey);
      fs.rmSync(git.root, { recursive: true, force: true });
    });

    it('lists and deletes the templates it named; a template saved as failed is no image', async () => {
      const { imaging } = imageProvider();
      const world = await imaging.create({ taskId: 'ready-image-rimg_2', base: 'main', generation: 1, organizationId: 'org_a' });
      await imaging.captureImage!(world, 'tavya-ready-test-rimg2');
      expect(await imaging.listImages!('tavya-ready-test-', 'org_a')).toEqual([{ ref: 'tavya-ready-test-rimg2', name: 'tavya-ready-test-rimg2' }]);
      expect(await imaging.listImages!('tavya-ready-other-', 'org_a')).toEqual([]);
      await imaging.deleteImage!('tavya-ready-test-rimg2@1', 'org_a');
      expect(agent37.templates.size).toBe(0);
      await imaging.deleteImage!('tavya-ready-test-rimg2@1', 'org_a'); // already gone
      agent37.failSnapshot = true;
      await expect(imaging.captureImage!(world, 'tavya-ready-test-rimg3')).rejects.toThrow(/could not save the snapshot/);
    });

    it('fails a world from a template that is gone, or with a smaller disk, leaving nothing behind, so it is made afresh', async () => {
      const { imaging } = imageProvider();
      const spec = { taskId: 'task_gone', base: 'main', generation: 1, organizationId: 'org_a', readyImage: { repos: [] } };
      await expect(imaging.create({ ...spec, environment: { snapshot: 'tavya-ready-test-gone@1' } })).rejects.toThrow(/Unknown template "tavya-ready-test-gone"/);
      const builder = await imaging.create({ taskId: 'ready-image-rimg_4', base: 'main', generation: 1, organizationId: 'org_a', resources: { diskGb: 40 } });
      const { ref } = await imaging.captureImage!(builder, 'tavya-ready-test-rimg4');
      await expect(imaging.create({ ...spec, resources: { diskGb: 30 }, environment: { snapshot: ref } })).rejects.toThrow(/disk must be at least 40 GB/);
      expect([...agent37.instances.values()].filter((instance) => instance.status !== 'deleted').map((instance) => instance.name))
        .toEqual([builder.handle && expect.any(String)]);
      // No image named: nothing to start from.
      await expect(imaging.create({ ...spec })).rejects.toBeInstanceOf(ReadyImageUnusable);
      // A cloud whose driver keeps no images offers none.
      expect(new VmWorldProvider({ ...new Agent37Driver(agent37.options()), captureImage: undefined } as any, async () => connection(agent37.token)).captureImage)
        .toBeUndefined();
    });

    it('provisions a machine whose image predates tavya’s provisioning, and says so (a new image is due)', async () => {
      const { imaging, provisions } = imageProvider();
      const builder = await imaging.create({ taskId: 'ready-image-rimg_5', base: 'main', generation: 1, organizationId: 'org_a' });
      fs.rmSync(path.join(agent37.machine, 'provisioned')); // as if provisioning changed since
      const { ref } = await imaging.captureImage!(builder, 'tavya-ready-test-rimg5');
      await builder.destroy();
      const world = await imaging.create({ taskId: 'task_stale', base: 'main', generation: 1, organizationId: 'org_a',
        environment: { snapshot: ref }, readyImage: { repos: [] } });
      expect(provisions()).toBe(2);
      expect(world.handle.meta?.reprovisioned).toBe(true);
    });
  });

  it('checks a connection without making anything, and says when the wallet is empty', async () => {
    const driver = new Agent37Driver(agent37.options());
    await driver.test(connection(agent37.token));
    expect(agent37.instances.size).toBe(0);
    // Agent37's memory limit (40 GB once topped up) as machines of its smallest shape.
    expect(await driver.limits(connection(agent37.token))).toMatchObject({ cpu: 8, memoryMb: 65_536, diskGb: 100, pool: { machines: 10 } });
    agent37.balance = 0;
    await expect(driver.test(connection(agent37.token))).rejects.toThrow(/no balance/);
    await expect(driver.test(connection('sk_live_wrong'))).rejects.toThrow(/401/);
  });
});
