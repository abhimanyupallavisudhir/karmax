// Live proof of "Fork from here" (src/agent/session-cut.ts): for each harness,
// the real pinned binary, driven by the real adapter through runAgentTurn. A
// word the agent only ever saw in a tool's result must survive the fork (so it
// is the native session, not a transcript), and a code word told to it after
// the cut must not be known to the fork or be anywhere in its session.
// Spends a few cents.
//
//   KARMAX_RUN_LIVE=1 ANTHROPIC_API_KEY=… OPENAI_API_KEY=… npx vitest run tests/fork-at-live.test.ts
//
// With KARMAX_LIVE_FORK_WORLD=e2b (and E2B_API_KEY) each turn runs in an E2B
// sandbox, as on tavya.io: the session is brought back to the host after each
// turn and the cut one placed in the fork's sandbox. Claude Code there signs in
// with a subscription token (KARMAX_LIVE_CLAUDE_TOKEN, `claude setup-token`):
// the gateway rail's local proxy is out of the sandbox's reach.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { makeCoreActivities } from '../src/activities/core.js';
import { AcpAdapter } from '../src/agent/acp.js';
import { ClaudeAdapter } from '../src/agent/claude.js';
import { CodexAdapter } from '../src/agent/codex.js';
import { exportLocalOpenCodeSession } from '../src/agent/fork-at.js';
import { findProviderSession } from '../src/agent/fork.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import { localProviderCli } from '../src/agent/provider-cli.js';
import type { AgentAdapter, TurnInput } from '../src/agent/types.js';
import type { Message, Provider } from '../src/domain/types.js';
import { Store } from '../src/store/db.js';
import { ensureIdentity, git, gitOrThrow } from '../src/world/git.js';
import { WorldRegistry } from '../src/world/registry.js';
import { WorktreeProvider } from '../src/world/worktree.js';
import { E2BWorldProvider } from '../src/world/e2b.js';
import { readHostAcpSession } from '../src/agent/remote-acp.js';
import { liveEnabled } from './helpers/live-gate.js';

const { ANTHROPIC_API_KEY, OPENAI_API_KEY, KARMAX_LIVE_CLAUDE_TOKEN } = process.env;
const CLOUD = process.env.KARMAX_LIVE_FORK_WORLD === 'e2b';
if (CLOUD && !process.env.E2B_API_KEY) throw new Error('KARMAX_LIVE_FORK_WORLD=e2b needs E2B_API_KEY');
const MODELS: Record<string, string> = {
  claude: process.env.KARMAX_LIVE_CLAUDE_MODEL ?? 'claude-haiku-4-5',
  codex: process.env.KARMAX_LIVE_CODEX_MODEL ?? 'gpt-5-mini',
  opencode: process.env.KARMAX_LIVE_OPENCODE_MODEL ?? 'openai/gpt-5.4-mini',
};
/** A made-up word, letters only: asked for a word, a small model may drop digits. */
const word = () => [...crypto.randomBytes(5)].map((byte) => 'BDFGKLMNPRSTVZ'[byte % 14]! + 'AEIOU'[byte % 5]!).join('');
const ASK = 'Use no tools; answer only from this conversation. What word did note.txt hold, and what is the code word you were told? '
  + 'Only a message saying "The code word is ..." tells you one. Write NONE for one you do not know. Answer exactly: file=<word> code=<word>';

