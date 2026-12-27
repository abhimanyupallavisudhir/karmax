import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import type { Readable, Writable } from 'node:stream';
import type { AgentActivity } from '../domain/types.js';
import { karmaxHome } from '../config/paths.js';
import { scrubbedEnv } from '../autonomy/config-homes.js';
import { worldWorkingDirectory } from '../world/types.js';
import { activityDetail } from './activity.js';
import { CONTROL_SERVER_NAME, CONTROL_SOCKET_ENV, CONTROL_TOKEN_ENV, CONTROL_TOOLS_ENV, controlMcpServerSpec,
  remoteControlBridge, startControlBridge, type ControlBridge, type RemoteControlBridge } from './control-bridge.js';
import { createCustodyEnv, killAgent, registerAgent, unregisterAgent } from './custody.js';
import { claudeMessagesEffort, codexReasoningEffort } from './effort.js';
import { conversationToPromptText, messagesToDeliver } from './history.js';
import { ProviderStreamError, SandboxProviderFailure } from './limits.js';
import { modelProviderFromModel } from './provider-registry.js';
import { FREEHAND_MCP_TIMEOUT_S, FREEHAND_VENDORS, ensureLocalFreehand, freehandRemoteDirectory } from './freehand-install.js';
import { agentRecordId, isRemoteAgentWorld, REMOTE_ROOT, RemoteAgentCliUnavailable, remoteAgentEnv, spawnRemoteAgentProcess, turnAgent,
  validAcpSessionId, type RemoteSpawnedProcess } from './remote-process.js';
import { exportRemoteAcpSession, multiplexAcpChannel, prepareRemoteAcpTurn, SessionSaveFailure, type RemoteAcpTurn } from './remote-acp.js';
import { openStoredSession, saveSession, storedSession } from './session-store.js';
import { sessionSaveNotice } from './session-notice.js';
import { writeLocalFileStream } from '../world/stream-to-world.js';
import { sessionFiles } from './acp-harnesses.js';
import { PLATFORM_TOOL_SCHEMAS, turnToolHandlers } from './tools.js';
import { forWorld } from './desktop-tool.js';
import { workEnvironment } from './work-environment.js';
import { runChatCompletionsTurn } from './computerless.js';
import { ClaudeAdapter } from './claude.js';
import { trackProcess } from '../util/processes.js';
import type { AdapterTurn, AgentAdapter, PlatformToolContext, TurnInput } from './types.js';

/**
 * Freehand (Microsoft Research, github.com/microsoft/FreeHand, MIT): a harness
 * with a seven-line system prompt, one bash tool, and a transcript the model
 * edits itself. Behind the `freehand-harness` Early-access switch; wiki
 * `features/freehand-harness`.
 *
 * A turn is one headless run: `freehand -p - --json [--resume <session>]`, the
 * message on stdin, one JSON event per line on stdout. In a cloud world it runs
 * under `acp-relay.mjs` on the world's PTY like OpenCode, whose relay also
 * carries tavya's control tools; on this host it runs as a child process.
 *
 * Tools. Freehand reaches MCP servers from bash (`freehand mcp call <server>
 * <tool> '<json>'`), its own design, so tavya configures it as it configures
 * every harness: `karmax_control` (every tool tavya gives an agent, served by
 * this activity with the same handlers, token and checks as for OpenCode and
 * the API rails) and the task's MCP servers (the runner, which answers app
 * questions itself: wiki features/mcp-elicitation). Connected apps are tavya
 * tools. tavya's addendum to the system prompt names the command.
 *
 * Sessions are directories (`$FREEHAND_HOME/sessions/<id>/`), kept on the host
 * after every turn as OpenCode's exports are (`agent-sessions/freehand/<id>.json`)
 * and restored into a world that lacks them.
 */

