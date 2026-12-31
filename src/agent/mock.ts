import { AdapterTurn, AgentAdapter, PlatformToolContext, TurnInput } from './types.js';
import { briefed, messagesToDeliver } from './history.js';
import { parseTransition } from '../resolve/transitions.js';
import { ProviderCapacityFull, ProviderStreamError, providerErrorFromMessage } from './limits.js';
import { AgentMadeNoProgress } from './no-progress.js';
import { worldRepoTarget, worldRepos, worldWorkingRelativePath } from '../world/types.js';
import { computerlessToolHandlers, platformToolHandlers as allToolHandlers } from './tools.js';
import type { World } from '../world/types.js';
import { isComputerless } from '../domain/computer.js';
import { handsOverMidTurn, isCalledAgent, isParticipantKey, isSetupNotice } from '../domain/participants.js';

/** The mock's tools, as a real adapter offers them: in a world, every
 * platform tool; without a computer, tavya's own only. */
function platformToolHandlers(world: World, ctx: PlatformToolContext) {
  return isComputerless(world?.handle?.kind) ? computerlessToolHandlers(world, ctx) : allToolHandlers(world, ctx);
}
import { SUB_TASK_ACTIONS, type SubTaskAction } from '../domain/types.js';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import type { SDKUserMessage, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import { claudeCodeExecutableOption } from './provider-cli.js';

/**
 * Deterministic mock agent for hermetic tests. It executes simple directives
 * found in the prompt/messages so tests can drive the full pipeline without a
 * real model. NEVER the default in the shipped app (SPEC: whatever can be
 * automated should be — but with a REAL agent).
 *
 * Directives (one per line, anywhere in the task prompt or follow-up messages):
 *   @write <path> :: <content>      write a file (\n decoded to newlines)
 *   @run <command...>               run a shell command in the world
 *   @subtask <title> :: <prompt>    spawn a child task (\n in <prompt> decoded to newlines)
 *   @subtaskwith <json> :: <title> :: <prompt>
 *   @draftsubtask <title> :: <prompt>  save a draft sub-task (create_sub_task draft: true)
 *   @queue <taskId>                 start a draft (the queue_task tool); a refusal is output
 *                                   spawn a child task with create_sub_task `params`
 *   @branch <name> [:: <base>]      add another branch/PR to this task (multi-PR)
 *   @ship <name> [:: <title>]       open that branch's PR on its own now (open_pr with branch)
 *   @respond <action> [:: text]     parent answers a raising child (open_pr/confirm/comment/retry/cancel)
 *   @raise <type> [:: detail]       child raises to its parent (needs_info/needs_permission/…)
 *   @wait                           parent parks until its sub-tasks finish/raise
 *   @job <command>                  start a durable job (the start_job tool)
 *   @namedjob <name> :: <command>   the same, with a name
 *   @pause <minutes> [:: last]      the pause tool: a timed pause, or (`last`) also wait
 *                                   for the job this turn started last; `:: input [<urgency>]
 *                                   [-- <question>]` sets needs_input (combinable with `last`);
 *                                   `evidence=<path>[,<path>…]` attaches those files to the ask;
 *                                   `@pause :: input …` (no minutes) asks until answered
 *   @subagents <n>                  report in-harness sub-agents (Task tool) still running:
 *                                   N this turn, then N-1, … draining by one each turn until
 *                                   0 — models sub-agents that settle over several turns
 *   @shells <n>                     report backgrounded shells (run_in_background Bash) still
 *                                   running: N this turn, then N-1, … draining by one each turn
 *                                   until 0 — models a `npm test &` the turn ended while awaiting
 *   @review <summary>               attach review info
 *   @reveal <itemId> [:: field]     get_credential: reveal a vault item through the platform
 *                                   API; every later line may print it as {{secret}}
 *   @skill <name> :: <content>      save a skill
 *   @fail <message>                 throw (exercises Resolve)
 *   @failonce <message>             throw only the FIRST time per world (exercises the
 *                                   transient-infra retry path — no Resolve)
 *   @sigtermonce                    the FIRST time per world, SIGTERM a stand-in harness
 *                                   process from outside mid-turn, failing as Claude Code
 *                                   does ("process exited with code 143"; #1079)
 *   @inputlostonce                  the FIRST time per world, run the real Agent SDK over an
 *                                   agent in a sandbox whose input fails once, failing as the
 *                                   Claude adapter does (a lost channel; tavya-error a4e530f886122123)
 *   @noprogressonce                 the FIRST time per world, stop as the no-progress guard
 *                                   does (10 empty responses over 31 minutes; so-arena#6)
 *   @failworld <message>            throw on this and every later turn in this world, the
 *                                   retries' resume prompts included (a fault that persists)
 *   @capacityfull <n> <message>     fail this and the next n-1 turns in this world as a
 *                                   provider account's full limit (ProviderCapacityFull)
 *   @overflow [always]              fail as a context overflow while resuming a session
 *                                   (`always`: in a fresh one too); in a fresh session
 *                                   report `fresh session` and go on
 *   @decide <action> :: <reason>    resolve agent verdict (resume/retryStage/gotoStage/parkUntil/escalate)
 *   @confirm <action> [:: text]     confirm agent verdict (confirm/revise/reject)
 *   @openpr [description]           explicitly request the PR/Review cycle (with open_pr's description)
 *   @incomplete                     do NOT signal completion this turn
 *   @profile                        echo this turn's model/effort (`profile: <model>/<effort>`)
 *   @sleep <ms>                     await, but abort promptly if cancelled (tests mid-turn cancel)
 *   @waitfor <text> [:: <ms>]       work as @sleep until a message heard mid-turn contains <text>
 *                                   (at most <ms>, default 60000): a turn that ends on an event
 *                                   the test makes, never on a guess of how long the rest takes
 *   @acpsleep <ms>                  work <ms> as an ACP harness (OpenCode) does: it cannot read
 *                                   a message mid-turn, so one that hands over (handsOverMidTurn,
 *                                   as acp.ts decides) ends the turn at once with nothing said
 *   @heard                          report the conversation this turn was handed, one
 *                                   `role: first line` entry per message (shared conversations)
 *   @heardlast                      report the newest message this turn was handed, in full
 *   @heardimages                    report the pictures of that message as the model gets them
 *                                   (`heard images: <mediaType> <id>, …`; its files are in its text)
 *   @instructed <text>              report whether this turn's system prompt contains <text>
 *   @context <tokens> [compacted]   report the session's size (and a compaction), as a harness does
 *   @say <markdown>                 the turn's reply (\n decoded); replaces the directive log
 *   @summary <text>                 the completion summary Review shows (default: none)
 *   @step <kind> <title> [:: detail]  show one activity row (read/edit/command/search/tool)
 *   @tool <name> <json>             call a platform tool (request_connection, store_credential, …)
 *
 * KARMAX_MOCK_CONTEXT_CHARS=<n>: a context window — a turn that would send
 * more than n characters (as messagesToDeliver sends them) is refused with
 * "Prompt is too long", as Anthropic refuses an oversized prompt. The adapter
 * reports it as the model's window (n / 4 tokens) and every session's size.
 * KARMAX_MOCK_SESSION_GROWS=1: a resumed session holds everything it was ever
 * sent and said, as a harness that never compacts (an OpenCode model of no
 * known window): past the window its next request is refused.
 * KARMAX_MOCK_COMPACTS=1 with it: the harness compacts at 80% of the window
 * (to a fifth of it), as Claude Code does. `mockContextLog` records each turn.
 * KARMAX_MOCK_REPORTED_CONTEXT_CHARS=<n>: the window the adapter reports, when
 * it differs from where the provider refuses (a catalogue that promises more
 * than a script of denser tokens gets): tavya's budget follows this one.
 *
 * Scripted demos: KARMAX_MOCK_SCRIPT names a JSON file of `{ "match": <regex>,
 * "directives": <text>, "role"?: <role> }`; the directives of every entry whose
 * regex matches the message a turn acts on run before that message's own, so a
 * recorded demo can type natural prompts (design/launch-video). `{{1}}`…`{{9}}`
 * in directives are the match's groups, so a script can act on what a message
 * names (a request id in an ask to decide it); a bare `$1` stays text (prices).
 *
 * A Responder, Reviewer or called-in agent in a shared conversation (software-dev
 * ≥1.27) reads other agents' messages, not directive-bearing prompts, so it also
 * acts on directives in its configured instructions ("Instructions for you:").
 */
/** `@acpsleep` met a follow-up that hands over: the turn ends at once. */
class HandedOver extends Error {}
// @failonce ledger: activity retries land in the same world, so keying by world+message
// makes the second attempt succeed. Module-level: survives across turn invocations.
const failedOnce = new Set<string>();
/** `@providerdown N`: how many more of a world's turns its model provider refuses. */
const providerDown = new Map<string, number>();
/** What OpenRouter answered nonvf#6 with (task #1250). */
export const MOCK_PROVIDER_DOWN = 'mock ACP turn failed: Internal error: {"code":502,"message":"Network connection lost.","metadata":{"error_type":"provider_unavailable"}}';
// @failworld ledger: worlds whose every turn fails with the recorded message.
const failingWorlds = new Map<string, string>();
// @capacityfull ledger: worlds whose next turns meet a full provider limit, and why.
const capacityFull = new Map<string, { left: number; message: string }>();
// `@subagents N` ledger: the sub-agent count drains by one each turn (keyed by world),
// so a turn that "finished" is HELD in Do until the count reaches 0 — modelling
// auto-backgrounded Claude Agent SDK sub-agents that settle over several turns.
const stickySubagents = new Map<string, number>();
// `@shells N` ledger: same draining model, for backgrounded shells (run_in_background
// Bash) the turn returned while still running — held in Do, but with a smaller budget.
const stickyShells = new Map<string, number>();

/** A stand-in harness that exits 143 on SIGTERM, as Claude Code does, sent
 * SIGTERM by another process once it runs (#1079: another agent's launcher);
 * the turn then fails with the Agent SDK's words for that exit. */
async function stoppedFromOutside(): Promise<Error> {
  const harness = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => process.exit(143)); console.log('working'); setInterval(() => {}, 1000)"],
    { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise<void>((resolve) => harness.stdout!.once('data', () => resolve()));
  const exited = new Promise<number | null>((resolve) => harness.once('exit', (code) => resolve(code)));
  process.kill(harness.pid!, 'SIGTERM');
  return new Error(`Claude Code process exited with code ${await exited}`);
}

/** The real Agent SDK over a stand-in agent in a sandbox whose input fails
 * once, as envd's did (tavya-error a4e530f886122123): a message sent to the
 * working agent cannot be delivered. The turn fails as the Claude adapter's
 * does, with what `RemoteSpawnedProcess` reports of the process. */
async function inputLost(): Promise<Error> {
  const [{ query }, { RemoteSpawnedProcess }] = await Promise.all([import('@anthropic-ai/claude-agent-sdk'), import('./remote-process.js')]);
  let out!: (chunk: string) => void;
  let exit!: (code: number | null, termination?: { signal: NodeJS.Signals }) => void;
  let users = 0;
  const say = (message: Record<string, unknown>) => out(`${JSON.stringify(message)}\n`);
  const world = {
    handle: { id: 'mock_input_lost', root: '/workspace' },
    async openPty() {
      return {
        onData(listener: typeof out) { out = listener; queueMicrotask(() => out('\x1eKARMAX_AGENT_READY\x1e\n')); return () => {}; },
        onExit(listener: typeof exit) { exit = listener; return () => {}; },
        async write(data: string) {
          for (const line of data.split('\n').filter(Boolean)) {
            let frame: any;
            try { frame = JSON.parse(line); } catch { continue; }
            if (frame.type === 'control_request')
              say({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: {} } });
            if (frame.type !== 'user') continue;
            if (++users > 1) throw new Error('[unavailable] sandbox input could not be sent');
            say({ type: 'system', subtype: 'init', session_id: 'mock-input-lost', mcp_servers: [] });
            say({ type: 'assistant', session_id: 'mock-input-lost', message: { role: 'assistant', content: [{ type: 'text', text: 'Working.' }] } });
          }
        },
        async resize() {},
        async close() { queueMicrotask(() => exit(null, { signal: 'SIGHUP' })); },
      };
    },
    async exec() { return { code: 0, stdout: '', stderr: '' }; },
  } as unknown as World;
  let child: InstanceType<typeof RemoteSpawnedProcess> | undefined;
  const stop = new AbortController();
  let followUp!: () => void;
  const followUpSent = new Promise<void>((resolve) => { followUp = resolve; });
  const user = (content: string): SDKUserMessage => ({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null });
  async function* prompt() {
    yield user('work');
    await followUpSent;
    yield user('status check');
    await new Promise<void>((resolve) => stop.signal.addEventListener('abort', () => resolve(), { once: true }));
  }
  try {
    for await (const message of query({ prompt: prompt(), options: { abortController: stop, ...claudeCodeExecutableOption(),
      spawnClaudeCodeProcess: (spawned) => (child = new RemoteSpawnedProcess(world, 'agent', '/workspace', {}, spawned.signal)) as unknown as SpawnedProcess } }))
      if (message.type === 'assistant') followUp();
    return new Error('the agent ended although its input failed');
  } catch (error) {
    return child?.lost ?? (error instanceof Error ? error : new Error(String(error)));
  } finally { stop.abort(); }
}

