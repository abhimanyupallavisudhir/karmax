import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { DeferredDeleteObjectStore } from '../src/store/deferred-delete.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { HISTORY_PART_BYTES, HistoryArchive, historyArchiveDays, homeOrganization } from '../src/agent/history-archive.js';
import { claudeCwdSlug, codexSessionFiles, findProviderSession, materializeFork } from '../src/agent/fork.js';
import { hostHoldsSession } from '../src/agent/remote-process.js';
import { ObjectInventory, loadObjectReferences } from '../src/store/object-reconciliation.js';

/**
 * Agent conversation records (Claude/Codex session files in the login's
 * config home) of tasks finished long ago move to the object store, sealed
 * under the organization's key, and come back transparently before anything
 * reads them (wiki features/agent-history-archive). The same suite runs on
 * PostgreSQL when KARMAX_TEST_POSTGRES_URL points at a disposable database.
 */
const DAY = 24 * 60 * 60_000;
const NOW = Date.UTC(2026, 11, 2);
const OLD = NOW - 45 * DAY;
const dirs: string[] = [];
const stores: Store[] = [];
const postgresUrl = process.env.KARMAX_TEST_POSTGRES_URL;
const admin = postgresUrl ? new Pool({ connectionString: postgresUrl }) : undefined;
const BACKENDS = ['sqlite', ...(postgresUrl ? ['postgres'] : [])];
let backend = 'sqlite';
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
afterAll(async () => { await admin?.end(); });

const CLAUDE_ID = '11111111-1111-4111-8111-111111111111';
const CODEX_BASE = '22222222-2222-4222-8222-222222222222';
const CODEX_LEAF = '33333333-3333-4333-8333-333333333333';
const WORLD = '/home/user/karmax';

async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-history-archive-')); dirs.push(dir);
  if (backend === 'postgres') await admin!.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  const store = (await Store.create(backend === 'postgres' ? postgresUrl! : ':memory:'));
  stores.push(store);
  const project = (await store.createProject('Histories'));
  const objectsRoot = path.join(dir, 'objects');
  const objects = new DeferredDeleteObjectStore(new LocalObjectStore(objectsRoot), store, { delayMs: 30 * DAY });
  const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
  const root = path.join(dir, 'config-homes');
  let now = NOW;
  const archive = new HistoryArchive({ store, objects, broker, root, now: () => now });
  const write = (relative: string, content: Buffer | string, mtime = OLD) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    fs.utimesSync(file, new Date(mtime), new Date(mtime));
    return file;
  };
  const task = async (title: string, status: string, endedAt: number, session?: string) => {
    const record = (await store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.0.0',
      params: { prompt: title, draft: true } }));
    (await store.saveView(record.id, { taskId: record.id, title, workflow: 'software-dev', stage: status, status, messages: [], actions: [], state: {} } as any));
    (await store.db.prepare('UPDATE tasks SET completedAt=?, statusChangedAt=? WHERE id=?').run(endedAt, endedAt, record.id));
    if (session) (await store.kvSet(`session:${record.id}:do`, session));
    return record;
  };
  return { dir, store, project, objects, objectsRoot, broker, root, archive, write, task,
    setNow: (value: number) => { now = value; } };
}

/** A Claude transcript big enough to be cut into parts, and its sub-agent file. */
function claudeSession(f: Awaited<ReturnType<typeof fixture>>, home = 'claude-main', id = CLAUDE_ID) {
  const lines = Array.from({ length: 200 }, (_, n) => JSON.stringify({ type: 'user', n, text: `secret codeword heron ${n}` })).join('\n') + '\n';
  const transcript = f.write(`${home}/projects/${claudeCwdSlug(WORLD)}/${id}.jsonl`, lines);
  const subagent = f.write(`${home}/projects/${claudeCwdSlug(WORLD)}/${id}/subagents/agent-a1.jsonl`, '{"type":"assistant"}\n');
  return { transcript, subagent, content: Buffer.from(lines) };
}

