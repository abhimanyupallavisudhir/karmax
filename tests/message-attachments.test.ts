import { afterEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { materializeFileAttachments, worldAttachmentRefRelative, worldAttachmentRelative } from '../src/agent/files.js';
import { DEVELOPER_WORKSPACE_CAPABILITIES } from '../src/platform/capabilities.js';
import { MemoryWorldProvider } from '../src/world/memory.js';
import type { Message } from '../src/domain/types.js';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';
import { ATTACHMENTS_FOLDER, dataFileRefId, isDataFileRef, messageAttachmentsData, validDataFileRef } from '../src/domain/message-attachments.js';
import { MAY_NOT_ATTACH } from '../src/platform/message-attachments.js';

// Large files attached to a message (wiki features/message-attachments): a
// file over a message's limits is uploaded resumably (tus 1.0, as Files'
// own big uploads) into the project's Attachments data and becomes a
// reference (FileRef.data) the message carries. Real gateway, real restic
// repository, real resumable uploads.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); });

const metadata = (fields: Record<string, string>) => Object.entries(fields)
  .map(([key, value]) => `${key} ${Buffer.from(value).toString('base64')}`).join(',');

async function fixture(options: { store?: string; repositories?: string[] } = {}) {
  const f = await projectFilesFixture(cleanups, options);
  // A Developer may message and start tasks, never change the project's data in Settings.
  const developer = await f.tokenFor(capsOf('developer') as string[]);
  const api = `${f.server.url}/api/projects/${f.project.id}`;
  const create = (size: number, name: string, token = developer, type = 'video/mp4') => fetch(`${api}/attachments/uploads`, { method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'tus-resumable': '1.0.0', 'upload-length': String(size), 'upload-metadata': metadata({ filename: name, type }) } });
  const patch = (location: string, at: number, bytes: Buffer, token = developer) => fetch(`${f.server.url}${location}`, { method: 'PATCH',
    headers: { authorization: `Bearer ${token}`, 'tus-resumable': '1.0.0', 'content-type': 'application/offset+octet-stream', 'upload-offset': String(at) }, body: bytes });
  const finish = async (location: string, token = developer) => {
    const response = await fetch(`${api}/attachments`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ upload: decodeURIComponent(location.split('/').pop()!) }) });
    return { status: response.status, body: await response.json() as any };
  };
  /** Upload `bytes` as `name` in parts of `part`, and make it an attachment. */
  const attach = async (bytes: Buffer, name: string, part = 4 * 1024 * 1024) => {
    const made = await create(bytes.length, name);
    expect(made.status, await made.clone().text()).toBe(201);
    const location = made.headers.get('location')!;
    for (let at = 0; at < bytes.length; at += part) expect((await patch(location, at, bytes.subarray(at, at + part))).status).toBe(204);
    const done = await finish(location);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    return { location, ref: done.body };
  };
  const raw = async (file: string, token = developer) => Buffer.from(await (await f.get(file, token, true)).arrayBuffer());
  return { ...f, developer, api, create, patch, finish, attach, raw };
}