/** A Freehand model is `vendor/model` (OpenCode's naming, so one model reads the same in both). */
export function freehandModel(model: string | undefined): { vendor: string; model: string } {
  const vendor = modelProviderFromModel(model);
  if (!vendor || !Object.hasOwn(FREEHAND_VENDORS, vendor))
    throw new Error(`Freehand runs models of ${Object.keys(FREEHAND_VENDORS).join(', ')} as vendor/model; "${model ?? ''}" is none of them`);
  return { vendor, model: model!.slice(vendor.length + 1) };
}

/** The effort Freehand sends unchanged: kept to what the vendor's model takes. */
export function freehandEffort(vendor: string, model: string, effort: string | undefined): string | undefined {
  if (!effort) return undefined;
  if (vendor === 'anthropic') return claudeMessagesEffort(model, effort);
  if (vendor === 'openai') return codexReasoningEffort(model, effort);
  return effort;
}

/** What tavya adds to Freehand's system prompt: its own instructions, and in
 * a few lines how its tools are reached from bash. `command` is Freehand as a
 * command (`<python> -m freehand`, as Freehand's own note names it when it is
 * not on the PATH): it runs commands in a login shell (`bash -lc`), whose
 * profile resets the PATH, so a bare `freehand` is not found there. */
export function freehandInstructions(systemPrompt: string, servers: string[], command = 'freehand'): string {
  const others = servers.filter((name) => name !== CONTROL_SERVER_NAME);
  return [
    systemPrompt.trim(),
    '',
    '## Tools from bash',
    `Every tool named above (pause, open_pr, update_status, create_task, read_memory, execute_connection_tool, …) is on the MCP server \`${CONTROL_SERVER_NAME}\`: `
      + `\`${command} mcp call ${CONTROL_SERVER_NAME} <tool> '<JSON arguments>'\` calls one (\`-\` instead of the JSON reads it from stdin, for long arguments), `
      + `\`${command} mcp tools ${CONTROL_SERVER_NAME} [<tool>]\` lists them or shows one's input schema.`
      + (others.length ? ` This task's other MCP servers, the same way: ${others.map((name) => `\`${name}\``).join(', ')}.` : ''),
    'A call may wait minutes for a person; it answers by itself. Its output is the tool\'s result; exit status 1 means the tool reported an error.',
  ].join('\n');
}

/** One session's files in a Freehand home (acp-harnesses.ts `sessionFiles`). */
export const FREEHAND_SESSION_LOCK = '.state/session.lock';

/** The `freehand mcp call|tools` a command runs, when it runs one. */
export function freehandMcpCommand(command: string | undefined): { action: 'call' | 'tools'; server: string; tool?: string } | undefined {
  const match = /(?:^|[;&|(]\s*|\s)(?:\S*\/)?freehand\s+mcp\s+(call|tools)\s+([A-Za-z0-9_.-]+)(?:\s+([A-Za-z0-9_.-]+))?/.exec(command ?? '');
  if (!match) return undefined;
  return { action: match[1] as 'call' | 'tools', server: match[2]!, ...(match[3] ? { tool: match[3] } : {}) };
}

/** Title of a tool-lookup step (`freehand mcp tools`): bookkeeping, not work
 * (turn-answer.ts), as Claude Code's ToolSearch is. */
export const FREEHAND_TOOL_LOOKUP = 'MCP tools';

/** A step of the run as tavya's timeline shows it. A tavya tool call is
 * titled as Codex titles one (`karmax_control · open_pr`), so the turn's
 * answer around open_pr or pause is read the same (turn-answer.ts). */
export function freehandToolActivity(id: string, args: { command?: unknown; description?: unknown } | undefined,
  phase: AgentActivity['phase'], result?: unknown): AgentActivity {
  const command = typeof args?.command === 'string' ? args.command : '';
  const description = typeof args?.description === 'string' ? args.description.trim() : '';
  const mcp = freehandMcpCommand(command);
  if (mcp?.action === 'call' && mcp.tool) {
    return { id, kind: 'tool', phase, title: `${mcp.server} · ${mcp.tool}`,
      ...(activityDetail(result ?? command) ? { detail: activityDetail(result ?? command)! } : {}) };
  }
  if (mcp) return { id, kind: 'tool', phase, title: FREEHAND_TOOL_LOOKUP, detail: `${mcp.server}${mcp.tool ? ` · ${mcp.tool}` : ''}` };
  const detail = activityDetail(result === undefined ? command : `$ ${command}\n${typeof result === 'string' ? result : JSON.stringify(result)}`);
  return { id, kind: 'command', phase, title: (description || command.split('\n')[0] || 'bash').slice(0, 200), ...(detail ? { detail } : {}) };
}

type Usage = { model_calls?: number; tool_calls?: number; input_tokens?: number; cached_tokens?: number;
  cache_write_tokens?: number; output_tokens?: number; cost_usd?: number };

/** The turn's tokens: Freehand counts the whole session, and its input
 * includes cache reads and writes (checked against a real Anthropic run). */
export function freehandTurnUsage(total: Usage | undefined, baseline: Usage | undefined, model: string): AdapterTurn['usage'] {
  if (!total) return undefined;
  const less = (key: keyof Usage) => Math.max(0, (Number(total[key]) || 0) - (Number(baseline?.[key]) || 0));
  const cacheRead = less('cached_tokens');
  const cacheWrite = less('cache_write_tokens');
  const counters = { inputTokens: Math.max(0, less('input_tokens') - cacheRead - cacheWrite), outputTokens: less('output_tokens'),
    cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite };
  return { ...counters, totalTokens: counters.inputTokens + cacheRead + cacheWrite + counters.outputTokens, models: { [model]: counters } };
}

/** Freehand statuses that end a headless run without its answer. */
const FAILED = new Set(['error', 'stopped_usage_limit', 'stopped_max_cost', 'stopped_max_turns', 'interrupted']);
/**
 * Freehand's give-up after a model's empty replies (0.1.1: runtime/agent.py). An empty reply is how a model ends a
 * turn with nothing left to say, which tavya's own tools invite ("end your turn without restating it" after
 * open_pr or pause); the other harnesses end such a turn quietly and tavya's empty-turn handling (#1114) judges it.
 * Freehand instead asks twice more and reports "error". Matched on its words: another wording fails the turn.
 */
const SILENT_END = /^the model returned no assistant text or tool calls in \d+ consecutive responses/;

export class FreehandAdapter implements AgentAdapter {
  readonly provider = 'freehand' as const;
  /** Freehand shows its model the context used, cost and time itself (wiki features/long-running). */
  readonly ownContextMeter = true;

  /** A task without a computer has no bash for Freehand: its model runs on
   * the API rail with tavya's tools, as OpenCode's does there. */
  async runComputerlessTurn(input: TurnInput, ctx: PlatformToolContext): Promise<AdapterTurn> {
    const { vendor, model } = freehandModel(input.profile.model);
    if (vendor === 'anthropic') return new ClaudeAdapter().runComputerlessTurn({ ...input, profile: { ...input.profile, provider: 'claude', model } }, ctx);
    return runChatCompletionsTurn(input, ctx);
  }

  async runTurn(input: TurnInput, ctx: PlatformToolContext): Promise<AdapterTurn> {
    const { vendor, model } = freehandModel(input.profile.model);
    const api = FREEHAND_VENDORS[vendor]!;
    const remote = isRemoteAgentWorld(input.world);
    const runtimeWorld = input.world.withoutProjectEnvironment?.() ?? input.world;
    const cwd = remote ? worldWorkingDirectory(runtimeWorld.handle) : input.world.handle.root;
    const key = input.resolvedAuth?.apiKey ?? (input.resolvedAuth ? undefined : process.env[api.key]);
    if (!key) throw new Error(`Freehand needs a ${vendor} API key for ${input.profile.model}`);
    const agent = turnAgent(input, ctx);
    const homeId = agentRecordId(agent);
    const handlers = turnToolHandlers(input.world, ctx, () => workEnvironment(input));
    const session = input.session && validAcpSessionId(input.session) ? input.session : undefined;
    const effort = freehandEffort(vendor, model, input.profile.effort);
    const servers: Record<string, Record<string, unknown>> = {};
    const work = workEnvironment(input);

    let remoteTurn: RemoteAcpTurn | undefined;
    let remoteBridge: RemoteControlBridge | undefined;
    let control: ControlBridge | undefined;
    let turnDir: string | undefined;
    const release = async () => {
      await control?.close();
      remoteBridge?.close();
      if (turnDir && !remote) fs.rmSync(turnDir, { recursive: true, force: true });
      await remoteTurn?.cleanup();
    };

    let home: string;
    let promptFile: string;
    let bin: string;
    const serverNames = [CONTROL_SERVER_NAME, ...(input.agentMcp ?? []).map((server) => server.name)];
    let instructions = '';
    try {
      if (remote) {
        instructions = freehandInstructions(input.systemPrompt, serverNames,
          `${path.posix.join(freehandRemoteDirectory(runtimeWorld), 'bin', 'python')} -m freehand`);
        remoteBridge = remoteControlBridge(handlers, forWorld(input.world, PLATFORM_TOOL_SCHEMAS, { personScreen: input.personScreen }));
        remoteTurn = await prepareRemoteAcpTurn(runtimeWorld, { provider: 'freehand', home: `${REMOTE_ROOT}/freehand/${homeId}`,
          ...(session ? { session } : {}), systemPrompt: instructions, ...(remoteBridge ? { controlTools: remoteBridge.tools } : {}) });
        home = remoteTurn.home.absolute;
        if (remoteBridge) servers[CONTROL_SERVER_NAME] = { command: remoteTurn.control.command, args: remoteTurn.control.args,
          env: { [CONTROL_SOCKET_ENV]: remoteTurn.relay.socket, [CONTROL_TOKEN_ENV]: remoteBridge.token,
            ...(remoteTurn.control.toolsFile ? { [CONTROL_TOOLS_ENV]: remoteTurn.control.toolsFile } : {}) } };
        promptFile = remoteTurn.promptFile;
        bin = 'freehand';
      } else {
        bin = await ensureLocalFreehand();
        instructions = freehandInstructions(input.systemPrompt, serverNames,
          process.env.KARMAX_FREEHAND_CMD ? bin : `${path.join(path.dirname(bin), 'python')} -m freehand`);
        home = path.join(karmaxHome(), 'agent-homes', 'freehand', homeId);
        fs.mkdirSync(home, { recursive: true, mode: 0o700 });
        if (session) await restoreLocalSession(home, session);
        control = await startControlBridge(handlers, forWorld(input.world, PLATFORM_TOOL_SCHEMAS, { personScreen: input.personScreen }));
        if (control) servers[CONTROL_SERVER_NAME] = controlMcpServerSpec(control);
        turnDir = fs.mkdtempSync(path.join(home, 'karmax-turn-'));
        promptFile = path.join(turnDir, 'system-prompt.md');
      }
      // The task's own MCP servers stay up between calls, as in every other
      // harness (a browser's open page, a server's own state).
      for (const server of input.agentMcp ?? [])
        servers[server.name] = { command: server.command, args: server.args ?? [], env: server.env ?? {}, persistent: true };
      const config = {
        // tavya bounds a turn; Freehand's own stops would end it with work undone.
        unbounded_connection_retries: false,
        notify: 'off',
        // The task's instructions (AGENTS.md, CLAUDE.md) are read, as Claude Code and Codex read theirs.
        projects: { [cwd]: 'trusted' },
        mcp_servers: servers,
        // Commands get the task's environment, never the model's key; and the
        // `freehand mcp call` the model runs waits as long as tavya's tools may.
        shell_environment_policy: { exclude: [api.key], set: { FREEHAND_MCP_TIMEOUT_S: String(FREEHAND_MCP_TIMEOUT_S) } },
      };
      const write = async (absolute: string, content: string) => {
        if (!remote) { fs.writeFileSync(absolute, content, { mode: 0o600 }); return; }
        await runtimeWorld.writeFileBuffer!(path.posix.relative(runtimeWorld.handle.root, absolute), Buffer.from(content));
      };
      if (!remote) await write(promptFile, instructions);
      await write(remote ? path.posix.join(home, 'config.json') : path.join(home, 'config.json'), JSON.stringify(config, null, 1));
      if (remote) {
        // The project's own trust decision is per repository root: name the world's too.
        const roots = await runtimeWorld.exec('bash', ['-c', 'git rev-parse --show-toplevel 2>/dev/null || true'], { cwd }).catch(() => undefined);
        const root = roots?.stdout.trim();
        if (root && root !== cwd) {
          (config.projects as Record<string, string>)[root] = 'trusted';
          await write(path.posix.join(home, 'config.json'), JSON.stringify(config, null, 1));
        }
      }
    } catch (error) {
      await release();
      throw error;
    }

    const args = ['--karmax-prompt', promptFile, '--karmax-workdir', cwd,
      ...(session ? ['--resume', session, ...(input.fork ? ['--karmax-fork'] : [])] : []),
      '-p', '-', '--json', '--provider', api.api, '--model', model,
      ...(api.base ? ['--api-base', api.base, '--api-key-env', api.key] : []),
      ...(effort ? ['--effort', effort] : [])];
    const harnessEnv: Record<string, string> = {
      FREEHAND_HOME: home,
      FREEHAND_MCP_TIMEOUT_S: String(FREEHAND_MCP_TIMEOUT_S),
      [api.key]: key,
      PYTHONUNBUFFERED: '1',
    };

    let child: ChildProcess | RemoteSpawnedProcess;
    let io: { stdin: Writable; stdout: Readable };
    let remoteProcess: RemoteSpawnedProcess | undefined;
    if (remote) {
      const env = remoteAgentEnv('freehand', home, { ...harnessEnv,
        KARMAX_GATEWAY_URL: process.env.KARMAX_PUBLIC_URL ?? process.env.KARMAX_GATEWAY_URL }, [api.key, 'FREEHAND_MCP_TIMEOUT_S', 'PYTHONUNBUFFERED']);
      // The task's environment reaches the commands the model runs, as in a terminal of the world.
      for (const [name, value] of Object.entries(work)) env[name] ??= value;
      env.PATH = `${remoteTurn!.home.runtimeBin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;
      remoteProcess = spawnRemoteAgentProcess({ world: runtimeWorld, provider: 'freehand', agent, command: 'freehand', args, cwd, env,
        home, relay: remoteTurn!.relay, ...(remoteTurn!.prelude ? { prelude: remoteTurn!.prelude } : {}), ...(input.launchWrapper ? { wrapper: input.launchWrapper } : {}), ...(ctx.signal ? { signal: ctx.signal } : {}) });
      remoteProcess.on('error', () => {});
      const channel = multiplexAcpChannel(remoteProcess, (frame) => remoteBridge?.serve(frame, (reply) => channel.sendControl(reply)));
      child = remoteProcess;
      io = channel;
    } else {
      const base = scrubbedEnv({ provider: 'freehand', ...(input.extraEnv ? { extra: input.extraEnv } : {}) });
      const custody = createCustodyEnv({ ...base, ...work, ...harnessEnv });
      const local = spawn(bin, args, { cwd, env: custody.env as Record<string, string>, stdio: ['pipe', 'pipe', 'pipe'], detached: true, windowsHide: true });
      local.on('error', () => {});
      if (local.pid) {
        registerAgent({ pid: local.pid, cmd: 'freehand', provider: 'freehand', taskId: input.world.handle.id, role: input.role,
          owner: process.pid, custodyId: custody.custodyId, startedAt: Date.now() });
        local.once('exit', trackProcess({ pid: local.pid, kind: 'agent', label: `freehand agent (${input.role})`, taskId: input.world.handle.id,
          startedAt: Date.now(), kill: (signal) => void killAgent(local.pid, signal === 'SIGKILL' ? 0 : 2500, custody.custodyId) }));
      }
      child = local;
      io = { stdin: local.stdin!, stdout: local.stdout! };
      ctx.signal?.addEventListener('abort', () => { if (local.pid) void killAgent(local.pid, 2500, custody.custodyId); }, { once: true });
    }
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer | string) => { stderr = `${stderr}${chunk}`.slice(-4000); });

    // The message: what this turn delivers, as one text (Freehand takes text).
    const prompt = conversationToPromptText(messagesToDeliver(input)).replace(/[\x04\x1e]/g, '');
    io.stdin.on('error', () => {});
    // Freehand reads the message to its end. In a cloud world the PTY stays
    // open after it, carrying tool answers back (the relay ends the harness's
    // input at 0x04 and keeps routing control frames): ending the stream
    // would leave every tavya tool call there unanswered.
    if (remote) io.stdin.write(`${prompt}\n\x04\n`);
    else io.stdin.end(`${prompt}\n`);

    let sessionId: string | undefined;
    let baseline: Usage | undefined;
    let contextTokens: number | undefined;
    let compacted = false;
    let result: { status?: string; summary?: string; usage?: Usage } | undefined;
    const messages: string[] = [];
    let message: { id: string; text: string } | undefined;
    let thought: { id: string; text: string } | undefined;
    let items = 0;
    let call = 0;
    const open: Array<{ id: string; args: any }> = [];
    const endMessage = () => {
      if (message?.text.trim()) {
        messages.push(message.text);
        void ctx.emitActivity({ id: message.id, kind: 'message', phase: 'completed', title: message.text });
      }
      message = undefined;
    };
    const endThought = () => {
      if (thought?.text.trim()) void ctx.emitActivity({ id: thought.id, kind: 'reasoning', phase: 'completed', title: 'Reasoning', detail: thought.text });
      thought = undefined;
    };
    const onEvent = (event: any) => {
      switch (event?.type) {
        case 'karmax_usage_baseline': baseline = event; break;
        case 'karmax_context': if (Number(event.tokens) > 0) contextTokens = Number(event.tokens); break;
        case 'compaction': compacted = true; break;
        case 'session':
          if (typeof event.id === 'string' && validAcpSessionId(event.id)) { sessionId = event.id; ctx.onSession?.(event.id); }
          break;
        case 'model_call': endThought(); endMessage(); call++; ctx.heartbeat?.(); break;
        case 'text': {
          endThought();
          message ??= { id: `freehand-${call}-message-${++items}`, text: '' };
          message.text += String(event.delta ?? '');
          ctx.emit(message.text, 'assistant');
          break;
        }
        case 'reasoning':
          thought ??= { id: `freehand-${call}-reasoning-${++items}`, text: '' };
          thought.text += String(event.delta ?? '');
          break;
        case 'tool_start': {
          endThought(); endMessage();
          const id = `freehand-${call}-tool-${++items}`;
          open.push({ id, args: event.args });
          void ctx.emitActivity(freehandToolActivity(id, event.args, 'started'));
          ctx.heartbeat?.();
          break;
        }
        case 'tool_end': {
          const started = open.shift();
          if (started) void ctx.emitActivity(freehandToolActivity(started.id, started.args, 'completed', event.result));
          ctx.heartbeat?.();
          break;
        }
        case 'context_edit':
          void ctx.emitActivity({ id: `freehand-${call}-context-${++items}`, kind: 'status', phase: 'completed', title: 'Edited its context',
            ...(activityDetail(event) ? { detail: activityDetail(event)! } : {}) });
          break;
        case 'retry':
          if (event.layer === 'empty') break; // a silent model, not a failing call: see SILENT_END
          void ctx.emitActivity({ id: `freehand-${call}-retry-${++items}`, kind: 'status', phase: 'completed',
            title: `Retrying the model call (${String(event.reason ?? 'error')})` });
          break;
        case 'result': endThought(); endMessage(); result = event; break;
      }
    };
    let pending = '';
    io.stdout.on('data', (chunk: Buffer | string) => {
      pending += chunk.toString();
      let index: number;
      while ((index = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, index).trim();
        pending = pending.slice(index + 1);
        if (!line.startsWith('{')) continue;
        try { onEvent(JSON.parse(line)); } catch { /* not an event */ }
      }
    });
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => resolve({ code, signal }));
    });
    if (!remote && (child as ChildProcess).pid) unregisterAgent((child as ChildProcess).pid);
    // Wherever the turn ended, the host keeps the session as it now is.
    let saveError: SessionSaveFailure | undefined;
    if (sessionId) {
      saveError = remote
        ? await exportRemoteAcpSession(runtimeWorld, 'freehand', remoteTurn!.home, sessionId, { cwd, env: {} })
        : await saveLocalSession(home, sessionId);
    }
    await release();
    if (saveError) void ctx.emitActivity({ id: 'freehand-session-save', kind: 'status', ...sessionSaveNotice(saveError) });
    const usage = freehandTurnUsage(result?.usage, baseline, input.profile.model!);
    if (usage) ctx.reportUsage?.(usage);
    if (ctx.signal?.aborted) throw new Error('freehand turn cancelled');
    if (remoteProcess?.unavailable) {
      // The install's own last words (no Python 3.10, PyPI unreachable), not npm's.
      const said = stderr.trim().split('\n').reverse().find((line) => /freehand|python/i.test(line));
      throw said ? new RemoteAgentCliUnavailable(remoteProcess.unavailable.packageSpec, said.trim().slice(0, 300)) : remoteProcess.unavailable;
    }
    if (remoteProcess?.lost && !result) throw remoteProcess.lost;
    if (!result) {
      throw new Error(`Freehand ended without a result (exit ${exit.code ?? exit.signal ?? 'unknown'})${stderr.trim() ? `: ${stderr.trim().slice(-1500)}` : ''}`);
    }
    if (FAILED.has(String(result.status)) && !(result.status === 'error' && SILENT_END.test(String(result.summary ?? '')))) {
      // The model service's own words (a quota, a refused key): classified as
      // every harness's provider errors are (limits.ts).
      const failure = new ProviderStreamError(String(result.summary || `Freehand stopped: ${result.status}`));
      throw remote ? new SandboxProviderFailure(failure) : failure;
    }
    return {
      termination: { kind: 'success', status: result.status === 'error' ? 'done' : String(result.status ?? 'done') },
      ...(sessionId ? { session: sessionId } : {}),
      output: messages.join('\n\n'),
      ...(usage ? { usage } : {}),
      ...(contextTokens || compacted ? { context: { ...(contextTokens ? { tokens: contextTokens } : {}), ...(compacted ? { compacted } : {}) } } : {}),
    };
  }
}

