import { afterEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';
import { platformToolHandlers } from '../src/agent/tools.js';
import { turnPlatformAccess } from '../src/agent/platform-request.js';
import { materializeFileAttachments, worldAttachmentRelative } from '../src/agent/files.js';
import { attachWorldFiles } from '../src/agent/attach-files.js';
import { MemoryWorldProvider } from '../src/world/memory.js';
import { ATTACHMENTS_FOLDER, isDataFileRef } from '../src/domain/message-attachments.js';
import type { FileRef, ImageRef, Message, SubTaskRequest } from '../src/domain/types.js';

// An agent attaches files of its world to a task it creates (create_task,
// create_sub_task) or a message it sends (message_agent), as a person's message
// box attaches them (wiki features/message-attachments): a picture goes where a
// pasted one does, a small file travels with it, a large one into the target
// project's Files as a reference; uploaded to the target project, so another
// project's task gets them too; a message's attachment passed on by the path
// the agent was told. Real gateway, real restic data; the workflow is a
// recorder, so the input checked is the one the new task's first turn gets.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const MiB = 1024 * 1024;

/** A real PNG of one colour (`width`×`height`). */
export function png(width: number, height: number, rgb: [number, number, number]): Buffer {
  const crc = (bytes: Buffer) => {
    let c = ~0;
    for (const byte of bytes) { c ^= byte; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
    return ~c >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'ascii');
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => rgb).flat())]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))), chunk('IEND', Buffer.alloc(0))]);
}

export const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');