/** What each mock session holds (characters), under KARMAX_MOCK_SESSION_GROWS. */
const heldBySession = new Map<string, number>();
/** Every mock turn's context, for tests: whether it started a session, what it
 *  sent and what its session then held (characters), and whether it was refused. */
export const mockContextLog: Array<{ task?: string; role: string; started: boolean; sent: number; held: number; refused: boolean; first: string }> = [];
const mockWindow = () => Number(process.env.KARMAX_MOCK_CONTEXT_CHARS) || 0;
/** The window the mock reports (characters): KARMAX_MOCK_REPORTED_CONTEXT_CHARS, else the one it refuses past. */
const reportedWindow = () => Number(process.env.KARMAX_MOCK_REPORTED_CONTEXT_CHARS) || mockWindow();

export class MockAdapter implements AgentAdapter {
  readonly provider = 'mock' as const;

  /** The test's window, in tokens (four characters each); unset, a 1M-token
   *  window (Claude's largest), so a test that sets none is never bounded. */
  contextWindow(): number {
    return reportedWindow() ? Math.floor(reportedWindow() / 4) : 1_000_000;
  }

  /** A task without a computer: the same directives, with only tavya's own
   * tools (a `@run` meets the world's refusal). */
  runComputerlessTurn(input: TurnInput, ctx: PlatformToolContext): Promise<AdapterTurn> {
    return this.runTurn(input, ctx);
  }