describe('large files attached to a message', () => {
  it('go into the project’s Attachments in resumable parts and come back as a reference the message carries', async () => {
    const f = await fixture();
    const bytes = crypto.randomBytes(9 * 1024 * 1024 + 321);
    const { ref } = await f.attach(bytes, 'clip.mp4');
    const day = new Date().toISOString().slice(0, 10);
    expect(isDataFileRef(ref)).toBe(true);
    expect(validDataFileRef(ref)).toBe(true);
    expect(ref).toMatchObject({ name: 'clip.mp4', mediaType: 'video/mp4', bytes: bytes.length,
      data: { projectId: f.project.id, path: `${ATTACHMENTS_FOLDER}/${day}/clip.mp4` } });
    expect(ref.id).toBe(dataFileRefId(ref.data));
    // It is a file of Files, readable as any other, whole.
    expect((await f.raw(ref.data.path)).equals(bytes)).toBe(true);
    // In data made quietly for it: tasks are not given it (an agent fetches what a message names), and it is on demand if turned on.
    const resource = (await f.store.listResourceAttachments(f.project.id, true)).find(messageAttachmentsData)!;
    expect(resource).toMatchObject({ id: ref.data.place, name: 'Attachments', enabled: false, onDemand: true, target: { kind: 'path', path: 'Attachments' } });
    expect(resource.currentRevisionId).toBe(ref.data.version);
    // Files lists it at the top level, even in a project with one repository (whose worlds have it at their root).
    const top = await (await f.get('', f.developer)).json();
    expect(top.entries.map((entry: { name: string }) => entry.name)).toContain('Attachments');
    // Nothing of it is left as an open upload.
    expect((await (await fetch(`${f.api}/files/uploads`, { headers: { authorization: `Bearer ${f.developer}` } })).json() as any).uploads).toEqual([]);
  }, 120_000);

  it('never replaces a file: the same name again gets the next free one, and asking again answers the same reference', async () => {
    const f = await fixture();
    const first = await f.attach(crypto.randomBytes(300_000), 'notes.pdf');
    const second = await f.attach(crypto.randomBytes(200_000), 'notes.pdf');
    expect(second.ref.data.path).toBe(first.ref.data.path.replace(/notes\.pdf$/, 'notes (1).pdf'));
    expect(second.ref.name).toBe('notes (1).pdf');
    expect(second.ref.data.place).toBe(first.ref.data.place);
    // A retry after a dropped answer: the same reference, nothing written twice.
    expect(await f.finish(second.location)).toEqual({ status: 200, body: second.ref });
    expect((await f.store.listResourceAttachments(f.project.id, true)).filter(messageAttachmentsData)).toHaveLength(1);
  }, 120_000);

  it('picks another folder when the project already has something called Attachments', async () => {
    const f = await fixture({ repositories: ['Attachments'] });
    const { ref } = await f.attach(crypto.randomBytes(1000), 'a.bin');
    expect(ref.data.path).toMatch(/^Attachments 2\/\d{4}-\d{2}-\d{2}\/a\.bin$/);
  }, 120_000);

  it('tells whoever may not add to the project’s Files why, in one plain line, and keeps the rule names to itself', async () => {
    const f = await fixture();
    const refused = await f.create(30 * 1024 * 1024, 'video.mov', f.viewer);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: MAY_NOT_ATTACH });
    expect(MAY_NOT_ATTACH).not.toMatch(/:\w|capabilit|permission/i);
    // Its parts and its finishing are refused too (a viewer holding someone's upload id).
    const made = await f.create(10, 'x.bin');
    const location = made.headers.get('location')!;
    expect((await f.patch(location, 0, Buffer.alloc(10), f.viewer)).status).toBe(404);
    expect(await f.finish(location, f.viewer)).toMatchObject({ status: 403, body: { error: MAY_NOT_ATTACH } });
  }, 120_000);

  it('says plainly when the organization’s storage is full, and small files are untouched by it', async () => {
    const f = await fixture();
    vi.spyOn(f.resources, 'storageLocationFor').mockResolvedValue('loc');
    vi.spyOn(f.store, 'storageLocationUsageForQuota').mockImplementation(async (_location, over) => {
      const value = { locationId: 'loc', retainedBytes: 1000, quotaBytes: 20_000, availableBytes: 19_000 };
      over(value);
      return value;
    });
    // The Attachments data is made in the organization's default storage, whose quota counts it.
    const refused = await f.create(30 * 1024 * 1024, 'video.mov');
    expect(refused.status).toBe(507);
    expect(await refused.json()).toEqual({ error: 'Not enough storage: the organization’s storage quota is used up.' });
    expect((await f.store.listResourceAttachments(f.project.id, true)).find(messageAttachmentsData)?.storageLocationId).toBe('loc');
    // An ordinary attachment is not data: it goes as always.
    const small = await fetch(`${f.server.url}/api/files?projectId=${f.project.id}`, { method: 'POST',
      headers: { authorization: `Bearer ${f.developer}`, 'content-type': 'text/plain', 'x-file-name': 'note.txt' }, body: 'hello' });
    expect(small.status).toBe(200);
  }, 120_000);

  it('refuses to finish an upload that is not complete, or one that went elsewhere', async () => {
    const f = await fixture();
    const made = await f.create(100, 'half.bin');
    const location = made.headers.get('location')!;
    expect((await f.patch(location, 0, Buffer.alloc(40))).status).toBe(204);
    expect(await f.finish(location)).toMatchObject({ status: 409 });
    // A Files upload into other data is no attachment.
    const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
    const files = await fetch(`${f.api}/files/uploads`, { method: 'POST', headers: { authorization: `Bearer ${maintainer}`, 'tus-resumable': '1.0.0',
      'upload-length': '3', 'upload-metadata': metadata({ path: 'site/data/raw/x.bin' }) } });
    const other = files.headers.get('location')!;
    expect((await f.patch(other, 0, Buffer.from('abc'), maintainer)).status).toBe(204);
    expect(await f.finish(other, maintainer)).toMatchObject({ status: 400 });
  }, 120_000);
});