async function setup() {
  const started: Array<{ workflowId: string; input: any }> = [];
  const signals: Array<{ workflowId: string; message: Message }> = [];
  let store!: Awaited<ReturnType<typeof projectFilesFixture>>['store'];
  const client = { workflow: {
    start: async (_type: unknown, options: { workflowId: string; args: unknown[] }) => { started.push({ workflowId: options.workflowId, input: options.args[0] }); return {}; },
    getHandle: (workflowId: string) => ({
      query: async (name: string) => name === 'view' ? (await store.getTask(workflowId))?.lastView ?? [] : [],
      describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }),
      executeUpdate: async () => undefined,
      signal: async (_name: string, message: Message) => { signals.push({ workflowId, message }); },
    }) } };
  const f = await projectFilesFixture(cleanups, { client });
  store = f.store;
  const other = await f.store.createProject('Field notes', {}, f.project.organizationId);
  // The agent's own task, working in the project; its token reaches both projects, as an organization's agent's does.
  const own = await f.store.createTask({ projectId: f.project.id, title: 'Collect the evidence', workflow: 'software-dev', workflowVersion: '1.27.0',
    params: { prompt: 'Collect the evidence.' } });
  await f.store.saveView(own.id, { taskId: own.id, title: own.title, workflow: 'software-dev', stage: 'do', status: 'working', state: {}, prs: [], messages: [], actions: [] } as never);
  const caps = capsOf('developer') as string[];
  const token = (await f.tokens.mint({ taskId: own.id, profileId: 'do', role: 'do', principal: `task-agent:${own.id}:do`,
    projectIds: [f.project.id, other.id], organizationId: f.project.organizationId, ceiling: caps, grantorCaps: caps })).token;
  const world = await new MemoryWorldProvider().create({ taskId: own.id, base: 'main' });
  cleanups.push(() => world.destroy());
  const previous = process.env.KARMAX_GATEWAY_URL;
  process.env.KARMAX_GATEWAY_URL = f.server.url;
  cleanups.push(() => { if (previous === undefined) delete process.env.KARMAX_GATEWAY_URL; else process.env.KARMAX_GATEWAY_URL = previous; });
  const access = turnPlatformAccess({ token });
  const subTasks: SubTaskRequest[] = [];
  const ctx = { taskId: own.id, ...access, emit() {}, emitActivity() {},
    // As the turn's runtime does: a draft is saved at once (activities/core.ts createSubTaskDraft), else kept for the end of the turn.
    async createSubTask(t: SubTaskRequest) {
      if (!t.draft) { subTasks.push(t); return { dataChoices: [] }; }
      return access.platformRequest('POST', `/api/tasks/${own.id}/sub-tasks`, { title: t.title, prompt: t.prompt, params: t.params,
        ...(t.images ? { images: t.images } : {}), ...(t.files ? { files: t.files } : {}) });
    } } as any;
  const tools = platformToolHandlers(world, ctx);
  const root = world.handle.root;
  const put = (name: string, bytes: Buffer) => { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), bytes); };
  /** A file of `size` bytes, sparse: no disk spent on it. */
  const sparse = (name: string, size: number) => {
    const at = path.join(root, name);
    const fd = fs.openSync(at, 'w');
    fs.writeSync(fd, Buffer.from(`${name}\n`));
    fs.ftruncateSync(fd, size);
    fs.closeSync(fd);
    return fs.readFileSync(at);
  };
  const bytesOf = async (id: string, projectId: string) => {
    const response = await fetch(`${f.server.url}/api/attachments/${id}?projectId=${projectId}`, { headers: { authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
    return Buffer.from(await response.arrayBuffer());
  };
  const rawIn = async (projectId: string, file: string) => Buffer.from(await (await fetch(`${f.server.url}/api/projects/${projectId}/files/raw?path=${encodeURIComponent(file)}`,
    { headers: { authorization: `Bearer ${token}` } })).arrayBuffer());
  const created = (answer: string) => JSON.parse(answer) as { id: string; params: { images?: ImageRef[]; files?: FileRef[] }; attached?: string[] };
  // A person of the project, who attaches files to their messages in the console.
  const person = await f.tokenFor(caps);
  return { ...f, access, other, own, token, person, world, root, tools, put, sparse, started, signals, subTasks, bytesOf, rawIn, created };
}

describe('an agent attaching files of its world', () => {
  it('creates a task with a PDF, a picture and a file over 25 MB, as a person’s message attaches them', async () => {
    const f = await setup();
    const shot = png(64, 40, [30, 120, 200]);
    f.put('evidence/report.pdf', PDF);
    f.put('evidence/shot.png', shot);
    const big = f.sparse('evidence/recording.bin', 26 * MiB + 5);
    const answer = f.created(await f.tools.create_task!({ project_id: f.project.id, title: 'Review the evidence', prompt: 'Look at these.',
      files: ['evidence/report.pdf', `${f.root}/evidence/shot.png`, 'evidence/recording.bin'] }));
    // The task carries them as one created in the console does: the picture as an image, the rest as files, the big one kept in Files.
    const [image] = answer.params.images!;
    expect(answer.params.images).toEqual([{ id: crypto.createHash('sha256').update(shot).digest('hex'), mediaType: 'image/png', bytes: shot.length }]);
    const [pdf, kept] = answer.params.files!;
    expect(pdf).toEqual({ id: crypto.createHash('sha256').update(PDF).digest('hex'), name: 'report.pdf', mediaType: 'application/pdf', bytes: PDF.length });
    expect(isDataFileRef(kept)).toBe(true);
    expect(kept).toMatchObject({ name: 'recording.bin', bytes: big.length,
      data: { projectId: f.project.id, path: `${ATTACHMENTS_FOLDER}/${new Date().toISOString().slice(0, 10)}/recording.bin` } });
    // Its first turn is given them: the workflow's input (its first message's pictures and files).
    const start = f.started.find((each) => each.workflowId === answer.id)!;
    expect(start.input.images).toEqual([image]);
    expect(start.input.files).toEqual([pdf, kept]);
    // The bytes are the world's, readable in the project.
    expect((await f.bytesOf(image!.id, f.project.id)).equals(shot)).toBe(true);
    expect((await f.bytesOf(pdf!.id, f.project.id)).equals(PDF)).toBe(true);
    expect((await f.rawIn(f.project.id, (kept as any).data.path)).equals(big)).toBe(true);
    // The tool says where each went.
    expect(answer.attached).toEqual([`evidence/report.pdf: attached (${PDF.length} B)`, `${f.root}/evidence/shot.png: a picture the new task's model sees`,
      `evidence/recording.bin: kept in Files at ${(kept as any).data.path} (26 MB)`]);
    // Nothing is left as an open upload.
    expect((await (await fetch(`${f.server.url}/api/projects/${f.project.id}/files/uploads`, { headers: { authorization: `Bearer ${f.token}` } })).json() as any).uploads).toEqual([]);
  }, 180_000);

  it('keeps a person’s limits: the first eight pictures as pictures, a large picture as a file, past eight files or 50 MB into Files', async () => {
    const f = await setup();
    const files: string[] = [];
    for (let i = 0; i < 9; i++) { f.put(`notes/${i}.txt`, Buffer.from(`note ${i}\n`)); files.push(`notes/${i}.txt`); }
    // Over the 5 MB a picture may be: an ordinary file, its bytes as they are.
    f.put('photo.png', Buffer.concat([png(2, 2, [0, 0, 0]), crypto.randomBytes(6 * MiB)]));
    const answer = f.created(await f.tools.create_task!({ project_id: f.project.id, title: 'Sort the notes', prompt: 'Sort them.', draft: true,
      files: ['photo.png', ...files] }));
    expect(answer.params.images ?? []).toEqual([]);
    const sent = answer.params.files!;
    expect(sent.map((file) => [file.name, isDataFileRef(file)])).toEqual([['photo.png', false],
      ...files.slice(0, 7).map((file) => [path.basename(file), false]), ['7.txt', true], ['8.txt', true]]);
    expect(sent[0]!.mediaType).toBe('image/png');
  }, 180_000);

  it('uploads them to another project’s task there, and passes on what a person attached by the path it was told', async () => {
    const f = await setup();
    // What a person attached to a message to this agent: a small file, and one kept in Files (not fetched).
    const note = Buffer.from('Meet at noon.\n');
    const small = await (await fetch(`${f.server.url}/api/files?projectId=${f.project.id}`, { method: 'POST',
      headers: { authorization: `Bearer ${f.person}`, 'content-type': 'text/plain', 'x-file-name': 'note.txt' }, body: note })).json() as FileRef;
    const bigBytes = f.sparse('tmp-video.mov', 27 * MiB);
    fs.rmSync(path.join(f.root, 'tmp-video.mov'));
    const keptRef = await bigAttachment(f, bigBytes, 'board meeting.mov');
    const message: Message = { id: 'm1', role: 'user', text: 'Pass these on.', ts: Date.now(), files: [small, keptRef] };
    await materializeFileAttachments(f.world, [message]);
    const smallPath = worldAttachmentRelative(small), keptPath = worldAttachmentRelative(keptRef);
    expect(fs.existsSync(path.join(f.root, smallPath))).toBe(true);
    expect(fs.existsSync(path.join(f.root, keptPath))).toBe(false);

    // In its own project: the same file, by its own name, and the same reference (nothing uploaded again).
    const here = f.created(await f.tools.create_task!({ project_id: f.project.id, title: 'Plan the meeting', prompt: 'Plan it.', draft: true,
      files: [smallPath, `${f.root}/${keptPath}`] }));
    expect(here.params.files).toEqual([{ ...small, name: 'note.txt' }, keptRef]);

    // In another project: uploaded there, readable there; the kept one copied through Files into that project's Attachments.
    f.put('evidence/report.pdf', PDF);
    const there = f.created(await f.tools.create_task!({ project_id: f.other.id, title: 'File the notes', prompt: 'File them.', draft: true,
      files: [smallPath, keptPath, 'evidence/report.pdf'] }));
    const [copied, moved, pdf] = there.params.files!;
    expect(copied).toEqual({ ...small, name: 'note.txt' });
    expect(await f.store.attachmentAllowed(small.id, f.other.id)).toBe(true);
    expect(await f.store.attachmentAllowed(pdf!.id, f.other.id)).toBe(true);
    expect((await f.bytesOf(pdf!.id, f.other.id)).equals(PDF)).toBe(true);
    expect(moved).toMatchObject({ name: 'board meeting.mov', bytes: bigBytes.length, data: { projectId: f.other.id } });
    expect((moved as any).data.path).toMatch(/^Attachments\/\d{4}-\d{2}-\d{2}\/board meeting\.mov$/);
    expect((await f.rawIn(f.other.id, (moved as any).data.path)).equals(bigBytes)).toBe(true);
  }, 240_000);

  it('gives up an upload into Files that failed part way, so it holds none of the organization’s storage', async () => {
    const f = await setup();
    f.sparse('huge.bin', 26 * MiB);
    let parts = 0;
    const failing = { request: f.access.platformRequest, download: f.access.platformDownload,
      upload: (...args: Parameters<typeof f.access.platformUpload>) => {
        if (args[4]?.method === 'PATCH' && ++parts === 1) return Promise.reject(new Error('the connection dropped'));
        return f.access.platformUpload(...args);
      } };
    await expect(attachWorldFiles(f.world, failing, f.project.id, ['huge.bin'])).rejects.toThrow(/the connection dropped/);
    expect(parts).toBe(1);
    expect((await (await fetch(`${f.server.url}/api/projects/${f.project.id}/files/uploads`, { headers: { authorization: `Bearer ${f.token}` } })).json() as any).uploads).toEqual([]);
  }, 120_000);

  it('refuses a path outside its world, and creates nothing', async () => {
    const f = await setup();
    const before = (await f.store.listTasks(f.project.id)).length;
    for (const file of ['/etc/passwd', '../../../../etc/passwd', `${f.root}/../outside.txt`])
      await expect(f.tools.create_task!({ project_id: f.project.id, title: 'Leak', prompt: 'x', files: [file] })).rejects.toThrow(/is outside your world/);
    await expect(f.tools.message_agent!({ task_id: f.own.id, message: 'x', files: ['/etc/hostname'] })).rejects.toThrow(/is outside your world/);
    // A missing file refuses the whole call before anything is sent: the large one beside it is not left in Files.
    f.sparse('big.bin', 26 * MiB);
    await expect(f.tools.create_task!({ project_id: f.project.id, title: 'Missing', prompt: 'x', files: ['big.bin', 'nope.pdf'] })).rejects.toThrow(/^nope\.pdf: no such file in your world/);
    expect((await f.store.listResourceAttachments(f.project.id, true)).filter((each) => each.source?.messageAttachments)).toEqual([]);
    fs.mkdirSync(path.join(f.root, 'folder'));
    await expect(f.tools.create_task!({ project_id: f.project.id, title: 'Folder', prompt: 'x', files: ['folder'] })).rejects.toThrow(/folder: not a file/);
    f.put('empty.txt', Buffer.alloc(0));
    await expect(f.tools.create_task!({ project_id: f.project.id, title: 'Empty', prompt: 'x', files: ['empty.txt'] })).rejects.toThrow(/empty\.txt is empty/);
    await expect(f.tools.create_task!({ project_id: f.project.id, title: 'Odd', prompt: 'x', files: 'a.pdf' })).rejects.toThrow(/files must be a list/);
    expect((await f.store.listTasks(f.project.id)).length).toBe(before);
  }, 120_000);

  it('sends them with a message, and with a sub-task, saved or started at the end of the turn', async () => {
    const f = await setup();
    const shot = png(8, 8, [200, 30, 30]);
    f.put('shot.png', shot);
    f.put('report.pdf', PDF);
    const target = await f.store.createTask({ projectId: f.project.id, title: 'Write the summary', workflow: 'software-dev', workflowVersion: '1.27.0',
      params: { prompt: 'Write it.' } });
    await f.store.saveView(target.id, { taskId: target.id, title: target.title, workflow: 'software-dev', stage: 'do', status: 'waiting',
      waitingFor: { kind: 'human', summary: 'Needs input' }, state: {}, prs: [], messages: [{ id: 'm0', role: 'user', text: 'Write it.', ts: Date.now() }],
      actions: [{ name: 'followUp', kind: 'signal', label: 'Send', enabled: true }] } as never);
    const reply = await f.tools.message_agent!({ task_id: target.id, message: 'Use these.', files: ['shot.png', 'report.pdf'] });
    expect(reply).toContain('Attached:\n- shot.png: a picture');
    const sent = f.signals.find((each) => each.workflowId === target.id)!.message;
    expect(sent).toMatchObject({ text: 'Use these.', images: [{ mediaType: 'image/png', bytes: shot.length }], files: [{ name: 'report.pdf', mediaType: 'application/pdf' }] });

    // A draft sub-task keeps them as a task form keeps a person's.
    const draft = await f.tools.create_sub_task!({ title: 'Check the figures', prompt: 'Check.', draft: true, files: ['shot.png', 'report.pdf'] });
    const id = /draft sub-task (\S+) saved/.exec(draft)![1]!;
    const saved = (await f.store.getTask(id))!;
    expect(saved.params.images).toEqual(sent.images);
    expect(saved.params.files).toEqual(sent.files);
    // One started at the end of the turn carries them in its request (its parent's workflow prepares it: tests/agent-attachments-workflow.test.ts).
    await f.tools.create_sub_task!({ title: 'Redo the chart', prompt: 'Redo.', files: ['shot.png'] });
    expect(f.subTasks.at(-1)).toMatchObject({ title: 'Redo the chart', images: sent.images });
    // A draft whose references are not this project's is refused, as a message's are.
    const refused = await fetch(`${f.server.url}/api/tasks/${f.own.id}/sub-tasks`, { method: 'POST', headers: { authorization: `Bearer ${f.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'x', prompt: 'x', images: [{ id: 'f'.repeat(64), mediaType: 'image/png', bytes: 10 }] }) });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect((await refused.json() as any).error).toMatch(/image attachment is not available in this project/);
  }, 180_000);

  // tavya-error a2e49cc983e5471b (2026-12-29): #1573 answered task #2 of another project, which had written to it, with a
  // screenshot. Its token reads only its own project, so the picture went there, and the message was refused with a 500.
  it('answers a task of another project that wrote to it with a picture, and refuses at once what only Files could take', async () => {
    const f = await setup();
    const { noteTaskWrote } = await import('../src/platform/task-answers.js');
    const asker = await f.store.createTask({ projectId: f.other.id, title: 'Ask for the screenshot', workflow: 'software-dev', workflowVersion: '1.27.0',
      params: { prompt: 'Ask.' } });
    await f.store.saveView(asker.id, { taskId: asker.id, title: asker.title, workflow: 'software-dev', stage: 'do', status: 'working', state: {}, prs: [],
      messages: [], actions: [{ name: 'followUp', kind: 'signal', label: 'Send', enabled: true }] } as never);
    await noteTaskWrote(f.store, f.own.id, asker.id);
    // The agent of a task of this project only, as a project's task agent is minted.
    const caps = capsOf('developer') as string[];
    const fenced = (await f.tokens.mint({ taskId: f.own.id, profileId: 'do', role: 'do', principal: `task-agent:${f.own.id}:do`,
      projectId: f.project.id, organizationId: f.project.organizationId, ceiling: caps, grantorCaps: caps })).token;
    const tools = platformToolHandlers(f.world, { taskId: f.own.id, ...turnPlatformAccess({ token: fenced }), emit() {}, emitActivity() {} } as any);
    const shot = png(8, 8, [10, 120, 200]);
    f.put('shots/apple-sms-limit.png', shot);
    f.put('notes.txt', Buffer.from('Apple blocked the sign-in.\n'));

    const reply = await tools.message_agent!({ task_id: asker.id, message: 'Here is what Apple showed.', files: ['shots/apple-sms-limit.png', 'notes.txt'] });
    expect(reply).toContain('Attached:\n- shots/apple-sms-limit.png: a picture');
    const sent = f.signals.find((each) => each.workflowId === asker.id)!.message;
    expect(sent).toMatchObject({ author: `task:${f.own.id}`, images: [{ mediaType: 'image/png', bytes: shot.length }], files: [{ name: 'notes.txt' }] });
    // Readable in the asker's project, where its agent is shown it.
    expect(await f.store.attachmentAllowed(sent.images![0]!.id, f.other.id)).toBe(true);
    expect(await f.store.attachmentAllowed(sent.files![0]!.id, f.other.id)).toBe(true);
    expect((await f.bytesOf(sent.images![0]!.id, f.other.id)).equals(shot)).toBe(true);

    // A file only Files could take cannot reach a project this agent cannot write: refused before anything is uploaded.
    f.sparse('recording.mov', 26 * MiB);
    await expect(tools.message_agent!({ task_id: asker.id, message: 'And the recording.', files: ['recording.mov'] }))
      .rejects.toThrow(/^recording\.mov is kept in Files .* a project whose Files you cannot write/);
    expect((await f.store.listResourceAttachments(f.project.id, true)).filter((each) => each.source?.messageAttachments)).toEqual([]);
    expect(f.signals.filter((each) => each.workflowId === asker.id)).toHaveLength(1);
  }, 180_000);
});

/** A file attached to a message by a person, kept in the project's Files (as the console uploads one over 25 MB). */
async function bigAttachment(f: Awaited<ReturnType<typeof setup>>, bytes: Buffer, name: string): Promise<FileRef> {
  const api = `${f.server.url}/api/projects/${f.project.id}`;
  const headers = { authorization: `Bearer ${f.person}`, 'tus-resumable': '1.0.0' };
  const made = await fetch(`${api}/attachments/uploads`, { method: 'POST', headers: { ...headers, 'upload-length': String(bytes.length),
    'upload-metadata': `filename ${Buffer.from(name).toString('base64')},type ${Buffer.from('video/quicktime').toString('base64')}` } });
  expect(made.status, await made.clone().text()).toBe(201);
  const location = made.headers.get('location')!;
  expect((await fetch(`${f.server.url}${location}`, { method: 'PATCH', headers: { ...headers, 'content-type': 'application/offset+octet-stream', 'upload-offset': '0' },
    body: bytes })).status).toBe(204);
  return await (await fetch(`${api}/attachments`, { method: 'POST', headers: { authorization: `Bearer ${f.person}`, 'content-type': 'application/json' },
    body: JSON.stringify({ upload: decodeURIComponent(location.split('/').pop()!) }) })).json() as FileRef;
}
