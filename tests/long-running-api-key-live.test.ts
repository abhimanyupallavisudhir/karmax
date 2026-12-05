import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { bootHarness, type Harness } from './helpers/harness.js';
import { ClaudeAdapter } from '../src/agent/claude.js';
import { messagesSessionFile } from '../src/agent/messages-session.js';
import { liveEnabled } from './helpers/live-gate.js';

/**
 * What long-running mode costs per turn on Claude's API-key rail (#1258,
 * wiki features/long-running § Claude on an API key), measured on the real
 * Messages API: real Temporal, activities, a worktree world and the real
 * Claude adapter, every request passing through a recording proxy that keeps
 * its usage (cache writes split by TTL).
 *
 * Two arms, the same conversation:
 * - **resume** (b, what ships): the rail keeps its session; each turn rereads
 *   it from the prompt cache, renewed only by the mode's rules;
 * - **brief** (a): every turn a fresh session from a briefing — what the rail
 *   did before #1252 (then worded "just switched"). Emulated by removing the
 *   session's file before each turn, which renews it as lost.
 *
 * Turn 1 reads a ~28k-token document (three of the wiki's plans) and answers
 * a question; turns 2–5 ask about facts in it. Where the wiki is not checked
 * out beside this repository (CI), the document is three of this repository's
 * docs instead (~20k tokens), with questions of their own. Needs KARMAX_RUN_LIVE=1 and
 * ANTHROPIC_API_KEY. Model: KARMAX_LIVE_LR_MODEL (default claude-opus-5-5,
 * tavya's default). About $3 at Opus 5.5 list prices. Writes
 * benchmarks/results/long-running-api-key-live-<date>.json.
 */
const live = liveEnabled() && !!process.env.ANTHROPIC_API_KEY;
const MODEL = process.env.KARMAX_LIVE_LR_MODEL ?? 'claude-opus-5-5';
const WIKI = path.resolve(process.cwd(), process.env.KARMAX_LIVE_LR_WIKI ?? '../krmax-wiki-8362c77d');

/** USD per million tokens (list): input, output, cache read, 5-minute write, 1-hour write. */
const PRICES: Record<string, [number, number, number, number, number]> = {
  'claude-opus-5-5': [4, 20, 0.2, 5, 8],
  'claude-sonnet-5-5': [2, 10, 0.1, 2.5, 4],
  'claude-haiku-5-5': [0.1, 0.5, 0.01, 0.125, 0.2],
};

type Question = { ask: string; expect: RegExp };
/** The measured document: the wiki's plans when present (the 2026-12-05 run), else docs of this repository. */
const CORPORA: { name: string; dir: string; files: string[]; questions: Question[] }[] = [
  { name: 'wiki-plans', dir: path.join(WIKI, 'plans'), files: ['PLAN-cloud/SKILL.md', 'RESOLVE-PLAN/SKILL.md', 'PLAN-passwords/SKILL.md'], questions: [
    { ask: 'Which sandbox provider did the cloud plan say to implement first?', expect: /E2B/i },
    { ask: 'Name the five recovery transitions the Resolve plan lists.', expect: /retryStage[\s\S]*gotoStage|gotoStage[\s\S]*retryStage/ },
    { ask: 'Which two concepts does the cloud plan add beneath a world?', expect: /Runner pool/i },
    { ask: 'Which other product does the cloud plan say makes the same distinction between environments and hosts?', expect: /Warp/i },
  ] },
  { name: 'repo-docs', dir: path.resolve(process.cwd(), 'docs'), files: ['agent-providers.md', 'response-timing.md', 'github-actions-inspection.md'], questions: [
    { ask: 'Which harness does the provider document call the preferred general-model harness?', expect: /OpenCode/i },
    { ask: 'At most how many MiB does a targeted GitHub Actions log request scan?', expect: /64/ },
    { ask: 'In July 2026, which required semantic did Kimi Code\'s ACP lack, so it was not enabled as a harness?', expect: /fork/i },
    { ask: 'Log downloads may follow redirects only to which two GitHub storage domains?', expect: /blob\.core\.windows\.net[\s\S]*githubusercontent|githubusercontent[\s\S]*blob\.core\.windows\.net/i },
  ] },
];
const CORPUS = CORPORA.find((c) => fs.existsSync(c.dir))!;
const QUESTIONS = CORPUS.questions;

interface Request { arm: string; turn: number; input: number; cacheRead: number; write5m: number; write1h: number; output: number; usd: number; first: boolean }