describe('a message carrying references', () => {
  it('is bound by its limits only for the files travelling with it, and names nothing outside Attachments', async () => {
    const f = await fixture();
    const { ref } = await f.attach(crypto.randomBytes(1024), 'a.bin');
    const { ref: other } = await f.attach(crypto.randomBytes(2048), 'b.bin');
    // Eight ordinary files (the most a message carries), and the references besides.
    const eight = Array.from({ length: 8 }, (_, i) => ({ id: i.toString(16).padStart(64, 'e'), name: `e${i}.txt`, mediaType: 'text/plain', bytes: 5 }));
    for (const each of eight) await f.store.grantAttachment(each.id, f.project.id);
    const draft = (files: unknown[]) => fetch(`${f.api}/tasks`, { method: 'POST',
      headers: { authorization: `Bearer ${f.developer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Edit the video', workflow: 'software-dev', draft: true, params: { prompt: 'Cut it.', files } }) })
      .then(async (response) => ({ status: response.status, body: await response.json() as any }));
    const made = await draft([...eight, ref, other]);
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
    expect(made.body.params.files.filter(isDataFileRef).map((each: any) => each.name)).toEqual(['a.bin', 'b.bin']);
    // A ninth ordinary file is still one too many.
    const nine = { id: '9'.repeat(64), name: 'nine.txt', mediaType: 'text/plain', bytes: 5 };
    await f.store.grantAttachment(nine.id, f.project.id);
    expect((await draft([...eight, nine])).body.error).toMatch(/at most 8 files/);
    // A reference elsewhere in the project's data (its id made right) is refused; so is one whose id does not match.
    const elsewhere = { projectId: f.project.id, path: 'site/data/raw/big.bin', place: f.data.id };
    expect((await draft([{ id: dataFileRefId(elsewhere), name: 'big.bin', mediaType: 'application/octet-stream', bytes: 300_000, data: elsewhere }])).body.error)
      .toMatch(/not in this project's Attachments: big\.bin/);
    expect((await draft([{ ...ref, data: { ...ref.data, path: `${ref.data.path.replace('a.bin', 'b.bin')}` } }])).body.error)
      .toMatch(/invalid file attachment reference|not in this project's Attachments/);
  }, 120_000);
});

describe('the agent', () => {
  it('is told where the file is, its size and how to fetch it, is not given its bytes, and fetches it as the task', async () => {
    const f = await fixture();
    const bytes = crypto.randomBytes(7 * 1024 * 1024 + 17);
    const { ref } = await f.attach(bytes, 'board meeting.mov');
    const world = await new MemoryWorldProvider().create({ taskId: 'big-attachment', base: 'main' });
    cleanups.push(() => world.destroy());
    const root = world.handle.root;
    const message: Message = { id: 'm', role: 'user', text: 'Cut the first minute.', ts: 0, files: [ref] };

    const [delivered] = await materializeFileAttachments(world, [message]);
    const target = path.posix.join(root, worldAttachmentRelative(ref));
    expect(delivered!.text).toBe(`Cut the first minute.

Attached files kept in the project's Files (too big to copy here with every message; fetch one only if you need it, with the command given; a cut-off fetch resumes when run again):
- board meeting.mov: \`${ref.data.path}\` in project ${f.project.id} (7 MB, ${bytes.length} bytes, video/mp4): \`${root}/.karmax-injection/bin/tavya-data get '${ref.data.path}'\` puts it at ${target}`);
    expect(message.text).toBe('Cut the first minute.');
    // Not copied into the world: only its reference, and the tool to fetch it.
    expect(fs.existsSync(target)).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(root, worldAttachmentRefRelative(ref)), 'utf8'))).toEqual(
      { id: ref.id, name: ref.name, mediaType: ref.mediaType, bytes: ref.bytes, data: ref.data });
    const tool = path.join(root, '.karmax-injection/bin/tavya-data');
    expect(fs.statSync(tool).mode & 0o111).toBeTruthy();
    // A later turn writes nothing again.
    const writes = vi.spyOn(world, 'writeFileBuffer');
    await materializeFileAttachments(world, [message]);
    expect(writes).not.toHaveBeenCalled();
    // Without a computer: read_project_files, nothing written.
    const note = (await materializeFileAttachments({ handle: { ...world.handle, kind: 'none' } } as any, [message]))[0]!.text;
    expect(note).toContain(`- board meeting.mov: \`${ref.data.path}\` in project ${f.project.id} (7 MB, ${bytes.length} bytes, video/mp4): read_project_files(project_id: "${f.project.id}", path: "${ref.data.path}")`);

    // The task fetches it through Files with its own token (an agent's role: repository:read, project:settings:read).
    const token = (await f.tokens.mint({ taskId: 'task_big', profileId: 'claude', role: 'do', principal: 'user:alice', projectId: f.project.id,
      ceiling: DEVELOPER_WORKSPACE_CAPABILITIES, grantorCaps: DEVELOPER_WORKSPACE_CAPABILITIES })).token;
    const run = (args: string[], env: Record<string, string> = { KARMAX_TOKEN: token, KARMAX_GATEWAY_URL: f.server.url }) =>
      promisify(execFile)(tool, args, { cwd: root, env: { ...process.env, ...env } }).then(
        ({ stdout }) => ({ code: 0, out: stdout }), (error) => ({ code: error.code as number, out: `${error.stdout}${error.stderr}` }));
    // A cut-off download goes on from where it stopped.
    fs.writeFileSync(`${target}.part`, bytes.subarray(0, 3 * 1024 * 1024));
    const fetched = await run(['get', ref.data.path]);
    expect(fetched, fetched.out).toMatchObject({ code: 0 });
    expect(fs.readFileSync(target).equals(bytes)).toBe(true);
    expect(fs.existsSync(`${target}.part`)).toBe(false);
    expect((await run(['get', ref.data.path])).out).toContain('is already here');
    // Listed with the task's data.
    expect((await run(['ls'])).out).toContain(ref.data.path);
    // A token that may not read it is told so plainly.
    fs.rmSync(target, { force: true });
    const outsider = await f.tokenFor(['task:read']);
    const refused = await run(['get', ref.data.path], { KARMAX_TOKEN: outsider, KARMAX_GATEWAY_URL: f.server.url });
    expect(refused.code).not.toBe(0);
    expect(refused.out).toContain(`this task may not read ${ref.data.path}`);
  }, 120_000);
});

// The attachment's SQL (its upload, the lease, the kv records) on PostgreSQL 16, as on tavya.io.
const postgres = process.env.KARMAX_TEST_POSTGRES_URL;
(postgres ? describe : describe.skip)('on PostgreSQL', () => {
  it('attaches a large file in parts and answers its reference', async () => {
    const admin = new Pool({ connectionString: postgres });
    try { await admin.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public'); } finally { await admin.end(); }
    const f = await fixture({ store: postgres! });
    const bytes = crypto.randomBytes(6 * 1024 * 1024 + 5);
    const { ref, location } = await f.attach(bytes, 'pg clip.mov', 2 * 1024 * 1024);
    expect(ref.data.path).toMatch(/^Attachments\/\d{4}-\d{2}-\d{2}\/pg clip\.mov$/);
    expect((await f.raw(ref.data.path)).equals(bytes)).toBe(true);
    expect(await f.finish(location)).toEqual({ status: 200, body: ref });
  }, 180_000);
});
