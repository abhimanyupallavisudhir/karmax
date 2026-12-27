import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Store } from '../src/store/db.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { WorldRegistry } from '../src/world/registry.js';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { ASK_IMAGE_WINDOW_MS, askImageFor, formMediaOf, recordAskImage, withSavedFormMedia, type MediaFetch } from '../src/store/form-media.js';
import { linkedPushMessage, pushMessage } from '../src/collaboration/push-delivery.js';
import { fcmRequestBody } from '../src/collaboration/native-push.js';
import { DeliveryDispatcher, type DeliveryEnvelope } from '../src/collaboration/delivery.js';
import { acceptsSniffed, sniffMedia } from '../src/domain/media-sniff.js';
import { worldAttachmentRelative } from '../src/agent/files.js';
import { withRefusedForms } from '../src/domain/message-forms.js';
import type { TaskView } from '../src/domain/types.js';

/**
 * The media a form shows (task #1693, wiki features/form-media § Media):
 * saved when it is asked — a file of the task's world or an https URL, typed by
 * its bytes — and opened through the ask for whoever may read the task; a
 * form whose media cannot be saved is refused and its agent told why. And an
 * answer's files: typed by their bytes on upload, put at the ask's own folder.
 */

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.alloc(32)]);
const JPEG = Buffer.from('ffd8ffe000104a46494600', 'hex');
const fence = (spec: unknown) => `\`\`\`form\n${JSON.stringify(spec)}\n\`\`\``;

async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'form-media-'));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = await Store.create(path.join(root, 'state.sqlite'));
  cleanup.push(() => store.close());
  await store.claimPersonalOrganization('owner');
  const objects = new LocalObjectStore(path.join(root, 'objects'));
  const project = await store.createProject('Form media');
  const authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'maintainer' });
  await authorization.grant('system:test', { principalId: 'user:viewer', scopeKey: projectScope(project.id), profileId: 'viewer' });
  const task = await store.createTask({ projectId: project.id, title: 'Logo', workflow: 'software-dev', workflowVersion: '1.30.0',
    createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'a logo' } as any });
  const worlds = new WorldRegistry();
  const world = await worlds.create('memory', { taskId: task.id, base: 'main' });
  cleanup.push(() => world.destroy());
  await world.writeFileBuffer!('logos/a.png', PNG);
  await world.writeFileBuffer!('logos/b.jpg', JPEG);
  await world.writeFile('logos/fake.png', 'this is text, not a picture');
  await world.writeFile('draft.md', '# Launch note');
  const fetched: string[] = [];
  const fetchMedia: MediaFetch = async (url) => {
    fetched.push(url);
    return url.endsWith('/gone.png') ? { status: 404, bytes: Buffer.alloc(0) } : { status: 200, bytes: PNG, contentType: 'image/png' };
  };
  const deps = { store, objects, world, fetchMedia };
  const tokens = new TokenAuthority(store);
  const tokenFor = async (principal: string) => (await tokens.mintPrincipal(
    principal, await authorization.capabilities(principal, project.id, 'org_personal'), project.id, undefined, 'org_personal')).token;
  const client = { workflow: { getHandle: () => ({ query: async () => (await store.getTask(task.id))?.lastView, signal: async () => undefined }) } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, bus: new KarmaxBus(), worlds, objects });
  const gateway = await Gateway.create({ api, store, tokens, client, worlds, objects, taskQueue: 'test', authorization,
    bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(), staticDir: 'web', agentInfo: { provider: 'mock', reason: 'test' } } as any);
  const server = await gateway.listen(await findFreePortFrom(49_970));
  cleanup.push(() => server.close());
  /** The task asking `text` (as a turn keeps it, its media saved). */
  const ask = async (text: string) => {
    const kept = await withSavedFormMedia(deps, task.id, text);
    await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: task.workflow, stage: 'do', status: 'waiting', state: {}, actions: [],
      updatedAt: Date.now(), world: world.handle, messages: [{ id: 'm0', role: 'user', text: 'a logo', ts: 1 },
        { id: 'ask-1', role: 'agent', text: kept.text, ts: 2, asks: true }] } as TaskView);
    return kept;
  };
  const open = async (token: string, target: string) => {
    const resolved = await fetch(`${server.url}/api/tasks/${task.id}/status/${encodeURIComponent('form:ask-1:0')}/attachment`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ target }) });
    if (resolved.status !== 200) return { status: resolved.status, body: await resolved.text() };
    const answer = await resolved.json() as { url: string; external?: boolean };
    if (answer.external) return { status: 200, answer };
    const served = await fetch(answer.url.startsWith('http') ? answer.url : `${server.url}${answer.url}`, { headers: { authorization: `Bearer ${token}` } });
    return { status: served.status, answer, type: served.headers.get('content-type'), bytes: Buffer.from(await served.arrayBuffer()) };
  };
  const upload = async (bytes: Buffer, name: string, accept?: string) => {
    const response = await fetch(`${server.url}/api/files?projectId=${project.id}`, { method: 'POST', body: bytes, headers: {
      authorization: `Bearer ${await tokenFor('user:owner')}`, 'content-type': 'image/jpeg', 'x-file-name': encodeURIComponent(name),
      ...(accept ? { 'x-file-accept': accept } : {}) } });
    return { status: response.status, body: await response.json() as any };
  };
  return { store, world, task, deps, fetched, ask, open, upload, tokenFor, gateway, server };
}