function codexRollout(f: Awaited<ReturnType<typeof fixture>>, id: string, base?: string, home = 'codex-main') {
  const meta = { type: 'session_meta', payload: { id, ...(base ? { history_base: { thread_id: base } } : {}) } };
  return f.write(`${home}/sessions/2026/10/01/rollout-2026-10-01T00-00-00-${id}.jsonl`,
    `${JSON.stringify(meta)}\n{"type":"response_item","payload":{"text":"codex ${id}"}}\n`);
}

for (const name of BACKENDS) describe(`agent history archive (${name})`, () => {
  it('moves a finished task\'s Claude session to the store, sealed, and fetches it back byte for byte', async () => {
    backend = name;
    const f = await fixture();
    const { transcript, subagent, content } = claudeSession(f);
    await f.task('Finished long ago', 'done', NOW - 40 * DAY, CLAUDE_ID);

    const report = await f.archive.run({ days: 30 });
    expect(report.archived).toMatchObject({ sessions: 1, bytes: content.length + 21 });
    expect(report.failed).toEqual([]);
    expect(fs.existsSync(transcript)).toBe(false);
    expect(fs.existsSync(path.dirname(subagent))).toBe(false);
    // Stored sealed: nothing of the conversation is readable in the bucket.
    const stored = walk(f.objectsRoot);
    expect(stored.length).toBe(2);
    expect(stored.every((file) => file.includes(`${path.sep}agent-histories${path.sep}org_personal${path.sep}`))).toBe(true);
    for (const file of stored) expect(fs.readFileSync(file).includes('heron')).toBe(false);
    // Every reader looks the session up by id: it is gone until restored.
    expect(findProviderSession({ provider: 'claude', session: CLAUDE_ID, srcHome: path.join(f.root, 'claude-main') })).toBeUndefined();

    expect(await f.archive.restore(CLAUDE_ID)).toBe(2);
    expect(fs.readFileSync(transcript).equals(content)).toBe(true);
    expect(fs.readFileSync(subagent, 'utf8')).toBe('{"type":"assistant"}\n');
    expect(Math.floor(fs.statSync(transcript).mtimeMs)).toBe(OLD);
    expect(hostHoldsSession(path.join(f.root, 'claude-main'), 'claude', CLAUDE_ID)).toBe(true);
    // Restoring again finds everything in place.
    expect(await f.archive.restore(CLAUDE_ID)).toBe(0);
  });

  it('keeps what running, waiting, failed and recently finished tasks need, and what was written or used lately', async () => {
    backend = name;
    const f = await fixture();
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'].map((letter) => `${letter.repeat(8)}-0000-4000-8000-000000000000`);
    for (const id of ids) claudeSession(f, 'claude-main', id);
    await f.task('Running', 'running', 0, ids[0]);
    await f.task('Waiting for review', 'waiting', NOW - 60 * DAY, ids[1]);
    await f.task('Failed', 'failed', NOW - 60 * DAY, ids[2]);
    await f.task('Finished last week', 'done', NOW - 7 * DAY, ids[3]);
    // Written yesterday, though its task ended long ago.
    await f.task('Cancelled long ago', 'cancelled', NOW - 60 * DAY, ids[4]);
    f.write(`claude-main/projects/${claudeCwdSlug(WORLD)}/${ids[4]}.jsonl`, '{"recent":true}\n', NOW - DAY);
    // Used an hour ago (a fork read it), though nothing wrote it.
    await f.task('Forked from an hour ago', 'done', NOW - 60 * DAY, ids[5]);
    await f.store.useAgentHistory(ids[5]!, NOW - 60 * 60_000);

    const report = await f.archive.run({ days: 30 });
    expect(report.archived.sessions).toBe(0);
    expect(report.kept['its task has not ended long enough']?.sessions).toBe(4);
    expect(report.kept['written recently']?.sessions).toBe(1);
    expect(report.kept['used since']?.sessions).toBe(1);
    for (const id of ids) expect(fs.existsSync(path.join(f.root, 'claude-main', 'projects', claudeCwdSlug(WORLD), `${id}.jsonl`))).toBe(true);
    // A day later the use no longer holds it.
    f.setNow(NOW + 2 * DAY);
    expect((await f.archive.run({ days: 30 })).archived.sessions).toBe(1);
  });

  it('archives a Codex lineage together and restores a session with the sessions it is built on', async () => {
    backend = name;
    const f = await fixture();
    const base = codexRollout(f, CODEX_BASE);
    const leaf = codexRollout(f, CODEX_LEAF, CODEX_BASE);
    const before = [fs.readFileSync(base), fs.readFileSync(leaf)];
    // While the leaf is held, its base stays too: the leaf cannot resume without it.
    const leafTask = await f.task('Leaf, waiting', 'waiting', 0, CODEX_LEAF);
    await f.task('Base, finished', 'done', NOW - 60 * DAY, CODEX_BASE);
    const held = await f.archive.run({ days: 30 });
    expect(held.archived.sessions).toBe(0);
    expect(held.kept['a newer session is built on it']?.sessions).toBe(1);

    (await f.store.saveView(leafTask.id, { taskId: leafTask.id, status: 'done', messages: [], state: {} } as any));
    (await f.store.db.prepare('UPDATE tasks SET completedAt=?, statusChangedAt=? WHERE id=?').run(NOW - 40 * DAY, NOW - 40 * DAY, leafTask.id));
    expect((await f.archive.run({ days: 30 })).archived.sessions).toBe(2);
    expect(fs.existsSync(base) || fs.existsSync(leaf)).toBe(false);

    // Resuming the leaf brings its whole physical lineage back.
    expect(await f.archive.restore(CODEX_LEAF)).toBe(2);
    expect([fs.readFileSync(base), fs.readFileSync(leaf)]).toEqual(before);
    expect(codexSessionFiles({ session: CODEX_LEAF, forkHome: path.join(f.root, 'codex-main') })).toEqual([base, leaf]);
  });

  it('forks and resumes an archived session through the real fork code', async () => {
    backend = name;
    const f = await fixture();
    const { content } = claudeSession(f, 'organizations/org_other/claude-team');
    await f.task('Source', 'done', NOW - 40 * DAY, CLAUDE_ID);
    expect((await f.archive.run({ days: 30 })).archived.sessions).toBe(1);
    expect(homeOrganization('organizations/org_other/claude-team')).toBe('org_other');
    // The organization's key sealed it (shredding the organization makes it unreadable).
    expect(await f.broker.hasHandle('resource-store:key:org_other')).toBe(true);

    const srcHome = path.join(f.root, 'organizations/org_other/claude-team');
    const forkHome = path.join(f.dir, 'fork-home');
    const forkWorld = '/home/user/fork';
    // Without the restore the fork would fall back to replaying the transcript.
    expect(materializeFork({ provider: 'claude', session: CLAUDE_ID, forkHome, worldPath: forkWorld, srcHome })).toBe(false);
    await f.archive.restore(CLAUDE_ID);
    expect(materializeFork({ provider: 'claude', session: CLAUDE_ID, forkHome, worldPath: forkWorld, srcHome })).toBe(true);
    expect(fs.readFileSync(path.join(forkHome, 'projects', claudeCwdSlug(forkWorld), `${CLAUDE_ID}.jsonl`)).equals(content)).toBe(true);
  });

  it('cuts a large file into parts and stores an unchanged restored copy again without uploading it', async () => {
    backend = name;
    const f = await fixture();
    const big = crypto.randomBytes(HISTORY_PART_BYTES + 1024);
    const transcript = f.write(`claude-main/projects/${claudeCwdSlug(WORLD)}/${CLAUDE_ID}.jsonl`, big);
    await f.task('Big', 'done', NOW - 40 * DAY, CLAUDE_ID);
    const first = await f.archive.run({ days: 30 });
    expect(first.archived.sessions).toBe(1);
    const row = (await f.store.agentHistoryArchives(CLAUDE_ID))[0]!;
    expect(row.files[0]!.parts.length).toBe(2);
    await f.archive.restore(CLAUDE_ID);
    expect(fs.readFileSync(transcript).equals(big)).toBe(true);
    expect((await f.store.agentHistoryArchives(CLAUDE_ID))[0]!.restoredAt).toBe(NOW);

    // Two days on, unused and unchanged: archived again from the same objects.
    f.setNow(NOW + 2 * DAY);
    const objectsBefore = walk(f.objectsRoot).sort();
    const again = await f.archive.run({ days: 30 });
    expect(again.archived).toMatchObject({ sessions: 1, storedBytes: 0 });
    expect(walk(f.objectsRoot).sort()).toEqual(objectsBefore);
    expect(fs.existsSync(transcript)).toBe(false);
    const rearchived = (await f.store.agentHistoryArchives(CLAUDE_ID))[0]!;
    expect(rearchived.id).toBe(row.id);
    expect(rearchived.restoredAt).toBeUndefined();

    // Restored and extended (the task was resumed): the next archive replaces the old copy.
    await f.archive.restore(CLAUDE_ID);
    fs.appendFileSync(transcript, '{"more":true}\n');
    fs.utimesSync(transcript, new Date(OLD), new Date(OLD));
    f.setNow(NOW + 4 * DAY);
    expect((await f.archive.run({ days: 30 })).archived.sessions).toBe(1);
    const replaced = (await f.store.agentHistoryArchives(CLAUDE_ID))[0]!;
    expect(replaced.id).not.toBe(row.id);
    // The old copy's objects are deleted through the delayed delete.
    for (const part of row.files[0]!.parts) expect((await f.store.objectTombstone(part.key))).toBeDefined();
    await f.archive.restore(CLAUDE_ID);
    expect(fs.readFileSync(transcript).subarray(big.length).toString()).toBe('{"more":true}\n');
  });

  it('keeps the files when the session is used between upload and removal, or when they changed', async () => {
    backend = name;
    const f = await fixture();
    const { transcript, content } = claudeSession(f);
    await f.task('Finished', 'done', NOW - 40 * DAY, CLAUDE_ID);
    // A reader marks the session used while the upload runs.
    const objects = f.objects as any;
    const put = objects.put.bind(objects);
    let raced = false;
    objects.put = async (key: string, data: Buffer, type?: string) => {
      if (!raced) { raced = true; await f.store.useAgentHistory(CLAUDE_ID, NOW); }
      return put(key, data, type);
    };
    const report = await f.archive.run({ days: 30 });
    expect(report.archived.sessions).toBe(0);
    expect(report.kept['used since']?.sessions).toBe(1);
    expect(fs.readFileSync(transcript).equals(content)).toBe(true);
    expect(await f.store.agentHistoryArchives(CLAUDE_ID)).toEqual([]);
    objects.put = put;

    // A write after the measurement: the files stay, nothing is recorded.
    f.setNow(NOW + 2 * DAY);
    const archive = f.archive as any;
    const local = archive.localSessions.bind(archive);
    archive.localSessions = async () => {
      const units = await local();
      fs.appendFileSync(transcript, 'x');
      fs.utimesSync(transcript, new Date(OLD), new Date(OLD));
      return units;
    };
    expect((await f.archive.run({ days: 30 })).archived.sessions).toBe(0);
    expect(fs.existsSync(transcript)).toBe(true);
    expect(await f.store.agentHistoryArchives(CLAUDE_ID)).toEqual([]);
  });

  it('scans and reads the host\'s histories without blocking the event loop', async () => {
    // It runs right after a deploy, when the host's disk is busiest: its
    // synchronous walk held tavya.io's new app still for 2.3 s (#1897).
    backend = name;
    const f = await fixture();
    claudeSession(f);
    codexRollout(f, CODEX_BASE);
    codexRollout(f, CODEX_LEAF, CODEX_BASE);
    await f.task('Finished', 'done', NOW - 40 * DAY, CLAUDE_ID);
    const inHomes = (target: unknown) => typeof target === 'string' && target.startsWith(f.root);
    const spies = [vi.spyOn(fs, 'readdirSync'), vi.spyOn(fs, 'lstatSync'), vi.spyOn(fs, 'openSync'), vi.spyOn(fs, 'readFileSync')];
    try {
      const sessions = await (f.archive as any).localSessions();
      expect(sessions.map((unit: any) => `${unit.provider}:${unit.session}:${unit.files.length}:${unit.bases.join(',')}`).sort())
        .toEqual([`claude:${CLAUDE_ID}:2:`, `codex:${CODEX_BASE}:1:`, `codex:${CODEX_LEAF}:1:${CODEX_BASE}`]);
      // Hashing and uploading read the files asynchronously too.
      expect((await f.archive.run({ days: 30 })).archived.sessions).toBe(3);
      for (const spy of spies) expect(spy.mock.calls.filter(([target]) => inHomes(target))).toEqual([]);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('settles files an interrupted archive set aside', async () => {
    backend = name;
    const f = await fixture();
    claudeSession(f);
    await f.task('Finished', 'done', NOW - 40 * DAY, CLAUDE_ID);
    await f.archive.run({ days: 30 });
    const row = (await f.store.agentHistoryArchives(CLAUDE_ID))[0]!;
    const home = path.join(f.root, 'claude-main');
    // Committed: what was set aside is gone for good.
    f.write(`claude-main/.karmax-archived/${row.id}/projects/x/${CLAUDE_ID}.jsonl`, 'left over');
    // Never committed: put back where it was.
    const orphan = `projects/${claudeCwdSlug(WORLD)}/cccccccc-0000-4000-8000-000000000000.jsonl`;
    f.write(`claude-main/.karmax-archived/ah_never/${orphan}`, 'put me back');
    await f.archive.settleSetAside();
    expect(fs.existsSync(path.join(home, '.karmax-archived', row.id))).toBe(false);
    expect(fs.readFileSync(path.join(home, orphan), 'utf8')).toBe('put me back');
    expect(fs.existsSync(path.join(home, '.karmax-archived', 'ah_never'))).toBe(false);
  });

  it('fails a restore whose stored copy does not match, leaving nothing half-written', async () => {
    backend = name;
    const f = await fixture();
    const { transcript } = claudeSession(f);
    await f.task('Finished', 'done', NOW - 40 * DAY, CLAUDE_ID);
    await f.archive.run({ days: 30 });
    const row = (await f.store.agentHistoryArchives(CLAUDE_ID))[0]!;
    const tampered = row.files.map((file) => ({ ...file, sha256: '0'.repeat(64) }));
    (await f.store.db.prepare('UPDATE agent_history_archives SET files=? WHERE id=?').run(JSON.stringify(tampered), row.id));
    await expect(f.archive.restore(CLAUDE_ID)).rejects.toThrow(/does not match/);
    expect(fs.existsSync(transcript)).toBe(false);
    expect(walk(path.dirname(transcript))).toEqual([]);
  });

  it('is accounted for by the bucket reconciliation, and deleted with its organization', async () => {
    backend = name;
    const f = await fixture();
    claudeSession(f);
    await f.task('Finished', 'done', NOW - 40 * DAY, CLAUDE_ID);
    await f.archive.run({ days: 30 });
    const keys = walk(f.objectsRoot).map((file) => path.relative(f.objectsRoot, file).split(path.sep).join('/'));
    const references = await loadObjectReferences({ query: async (sql) => (await f.store.db.prepare(sql).all()) as Array<Record<string, unknown>> });
    const inventory = new ObjectInventory(references, { now: NOW + 10 * DAY });
    for (const key of keys) {
      inventory.add({ key, bytes: 1, modifiedAt: NOW });
      expect(await f.store.objectKeyReferenced(key)).toBe(true);
    }
    const family = inventory.report().families.find((entry) => entry.family === 'agent conversation record')!;
    expect(family.referenced.count).toBe(keys.length);
    expect(family.unreferenced.count).toBe(0);
    expect(await f.store.objectKeyReferenced('agent-histories/org_personal/ah_gone/0-0.bin')).toBe(false);
  });
});

it('reads the archive age from the environment; 0 turns it off', () => {
  expect(historyArchiveDays({})).toBe(30);
  expect(historyArchiveDays({ KARMAX_AGENT_HISTORY_ARCHIVE_DAYS: '14' })).toBe(14);
  expect(historyArchiveDays({ KARMAX_AGENT_HISTORY_ARCHIVE_DAYS: '0' })).toBe(0);
  expect(() => historyArchiveDays({ KARMAX_AGENT_HISTORY_ARCHIVE_DAYS: 'soon' })).toThrow(/number of days/);
});

function walk(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

describe('an agent turn fetches archived records back (fork and resume of an archived task)', () => {
  it('forks a finished task whose session was archived natively, and resumes an archived session', async () => {
    backend = 'sqlite';
    const f = await fixture();
    const { makeCoreActivities } = await import('../src/activities/core.js');
    const { WorldRegistry } = await import('../src/world/registry.js');
    const { ProfileResolver } = await import('../src/agent/profiles.js');
    const { content } = claudeSession(f);
    const srcHome = path.join(f.root, 'claude-main');
    const source = await f.task('Source', 'done', NOW - 40 * DAY, CLAUDE_ID);
    (await f.store.kvSet(`sessionmeta:${source.id}:do`, JSON.stringify({ home: srcHome, provider: 'mock' })));
    expect((await f.archive.run({ days: 30 })).archived.sessions).toBe(1);
    expect(hostHoldsSession(srcHome, 'claude', CLAUDE_ID)).toBe(false);

    const seen: Array<{ session?: string; fork?: boolean }> = [];
    const adapters = new Map([['mock', { provider: 'mock', async runTurn(input: any) {
      seen.push({ session: input.session, fork: input.fork });
      return { termination: { kind: 'success' as const, status: 'mock.completed' }, output: 'ok' };
    } }]]) as any;
    const worlds = new WorldRegistry();
    // A turn without a login forks into the ambient home: keep it in the fixture.
    const home = process.env.HOME;
    process.env.HOME = path.join(f.dir, 'home');
    const core = makeCoreActivities({ store: f.store, worlds, adapters, histories: f.archive,
      profiles: new ProfileResolver(f.store, 'mock') } as any);
    const turn = async (taskId: string, agent: Record<string, unknown>, session?: string) => {
      const world = await worlds.create('memory', { taskId, base: 'main' });
      try {
        return await core.runAgentTurn({ taskId, role: 'do', agentTurnId: `${taskId}#0`, agentSlotGranted: true,
          worldHandle: world.handle, messages: [{ id: 'm1', role: 'user', text: 'go', ts: 0 }], ...(session ? { session } : {}),
          task: { taskId, projectId: f.project.id, title: 'Turn', prompt: 'x', project: {}, workflow: 'software-dev',
            agents: { do: { provider: 'mock', ...agent } } } } as any);
      } finally { await world.destroy(); }
    };
    try {
      // Fork: the source's native session is fetched back and branched.
      const fork = await f.task('Fork', 'running', 0);
      await turn(fork.id, { resumeFrom: { taskId: source.id, role: 'do' } });
      expect(seen.at(-1)).toMatchObject({ session: CLAUDE_ID, fork: true });
      expect(fs.readFileSync(path.join(srcHome, 'projects', claudeCwdSlug(WORLD), `${CLAUDE_ID}.jsonl`)).equals(content)).toBe(true);
      expect((await f.store.eventsOfType(fork.id, 'session.forked')).map((event) => (event.payload as any).native)).toEqual([true]);

      // Resume: archived again a day later, then the source itself is continued.
      f.setNow(NOW + 2 * DAY);
      expect((await f.archive.run({ days: 30 })).archived.sessions).toBe(1);
      expect(hostHoldsSession(srcHome, 'claude', CLAUDE_ID)).toBe(false);
      await turn(source.id, {}, CLAUDE_ID);
      expect(seen.at(-1)).toMatchObject({ session: CLAUDE_ID });
      expect(hostHoldsSession(srcHome, 'claude', CLAUDE_ID)).toBe(true);
    } finally { process.env.HOME = home; }
  });
});

describe('the gateway and archived records', () => {
  it('lists an archived session as downloadable without fetching it, fetches it back to download, and reports to operators', async () => {
    const { stubGateway } = await import('./helpers/stub-gateway.js');
    const { TokenAuthority } = await import('../src/platform/tokens.js');
    const { KarmaxApi } = await import('../src/platform/api.js');
    const { WorldRegistry } = await import('../src/world/registry.js');
    backend = 'sqlite';
    const f = await fixture();
    stores.splice(stores.indexOf(f.store), 1); // the gateway closes it
    await f.store.claimPersonalOrganization('test');
    const { content } = claudeSession(f);
    const home = path.join(f.root, 'claude-main');
    const source = await f.task('Source', 'done', NOW - 40 * DAY, CLAUDE_ID);
    (await f.store.kvSet(`sessionmeta:${source.id}:do`, JSON.stringify({ home, provider: 'claude' })));
    expect((await f.archive.run({ days: 30 })).archived.sessions).toBe(1);

    const tokens = new TokenAuthority(f.store);
    const client = { workflow: { getHandle: () => ({ query: async () => { throw new Error('workflow not found'); } }) } } as any;
    const api = new KarmaxApi({ store: f.store, client, taskQueue: 'test', tokens, worlds: new WorldRegistry() });
    const h = await stubGateway({ store: f.store, tokens, api, client, histories: f.archive });
    const previous = process.env.KARMAX_OBJECT_STORE;
    try {
      const { token } = await tokens.mintPrincipal('user:test', ['*'], f.project.id);
      const get = (url: string, init: RequestInit = {}) => fetch(`${h.base}${url}`,
        { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
      const listed = await (await get(`/api/tasks/${source.id}/sessions?metadata=1`)).json() as any;
      expect(listed.do).toMatchObject({ id: CLAUDE_ID, provider: 'claude', downloadable: true });
      expect(hostHoldsSession(home, 'claude', CLAUDE_ID)).toBe(false); // a page view fetches nothing

      const download = await get(`/api/tasks/${source.id}/conversation.jsonl`);
      expect(download.status, await download.clone().text()).toBe(200);
      expect(download.headers.get('x-karmax-conversation-source')).toBe('native');
      expect(Buffer.from(await download.arrayBuffer()).equals(content)).toBe(true);

      process.env.KARMAX_OBJECT_STORE = 's3';
      const status = await (await get('/api/settings/agent-histories')).json() as any;
      expect(status).toMatchObject({ enabled: true, days: 30, archived: { count: 1, bytes: content.length + 21, local: 1 } });
      const dry = await (await get('/api/settings/agent-histories', { method: 'POST', body: JSON.stringify({ dryRun: true }) })).json() as any;
      // Just downloaded: used within the day, so it stays.
      expect(dry.report.archived.sessions).toBe(0);
      expect(dry.report.kept['used since']).toEqual({ sessions: 1, bytes: content.length + 21 });
    } finally {
      if (previous === undefined) delete process.env.KARMAX_OBJECT_STORE; else process.env.KARMAX_OBJECT_STORE = previous;
      await h.close();
    }
  });
});