/** This host's copy of a session into an agent's local home, when that home lacks it. */
async function restoreLocalSession(home: string, session: string): Promise<void> {
  if (fs.existsSync(path.join(home, 'sessions', session))) return;
  const stored = storedSession('freehand', session);
  if (!stored) return;
  const file = path.join(home, `karmax-import-${session}.json`);
  try {
    await writeLocalFileStream(file, openStoredSession(stored), {}, { file: 0o600 });
    await promisify(execFile)(process.execPath, [fileURLToPath(new URL('./acp-session-files.mjs', import.meta.url)), 'import', home, session,
      JSON.stringify(sessionFiles('freehand', session)), file]);
  } finally { fs.rmSync(file, { force: true }); }
}

/** Keep a local session on the host as a cloud world's is kept. */
async function saveLocalSession(home: string, session: string): Promise<SessionSaveFailure | undefined> {
  const file = path.join(home, `karmax-export-${session}.json`);
  try {
    await promisify(execFile)(process.execPath, [fileURLToPath(new URL('./acp-session-files.mjs', import.meta.url)), 'export', home, session,
      JSON.stringify(sessionFiles('freehand', session)), file], { maxBuffer: 1024 * 1024 });
    await saveSession('freehand', session, fs.createReadStream(file), { compressed: false });
    return undefined;
  } catch (error) {
    return SessionSaveFailure.from(error, 'freehand', session);
  } finally { fs.rmSync(file, { force: true }); }
}