describe.skipIf(!live)('long-running mode on a Claude API key: cost per turn, resumed vs briefed (live)', () => {
  let h: Harness;
  let proxy: http.Server;
  const requests: Request[] = [];
  let current = { arm: '', turn: 0, first: true };
  const env = { base: process.env.KARMAX_ANTHROPIC_BASE_URL };

  const price = (u: Omit<Request, 'arm' | 'turn' | 'usd' | 'first'>) => {
    const [input, output, read, w5, w1] = PRICES[MODEL] ?? PRICES['claude-opus-5-5']!;
    return (u.input * input + u.output * output + u.cacheRead * read + u.write5m * w5 + u.write1h * w1) / 1e6;
  };

  beforeAll(async () => {
    // Forward to the real API, keeping each answer's usage (streamed: message_start, then message_delta).
    proxy = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const upstream = https.request({ host: 'api.anthropic.com', path: req.url, method: req.method,
          headers: { ...req.headers, host: 'api.anthropic.com', 'accept-encoding': 'identity' } }, (answer) => {
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          let text = '';
          answer.on('data', (chunk) => { text += chunk; res.write(chunk); });
          answer.on('end', () => {
            res.end();
            const usage: any = {};
            for (const line of text.split('\n')) {
              if (!line.startsWith('data:')) continue;
              try {
                const event = JSON.parse(line.slice(5));
                Object.assign(usage, event.message?.usage ?? {}, event.usage ?? {});
              } catch { /* not JSON */ }
            }
            if (!usage.output_tokens && !usage.input_tokens) return;
            const u = { input: usage.input_tokens ?? 0, cacheRead: usage.cache_read_input_tokens ?? 0,
              write5m: usage.cache_creation?.ephemeral_5m_input_tokens ?? 0,
              write1h: usage.cache_creation?.ephemeral_1h_input_tokens ?? (usage.cache_creation ? 0 : usage.cache_creation_input_tokens ?? 0),
              output: usage.output_tokens ?? 0 };
            requests.push({ ...current, ...u, usd: price(u) });
            current.first = false;
          });
        });
        upstream.on('error', (error) => { res.writeHead(502); res.end(String(error)); });
        upstream.end(Buffer.concat(chunks));
      });
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    process.env.KARMAX_ANTHROPIC_BASE_URL = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    h = await bootHarness('claude', new ClaudeAdapter());
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    if (env.base === undefined) delete process.env.KARMAX_ANTHROPIC_BASE_URL; else process.env.KARMAX_ANTHROPIC_BASE_URL = env.base;
  });

  const view = (id: string) => h.client.workflow.getHandle(id).query<any>('view');
  const agentSaid = async (id: string) => (await view(id)).messages.filter((m: any) => m.role === 'agent').map((m: any) => String(m.text));

  async function run(arm: 'resume' | 'brief') {
    const repo = await h.makeRepo(`lr-${arm}`);
    const corpus = CORPUS.files.map((file) => fs.readFileSync(path.join(CORPUS.dir, file), 'utf8')).join('\n\n---\n\n');
    for (const q of QUESTIONS) expect(corpus, q.ask).toMatch(q.expect);
    fs.writeFileSync(path.join(repo, 'corpus.md'), corpus);
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'corpus'], { cwd: repo });
    const project = await h.store.createProject(`LR ${arm}`, { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
    const token = (await h.tokens.mintPrincipal('user:a', ['*'], project.id)).token;
    current = { arm, turn: 1, first: true };
    const task = await h.api.createTask(token, { projectId: project.id, title: `Reading group (${arm})`,
      prompt: 'You answer Ann\'s questions about corpus.md, in the repository: three documents. Read the whole file now '
        + '(cat it in one command), then answer: what is the plans\' common theme, in two sentences? '
        + 'Later turns ask about facts in it: answer each in a sentence or two, and do not change any files. '
        + 'Do not open a pull request or ask for review: just reply.',
      params: { longRunning: true, 'agent:do': { provider: 'claude', model: MODEL, effort: 'medium' } } });
    await expect.poll(async () => (await agentSaid(task.id)).length, { timeout: 600_000, interval: 1_000 }).toBe(1);
    const answers: { question: string; answer: string; correct: boolean }[] = [];
    for (const [index, q] of QUESTIONS.entries()) {
      if (arm === 'brief') {
        const session = await h.store.kvGet(`session:${task.id}:do`);
        if (session) fs.rmSync(messagesSessionFile(session), { force: true });
      }
      current = { arm, turn: index + 2, first: true };
      await h.client.workflow.getHandle(task.id).signal('followUp', { id: `q${index}`, role: 'user', ts: Date.now(),
        author: 'user:ann', authorLabel: 'Ann', text: q.ask });
      await expect.poll(async () => (await agentSaid(task.id)).length, { timeout: 600_000, interval: 1_000 }).toBe(index + 2);
      const answer = (await agentSaid(task.id)).at(-1)!;
      answers.push({ question: q.ask, answer, correct: q.expect.test(answer) });
    }
    const renewals = (await h.store.eventsOfType(task.id, 'session.renewed')).map((event: any) => event.payload.reason);
    await h.client.workflow.getHandle(task.id).cancel().catch(() => undefined);
    return { answers, renewals };
  }

  it('measures both arms', async () => {
    const resume = await run('resume');
    const brief = await run('brief');
    const turns = (arm: string) => [...new Set(requests.filter((r) => r.arm === arm).map((r) => r.turn))].map((turn) => {
      const rs = requests.filter((r) => r.arm === arm && r.turn === turn);
      const sum = (key: keyof Request) => rs.reduce((total, r) => total + (r[key] as number), 0);
      return { turn, requests: rs.length, firstRequestInput: rs[0] ? rs[0].input + rs[0].cacheRead + rs[0].write5m + rs[0].write1h : 0,
        firstRequestCacheRead: rs[0]?.cacheRead ?? 0, input: sum('input'), cacheRead: sum('cacheRead'), write5m: sum('write5m'),
        write1h: sum('write1h'), output: sum('output'), usd: Number(sum('usd').toFixed(4)) };
    });
    const summary = {
      date: new Date().toISOString(), model: MODEL, effort: 'medium', corpus: CORPUS.name,
      resume: { ...resume, turns: turns('resume') },
      brief: { ...brief, turns: turns('brief') },
      requests,
    };
    const out = path.resolve('benchmarks/results', `long-running-api-key-live-${summary.date.slice(0, 10)}.json`);
    fs.writeFileSync(out, `${JSON.stringify(summary, null, 2)}\n`);
    console.log(JSON.stringify({ resume: summary.resume, brief: summary.brief }, null, 2));
    // What ships: one session, renewed by nothing in five turns.
    expect(resume.renewals).toEqual([]);
    expect(brief.renewals.every((reason: string) => reason === 'lost')).toBe(true);
  }, 3_600_000);
});