  async runTurn(input: TurnInput, ctx: PlatformToolContext): Promise<AdapterTurn> {
    ctx.emitActivity ??= () => {};
    // Mirror the real adapters: publish the session id the moment it exists and
    // beat once, so an interrupted turn's retry can resume it (heartbeat details
    // carry the session — see runAgentTurn) and pending cancellations deliver.
    // A long-running task's fresh session is a new one, as a real harness's is.
    const session = input.session ?? (input.briefing !== undefined ? `mock-${input.world.handle.id}-${Date.now().toString(36)}` : `mock-${input.world.handle.id}`);
    // What the agent is handed: a fresh long-running session reads its briefing, then what is new.
    const handed = input.briefing !== undefined ? briefed(input) : input.messages;
    let context: import('./types.js').SessionContext | undefined;
    ctx.onSession?.(session);
    ctx.heartbeat?.();
    // KARMAX_MOCK_CONTEXT_CHARS: the model's context window, in characters of
    // what a turn sends, as a real harness sends it (the whole transcript to a
    // fresh session or a fork, a briefing then what is new, only the new
    // messages to a resumed one). A larger prompt is refused as Anthropic
    // refuses it (#1802).
    const window = mockWindow();
    const delivered = messagesToDeliver(input);
    const sent = window ? delivered.reduce((sum, message) => sum + message.text.length, 0) : 0;
    const grows = process.env.KARMAX_MOCK_SESSION_GROWS === '1';
    const started = !input.session || !!input.fork;
    const before = grows && !started ? heldBySession.get(session) ?? 0 : 0;
    const logged = { ...(input.agent ? { task: input.agent.split(':')[0] } : {}), role: input.role, started, sent, held: before + sent, refused: false,
      first: delivered[0]?.text.slice(0, 200) ?? '' };
    mockContextLog.push(logged);
    if (window && before + sent > window) {
      logged.refused = true;
      throw providerErrorFromMessage('mock', `invalid_request: Prompt is too long: ${Math.ceil((before + sent) / 4)} tokens > ${Math.floor(window / 4)} maximum`);
    }

    // Hermetic regression hook for the Resolve boundary: the original Do failure
    // is carried into the Resolve system prompt, letting a test prove that a
    // failure OF the resolver escalates instead of terminally failing the workflow.
    if (input.role === 'resolve' && input.systemPrompt.includes('resolve-agent-failure-test')) {
      throw new Error('resolve agent itself failed');
    }

    let complete = true;
    let pendingSubagents = 0;
    let lastJob: string | undefined;
    let revealed: string | undefined;
    const outputs: string[] = [];
    const says: string[] = [];
    let summary: string | undefined;
    // How many `msgs` this turn has consumed — the schedule snapshot to start, then
    // one more per in-flight follow-up injected below (SPEC §5.6). Reported so the
    // workflow advances its boundary past exactly what we processed.
    let deliveredIndex = input.messages.length;
    /** Texts of the messages this turn heard mid-turn (`@waitfor`). */
    const heardLive: string[] = [];

    // Pull + process any follow-ups queued in the workflow at/after `deliveredIndex`,
    // mirroring the Claude Agent SDK's live injection: a follow-up sent WHILE this turn
    // runs is handled in the SAME turn, not deferred to the next one. System messages
    // are skipped (as the real adapters strip them) but still advance the index.
    const drainFollowUps = async (): Promise<number> => {
      if (!ctx.pullFollowUps) return 0;
      let injected = 0;
      for (;;) {
        const news = await ctx.pullFollowUps(deliveredIndex);
        if (!news.length) break;
        // A message for another agent reaches this one as context only
        // (concurrent agents): it reads it, it does not act on it.
        const me = input.agent?.slice(input.agent.lastIndexOf(':') + 1);
        for (const m of news) {
          if (m.role !== 'system' && m.role !== 'agent' && !(me && m.to?.length && !m.to.includes(`agent:${me}`))) {
            heardLive.push(m.text);
            await processText(scriptedDirectives(m.text, input.role, input.systemPrompt) + m.text);
            injected++;
          }
          deliveredIndex++;
          ctx.followUpsDelivered?.(deliveredIndex);
        }
      }
      return injected;
    };

    // Process every directive line in one message's text (shared by the initial
    // delivered batch and each injected follow-up).
    const processText = async (text: string): Promise<void> => {
    for (const raw of text.split('\n')) {
      const line = revealed === undefined ? raw.trim() : raw.trim().replaceAll('{{secret}}', revealed);
      if (!line.startsWith('@')) continue;
      const [, directive, rest = ''] = line.match(/^@(\w+)\s*(.*)$/) ?? [];
      switch (directive) {
        case 'write': {
          const [p, content = ''] = splitOn(rest, '::');
          ctx.emitActivity({ id: `write-${p.trim()}`, kind: 'file', phase: 'started', title: `Write ${p.trim()}` });
          await input.world.writeFile(worldWorkingRelativePath(input.world.handle, p.trim()), content.replace(/\\n/g, '\n'));
          ctx.emitActivity({ id: `write-${p.trim()}`, kind: 'file', phase: 'completed', title: `Wrote ${p.trim()}` });
          ctx.emit(`wrote ${p.trim()}`);
          outputs.push(`wrote ${p.trim()}`);
          break;
        }
        case 'run': {
          ctx.emitActivity({ id: `run-${rest}`, kind: 'command', phase: 'started', title: rest });
          const r = await input.world.exec('bash', ['-lc', rest]);
          ctx.emitActivity({
            id: `run-${rest}`,
            kind: 'command',
            phase: r.code === 0 ? 'completed' : 'failed',
            title: rest,
            detail: `${r.stdout}${r.stderr}`.trim().slice(0, 1600),
          });
          ctx.emit(`$ ${rest}\n${r.stdout}${r.stderr}`);
          outputs.push(`ran: ${rest} (exit ${r.code})`);
          break;
        }
        case 'subtask':
        case 'subtaskwith': {
          const [json, spec] = directive === 'subtaskwith' ? splitOn(rest, '::') : ['', rest];
          const [title, prompt = ''] = splitOn(spec, '::');
          try {
            await ctx.createSubTask({ title: title.trim(), prompt: prompt.trim().replace(/\\n/g, '\n'), ...(json ? { params: JSON.parse(json) } : {}) });
            outputs.push(`subtask: ${title.trim()}`);
          } catch (e: any) {
            // A refused create_sub_task is a tool error the agent reads, not a failed turn.
            if (directive !== 'subtaskwith') throw e;
            outputs.push(`subtask refused: ${e?.message ?? e}`);
          }
          break;
        }
        case 'draftsubtask': {
          const [title, prompt = ''] = splitOn(rest, '::');
          outputs.push(await platformToolHandlers(input.world, ctx).create_sub_task!({ title: title.trim(),
            prompt: prompt.trim().replace(/\\n/g, '\n'), draft: true }));
          break;
        }
        case 'queue': {
          try { outputs.push(await platformToolHandlers(input.world, ctx).queue_task!({ task_id: rest.trim() })); }
          catch (e: any) { outputs.push(`queue refused: ${e?.message ?? e}`); }
          break;
        }
        case 'branch': {
          // @branch <name> [:: base]  — partition the change across another
          // branch (multi-PR, SPEC §11.1). Like the real tool it takes effect
          // immediately, so later directives in this same turn can write into it.
          const [name, base = ''] = splitOn(rest, '::');
          try {
            const added = await ctx.addCheckout({ name: name.trim(), ...(base.trim() ? { base: base.trim() } : {}) });
            outputs.push(`branch: ${added.branch} at ${added.root}`);
          } catch (e: any) {
            outputs.push(`branch failed: ${e?.message ?? e}`);
          }
          break;
        }
        case 'ship': {
          // @ship <name> [+data] [:: title [:: description]] — open_pr with `branch` (and `data`):
          // that branch's pull request opens on its own and the turn goes on (SPEC §11.1).
          const [named, titled = ''] = splitOn(rest, '::');
          const [title = '', description = ''] = splitOn(titled, '::');
          const data = /\s\+data\s*$/.test(named);
          const name = named.replace(/\s\+data\s*$/, '');
          try {
            if (!ctx.shipBranch) throw new Error('not available in this turn');
            const shipped = await ctx.shipBranch({ name: name.trim(), ...(title.trim() ? { title: title.trim() } : {}), ...(data ? { data: true } : {}),
              ...(description.trim() ? { description: description.trim() } : {}) });
            outputs.push(`shipped: ${name.trim()} as ${shipped.childTaskId} on ${shipped.branch}${shipped.updated ? ' (updated)' : ''}`);
          } catch (e: any) {
            outputs.push(`ship refused: ${e?.message ?? e}`);
          }
          break;
        }
        case 'respond': {
          // @respond <action> [child_task_id] [:: text] — parent answering a child.
          // Without child_task_id it targets all children currently waiting.
          const [action, textRest = ''] = splitOn(rest, '::');
          const [act = '', childTaskId] = action.trim().split(/\s+/);
          if ((SUB_TASK_ACTIONS as readonly string[]).includes(act)) {
            await ctx.respondToSubTask({ action: act as SubTaskAction, text: textRest.trim() || undefined,
              ...(childTaskId ? { childTaskId } : {}) });
            outputs.push(`respond: ${act}`);
          }
          break;
        }
        case 'raise': {
          // @raise <type> [:: detail] — child asking its parent. Pauses the turn.
          const [type, detail = ''] = splitOn(rest, '::');
          const t = type.trim();
          if (['needs_info', 'needs_permission', 'needs_confirmation', 'blocked'].includes(t)) {
            ctx.raiseToParent({ type: t as 'needs_info' | 'needs_permission' | 'needs_confirmation' | 'blocked', detail: detail.trim() || undefined });
            complete = false; // raising pauses for a reply; don't signal completion
            outputs.push(`raise: ${t}`);
          }
          break;
        }
        case 'wait': {
          // @wait — parent parks until its sub-tasks settle/raise. Not a completion.
          ctx.waitForSubtasks();
          complete = false;
          outputs.push('wait');
          break;
        }
        case 'job':
        case 'namedjob': {
          // A command may itself contain `::`, so only the name is split off.
          const [name, command] = directive === 'namedjob' ? splitOn(rest, '::') : ['', rest];
          const result = await platformToolHandlers(input.world, ctx).start_job!({ command: command.trim(), ...(name.trim() ? { name: name.trim() } : {}) });
          lastJob = result.match(/job-[a-f0-9]{8}/)?.[0];
          outputs.push(result.split('\n')[0]!);
          break;
        }
        case 'pause': {
          // @pause <minutes> [:: last] [input [<urgency>] [-- <question>]]
          const [minutes, options = ''] = splitOn(rest, '::');
          const [flags = '', question] = options.split(' -- ');
          const words = flags.trim().split(/\s+/);
          const jobs = words.includes('last') && lastJob ? [lastJob] : undefined;
          const urgency = words.find((word) => ['low', 'normal', 'high', 'critical'].includes(word));
          // evidence=<path>[,<path>…]: the ask's attachments (wiki features/task-status § Evidence on an ask).
          const evidence = words.find((word) => word.startsWith('evidence='))?.slice('evidence='.length).split(',').filter(Boolean);
          const asks = words.includes('input')
            ? { needs_input: true, ...(urgency ? { urgency } : {}), ...(question?.trim() ? { message: question.trim() } : {}),
              ...(evidence?.length ? { attachments: evidence.map((target) => ({ kind: 'open', label: target.split('/').pop(), target })) } : {}) } : {};
          outputs.push(await platformToolHandlers(input.world, ctx).pause!({ ...(minutes.trim() ? { minutes: Number(minutes.trim()) } : {}), ...(jobs ? { jobs } : {}), ...asks }));
          complete = false;
          break;
        }
        case 'reveal': {
          const [itemId, field = ''] = splitOn(rest, '::');
          if (!ctx.platformRequest) throw new Error('the platform API is unavailable to this turn');
          const result: any = await ctx.platformRequest('POST', '/api/vault/resolve',
            { itemId: itemId.trim(), ...(field.trim() ? { field: field.trim() } : {}) });
          ctx.emitActivity({ id: `reveal-${itemId.trim()}`, kind: 'tool', phase: 'completed',
            title: 'karmax · get_credential', detail: JSON.stringify(result) });
          if (result?.status !== 'granted') {
            outputs.push(`reveal ${itemId.trim()}: ${result?.status ?? 'failed'}`);
            break;
          }
          revealed = String(result.value);
          ctx.emit(`revealed ${revealed}`);
          outputs.push(`revealed ${revealed}`);
          break;
        }
        case 'review': {
          // @review <caption>  — a terse orientation line.
          await ctx.createReviewInfo({ caption: rest });
          outputs.push(`review: ${rest}`);
          break;
        }
        case 'runaction': {
          // @runaction <label> :: <command>  — a click-to-run review action.
          const [label, command = ''] = splitOn(rest, '::');
          await ctx.createReviewInfo({ actions: [{ kind: 'run', label: label.trim(), command: command.trim() }] });
          outputs.push(`runaction: ${label.trim()}`);
          break;
        }
        case 'openaction': {
          // @openaction <label> :: <target>  — a click-to-open file/URL review action.
          const [label, target = ''] = splitOn(rest, '::');
          await ctx.createReviewInfo({ actions: [{ kind: 'open', label: label.trim(), target: target.trim() }] });
          outputs.push(`openaction: ${label.trim()}`);
          break;
        }
        case 'skill': {
          const [name, content = ''] = splitOn(rest, '::');
          ctx.saveSkill({ name: name.trim(), content: content.trim() });
          outputs.push(`skill: ${name.trim()}`);
          break;
        }
        case 'spend': {
          // @spend <amount-cents> :: <why>
          const [amt, why = ''] = splitOn(rest, '::');
          const r = await ctx.requestSpend({ amount: Number(amt.trim()), why: why.trim() });
          ctx.emit(`spend(${amt.trim()}) → ${r.status}`);
          outputs.push(`spend ${amt.trim()}: ${r.status}`);
          break;
        }
        case 'acpsleep': {
          const ms = Number(rest.trim()) || 1000;
          for (let waited = 0; waited < ms; waited += 100) {
            if (ctx.signal?.aborted) throw new Error('aborted');
            ctx.heartbeat?.();
            if ((await ctx.pullFollowUps?.(deliveredIndex) ?? []).some((m) => handsOverMidTurn(m, ctx.participant))) throw new HandedOver();
            await new Promise<void>((resolve) => setTimeout(resolve, 100));
          }
          outputs.push(`worked ${ms}ms`);
          break;
        }
        case 'sleep': {
          // Simulate a long turn that honors mid-turn cancellation (SPEC §5.6) AND
          // in-flight follow-up injection: sleep in small steps, polling for follow-ups
          // between them so a message sent during the turn is processed in-flight.
          const ms = Number(rest.trim()) || 1000;
          const step = 100;
          for (let waited = 0; waited < ms; waited += step) {
            if (ctx.signal?.aborted) throw new Error('aborted');
            ctx.heartbeat?.();
            await drainFollowUps();
            await new Promise<void>((resolve, reject) => {
              if (ctx.signal?.aborted) return reject(new Error('aborted'));
              const t = setTimeout(resolve, Math.min(step, ms - waited));
              ctx.signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
            });
          }
          outputs.push(`slept ${ms}ms`);
          break;
        }
        case 'waitfor': {
          const [text, limit = ''] = splitOn(rest, '::');
          const needle = text.trim();
          const ms = Number(limit.trim()) || 60_000;
          const started = Date.now();
          while (!heardLive.some((heard) => heard.includes(needle))) {
            if (ctx.signal?.aborted) throw new Error('aborted');
            if (Date.now() - started >= ms) throw new Error(`@waitfor: never heard "${needle}" in ${ms}ms`);
            ctx.heartbeat?.();
            await drainFollowUps();
            if (heardLive.some((heard) => heard.includes(needle))) break;
            await new Promise<void>((resolve, reject) => {
              if (ctx.signal?.aborted) return reject(new Error('aborted'));
              const t = setTimeout(resolve, 100);
              ctx.signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
            });
          }
          outputs.push(`heard "${needle}"`);
          break;
        }
        // The mock stands in for a provider, so its failures are typed the way a
        // real adapter types a provider's error: only provider-tagged failures
        // may park a login (AD-2/AD-7); anything else stays a plain Error.
        case 'fail':
          throw providerErrorFromMessage('mock', rest || 'mock failure');
        case 'overflow': {
          // @overflow [always] [images|refused] — the resumed session (or, with
          // always, every session) is refused: too large in tokens, or in image
          // bytes, or (refused) for content the provider cannot read.
          const refusal = /\bimages\b/.test(rest)
            ? 'Internal error: {"code":413,"message":"Downloaded image content cannot exceed 30MB","metadata":{"error_type":"payload_too_large"}}'
            : /\brefused\b/.test(rest)
              ? 'Internal error: [Google] Request contains an invalid argument.'
              : 'prompt is too long: 1200000 tokens > 1000000 maximum';
          if (input.session || /\balways\b/.test(rest)) throw providerErrorFromMessage('mock', refusal);
          const told = input.messages.some((m) => m.text.includes('Your previous session ended'));
          outputs.push(told ? 'fresh session, told why' : 'fresh session');
          break;
        }
        case 'inputlostonce': {
          const key = `${input.world.handle.id}:inputlost`;
          if (failedOnce.has(key)) break;
          failedOnce.add(key);
          throw await inputLost();
        }
        case 'sigtermonce': {
          const key = `${input.world.handle.id}:sigterm`;
          if (failedOnce.has(key)) break;
          failedOnce.add(key);
          throw await stoppedFromOutside();
        }
        // @providerdown N — the model provider is unavailable here and for this
        // world's next N - 1 turns (an OpenRouter 502 in its stream), then back.
        case 'providerdown': {
          const key = input.world.handle.id;
          if (providerDown.has(key)) break;
          providerDown.set(key, (Number(rest.trim()) || 1) - 1);
          throw new ProviderStreamError(MOCK_PROVIDER_DOWN);
        }
        case 'failworld':
          failingWorlds.set(input.world.handle.id, rest || 'mock persistent failure');
          throw providerErrorFromMessage('mock', failingWorlds.get(input.world.handle.id)!);
        case 'noprogressonce': {
          const key = `${input.world.handle.id}:noprogress:${rest}`;
          if (!failedOnce.has(key)) {
            failedOnce.add(key);
            throw new AgentMadeNoProgress(10, 31 * 60_000);
          }
          outputs.push('recovered from no progress');
          break;
        }
        case 'failonce': {
          const key = `${input.world.handle.id}:${rest}`;
          if (!failedOnce.has(key)) {
            failedOnce.add(key);
            throw providerErrorFromMessage('mock', rest || 'mock transient failure');
          }
          // Reached only when the retry REPLAYED the original prompt (no session
          // resume); a resumed retry sees just the continuation nudge instead.
          outputs.push(`recovered from: ${rest}`);
          break;
        }
        case 'decide': {
          // @decide <action> [:: reason] — a Resolve agent's structured verdict.
          const [action, reason = ''] = splitOn(rest, '::');
          const stageMatch = action.trim().match(/^(\w+)(?:\s+(\S+))?$/); // "gotoStage do"
          const t = parseTransition({ action: stageMatch?.[1], stage: stageMatch?.[2], reason: reason.trim() });
          if (t) {
            ctx.resolveDecision(t);
            complete = false; // the decision is the completion for a resolve turn
            outputs.push(`decide: ${t.do}`);
          }
          break;
        }
        case 'confirm': {
          // @confirm <action> [:: text] — a Confirm agent's Review-gate verdict.
          const [action, textRest = ''] = splitOn(rest, '::');
          const act = action.trim();
          if (['confirm', 'revise', 'reject'].includes(act)) {
            ctx.confirmDecision({ action: act as 'confirm' | 'revise' | 'reject', text: textRest.trim() || undefined });
            complete = false; // the verdict is the completion for a confirm turn
            outputs.push(`confirm: ${act}`);
          }
          break;
        }
        case 'openpr':
          // @openpr [description] — open_pr, with the pull request's description.
          ctx.openPr(rest.trim() || undefined);
          outputs.push('open PR');
          break;
        case 'incomplete':
          complete = false;
          break;
        case 'subagents': {
          // Simulate a Claude-Agent-SDK turn that returned while N in-harness
          // sub-agents (Task tool) are still running — the completion must be HELD.
          stickySubagents.set(input.world.handle.id, Number(rest.trim()) || 0);
          outputs.push(`subagents: ${rest.trim()}`);
          break;
        }
        case 'shells': {
          // Simulate a turn that returned while N backgrounded shells are still running.
          stickyShells.set(input.world.handle.id, Number(rest.trim()) || 0);
          outputs.push(`shells: ${rest.trim()}`);
          break;
        }
        case 'summary':
          summary = rest;
          break;
        case 'say':
          says.push(rest.replace(/\\n/g, '\n'));
          break;
        case 'step': {
          const [head, detail = ''] = splitOn(rest, '::');
          const [kind = 'tool', ...title] = head.trim().split(/\s+/);
          const kinds: Record<string, 'file' | 'command' | 'search' | 'tool' | 'reasoning'> = { read: 'file', edit: 'file', file: 'file', command: 'command', search: 'search', tool: 'tool', think: 'reasoning' };
          const id = `step-${outputs.length}-${says.length}-${title.join(' ')}`;
          ctx.emitActivity({ id, kind: kinds[kind] ?? 'tool', phase: 'completed', title: title.join(' '), ...(detail.trim() ? { detail: detail.trim().replace(/\\n/g, '\n') } : {}) });
          break;
        }
        case 'tool': {
          const name = rest.match(/^(\w+)\s*/)?.[1] ?? '';
          const handler = platformToolHandlers(input.world, ctx)[name];
          if (!handler) { outputs.push(`no tool ${name}`); break; }
          // __SELF_TASK__ names this task (a local world is named after it), e.g. for a follow-up's dependency trigger.
          const args = rest.slice(rest.indexOf(name) + name.length).trim().replaceAll('__SELF_TASK__', input.world.handle.id);
          ctx.emitActivity({ id: `tool-${name}-${outputs.length}`, kind: 'tool', phase: 'started', title: `tavya · ${name}` });
          try {
            const result = await handler(args ? JSON.parse(args) : {});
            ctx.emitActivity({ id: `tool-${name}-${outputs.length}`, kind: 'tool', phase: 'completed', title: `tavya · ${name}`, detail: String(result).slice(0, 1600) });
            outputs.push(`${name}: ${String(result).split('\n')[0]}`);
            // A request parked for a person (a credential, a spend) waits like a pause.
            if (/"status"\s*:\s*"needs_approval"/.test(String(result))) complete = false;
          } catch (e: any) {
            ctx.emitActivity({ id: `tool-${name}-${outputs.length}`, kind: 'tool', phase: 'failed', title: `tavya · ${name}`, detail: String(e?.message ?? e) });
            outputs.push(`${name} refused: ${e?.message ?? e}`);
          }
          if (['pause', 'escalate_to_human', 'raise_to_parent', 'wait_for_subtasks', 'request_connection'].includes(name)) complete = false;
          break;
        }
        case 'instructed':
          outputs.push(`${input.systemPrompt.includes(rest) ? 'instructed' : 'not instructed'}: ${rest}`);
          break;
        case 'heardlast':
          outputs.push(`heard last: ${handed.at(-1)?.text ?? ''}`);
          break;
        case 'heardimages':
          outputs.push(`heard images: ${(handed.at(-1)?.images ?? []).map((image) => `${image.mediaType} ${image.id}`).join(', ') || 'none'}`);
          break;
        case 'heard':
          outputs.push(`heard: ${handed.map((m) => `${m.role}: ${m.text.split('\n')[0]}`).join(' | ')}`);
          break;
        case 'context': {
          // @context <tokens> [compacted]: the session's size the harness reports.
          const [tokens, flag] = rest.trim().split(/\s+/);
          context = { ...(Number(tokens) ? { tokens: Number(tokens) } : {}), ...(flag === 'compacted' ? { compacted: true } : {}) };
          break;
        }
        case 'profile':
          // Echo the model/effort this turn actually ran with, so tests can assert
          // an in-flight retune (SPEC §5.5) reaches the agent on its next turn.
          outputs.push(`profile: ${input.profile.model ?? '(none)'}/${input.profile.effort ?? '(none)'}`);
          break;
        default:
          break;
      }
    }
    };

    // Act on the latest USER message (or the task prompt on turn one), so directives
    // fire once per turn rather than re-firing the whole history. We deliberately
    // ignore `role: 'system'` messages to MIRROR the real provider adapters
    // (claude.ts / codex.ts both strip conversation system messages) — otherwise the
    // mock "sees" things a real agent never would, masking bugs like a child raise
    // injected as a system message that never reaches the parent agent.
    const persistent = failingWorlds.get(input.world.handle.id);
    if (persistent) throw providerErrorFromMessage('mock', persistent);
    // tavya's setup notice after the prompt is read with it, not instead of it.
    // An agent called in acts on what was said to it: another agent's words
    // not addressed to it, or a message for someone else, are context only —
    // as for follow-ups mid-turn. Else whether it acted on its call or on the
    // main agent's reply depended on which landed first (CI #4160).
    const me = input.agent?.slice(input.agent.lastIndexOf(':') + 1);
    const forOthers = (m: (typeof handed)[number]) => !!me && isCalledAgent(me)
      && (m.to?.length ? !m.to.includes(`agent:${me}`) : isParticipantKey(m.author) && m.author !== me);
    const recent = handed.filter((m) => m.role === 'user' && !isSetupNotice(m));
    // Of what is new since it last spoke (not its call again on a later turn).
    const since = handed.findLastIndex((m) => m.role === 'agent');
    const acted = handed.slice(since + 1).findLast((m) => m.role === 'user' && !isSetupNotice(m) && !forOthers(m)) ?? recent.at(-1);
    const initialText = acted ? acted.text : input.systemPrompt;
    const full = initialText.match(/^@capacityfull\s+(\d+)\s*(.*)$/m);
    if (full && !capacityFull.has(input.world.handle.id))
      capacityFull.set(input.world.handle.id, { left: Number(full[1]), message: full[2] || 'mock provider limit is full' });
    const limit = capacityFull.get(input.world.handle.id);
    if (limit && limit.left > 0) { limit.left--; throw new ProviderCapacityFull(limit.message); }
    // Still down from an earlier turn's `@providerdown`: refused before any work.
    const down = providerDown.get(input.world.handle.id) ?? 0;
    if (down > 0) { providerDown.set(input.world.handle.id, down - 1); throw new ProviderStreamError(MOCK_PROVIDER_DOWN); }
    if (input.role !== 'do') {
      const instructions = input.systemPrompt.match(/Instructions for you:\n([\s\S]*?)(?:\n\n|$)/)?.[1];
      if (instructions && recent.length) await processText(instructions);
    }
    // A turn tavya continues after its provider's outage reads that, and carries
    // on with the work it was given (the directives after the one that failed).
    if (initialText.startsWith('(This turn was interrupted mid-run because the model provider was unavailable')) outputs.push('continued after the provider outage');
    try {
      await processText(scriptedDirectives(initialText, input.role, input.systemPrompt) + initialText);
    } catch (e) {
      // Ended to hand a follow-up to the next turn, as acp.ts does: `delivered` unchanged.
      if (e instanceof HandedOver) return { termination: { kind: 'success', status: 'end_turn' }, session, output: '', delivered: deliveredIndex };
      throw e;
    }
    // A competent agent answers a dirty-proposal/landing rejection by committing
    // (machinery never sweeps uncommitted work). In current software-dev this is
    // the same Do agent; historical pins may still run the old Merge role.
    if (/uncommitted changes/.test(initialText) && /commit/i.test(initialText)) {
      for (const r of worldRepos(input.world.handle)) {
        await input.world.exec('bash', ['-lc', 'git add -A && git commit -q -m "mock: commit pending work" || true'], { cwd: r.root });
      }
      outputs.push('committed pending work');
    }
    // Current software-dev returns target races to the same Do agent. Exercise a
    // real repair (merge target into the proposal, resolve in favor of the task's
    // intended version, commit) before reopening it; historical Merge-agent tests
    // use different wording and retain their deliberately bounded failure path.
    if (/Landing the reviewed PR was refused/.test(initialText) && /conflict/i.test(initialText)) {
      for (const r of worldRepos(input.world.handle)) {
        const target = worldRepoTarget(r, input.world.handle.target ?? input.world.handle.base);
        const merged = await input.world.exec('git', ['merge', '--no-edit', target], { cwd: r.root });
        if (merged.code !== 0) {
          await input.world.exec('git', ['checkout', '--ours', '--', '.'], { cwd: r.root });
          await input.world.exec('git', ['add', '-A'], { cwd: r.root });
          await input.world.exec('git', ['commit', '-q', '-m', 'mock: resolve proposal race'], { cwd: r.root });
        }
      }
      outputs.push('repaired target race');
    }
    // A resource conflict handed to the agent (resource-file-merge.ts): a
    // competent agent combines each file; this one takes the other version,
    // then marks it resolved.
    for (const [, copies, folder] of initialText.matchAll(/This task's cop(?:y is|ies are in) (\S+)\. In (\S+): base\//g)) {
      const single = !initialText.includes(`This task's copies are in ${copies}.`);
      await input.world.exec('bash', ['-c', `set -e; cd -- "$2"
while IFS= read -r p; do [ -n "$p" ] || continue
  if [ "$3" = 1 ]; then d="$1"; else d="$1/$p"; fi
  if [ -e "other/$p" ]; then mkdir -p -- "$(dirname -- "$d")"; cp -f -- "other/$p" "$d"; else rm -f -- "$d"; fi
done < unresolved
: > unresolved`, 'combine', copies!, folder!, single ? '1' : '0'], { cwd: input.world.handle.root });
      outputs.push(`combined resource files in ${copies}`);
    }
    // Catch any follow-up that landed near the end of the turn (or during a non-sleep
    // turn) — process it in-flight rather than deferring it to the next turn.
    await drainFollowUps();

    // Drain any sticky sub-agent count by one: report the current count as still
    // in flight this turn, so the workflow holds until it reaches 0.
    const sticky = stickySubagents.get(input.world.handle.id) ?? 0;
    if (sticky > 0) {
      pendingSubagents = sticky;
      stickySubagents.set(input.world.handle.id, sticky - 1);
    }
    // Same draining for backgrounded shells.
    let pendingBackgroundShells = 0;
    const stickySh = stickyShells.get(input.world.handle.id) ?? 0;
    if (stickySh > 0) {
      pendingBackgroundShells = stickySh;
      stickyShells.set(input.world.handle.id, stickySh - 1);
    }

    if (outputs.length === 0 && !says.length) outputs.push('(mock agent: no directives; nothing to do)');
    const reply = says.length ? says.join('\n\n') : outputs.join('\n');
    if (complete) {
      ctx.signalCompletion(says.length ? summary ?? '' : outputs.join('; '));
      // A competent current Do agent follows the prompt and explicitly opens the
      // PR when its work is complete. Auxiliary roles never own this transition.
      // Some adapter-only unit fixtures intentionally provide a partial context;
      // production runtimes always install the control bridge.
      if (input.role === 'do') ctx.openPr?.();
    }
    ctx.emitActivity({ id: `message-${deliveredIndex}`, kind: 'message', phase: 'completed', title: reply });
    if (window && !context) {
      // What the session holds now, as a harness reports it after a turn.
      let held = before + sent + reply.length;
      let compacted = false;
      if (grows && process.env.KARMAX_MOCK_COMPACTS === '1' && held > window * 0.8) { held = Math.floor(window / 5); compacted = true; }
      if (grows) heldBySession.set(session, held);
      context = { tokens: Math.ceil(held / 4), window: Math.floor(reportedWindow() / 4), ...(compacted ? { compacted } : {}) };
    }
    return {
      termination: { kind: 'success', status: 'mock.completed' },
      session,
      output: reply,
      delivered: deliveredIndex,
      ...(context ? { context } : {}),
      ...(pendingSubagents ? { pendingSubagents } : {}),
      ...(pendingBackgroundShells ? { pendingBackgroundShells } : {}),
    };
  }
}

/** The KARMAX_MOCK_SCRIPT directives for a message, one per matching entry. An
 * entry naming a `role` (e.g. confirm) runs only for that role, matched against
 * its instructions as well; the others run for the Do agent. */
function scriptedDirectives(text: string, role: string, systemPrompt: string): string {
  const file = process.env.KARMAX_MOCK_SCRIPT;
  if (!file) return '';
  const entries = JSON.parse(readFileSync(file, 'utf8')) as Array<{ match: string; directives: string; role?: string }>;
  return entries.flatMap((entry) => {
    const match = (entry.role ?? 'do') === role ? new RegExp(entry.match, 'im').exec(entry.role ? `${systemPrompt}\n${text}` : text) : null;
    return match ? [`${entry.directives.replace(/\{\{(\d)\}\}/g, (_, group: string) => match[Number(group)] ?? '')}\n`] : [];
  }).join('');
}

function splitOn(s: string, sep: string): [string, string] {
  const i = s.indexOf(sep);
  if (i < 0) return [s, ''];
  return [s.slice(0, i), s.slice(i + sep.length)];
}
