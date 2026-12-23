// Generation on the compute credit (wiki features/generate): text, images,
// video and speech from OpenRouter's models, paid with the organization's own
// OpenRouter key or its key on tavya's account; quoted from the model's price
// list, the quote held on the credit, and settled at what it cost.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { organizationScope } from '../src/autonomy/vault-keys.js';
import { saveIncludedModel } from '../src/agent/included-model.js';
import { setZeroDataRetention } from '../src/agent/openrouter-routing.js';
import { ComputeCreditExhausted, computeCredit, startComputeTrial } from '../src/world/managed-compute.js';
import { GENERATION_DEFAULT_MODELS as MEDIA_DEFAULT_MODELS, GenerationRequestError as MediaRequestError, GenerationUnavailable as MediaUnavailable,
  generate as generateMedia, generationJob as mediaJob, generationJobContent as mediaJobContent, generationModels as mediaModels,
  parseGenerationRequest as parseMediaRequest, resetGenerationCaches as resetMediaCaches } from '../src/agent/generation.js';
import { QUOTE_CEILING_USD, quoteImage, quoteSpeech, quoteText, quoteVideo, resetQuoteCache } from '../src/agent/generation-price.js';
import { turnPlatformAccess } from '../src/agent/platform-request.js';
import { mediaPath, platformToolHandlers, SDK_CONTROL_TOOL_NAMES, TOOL_SCHEMAS } from '../src/agent/tools.js';
import { routeCapability } from '../src/gateway/server.js';
import { TOOL_CAPABILITY } from '../src/platform/capabilities.js';
import { createPlatformMcpServer, type PlatformOps } from '../src/platform/mcp.js';
import { REMOTE_MCP_TOOLS } from '../src/platform/remote-mcp.js';
import { MemoryWorldProvider } from '../src/world/memory.js';
import { AttentionLedger, attentionJudge, JUDGE_MODEL } from '../src/platform/attention.js';
import { touchesBetween } from '../src/store/attention.js';
import type { World } from '../src/world/types.js';

const PNG = Buffer.from('89504e470d0a1a0a-not-really-a-png');
const MP3 = Buffer.from('ID3-mp3-bytes');
const MP4 = Buffer.from('ftypmp4-video-bytes');

/** OpenRouter as far as tavya uses it: key management, and the media APIs. */
const keys = new Map<string, { key: string; limit: number | null; usage: number }>();
const calls: Array<{ method: string; path: string; body?: any; auth?: string }> = [];
const jobs = new Map<string, { status: string; polls: number; cost: number }>();
/** Make the next media call answer with this status and error. */
let refuse: { status: number; message: string } | undefined;
/** What the media APIs answer with (a test may make them large). */
let imageBytes = PNG, videoBytes = MP4;
/** What /chat/completions answers. */
let chatReply = 'Four.';
/** Make the next music stream fail part-way. */
let musicFails = false;
let server: http.Server;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      const url = req.url!;
      calls.push({ method: req.method!, path: url, body, auth: req.headers.authorization });
      const send = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
      // Public catalogues.
      if (url === '/models?output_modalities=speech') return send(200, { data: [
        { id: 'elevenlabs/eleven-flash-v2.5', name: 'Eleven Flash', pricing: { prompt: '0.00004' }, supported_voices: ['george', 'sarah'] }] });
      // Chat models that answer in audio (Lyria: music), served by one provider with no zero-data-retention route.
      if (url === '/models?output_modalities=audio') return send(200, { data: [
        { id: 'google/lyria-4', name: 'Lyria 4', pricing: { prompt: '0', completion: '0', request: '0.1' }, architecture: { output_modalities: ['text', 'audio'] } },
        { id: 'google/lyria-3-pro-preview', name: 'Lyria 3 Pro', pricing: { prompt: '0', completion: '0', request: '0.08' } }] });
      if (url === '/videos/models') return send(200, { data: [
        { id: 'bytedance/seedance-2.0-fast', supported_durations: [4, 5], supported_resolutions: ['480p'], pricing_skus: { video_tokens: '0.0000042' } },
        // $0.40 a second, 8 s: $3.20 at OpenRouter's prices, $6.40 of credit.
        { id: 'google/veo-3.1', supported_durations: [4, 6, 8], supported_resolutions: ['720p', '1080p'],
          pricing_skus: { duration_seconds_with_audio: '0.40', duration_seconds_without_audio: '0.20' } },
        // $1.00 a clip: $2.00 of credit.
        { id: 'test/dollar', supported_durations: [5], supported_resolutions: ['720p'], pricing_skus: { cents_per_second_output: '20' } }] });
      if (url === '/models') return send(200, { data: [
        { id: 'deepseek/deepseek-v4.1-flash-1017', pricing: { prompt: '0.00000015', completion: '0.0000006',
          overrides: [{ utc_days: ['monday'], prompt: '0.0000003', completion: '0.0000012' }] }, top_provider: { max_completion_tokens: 393216 } }] });
      if (url.startsWith('/images/models/') && url.endsWith('/endpoints')) return send(200, { data: { endpoints: [
        { pricing: [{ billable: 'output_image', unit: 'token', cost_usd: 0.000066 }] }] } });
      if (url === '/images/models') return send(200, { data: [
        { id: 'google/gemini-3.1-flash-image', supported_parameters: { aspect_ratio: { type: 'enum', values: ['1:1'] } } }] });
      // Key management, with the management key.
      if (url.startsWith('/keys')) {
        if (req.headers.authorization !== 'Bearer mgmt-key') return send(401, { error: { message: 'bad key' } });
        if (req.method === 'POST') {
          const id = `hash${keys.size + 1}`;
          keys.set(id, { key: `sk-or-${id}`, limit: body.limit ?? null, usage: 0 });
          return send(201, { data: { hash: id }, key: `sk-or-${id}` });
        }
        const key = keys.get(url.split('/')[2]!);
        if (!key) return send(404, { error: { message: 'not found' } });
        if (req.method === 'PATCH') Object.assign(key, body);
        return send(200, { data: { usage: key.usage, limit: key.limit } });
      }
      // Media, with an inference key: a tavya key spends its usage.
      const spender = [...keys.values()].find((key) => `Bearer ${key.key}` === req.headers.authorization);
      if (!spender && req.headers.authorization !== 'Bearer sk-or-own') return send(401, { error: { message: 'bad key' } });
      if (refuse) { const r = refuse; refuse = undefined; return send(r.status, { error: { message: r.message, code: r.status } }); }
      if (req.method === 'POST' && url === '/images') {
        if (spender) spender.usage += 0.04 * (body.n ?? 1);
        return send(200, { created: 0, data: Array.from({ length: body.n ?? 1 }, () => ({ b64_json: imageBytes.toString('base64'), media_type: 'image/png' })),
          usage: { cost: 0.04 * (body.n ?? 1) } });
      }
      if (req.method === 'POST' && url === '/chat/completions' && /lyria/.test(body.model)) {
        // As OpenRouter answers: no endpoint matches zero data retention (Lyria's one provider has none); audio comes only streamed.
        if (body.provider?.zdr) return send(404, { error: { code: 404, message: 'No endpoints found matching your data policy (Zero data retention). Configure: https://openrouter.ai/settings/privacy' } });
        if (!body.stream || !body.modalities?.includes('audio')) return send(400, { error: { message: 'audio output requires stream and modalities' } });
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunk = (value: unknown) => res.write(`data: ${JSON.stringify(value)}\n\n`);
        chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: '<instrumental>' } }] });
        res.write(': OPENROUTER PROCESSING\n\n');
        if (musicFails) { chunk({ error: { message: 'The model produced no audio' }, choices: [{ index: 0, delta: {}, finish_reason: 'error' }] }); return res.end(); }
        // Each chunk is its own base64 (decoding the joined text would corrupt it at a chunk's padding).
        for (const part of [MP3.subarray(0, 4), MP3.subarray(4)]) chunk({ choices: [{ index: 0, delta: { audio: { data: part.toString('base64') } } }] });
        if (spender) spender.usage += 0.1;
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { cost: 0.1 } });
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      if (req.method === 'POST' && url === '/chat/completions') {
        if (spender) spender.usage += 0.0001;
        return send(200, { choices: [{ message: { content: chatReply }, finish_reason: 'stop' }], usage: { cost: 0.0001 } });
      }
      if (req.method === 'POST' && url === '/audio/speech') {
        if (spender) spender.usage += 0.001;
        res.writeHead(200, { 'content-type': 'audio/mpeg', 'x-generation-id': 'gen-tts-1' });
        return res.end(MP3);
      }
      if (req.method === 'POST' && url === '/videos') {
        const id = `gen-vid-${jobs.size + 1}`;
        jobs.set(id, { status: 'pending', polls: 0, cost: 0.3 });
        return send(202, { id, polling_url: `/api/v1/videos/${id}`, status: 'pending' });
      }
      const video = url.match(/^\/videos\/([^/?]+)(\/content)?/);
      if (video && req.method === 'GET') {
        const job = jobs.get(video[1]!);
        if (!job) return send(404, { error: { message: 'not found' } });
        if (video[2]) { res.writeHead(200, { 'content-type': 'video/mp4' }); return res.end(videoBytes); }
        // Rendered on its second poll.
        if (++job.polls >= 2 && job.status !== 'completed') { job.status = 'completed'; if (spender) spender.usage += job.cost; }
        return send(200, { id: video[1], status: job.status,
          ...(job.status === 'completed' ? { unsigned_urls: [`/videos/${video[1]}/content?index=0`], usage: { cost: job.cost } } : {}) });
      }
      send(404, { error: { message: `no route ${req.method} ${url}` } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  process.env.KARMAX_OPENROUTER_API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { delete process.env.KARMAX_OPENROUTER_API_URL; await new Promise((resolve) => server.close(resolve)); });

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  keys.clear(); jobs.clear(); calls.length = 0; refuse = undefined; imageBytes = PNG; videoBytes = MP4; chatReply = 'Four.'; musicFails = false; resetMediaCaches(); resetQuoteCache();
});