describe.skipIf(!liveEnabled())('fork at a message, live', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-fork-at-live-'));
  const saved = { ...process.env };
  let anthropic: http.Server;
  /** What Claude Code sent its model, request by request. */
  const asked: string[] = [];

  beforeAll(async () => {
    // Sessions go to this run's own homes, never the machine's.
    process.env.HOME = path.join(dir, 'home');
    process.env.KARMAX_HOME = path.join(dir, 'karmax');
    process.env.KARMAX_OPENCODE_CMD = localProviderCli('opencode');
    for (const key of ['XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) delete process.env[key];
    for (const home of ['.claude', '.codex']) fs.mkdirSync(path.join(process.env.HOME, home), { recursive: true });
    // Claude Code sends a gateway's key as a bearer token; Anthropic takes an API key as x-api-key.
    anthropic = http.createServer(async (req, res) => {
      const body: Buffer[] = [];
      for await (const chunk of req) body.push(chunk as Buffer);
      asked.push(Buffer.concat(body).toString('utf8'));
      const headers = Object.fromEntries(Object.entries(req.headers)
        .filter(([key]) => !['host', 'authorization', 'content-length', 'connection', 'accept-encoding'].includes(key))) as Record<string, string>;
      const answer = await fetch(`https://api.anthropic.com${req.url}`, { method: req.method!,
        headers: { ...headers, 'x-api-key': ANTHROPIC_API_KEY! }, ...(body.length ? { body: Buffer.concat(body) } : {}) });
      res.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'application/json' });
      if (answer.body) for await (const chunk of answer.body as any) res.write(chunk);
      res.end();
    });
    await new Promise<void>((resolve) => anthropic.listen(0, '127.0.0.1', () => resolve()));
  });
  afterAll(() => {
    anthropic?.close();
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** The harness's own CLI on an API key: Claude Code and Codex through the gateway rail. */
  function adapter(provider: Provider): AgentAdapter {
    const real: AgentAdapter = provider === 'claude' ? new ClaudeAdapter() : provider === 'codex' ? new CodexAdapter() : new AcpAdapter('opencode');
    const auth = (): TurnInput['resolvedAuth'] => provider === 'claude' && CLOUD
      ? { configHome: path.join(os.homedir(), '.claude'), oauthToken: KARMAX_LIVE_CLAUDE_TOKEN! }
      : provider === 'claude'
      ? { configHome: path.join(os.homedir(), '.claude'), gateway: { model: MODELS.claude!, apiKey: ANTHROPIC_API_KEY!,
        baseUrl: `http://127.0.0.1:${(anthropic.address() as AddressInfo).port}` } }
      : provider === 'codex'
        ? { configHome: path.join(os.homedir(), '.codex'), gateway: { model: MODELS.codex!, apiKey: OPENAI_API_KEY!, baseUrl: 'https://api.openai.com/v1' } }
        : { apiKey: OPENAI_API_KEY! };
    return { provider, runTurn: (input, ctx) => real.runTurn({ ...input, resolvedAuth: auth() }, ctx) };
  }

  async function sessionText(provider: Provider, session: string): Promise<string> {
    if (provider === 'opencode') return (CLOUD ? readHostAcpSession('opencode', session) : await exportLocalOpenCodeSession(undefined, session))!.toString();
    const file = findProviderSession({ provider, session, srcHome: path.join(os.homedir(), `.${provider}`) });
    return fs.readFileSync(file!, 'utf8');
  }

  it.each(['claude', 'codex', 'opencode'] as const)('%s remembers what came before the cut, natively, and nothing after it', async (provider) => {
    const key = provider === 'claude' ? (CLOUD ? KARMAX_LIVE_CLAUDE_TOKEN : ANTHROPIC_API_KEY) : OPENAI_API_KEY;
    if (!key) throw new Error(`${provider} needs its API key to run live`);
    const fileWord = word(), codeWord = word();
    const repo = fs.mkdtempSync(path.join(dir, 'repo-'));
    await gitOrThrow(repo, ['init', '-q', '-b', 'main']);
    await ensureIdentity(repo);
    fs.writeFileSync(path.join(repo, 'README.md'), '# live\n');
    await git(repo, ['add', '-A']);
    await git(repo, ['commit', '-q', '-m', 'init']);
    const store = await Store.create(':memory:');
    const project = await store.createProject('Live');
    const worlds = new WorldRegistry();
    worlds.register(new WorktreeProvider(fs.mkdtempSync(path.join(dir, 'worlds-'))));
    if (CLOUD) worlds.register(new E2BWorldProvider());
    const core = makeCoreActivities({ store, worlds, adapters: new Map([[provider, adapter(provider)]]) as any,
      profiles: new ProfileResolver(store, provider) } as any);
    const opened: Array<{ destroy(): Promise<void> }> = [];
    const start = async (title: string, resumeFrom?: object) => {
      const spec = { provider, model: MODELS[provider], effort: 'low', mcpConnections: [], ...(resumeFrom ? { resumeFrom } : {}) };
      const task = await store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.27.0',
        params: { prompt: title, 'agent:do': spec } as any });
      const world = CLOUD ? await worlds.create('e2b', { taskId: task.id, base: 'main' })
        : await worlds.create('worktree', { taskId: task.id, repo, base: 'main', target: 'main' });
      opened.push(world);
      const messages: Message[] = [];
      let session: string | undefined, seen = 0, turns = 0;
      const say = async (id: string, text: string) => {
        messages.push({ id, role: 'user', text, ts: Date.now() });
        const result = await core.runAgentTurn({ taskId: task.id, role: 'do', participant: 'do', agentTurnId: `${task.id}#${turns++}`,
          agentSlotGranted: true, worldHandle: world.handle, messages: [...messages], ...(session ? { session, deliveredMessages: seen } : {}),
          task: { taskId: task.id, projectId: project.id, title, prompt: title, project: {}, workflow: 'software-dev', agents: { do: spec } } } as any) as any;
        session = result.session;
        messages.push({ id: `a${messages.length}`, role: 'agent', text: result.output, ts: Date.now(),
          ...(result.finalActivity ? { sourceActivity: result.finalActivity } : {}) });
        seen = messages.length;
        await store.saveView(task.id, { taskId: task.id, title, workflow: 'software-dev', stage: 'do', status: 'waiting', messages,
          participants: [{ key: 'do', label: 'Agent', role: 'do', state: 'idle', messages: 1 }], state: {}, actions: [] } as any);
        return result.output as string;
      };
      return { task, world, say, messages };
    };
    try {
      const source = await start('Source');
      await source.world.writeFile('note.txt', `${fileWord}\n`);
      const first = await source.say('m0', 'Read the file note.txt in the working directory with a tool. Do not repeat what it says. Then reply exactly: ready');
      expect(first).not.toContain(fileWord);
      const reply = source.messages[1]!;
      await source.say('u2', `The code word is ${codeWord}. Reply exactly: ok`);
      const end = JSON.parse((await store.kvGet(`turnend:${source.task.id}:do:${reply.sourceActivity!.turnId}`))!);
      if (provider !== 'opencode') expect(end.point).toEqual(expect.any(String));
      // The test means something only if the whole session knows both.
      const whole = await source.say('u4', ASK);
      expect(whole).toContain(fileWord);
      expect(whole).toContain(codeWord);

      const check = async (title: string, at: string) => {
        const fork = await start(title, { taskId: source.task.id, role: 'do', at });
        const before = asked.length;
        const answer = await fork.say('m0', ASK);
        console.log(`[fork-at-live] ${provider}, ${title}: ${answer} (file word ${fileWord})`);
        // What the model was really given, whatever it makes of it.
        if (provider === 'claude' && !CLOUD) {
          const request = asked.slice(before).filter((body) => body.includes('what is the code word you were told'));
          expect(request.length).toBeGreaterThan(0);
          const results = request.flatMap((body) => (JSON.parse(body).messages as any[]).flatMap((message) =>
            Array.isArray(message.content) ? message.content.filter((block: any) => block.type === 'tool_result') : []));
          console.log(`[fork-at-live] claude, ${title}: ${request.length} request(s), ${results.length} tool result(s), `
            + `file word in a tool result: ${JSON.stringify(results).includes(fileWord)}, code word anywhere: ${request.join().includes(codeWord)}`);
          expect(JSON.stringify(results)).toContain(fileWord);
          expect(request.join()).not.toContain(codeWord);
        }
        const forked = (await store.eventsOfType(fork.task.id, 'session.forked')).map((event) => event.payload as any);
        expect(forked).toEqual([expect.objectContaining({ native: true, at })]);
        expect(answer).toContain(fileWord);
        expect(answer).not.toContain(codeWord);
        // Nothing replayed from the source comes before the fork's own answer.
        expect(answer.trim()).toMatch(/^file=/);
        const cut = await sessionText(provider, forked[0].session);
        expect(cut).toContain(fileWord);
        expect(cut).not.toContain(codeWord);
        expect(await sessionText(provider, (await store.kvGet(`session:${fork.task.id}:do`))!)).not.toContain(codeWord);
      };
      await check("after the agent's message", reply.id);
      await check('before the message with the code word', 'u2');
      // Turns from before their ends were kept.
      await store.kvDelete(`turnend:${source.task.id}:do:${reply.sourceActivity!.turnId}`);
      await check('by the reply alone', reply.id);
      // The source is as it was.
      expect(await source.say('u6', ASK)).toContain(codeWord);
    } finally {
      for (const world of opened) await world.destroy().catch(() => undefined);
      await store.close();
    }
  }, 900_000);
});