describe('a form\'s media', () => {
  it('is saved when asked, from the world and the web, and opens as it was for whoever may read the task', async () => {
    const f = await fixture();
    const form = { label: 'Which logo?', options: [{ label: 'Bold', media: 'logos/a.png' }, { label: 'Calm', media: 'logos/b.jpg', recommended: true },
      { label: 'Web', media: 'https://cdn.example.com/c.png' }] };
    const text = `Three directions.\n\n${fence(form)}\n\nAnd a draft:\n\n${fence({ fields: ['The note: ![note](draft.md)', { name: 'ok', type: 'toggle' }] })}`;
    const kept = await f.ask(text);
    expect(kept).toEqual({ text, problems: [] });
    expect(f.fetched).toEqual(['https://cdn.example.com/c.png']);
    const copies = await formMediaOf(f.store, f.task.id, text);
    expect(copies.map((copy) => [copy.ref, copy.kind, copy.mediaType])).toEqual([
      ['logos/a.png', 'image', 'image/png'], ['logos/b.jpg', 'image', 'image/jpeg'], ['https://cdn.example.com/c.png', 'image', 'image/png'],
      ['draft.md', 'markdown', 'text/markdown; charset=utf-8']]);
    // The world moves on; the question still shows what it asked about.
    await f.world.writeFileBuffer!('logos/a.png', JPEG);
    const viewer = await f.tokenFor('user:viewer');
    const a = await f.open(viewer, 'logos/a.png');
    expect(a.status).toBe(200);
    expect(a.bytes!.equals(PNG)).toBe(true);
    // A web picture is the copy tavya fetched, never a link the viewer's browser follows.
    const web = await f.open(viewer, 'https://cdn.example.com/c.png');
    expect(web).toMatchObject({ status: 200 });
    expect((web as any).answer.external).toBeFalsy();
    expect(web.bytes!.equals(PNG)).toBe(true);
    // Nothing the form does not show, and nothing for someone who cannot read the task — the same answer either way.
    expect((await f.open(viewer, 'logos/fake.png')).status).toBe(404);
    const stranger = await f.tokenFor('user:stranger');
    expect((await f.open(stranger, 'logos/a.png')).status).toBe(404);
    expect((await f.open(stranger, 'logos/nothing.png')).status).toBe(404);
  });

  it('that cannot be saved refuses its form, and only its form, telling the agent why', async () => {
    const f = await fixture();
    const good = fence({ label: 'Which?', options: [{ label: 'A', media: 'logos/a.png' }, 'B'] });
    const missing = fence({ label: 'Which?', options: [{ label: 'Gone', media: 'logos/gone.png' }, 'B'] });
    const liar = fence({ label: 'Which?', options: [{ label: 'Fake', media: 'logos/fake.png' }, 'B'] });
    const dead = fence({ label: 'Which?', options: [{ label: 'Web', media: 'https://cdn.example.com/gone.png' }, 'B'] });
    const kept = await f.ask([good, missing, liar, dead].join('\n\n'));
    expect(kept.problems).toEqual([
      expect.stringMatching(/logos\/gone\.png could not be saved: no such file in your world/),
      expect.stringMatching(/logos\/fake\.png could not be saved: is not an image tavya can show/),
      expect.stringMatching(/gone\.png could not be saved: the URL answered 404/),
    ]);
    expect(kept.text.match(/```form-refused/g)).toHaveLength(3);
    expect(kept.text.startsWith(good)).toBe(true);
    // The form still shown keeps its picture, under the text as it is kept.
    expect((await formMediaOf(f.store, f.task.id, kept.text)).map((copy) => copy.ref)).toEqual(['logos/a.png']);
    expect((await f.open(await f.tokenFor('user:viewer'), 'logos/a.png')).status).toBe(200);
  });

  it('refuses a path out of the world before reading anything', async () => {
    const f = await fixture();
    // As a turn's end keeps it: the forms checked first, then their media saved.
    const checked = withRefusedForms(fence({ label: 'Which?', options: [{ label: 'Out', media: '../secret.png' }, 'B'] }));
    expect(checked.problems).toEqual([expect.stringContaining('its media "../secret.png" is not a plain path inside your world')]);
    const kept = await f.ask(checked.text);
    expect(kept).toEqual({ text: checked.text, problems: [] });
    expect(await formMediaOf(f.store, f.task.id, checked.text)).toEqual([]);
  });
});

describe('an answer\'s files', () => {
  it('are typed by their bytes, not their name or the browser\'s word, and refused when not what the field takes', async () => {
    const f = await fixture();
    expect(await f.upload(Buffer.from('hello'), 'box.jpg', 'image')).toEqual({ status: 415, body: { error: 'This is not a photo' } });
    expect(await f.upload(PNG, 'note.webm', 'audio')).toEqual({ status: 415, body: { error: 'This is not an audio file' } });
    expect((await f.upload(PNG, 'box.jpg', 'picture')).status).toBe(400);
    expect(await f.upload(PNG, 'IMG_1.JPG', 'image')).toMatchObject({ status: 200, body: { name: 'IMG_1.png', mediaType: 'image/png' } });
    // Any file is taken as it is; without the header, uploads are as before.
    expect(await f.upload(Buffer.from('a,b\n'), 'data.csv', 'any')).toMatchObject({ status: 200, body: { name: 'data.csv' } });
    expect(await f.upload(PNG, 'x.jpg')).toMatchObject({ status: 200, body: { name: 'x.jpg' } });
  });

  it('go to their ask\'s own folder in the world', () => {
    const ref = { id: 'a'.repeat(64), name: 'photo.png', mediaType: 'image/png', bytes: 3 };
    expect(worldAttachmentRelative({ ...ref, answer: 'ask-3-0' })).toBe('.karmax-injection/answers/ask-3-0/photo.png');
    expect(worldAttachmentRelative({ ...ref, answer: '../x' })).toBe(`.karmax-injection/attachments/${ref.id}-photo.png`);
    expect(worldAttachmentRelative(ref)).toBe(`.karmax-injection/attachments/${ref.id}-photo.png`);
  });
});

describe('what a file is, by its bytes', () => {
  const ebml = (codec: string) => Buffer.concat([Buffer.from('1a45dfa3', 'hex'), Buffer.from(`....webm....${codec}....`)]);
  const ftyp = (brand: string) => Buffer.concat([Buffer.from('00000018', 'hex'), Buffer.from(`ftyp${brand}`)]);
  it.each([
    [PNG, 'image', 'image/png'], [JPEG, 'image', 'image/jpeg'], [Buffer.from('GIF89a..'), 'image', 'image/gif'],
    [Buffer.from('RIFF....WEBPVP8 '), 'image', 'image/webp'], [Buffer.from('RIFF....WAVEfmt '), 'audio', 'audio/wav'],
    [Buffer.from('%PDF-1.7'), 'pdf', 'application/pdf'], [Buffer.from('OggS\0\x02'), 'audio', 'audio/ogg'],
    [Buffer.from('ID3\x04'), 'audio', 'audio/mpeg'], [ebml('A_OPUS'), 'audio', 'audio/webm'], [ebml('V_VP8 A_OPUS'), 'video', 'video/webm'],
    [ftyp('isom'), 'video', 'video/mp4'], [ftyp('qt  '), 'video', 'video/quicktime'], [ftyp('M4A '), 'audio', 'audio/mp4'],
    [ftyp('heic'), 'image', 'image/heic'], [ftyp('avif'), 'image', 'image/avif'],
    [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>'), 'file', 'application/octet-stream'],
    [Buffer.from('<html><script>alert(1)</script>'), 'file', 'application/octet-stream'],
  ])('%#: %s…', (bytes, kind, mediaType) => {
    expect(sniffMedia(bytes)).toMatchObject({ kind, mediaType });
  });
  it('accepts what a field takes', () => {
    expect(acceptsSniffed('image', sniffMedia(PNG))).toBe(true);
    expect(acceptsSniffed('image', sniffMedia(Buffer.from('%PDF-')))).toBe(false);
    expect(acceptsSniffed('any', sniffMedia(Buffer.from('x')))).toBe(true);
    expect(acceptsSniffed(undefined, sniffMedia(Buffer.from('x')))).toBe(true);
  });
});

describe('a question\'s picture in its notifications', () => {
  it('is the first picture of the latest question, asked shortly before the notification; a question without one clears it', async () => {
    // A console without a public address (CI, a laptop) still gives an absolute URL: where it listens.
    vi.stubEnv('KARMAX_PUBLIC_URL', '');
    vi.stubEnv('KARMAX_GATEWAY_URL', '');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const f = await fixture();
    const text = fence({ label: 'Which logo?', options: [{ label: 'Note', media: 'draft.md' }, { label: 'Bold', media: 'logos/a.png' }, { label: 'Calm', media: 'logos/b.jpg' }] });
    await f.ask(text);
    await recordAskImage(f.store, f.task.id, text, 1_000_000);
    const image = await askImageFor(f.store, f.task.id, 1_000_500);
    expect(image).toMatchObject({ mediaType: 'image/png', name: 'a.png', at: 1_000_000 });
    expect(await askImageFor(f.store, f.task.id, 1_000_000 + ASK_IMAGE_WINDOW_MS + 1)).toBeUndefined();
    expect(await askImageFor(f.store, f.task.id, 1_000_000 - 120_000)).toBeUndefined();
    // Its URL works without a session, for days (an email is read late), and only for a picture of this task.
    const signed = await f.gateway.askImageUrl(f.task.id, image!.artifact);
    expect(signed!.url).toMatch(/^https?:\/\//);
    const served = await fetch(signed!.url.replace(/^https?:\/\/[^/]+/, f.server.url));
    expect(served.status).toBe(200);
    expect(Buffer.from(await served.arrayBuffer()).equals(PNG)).toBe(true);
    expect(await f.gateway.askImageUrl('another-task', image!.artifact)).toBeUndefined();
    const note = (await formMediaOf(f.store, f.task.id, text)).find((copy) => copy.ref === 'draft.md')!;
    expect(await f.gateway.askImageUrl(f.task.id, note.artifact)).toBeUndefined();
    await recordAskImage(f.store, f.task.id, 'Ship it?', 1_001_000);
    expect(await askImageFor(f.store, f.task.id, 1_001_500)).toBeUndefined();
  });

  it('rides a push to a browser and an Android phone, never to another account\'s device', () => {
    const envelope = { inbox: { id: 'i1', taskId: 't1', kind: 'escalated', urgency: 'high', actionable: true } as any,
      task: { id: 't1', num: 7, title: 'Logo' }, alert: { title: 'Reply to #7', body: 'Logo' },
      image: { url: 'https://usercontent.example/a/abc/a.png', mediaType: 'image/png' } } as DeliveryEnvelope;
    const message = pushMessage(envelope, { siteName: 'tavya' });
    expect(message).toMatchObject({ title: 'Reply to #7', image: 'https://usercontent.example/a/abc/a.png' });
    expect((fcmRequestBody('tok', message, 60) as any).message.android.notification.image).toBe('https://usercontent.example/a/abc/a.png');
    expect(linkedPushMessage(message, { id: 'u2', name: 'Ann' })).not.toHaveProperty('image');
    expect(pushMessage({ ...envelope, image: undefined } as DeliveryEnvelope, { siteName: 'tavya' })).not.toHaveProperty('image');
  });

  it('is asked for only for a person\'s question, by push or email', async () => {
    const delivered: Array<[string, DeliveryEnvelope]> = [];
    const asked: string[] = [];
    const rows = [['push', 'escalated'], ['email', 'escalated'], ['slack', 'escalated'], ['push', 'review-requested']];
    let n = 0;
    const store = {
      claimDelivery: async () => { const row = rows[n++]; return row ? { id: `d${n}`, channel: row[0], attempts: 0, queuedAt: 1,
        inbox: { id: `i${n}`, taskId: 't1', organizationId: 'o', kind: row[1], urgency: 'high', createdAt: 5 } } : undefined; },
      taskHeaders: async () => new Map(), inboxAsks: async () => new Map(), inboxAlerts: async () => new Map(),
      getOrganization: async () => undefined, getProject: async () => undefined, completeDelivery: async () => undefined, failDelivery: async () => undefined,
    } as any;
    const adapter = (channel: string) => ({ deliver: async (envelope: DeliveryEnvelope) => { delivered.push([channel, envelope]); } });
    const dispatcher = new DeliveryDispatcher(store, { push: adapter('push'), email: adapter('email'), slack: adapter('slack') });
    dispatcher.askImage = async (inbox) => { asked.push(inbox.id); return { url: 'https://usercontent.example/a.png', mediaType: 'image/png' }; };
    await dispatcher.drain();
    expect(asked).toEqual(['i1', 'i2']);
    expect(delivered.map(([channel, envelope]) => [channel, envelope.inbox.kind, !!envelope.image])).toEqual([
      ['push', 'escalated', true], ['email', 'escalated', true], ['slack', 'escalated', false], ['push', 'review-requested', false]]);
  });
});