const T = Date.now();

async function fixture(options: { hosted?: boolean; included?: boolean; credit?: boolean; ownKey?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-media-'));
  const store = await Store.create(':memory:', { hosted: options.hosted ?? true });
  cleanups.push(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const broker = new CredentialBroker(new Vault(dir));
  const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
  if (options.included !== false) await saveIncludedModel(store, broker, { managementKey: 'mgmt-key' });
  if (options.credit !== false) await startComputeTrial(store, organization.id, 'owner', T - 1000);
  if (options.ownKey) await broker.registerHandle(`openrouter:${organization.id}:main`, 'sk-or-own', organizationScope(organization.id));
  return { store, broker, organization, deps: { store, broker } };
}

const mediaCalls = () => calls.filter((call) => !call.path.startsWith('/keys') && !call.path.startsWith('/models') && !call.path.startsWith('/videos/models')
  && !call.path.startsWith('/images/models'));

describe('media requests', () => {
  it('are checked before anything is spent', () => {
    expect(() => parseMediaRequest({ kind: 'sculpture', prompt: 'x' })).toThrow(/kind must be one of text, image, video, speech, music/);
    expect(() => parseMediaRequest({ kind: 'text', prompt: 'x', effort: 'max' })).toThrow(/effort must be/);
    expect(() => parseMediaRequest({ kind: 'image', prompt: '  ' })).toThrow(/prompt is required/);
    expect(() => parseMediaRequest({ kind: 'image', prompt: 'x', model: 'not a model' })).toThrow(/OpenRouter model id/);
    expect(() => parseMediaRequest({ kind: 'image', prompt: 'x', count: 11 })).toThrow(/count must be an integer from 1 to 10/);
    expect(() => parseMediaRequest({ kind: 'speech', prompt: 'x', format: 'ogg' })).toThrow(/mp3 or pcm/);
    expect(() => parseMediaRequest({ kind: 'video', prompt: 'x', references: [{ url: 'file:///etc/passwd' }] })).toThrow(/https: or base64 data: URL/);
    expect(() => parseMediaRequest({ kind: 'video', prompt: 'x', references: [{ url: 'https://a.example/x.png', role: 'middle' }] })).toThrow(/first_frame, last_frame or reference/);
    expect(parseMediaRequest({ kind: 'video', prompt: ' a cat ', duration: '5', audio: false, model: '',
      references: ['https://a.example/x.png', { url: 'data:image/png;base64,AAAA', role: 'last_frame' }] })).toEqual({
      kind: 'video', prompt: 'a cat', duration: 5, audio: false,
      references: [{ url: 'https://a.example/x.png' }, { url: 'data:image/png;base64,AAAA', role: 'last_frame' }] });
  });
});

describe('media generation', () => {
  it('makes an image on the organization\'s credit, through its key on tavya\'s account, and books what it cost', async () => {
    const f = await fixture();
    const result = await generateMedia(f.deps, f.organization.id, { kind: 'image', prompt: 'a red circle', aspectRatio: '1:1', count: 2 },
      { taskId: 'task_1', projectId: 'proj_1' });
    expect(result).toMatchObject({ kind: 'image', model: MEDIA_DEFAULT_MODELS.image, status: 'completed', funding: 'credit', costUsd: 0.08 });
    expect(result.files).toEqual([{ mediaType: 'image/png', base64: PNG.toString('base64') }, { mediaType: 'image/png', base64: PNG.toString('base64') }]);
    const call = mediaCalls()[0]!;
    expect(call).toMatchObject({ method: 'POST', path: '/images', auth: 'Bearer sk-or-hash1',
      body: { model: MEDIA_DEFAULT_MODELS.image, prompt: 'a red circle', aspect_ratio: '1:1', n: 2, provider: { data_collection: 'deny' } } });
    // $0.08 at OpenRouter's prices is $0.16 of credit, booked to the task.
    const credit = await computeCredit(f.store, f.organization.id);
    expect(credit.byProvider).toEqual([{ provider: 'openrouter', usedMicros: 160_000, seconds: 0 }]);
  });

  it('makes speech in the model\'s first voice unless one is named', async () => {
    const f = await fixture();
    const result = await generateMedia(f.deps, f.organization.id, { kind: 'speech', prompt: 'Hello from tavya.' });
    expect(result).toMatchObject({ status: 'completed', model: 'elevenlabs/eleven-flash-v2.5', files: [{ mediaType: 'audio/mpeg', base64: MP3.toString('base64') }] });
    expect(mediaCalls()[0]).toMatchObject({ path: '/audio/speech', body: { input: 'Hello from tavya.', voice: 'george', response_format: 'mp3' } });
    await generateMedia(f.deps, f.organization.id, { kind: 'speech', prompt: 'Hi', voice: 'sarah', format: 'pcm' });
    expect(mediaCalls()[1]!.body).toMatchObject({ voice: 'sarah', response_format: 'pcm' });
  });

  it('starts a video, reports it rendering, then completed with its bytes; frames and references go where OpenRouter wants them', async () => {
    const f = await fixture();
    const started = await generateMedia(f.deps, f.organization.id, { kind: 'video', prompt: 'the flower sways', duration: 5,
      references: [{ url: 'https://a.example/first.png', role: 'first_frame' }, { url: 'https://a.example/style.png' }] }, { taskId: 'task_v' });
    expect(started).toMatchObject({ kind: 'video', status: 'pending', jobId: 'gen-vid-1', model: MEDIA_DEFAULT_MODELS.video });
    expect(mediaCalls()[0]!.body).toMatchObject({ duration: 5,
      frame_images: [{ type: 'image_url', image_url: { url: 'https://a.example/first.png' }, frame_type: 'first_frame' }],
      input_references: [{ type: 'image_url', image_url: { url: 'https://a.example/style.png' } }] });
    expect(await mediaJob(f.deps, f.organization.id, 'gen-vid-1')).toMatchObject({ status: 'pending' });
    const done = await mediaJob(f.deps, f.organization.id, 'gen-vid-1', { content: true });
    expect(done).toMatchObject({ status: 'completed', costUsd: 0.3, outputs: 1, files: [{ mediaType: 'video/mp4', base64: MP4.toString('base64') }] });
    expect(Buffer.from(await (await mediaJobContent(f.deps, f.organization.id, 'gen-vid-1')).arrayBuffer())).toEqual(MP4);
    expect((await computeCredit(f.store, f.organization.id)).byProvider).toEqual([{ provider: 'openrouter', usedMicros: 600_000, seconds: 0 }]);
    // Another organization cannot see the job.
    const other = await f.store.createOrganization({ name: 'Other', ownerUserId: 'owner' });
    await startComputeTrial(f.store, other.id, 'owner', T - 1000);
    await expect(mediaJob(f.deps, other.id, 'gen-vid-1')).rejects.toMatchObject({ name: 'GenerationRequestError', status: 404 });
    await expect(mediaJobContent(f.deps, other.id, 'gen-vid-1')).rejects.toBeInstanceOf(MediaRequestError);
  });

  it('uses the organization\'s own OpenRouter key first, books nothing on the credit, and works where tavya offers no included model', async () => {
    const f = await fixture({ ownKey: true, credit: false });
    const result = await generateMedia(f.deps, f.organization.id, { kind: 'image', prompt: 'x' });
    expect(result.funding).toBe('own');
    expect(mediaCalls()[0]!.auth).toBe('Bearer sk-or-own');
    // Its own OpenRouter account's settings apply: tavya adds no routing of its own…
    expect(mediaCalls()[0]!.body.provider).toBeUndefined();
    expect(keys.size).toBe(0);
    // …except zero data retention, when the organization asked for it.
    await setZeroDataRetention(f.store, f.organization.id, true);
    await generateMedia(f.deps, f.organization.id, { kind: 'image', prompt: 'x' });
    expect(mediaCalls()[1]!.body.provider).toEqual({ zdr: true });
    const self = await fixture({ hosted: false, included: false, credit: false, ownKey: true });
    expect((await generateMedia(self.deps, self.organization.id, { kind: 'image', prompt: 'x' })).funding).toBe('own');
  });

  it('says what is missing when nothing can pay, and waits as Out of compute when the credit is spent', async () => {
    const none = await fixture({ included: false, credit: false });
    await expect(generateMedia(none.deps, none.organization.id, { kind: 'image', prompt: 'x' }))
      .rejects.toThrow(MediaUnavailable);
    const broke = await fixture({ credit: false });
    const spent = await generateMedia(broke.deps, broke.organization.id, { kind: 'image', prompt: 'x' }).catch((error) => error);
    expect(spent).toBeInstanceOf(ComputeCreditExhausted);
    // The agent is told where its people add credits, so it can pass the link on.
    expect(spent.message).toMatch(/^Out of credits: .*Plan & billing \(\S*\/settings#settings-plan\)/);
    expect(mediaCalls()).toHaveLength(0);
    // OpenRouter refuses for money while the organization's credit is there:
    // tavya's own OpenRouter balance ran out, not the customer's credit.
    const f = await fixture();
    refuse = { status: 402, message: 'Insufficient credits' };
    const refused = await generateMedia(f.deps, f.organization.id, { kind: 'image', prompt: 'x' }).catch((error) => error);
    expect(refused).toBeInstanceOf(MediaUnavailable);
    expect(refused.message).toMatch(/OpenRouter balance has run out, not your credit: nothing was charged/);
    expect((await computeCredit(f.store, f.organization.id)).heldMicros).toBe(0);
    refuse = { status: 400, message: 'duration must be one of 4, 5' };
    await expect(generateMedia(f.deps, f.organization.id, { kind: 'video', prompt: 'x', duration: 9 }))
      .rejects.toThrow(/OpenRouter: duration must be one of 4, 5/);
  });

  it('lists each kind\'s models with what they support and cost, marking the default', async () => {
    expect((await mediaModels('video')).filter((model) => model.id === 'bytedance/seedance-2.0-fast')).toEqual([{ id: 'bytedance/seedance-2.0-fast', pricing: { video_tokens: '0.0000042' },
      durations: [4, 5], resolutions: ['480p'], default: true }]);
    expect((await mediaModels('speech'))[0]).toMatchObject({ voices: ['george', 'sarah'], default: true });
    expect((await mediaModels('image'))[0]).toMatchObject({ parameters: { aspect_ratio: { values: ['1:1'] } }, default: true });
  });
});

describe('the generate tool', () => {
  const tool = (world: World, platformRequest: (method: string, path: string, body?: any) => Promise<unknown>,
    platformDownload?: (path: string) => Promise<{ mediaType: string; bytes?: number; body: AsyncIterable<Uint8Array> }>) =>
    platformToolHandlers(world as any, { platformRequest, platformDownload, emit: () => {} } as any).generate!;

  it('is a turn-local tool that needs connection:use, offered on tavya\'s /mcp too', () => {
    expect(SDK_CONTROL_TOOL_NAMES.has('generate')).toBe(true);
    expect(TOOL_SCHEMAS.find((schema) => schema.name === 'generate')?.parameters.required).toEqual(['organization_id', 'kind']);
    expect(TOOL_CAPABILITY.generate).toBe('connection:use');
    expect(routeCapability('POST', '/api/organizations/org_1/generations')).toBe('connection:use');
    expect(routeCapability('GET', '/api/organizations/org_1/generations/gen-vid-1/content')).toBe('connection:use');
    expect(routeCapability('GET', '/api/generation-models')).toBe('none');
    expect(REMOTE_MCP_TOOLS.has('generate')).toBe(true);
  });

  it('names the files it saves after the path asked for', () => {
    expect(mediaPath('assets/hero.png', 'image/png', 0, 1)).toBe('assets/hero.png');
    expect(mediaPath('assets/hero', 'image/webp', 0, 1)).toBe('assets/hero.webp');
    expect(mediaPath('assets/hero.png', 'image/png', 2, 3)).toBe('assets/hero-3.png');
    expect(mediaPath('out.d/voice', 'audio/mpeg', 0, 1)).toBe('out.d/voice.mp3');
  });

  it('saves images into the world, sending input images from it as data URLs', async () => {
    const world = await new MemoryWorldProvider().create({ taskId: 'media-images', base: 'main' });
    await world.writeFile('in/logo.png', 'PNGDATA');
    const requests: any[] = [];
    const result = JSON.parse(await tool(world, async (method, requestPath, body) => {
      requests.push({ method, requestPath, body });
      return { status: 'completed', model: 'm/x', costUsd: 0.04, funding: 'credit',
        files: [{ mediaType: 'image/png', base64: PNG.toString('base64') }, { mediaType: 'image/png', base64: PNG.toString('base64') }] };
    })({ organization_id: 'org_1', kind: 'image', prompt: 'edit it', path: 'out/pic.png', count: 2,
      references: [{ path: 'in/logo.png' }, { url: 'https://a.example/b.png' }] }));
    expect(result).toEqual({ status: 'completed', model: 'm/x', costUsd: 0.04, paidFrom: 'credit', saved: ['out/pic.png', 'out/pic-2.png'] });
    expect(await world.readFileBuffer('out/pic-2.png')).toEqual(PNG);
    expect(requests[0]).toMatchObject({ method: 'POST', requestPath: '/api/organizations/org_1/generations', body: { kind: 'image', count: 2,
      references: [{ url: `data:image/png;base64,${Buffer.from('PNGDATA').toString('base64')}` }, { url: 'https://a.example/b.png' }] } });
  });

  it('waits for a video and saves it, or hands back its job to collect later', async () => {
    process.env.KARMAX_MEDIA_POLL_MS = '1';
    cleanups.push(() => { delete process.env.KARMAX_MEDIA_POLL_MS; });
    const world = await new MemoryWorldProvider().create({ taskId: 'media-video', base: 'main' });
    let polls = 0;
    const request = async (method: string, requestPath: string) => {
      if (method === 'POST') return { status: 'pending', jobId: 'gen-vid-9', model: 'v/x', funding: 'credit' };
      // Its status only: the clip itself never rides in JSON.
      expect(requestPath).toBe('/api/organizations/org_1/generations/gen-vid-9');
      return ++polls < 3 ? { status: 'in_progress', jobId: 'gen-vid-9', model: 'v/x' }
        : { status: 'completed', jobId: 'gen-vid-9', model: 'v/x', costUsd: 0.3, outputs: 1 };
    };
    const downloads: string[] = [];
    const download = async (requestPath: string) => {
      downloads.push(requestPath);
      return { mediaType: 'video/mp4', bytes: MP4.length, body: (async function* () { yield MP4.subarray(0, 5); yield MP4.subarray(5); })() };
    };
    expect(JSON.parse(await tool(world, request, download)({ organization_id: 'org_1', kind: 'video', prompt: 'p', path: 'clip' })))
      .toMatchObject({ status: 'completed', saved: ['clip.mp4'], costUsd: 0.3 });
    expect(await world.readFileBuffer('clip.mp4')).toEqual(MP4);
    expect(downloads).toEqual(['/api/organizations/org_1/generations/gen-vid-9/content?index=0']);
    polls = 0;
    expect(JSON.parse(await tool(world, request, download)({ organization_id: 'org_1', kind: 'video', prompt: 'p', path: 'clip2.mp4', wait_minutes: 0 })))
      .toMatchObject({ status: 'pending', job_id: 'gen-vid-9', next: expect.stringMatching(/call generate again with this job_id/) });
    expect(JSON.parse(await tool(world, request, download)({ organization_id: 'org_1', job_id: 'gen-vid-9', path: 'clip2.mp4' })))
      .toMatchObject({ status: 'completed', saved: ['clip2.mp4'] });
    // A download cut short leaves nothing behind, and says how to collect it again.
    const cut = async () => ({ mediaType: 'video/mp4', bytes: MP4.length + 10, body: (async function* () { yield MP4; })() });
    await expect(tool(world, request, cut)({ organization_id: 'org_1', job_id: 'gen-vid-9', path: 'clip3.mp4' }))
      .rejects.toThrow(/clip3\.mp4 was not saved \(received 19 of 29 bytes\): call generate again with job_id gen-vid-9/);
    await expect(world.readFileBuffer('clip3.mp4')).rejects.toThrow();
  });
});

describe('generate on tavya\'s /mcp', () => {
  it('answers with the image or audio itself, and a video\'s download address once rendered', async () => {
    const answers: Record<string, unknown> = {
      'POST /api/organizations/org_1/generations': { status: 'completed', kind: 'image', model: 'm/x', files: [{ mediaType: 'image/png', base64: 'AAAA' }] },
      'GET /api/organizations/org_1/generations/gen-vid-1': { status: 'completed', kind: 'video', jobId: 'gen-vid-1', outputs: 1 },
    };
    const ops = { platformRequest: async (method: string, requestPath: string) => answers[`${method} ${requestPath}`] } as unknown as PlatformOps;
    const server = createPlatformMcpServer(ops, { tools: REMOTE_MCP_TOOLS });
    const handler = (server as any)._registeredTools.generate.handler ?? (server as any)._registeredTools.generate.callback;
    const image = await handler({ organizationId: 'org_1', kind: 'image', prompt: 'x' }, {});
    expect(image.content[0]).toEqual({ type: 'image', data: 'AAAA', mimeType: 'image/png' });
    expect(JSON.parse(image.content[1].text)).toEqual({ status: 'completed', kind: 'image', model: 'm/x' });
    const video = await handler({ organizationId: 'org_1', jobId: 'gen-vid-1' }, {});
    expect(JSON.parse(video.content[0].text).downloads).toEqual(['/api/organizations/org_1/generations/gen-vid-1/content?index=0']);
    // Inside a task, karmax_control's tool saves into the world instead.
    expect((createPlatformMcpServer(ops) as any)._registeredTools.generate).toBeUndefined();
  });
});

/** A gateway in front of the OpenRouter stand-in, an organization with its
 * own key, and tokens of a task in it: one able to generate, one not. */
async function mediaGateway() {
  const { Gateway } = await import('../src/gateway/server.js');
  const { KarmaxApi } = await import('../src/platform/api.js');
  const { TokenAuthority } = await import('../src/platform/tokens.js');
  const { KarmaxBus } = await import('../src/contrib/bus.js');
  const { ContributionRegistry } = await import('../src/contrib/registry.js');
  const { Overlays } = await import('../src/store/overlays.js');
  const { WorldRegistry } = await import('../src/world/registry.js');
  const { findFreePortFrom } = await import('../src/util/ports.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'media-gateway-'));
  const store = await Store.create(':memory:');
  const tokens = new TokenAuthority();
  const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
  const org = (await store.createOrganization({ name: 'Team', ownerUserId: 'alice' })).id;
  const otherOrg = (await store.createOrganization({ name: 'Other', ownerUserId: 'eve' })).id;
  const project = (await store.createProject('Project', {}, org)).id;
  const task = await store.createTask({ projectId: project, title: 'Make a video', workflow: 'just-do', workflowVersion: '1.0.0',
    params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'alice' } });
  await broker.registerHandle(`openrouter:${org}:main`, 'sk-or-own', organizationScope(org));
  const mint = async (caps: string[]) => (await tokens.mint({ taskId: task.id, profileId: 'developer', role: 'do', executionId: 'turn',
    executionAttempt: 1, principal: 'user:alice', projectId: project, organizationId: org, ceiling: caps, grantorCaps: caps })).token;
  const agent = await mint(['task:read', 'connection:use']);
  const reader = await mint(['task:read']);
  const client = { workflow: { getHandle: () => ({ signal: async () => {}, query: async () => ({}) }) } } as any;
  const worlds = new WorldRegistry();
  const api = new KarmaxApi({ store, tokens, client, worlds, taskQueue: 'test', contentDir: home });
  const gateway = await Gateway.create({ store, tokens, api, client, worlds, broker,
    bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
    taskQueue: 'test', staticDir: home, agentInfo: { provider: 'mock', reason: 'test' },
    identity: { sessionActive: async () => false, connectOrganizationNames: () => {}, listUsers: () => [], session: async () => undefined } as any,
    authorization: { capabilitiesAsync: async () => [], audit: () => {} } as any });
  const running = await gateway.listen(await findFreePortFrom(49_400));
  cleanups.push(async () => { await running.close(); await store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return { running, store, org, otherOrg, project, task, agent, reader };
}

describe('the media routes', () => {
  it('generate for an agent of the organization with connection:use, stream a video, and refuse anyone else', async () => {
    const { running, store, org, otherOrg, project, task, agent, reader } = await mediaGateway();
    const call = (p: string, token: string, body?: unknown) => fetch(running.url + p, { method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}) });

    const image = await call(`/api/organizations/${org}/generations`, agent, { kind: 'image', prompt: 'a red circle' });
    expect(image.status).toBe(200);
    expect(await image.json()).toMatchObject({ status: 'completed', funding: 'own', files: [{ mediaType: 'image/png' }] });
    expect((await call(`/api/organizations/${org}/generations`, agent, { kind: 'image', prompt: '' })).status).toBe(400);
    expect((await call(`/api/organizations/${org}/generations`, reader, { kind: 'image', prompt: 'x' })).status).toBe(403);
    expect((await call(`/api/organizations/${otherOrg}/generations`, agent, { kind: 'image', prompt: 'x' })).status).toBe(404);

    const started = await call(`/api/organizations/${org}/generations`, agent, { kind: 'video', prompt: 'the flower sways' });
    expect(started.status).toBe(202);
    const { jobId } = await started.json() as { jobId: string };
    expect(JSON.parse((await store.kvGet(`generation-job:${jobId}`))!)).toMatchObject({ organizationId: org, taskId: task.id, projectId: project });
    expect(await (await call(`/api/organizations/${org}/generations/${jobId}`, agent)).json()).toMatchObject({ status: 'pending' });
    expect(await (await call(`/api/organizations/${org}/generations/${jobId}`, agent)).json()).toMatchObject({ status: 'completed', outputs: 1 });
    const content = await call(`/api/organizations/${org}/generations/${jobId}/content?index=0`, agent);
    expect(content.headers.get('content-type')).toBe('video/mp4');
    expect(Buffer.from(await content.arrayBuffer())).toEqual(MP4);
    expect((await call(`/api/organizations/${org}/generations/gen-vid-404`, agent)).status).toBe(404);
    const models = await fetch(`${running.url}/api/generation-models?kind=speech`, { headers: { authorization: `Bearer ${reader}` } });
    expect(await models.json()).toMatchObject({ kind: 'speech', models: [{ id: 'elevenlabs/eleven-flash-v2.5' }] });
  });
});

// #1396: a 1080p clip (3–8 MB) and a PNG reference over ~1.4 MB never got
// through, because both rode inside JSON capped at 2 MiB each way.
describe('generate with media larger than a JSON answer', () => {
  /** The agent's tool exactly as a turn gets it: the gateway reached with the turn's token. */
  const turnTool = (world: World, token: string) => platformToolHandlers(world as any,
    { ...turnPlatformAccess({ token }), emit: () => {} } as any).generate!;
  const large = (bytes: number, head: string) => Buffer.concat([Buffer.from(head), crypto.randomBytes(bytes - head.length)]);

  it('saves a video over 2 MiB byte-exact into the world', async () => {
    process.env.KARMAX_MEDIA_POLL_MS = '1';
    const { running, org, agent } = await mediaGateway();
    process.env.KARMAX_GATEWAY_URL = running.url;
    cleanups.push(() => { delete process.env.KARMAX_MEDIA_POLL_MS; delete process.env.KARMAX_GATEWAY_URL; });
    videoBytes = large(6 * 1024 * 1024 + 123, 'ftypmp4');
    const world = await new MemoryWorldProvider().create({ taskId: 'media-large-video', base: 'main' });
    const result = JSON.parse(await turnTool(world, agent)({ organization_id: org, kind: 'video', prompt: 'a 1080p clip', path: 'clips/one.mp4' }));
    expect(result).toMatchObject({ status: 'completed', saved: ['clips/one.mp4'] });
    const saved = await world.readFileBuffer('clips/one.mp4');
    expect(saved.length).toBe(videoBytes.length);
    expect(saved.equals(videoBytes)).toBe(true);
    // Collected later by its job id, the same.
    const job = [...jobs.keys()][0]!;
    expect(JSON.parse(await turnTool(world, agent)({ organization_id: org, job_id: job, path: 'clips/again' })))
      .toMatchObject({ status: 'completed', saved: ['clips/again.mp4'] });
    expect((await world.readFileBuffer('clips/again.mp4')).equals(videoBytes)).toBe(true);
  });

  it('saves an image over 2 MiB, and accepts a 5 MB PNG reference', async () => {
    const { running, org, agent } = await mediaGateway();
    process.env.KARMAX_GATEWAY_URL = running.url;
    cleanups.push(() => { delete process.env.KARMAX_GATEWAY_URL; });
    imageBytes = large(3 * 1024 * 1024 + 7, '\x89PNG');
    const reference = large(5_000_000, '\x89PNG');
    const world = await new MemoryWorldProvider().create({ taskId: 'media-large-image', base: 'main' });
    await world.writeFileBuffer!('in/board.png', reference);
    const result = JSON.parse(await turnTool(world, agent)({ organization_id: org, kind: 'image', prompt: 'follow the board',
      path: 'out/poster.png', references: [{ path: 'in/board.png' }] }));
    expect(result).toMatchObject({ status: 'completed', saved: ['out/poster.png'] });
    expect((await world.readFileBuffer('out/poster.png')).equals(imageBytes)).toBe(true);
    const sent = calls.find((call) => call.method === 'POST' && call.path === '/images')!.body;
    expect(sent.input_references).toEqual([{ type: 'image_url', image_url: { url: `data:image/png;base64,${reference.toString('base64')}` } }]);
    // Above the request limit, the gateway says what to do instead.
    const tooLarge = await fetch(`${running.url}/api/organizations/${org}/generations`, { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${agent}` },
      body: JSON.stringify({ kind: 'image', prompt: 'x', references: [{ url: `data:image/png;base64,${crypto.randomBytes(30_000_000).toString('base64')}` }] }) });
    expect(tooLarge.status).toBe(413);
    expect((await tooLarge.json() as { error: string }).error).toMatch(/larger than 32 MiB: send fewer or smaller reference images/);
  });
});

describe('quotes from OpenRouter\'s price lists', () => {
  it('prices a video per second at its resolution, per video token, per megapixel, with minimums and input images, at the longest when no duration is given', () => {
    // The live run of 2026-11-16: $0.015 charged.
    expect(quoteVideo({ supported_durations: [3, 5], supported_resolutions: ['480p', '720p'],
      pricing_skus: { cents_per_video_output_second_480p: '0.5', cents_per_video_output_second_720p: '1' } },
    { prompt: 'x', duration: 3, resolution: '480p' })).toEqual({ usd: 0.015, basis: 'price-list' });
    // Unsure of audio and resolution: the dearest SKU that may apply, at the longest duration.
    const veo = { supported_durations: [4, 6, 8], supported_resolutions: ['720p', '1080p', '4K'],
      pricing_skus: { duration_seconds_with_audio: '0.40', duration_seconds_with_audio_4k: '0.60', duration_seconds_without_audio: '0.20' } };
    expect(quoteVideo(veo, { prompt: 'x' }).usd).toBeCloseTo(4.8);
    expect(quoteVideo(veo, { prompt: 'x', resolution: '1080p', duration: 4 }).usd).toBeCloseTo(1.6);
    // Seedance: tokens ≈ width × height × 24 fps × seconds / 1024.
    expect(quoteVideo({ supported_durations: [4, 5], supported_resolutions: ['480p', '720p'], pricing_skus: { video_tokens: '0.0000042' } },
      { prompt: 'x', duration: 5, resolution: '720p' }).usd).toBeCloseTo(1280 * 720 * 24 * 5 / 1024 * 0.0000042);
    expect(quoteVideo({ pricing_skus: { cents_per_megapixel_second_precise: '3.5', cents_per_megapixel_second_creative: '5' } },
      { prompt: 'x', duration: 10, resolution: '1080p' }).usd).toBeCloseTo(0.05 * 1920 * 1080 / 1e6 * 10);
    expect(quoteVideo({ pricing_skus: { cents_per_second_output: '28', minimum_cents_per_generation: '56' } }, { prompt: 'x', duration: 1 }).usd).toBeCloseTo(0.56);
    expect(quoteVideo({ supported_durations: [5], pricing_skus: { duration_seconds: '0.13', reference_images: '0.04' } },
      { prompt: 'x', references: 2 }).usd).toBeCloseTo(0.73);
    expect(quoteVideo({ pricing_skus: { something_new: '1' } }, { prompt: 'x' })).toEqual({ usd: QUOTE_CEILING_USD.video, basis: 'ceiling' });
  });

  it('prices images per image at the resolution asked for, or per token at a ceiling of output tokens, at the dearest provider', () => {
    const flux = [{ pricing: [{ billable: 'output_image', unit: 'image', cost_usd: 0.041, variant: '768' },
      { billable: 'output_image', unit: 'image', cost_usd: 0.1, variant: '2k' }] }];
    expect(quoteImage(flux, { prompt: 'x', resolution: '768', count: 2 }).usd).toBeCloseTo(0.082);
    expect(quoteImage(flux, { prompt: 'x' }).usd).toBeCloseTo(0.1);
    // Gemini at 1K: measured $0.067; the quote bounds it.
    const gemini = [{ pricing: [{ billable: 'output_image', unit: 'token', cost_usd: 0.000066 }] }];
    const quoted = quoteImage(gemini, { prompt: 'x', resolution: '1K' }).usd;
    expect(quoted).toBeGreaterThan(0.067);
    expect(quoted).toBeLessThan(0.2);
    expect(quoteImage([...gemini, { pricing: [{ billable: 'output_image', unit: 'image', cost_usd: 0.5 }] }], { prompt: 'x' }).usd).toBe(0.5);
    expect(quoteImage([], { prompt: 'x', count: 3 })).toEqual({ usd: 3 * QUOTE_CEILING_USD.image, basis: 'ceiling' });
  });

  it('prices text at its dearest hour, the reply at max tokens; speech per character and per second', () => {
    const deepseek = { pricing: { prompt: '0.00000015', completion: '0.0000006', overrides: [{ prompt: '0.0000003', completion: '0.0000012' }] },
      top_provider: { max_completion_tokens: 1000 } };
    expect(quoteText(deepseek, { prompt: 'x'.repeat(3000), maxTokens: 5000 }).usd).toBeCloseTo(1000 * 0.0000003 + 1000 * 0.0000012);
    expect(quoteText(undefined, { prompt: 'x' })).toEqual({ usd: QUOTE_CEILING_USD.text, basis: 'ceiling' });
    expect(quoteSpeech({ pricing: { prompt: '0.00004', completion: '0' } }, { prompt: 'x'.repeat(1000) }).usd).toBeCloseTo(0.04);
    expect(quoteSpeech({ pricing: { prompt: '0', completion: '0.0025' } }, { prompt: 'x'.repeat(100) }).usd).toBeCloseTo(0.025);
  });
});

describe('holding the quote on the credit', () => {
  it('refuses before OpenRouter is called when the credit cannot cover the quote, or the quote is above maxCostUsd', async () => {
    const f = await fixture(); // $5 of credit: $2.50 at OpenRouter's prices
    const refused = await generateMedia(f.deps, f.organization.id, { kind: 'video', model: 'google/veo-3.1', prompt: 'x' }).catch((error) => error);
    expect(refused).toBeInstanceOf(ComputeCreditExhausted);
    expect(refused.message).toMatch(/would cost up to \$6\.40 of tavya credits; \$5\.00 is left\. .*Plan & billing \(\/acme\/settings#settings-plan\)\.$/);
    await expect(generateMedia(f.deps, f.organization.id, { kind: 'video', model: 'test/dollar', prompt: 'x', maxCostUsd: 0.5 }))
      .rejects.toThrow(/may cost up to \$1\.000, above maxCostUsd \$0\.5/);
    expect(mediaCalls()).toHaveLength(0);
    expect((await computeCredit(f.store, f.organization.id)).heldMicros).toBe(0);
  });

  it('holds each running video\'s quote so several cannot together spend past the credit, and settles each at its cost', async () => {
    const f = await fixture();
    const first = await generateMedia(f.deps, f.organization.id, { kind: 'video', model: 'test/dollar', prompt: 'a' }, { taskId: 'task_1' });
    expect(first).toMatchObject({ quoteUsd: 1, quoteBasis: 'price-list', status: 'pending' });
    await generateMedia(f.deps, f.organization.id, { kind: 'video', model: 'test/dollar', prompt: 'b' });
    expect((await computeCredit(f.store, f.organization.id)).heldMicros).toBe(4_000_000);
    // The key's limit leaves room for what is held: OpenRouter must not refuse the held videos.
    expect([...keys.values()][0]!.limit).toBe(2.5);
    await expect(generateMedia(f.deps, f.organization.id, { kind: 'video', model: 'test/dollar', prompt: 'c' })).rejects.toBeInstanceOf(ComputeCreditExhausted);
    expect(mediaCalls().filter((call) => call.path === '/videos')).toHaveLength(2);
    // The first finishes ($0.30: $0.60 of credit): its hold gives way to what it cost.
    await mediaJob(f.deps, f.organization.id, first.jobId!);
    expect(await mediaJob(f.deps, f.organization.id, first.jobId!)).toMatchObject({ status: 'completed', costUsd: 0.3, quoteUsd: 1 });
    const credit = await computeCredit(f.store, f.organization.id);
    expect(credit).toMatchObject({ usedMicros: 600_000, heldMicros: 2_000_000, availableMicros: 2_400_000 });
    expect(await generateMedia(f.deps, f.organization.id, { kind: 'video', model: 'test/dollar', prompt: 'c' })).toMatchObject({ status: 'pending' });
  });

  it('holds an image, speech or text only while it runs, and releases the hold when OpenRouter refuses', async () => {
    const f = await fixture();
    expect(await generateMedia(f.deps, f.organization.id, { kind: 'image', prompt: 'x' })).toMatchObject({ quoteBasis: 'price-list' });
    expect((await computeCredit(f.store, f.organization.id)).heldMicros).toBe(0);
    refuse = { status: 400, message: 'bad prompt' };
    await expect(generateMedia(f.deps, f.organization.id, { kind: 'image', prompt: 'x' })).rejects.toThrow(/bad prompt/);
    refuse = { status: 400, message: 'bad video' };
    await expect(generateMedia(f.deps, f.organization.id, { kind: 'video', model: 'test/dollar', prompt: 'x' })).rejects.toThrow(/bad video/);
    expect((await computeCredit(f.store, f.organization.id)).heldMicros).toBe(0);
  });

  it('holds nothing on the organization\'s own key, but still applies maxCostUsd', async () => {
    const f = await fixture({ ownKey: true, credit: false });
    expect(await generateMedia(f.deps, f.organization.id, { kind: 'video', model: 'google/veo-3.1', prompt: 'x' })).toMatchObject({ funding: 'own', quoteUsd: 3.2 });
    await expect(generateMedia(f.deps, f.organization.id, { kind: 'video', model: 'google/veo-3.1', prompt: 'x', maxCostUsd: 1 })).rejects.toThrow(/above maxCostUsd/);
  });
});

// tavya-error 4df2b63d71525784 (2026-12-23): with fal.ai and Unifically empty,
// an agent tried OpenRouter's music models (Lyria) and got "No endpoints found
// matching your data policy (Zero data retention)": its only way to them was
// kind text, which asks for ZDR (Lyria's one provider has none) and keeps only
// the reply's text, never its audio.
describe('music', () => {
  it('makes music on an audio model, streamed through chat completions with no training on it, and books what it cost', async () => {
    const f = await fixture();
    const result = await generateMedia(f.deps, f.organization.id, { kind: 'music', prompt: 'a calm piano loop' }, { taskId: 'task_m' });
    expect(result).toMatchObject({ kind: 'music', model: MEDIA_DEFAULT_MODELS.music, status: 'completed', funding: 'credit', costUsd: 0.1,
      quoteUsd: 0.1, quoteBasis: 'price-list', output: { text: '<instrumental>' }, files: [{ mediaType: 'audio/mpeg', base64: MP3.toString('base64') }] });
    expect(result.text).toBeUndefined();
    expect(mediaCalls()[0]).toMatchObject({ path: '/chat/completions', body: { model: 'google/lyria-4', stream: true, modalities: ['audio', 'text'],
      provider: { data_collection: 'deny' }, messages: [{ role: 'user', content: 'a calm piano loop' }] } });
    expect(mediaCalls()[0]!.body.provider.zdr).toBeUndefined();
    const credit = await computeCredit(f.store, f.organization.id);
    expect(credit.byProvider).toEqual([{ provider: 'openrouter', usedMicros: 200_000, seconds: 0 }]);
    expect(credit.heldMicros).toBe(0);
  });

  // The owner, 2026-12-23: tavya itself must not require zero data retention;
  // an organization may ask for it (Settings → Agents), and then Lyria is refused, saying why.
  it('is refused, naming the setting, where the organization asked for zero data retention', async () => {
    const f = await fixture();
    await setZeroDataRetention(f.store, f.organization.id, true);
    const refused = await generateMedia(f.deps, f.organization.id, { kind: 'music', prompt: 'a calm piano loop' }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(MediaRequestError);
    expect((refused as Error).message).toMatch(/^No provider of google\/lyria-4 offers zero data retention, which this organization requires \(Settings → Agents → Zero data retention\): choose another model, or turn the setting off \(OpenRouter: No endpoints found matching your data policy/);
    expect(mediaCalls()[0]!.body.provider).toEqual({ data_collection: 'deny', zdr: true });
    // Asked as text it says the same, not "use kind music".
    await expect(generateMedia(f.deps, f.organization.id, { kind: 'text', prompt: 'a song', model: 'google/lyria-4' }))
      .rejects.toThrow(/No provider of google\/lyria-4 offers zero data retention/);
    expect((await computeCredit(f.store, f.organization.id)).heldMicros).toBe(0);
  });

  it('fails a stream that breaks off, releasing the hold', async () => {
    const f = await fixture();
    musicFails = true;
    await expect(generateMedia(f.deps, f.organization.id, { kind: 'music', prompt: 'x', model: 'google/lyria-3-pro-preview' }))
      .rejects.toThrow(/The model produced no audio/);
    expect((await computeCredit(f.store, f.organization.id)).heldMicros).toBe(0);
  });

  it('lists the audio models, and says to use kind music when text is asked of one', async () => {
    expect((await mediaModels('music')).map((model) => [model.id, model.default ?? false]))
      .toEqual([['google/lyria-4', true], ['google/lyria-3-pro-preview', false]]);
    const f = await fixture();
    await expect(generateMedia(f.deps, f.organization.id, { kind: 'text', prompt: 'a song', model: 'google/lyria-4' }))
      .rejects.toThrow(/google\/lyria-4 makes audio: use kind music/);
  });

  it('is saved into the world by the tool, with what the model said beside it', async () => {
    const world = await new MemoryWorldProvider().create({ taskId: 'generate-music', base: 'main' });
    const handler = platformToolHandlers(world as any, { platformRequest: async () => ({ status: 'completed', kind: 'music', model: 'google/lyria-4',
      costUsd: 0.1, funding: 'credit', output: { text: '[Verse] …' }, files: [{ mediaType: 'audio/mpeg', base64: MP3.toString('base64') }] }), emit: () => {} } as any).generate!;
    expect(JSON.parse(await handler({ organization_id: 'org_1', kind: 'music', prompt: 'a song', path: 'audio/theme' })))
      .toMatchObject({ status: 'completed', saved: ['audio/theme.mp3'], output: { text: '[Verse] …' } });
    expect(await world.readFileBuffer('audio/theme.mp3')).toEqual(MP3);
    const schema = TOOL_SCHEMAS.find((entry) => entry.name === 'generate')!;
    expect((schema.parameters.properties as Record<string, { enum?: string[] }>).kind!.enum).toContain('music');
  });
});

describe('text', () => {
  it('asks any OpenRouter model, defaulting to the included model, with the organization\'s routing, and books what it cost', async () => {
    const f = await fixture();
    const result = await generateMedia(f.deps, f.organization.id, { kind: 'text', prompt: 'What is 2 + 2?', system: 'Be brief.', maxTokens: 100, effort: 'low' },
      { taskId: 'task_t' });
    expect(result).toMatchObject({ kind: 'text', model: 'deepseek/deepseek-v4.1-flash-1017', status: 'completed', text: 'Four.', costUsd: 0.0001, funding: 'credit' });
    expect(mediaCalls()[0]).toMatchObject({ path: '/chat/completions', body: { model: 'deepseek/deepseek-v4.1-flash-1017', max_tokens: 100,
      reasoning: { effort: 'low' }, provider: { data_collection: 'deny', quantizations: ['fp8', 'bf16', 'fp16', 'fp32', 'unknown'] },
      messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'What is 2 + 2?' }] } });
    expect((await computeCredit(f.store, f.organization.id)).byProvider).toEqual([{ provider: 'openrouter', usedMicros: 200, seconds: 0 }]);
    // Zero data retention is not tavya's requirement, only the organization's choice.
    expect(mediaCalls()[0]!.body.provider.zdr).toBeUndefined();
    await setZeroDataRetention(f.store, f.organization.id, true);
    await generateMedia(f.deps, f.organization.id, { kind: 'text', prompt: 'Again?' });
    expect(mediaCalls()[1]!.body.provider).toEqual({ data_collection: 'deny', zdr: true, quantizations: ['fp8', 'bf16', 'fp16', 'fp32', 'unknown'] });
  });

  it('answers in the tool result, and saves to path when one is given', async () => {
    const world = await new MemoryWorldProvider().create({ taskId: 'generate-text', base: 'main' });
    const handler = platformToolHandlers(world as any, { platformRequest: async () => ({ status: 'completed', model: 'm/x', text: 'Four.', quoteUsd: 0.01 }),
      emit: () => {} } as any).generate!;
    expect(JSON.parse(await handler({ organization_id: 'org_1', kind: 'text', prompt: '2+2?' }))).toEqual({ status: 'completed', model: 'm/x', quoteUsd: 0.01, text: 'Four.' });
    expect(JSON.parse(await handler({ organization_id: 'org_1', kind: 'text', prompt: '2+2?', path: 'answer.md' })).saved).toEqual(['answer.md']);
    expect(await world.readFile('answer.md')).toBe('Four.');
    await expect(handler({ organization_id: 'org_1', kind: 'image', prompt: 'x' })).rejects.toThrow(/path is required/);
  });
});

// tavya-error 51e958ea22ef12ab (2026-12-23): 13 of the 14 organizations the
// attention judge ran for stayed "no API key for its Explain model" — every one
// of them had tavya's OpenRouter key on its credit, which the judge, reading the
// retired Explain settings and agent account keys only, never considered.
describe('the attention judge', () => {
  /** A follow-up no rule can judge, recorded as a touch. */
  async function touch(f: Awaited<ReturnType<typeof fixture>>) {
    const project = await f.store.createProject('Web', {}, f.organization.id);
    const task = await f.store.createTask({ projectId: project.id, title: 'Copy', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'Copy' } as any });
    const ts = Date.now() - 86_400_000;
    await f.store.appendEvent({ taskId: task.id, type: 'conversation.message', ts, payload: {
      role: 'do', message: { id: 'u1', role: 'user', text: 'Use the blue logo', ts, author: 'user:owner', authorLabel: 'Owner' } } });
    const ledger = new AttentionLedger(f.store);
    await ledger.project();
    return ledger;
  }
  const touches = async (f: Awaited<ReturnType<typeof fixture>>) => touchesBetween(f.store.db, f.organization.id, 0, Number.MAX_SAFE_INTEGER);

  it('judges on the organization\'s key on tavya\'s account, with the organization\'s routing, booked to its credit', async () => {
    const f = await fixture();
    const ledger = await touch(f);
    chatReply = '1 taste 0.7';
    expect(await ledger.judge(attentionJudge(f.deps))).toBe(1);
    expect((await touches(f)).map((t) => [t.cause, t.judgedBy])).toEqual([['taste', 'model']]);
    expect(mediaCalls()[0]).toMatchObject({ path: '/chat/completions', auth: 'Bearer sk-or-hash1',
      body: { model: JUDGE_MODEL, provider: { data_collection: 'deny' }, messages: [{ role: 'system' }, { role: 'user', content: expect.stringMatching(/Use the blue logo/) }] } });
    expect((await computeCredit(f.store, f.organization.id)).byProvider).toEqual([{ provider: 'openrouter', usedMicros: 200, seconds: 0 }]);
    expect(await ledger.judgeStatus(f.organization.id)).toMatchObject({ okAt: expect.any(Number) });
  });

  it('prefers the organization\'s own OpenRouter key, spending no credit', async () => {
    const f = await fixture({ ownKey: true });
    const ledger = await touch(f);
    chatReply = '1 direction 0.6';
    expect(await ledger.judge(attentionJudge(f.deps))).toBe(1);
    expect(mediaCalls()[0]).toMatchObject({ path: '/chat/completions', auth: 'Bearer sk-or-own' });
    expect((await computeCredit(f.store, f.organization.id)).byProvider).toEqual([]);
  });

  it('says calmly when nothing can pay, and holds the organization without a strike against its touches', async () => {
    const f = await fixture({ included: false, credit: false });
    const ledger = await touch(f);
    expect(await ledger.judge(attentionJudge(f.deps))).toBe(0);
    expect(await ledger.judgeStatus(f.organization.id)).toMatchObject({ noKey: true, heldUntil: expect.any(Number),
      error: expect.stringMatching(/OpenRouter API key/) });
    expect((await touches(f)).map((t) => t.judgeTries ?? 0)).toEqual([0]);
    expect(mediaCalls()).toEqual([]);
  });

  it('reads a key OpenRouter refuses, or tavya\'s own balance running out, as an outage of the judge, not of the touches', async () => {
    const f = await fixture({ ownKey: true });
    const ledger = await touch(f);
    refuse = { status: 401, message: 'User not found.' };
    expect(await ledger.judge(attentionJudge(f.deps))).toBe(0);
    const refused = await ledger.judgeStatus(f.organization.id);
    expect(refused).toMatchObject({ error: expect.stringMatching(/User not found/), heldUntil: expect.any(Number) });
    expect(refused.noKey).toBeUndefined();
    expect((await touches(f)).map((t) => t.judgeTries ?? 0)).toEqual([0]);
    // tavya's OpenRouter balance (not the customer's credit) ran out: the operator's to fix, so it is no "no key".
    const g = await fixture();
    const other = await touch(g);
    refuse = { status: 402, message: 'Insufficient credits' };
    expect(await other.judge(attentionJudge(g.deps))).toBe(0);
    const broke = await other.judgeStatus(g.organization.id);
    expect(broke).toMatchObject({ error: expect.stringMatching(/OpenRouter balance has run out/), heldUntil: expect.any(Number) });
    expect(broke.noKey).toBeUndefined();
  });
});
