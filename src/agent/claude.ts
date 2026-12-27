import type { AgentActivity } from '../domain/types.js';
import { claudeWorkEnvironment, workEnvironment } from './work-environment.js';
import { ReportedUsage } from '../timing/usage.js';
import { ClaudeStreamUsage } from './claude-stream-usage.js';
import { readAnthropicMessage, readStreamOnceMore } from './api-streams.js';
import { currentTiming, timed } from '../timing/index.js';
import { apiMcpTools } from '../mcp/connections/client.js';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AdapterTurn, AgentAdapter, PlatformToolContext, TurnInput, RUNAWAY_BACKSTOP } from './types.js';
import { TOOL_SCHEMAS, PLATFORM_TOOL_SCHEMAS, SDK_CONTROL_TOOL_SCHEMAS, COMPUTERLESS_TOOL_SCHEMAS, computerlessToolHandlers, turnToolHandlers } from './tools.js';
import { AskToolset, isComputerlessWorld, loginNeedsComputer, platformOnlyHarness } from './computerless.js';
import { CLAUDE_DEFAULT_MODEL, claudeMaxTokens, claudeMessagesEffort } from './effort.js';
import { anthropicPromptContent, anthropicUserContent } from './images.js';
import { messagesToDeliver } from './history.js';
import { messagesConversation, refusedThinking, requestPrefix } from './messages-session.js';
import { createFollowUpInjector, toSdkUserMessage, followUpContent, withClaudeStartupDeadline, endBoundedStream } from './sdk-stream.js';
import { agentMcpToConfig } from '../contrib/manifests.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { newSubagentTracker, trackTaskMessage, pendingSubagentCount, pendingBackgroundShellCount, backgroundShellDescriptions } from './subagents.js';
import {
  AGENT_INPUT_LOST,
  AgentChannelLost,
  AgentToolsUnavailable,
  toolsUnavailableActivity,
  toolsUnavailableNotice,
  HarnessError,
  ProviderFailure,
  apiThrottle,
  classifyLimitError,
  isNetworkEdgeBlock,
  isTransportError,
  NetworkEdgeBlock,
  providerErrorFromMessage,
  providerFailure,
  SandboxProviderFailure,
  CLAUDE_REFUSAL_CODES,
  loginRefusalNotice,
} from './limits.js';
import { spawn } from 'node:child_process';
import { createCustodyEnv, registerAgent, releaseAgent, killAgent } from './custody.js';
import { trackProcess } from '../util/processes.js';
import { activityDetail, claudeToolActivity, toolActivityDetail } from './activity.js';
import { forWorld } from './desktop-tool.js';
import { isToolOutput, mcpContent, messagesToolResultContent, type ToolHandlers } from './tool-output.js';
import { claudeAccessToken, hasClaudeNativeCredential, platformMcpSpec } from '../autonomy/config-homes.js';
import { isRemoteAgentWorld, remoteAgentEnv, seedRemoteAgentHome, spawnRemoteAgentProcess, type RemoteSpawnedProcess,
  syncRemoteAgentHomeBestEffort, turnAgent } from './remote-process.js';
import { worldWorkingDirectory } from '../world/types.js';
import { recoverClaudeToolInputs } from './claude-history.js';
import { ensureClaudeAccessTokenFresh, refreshClaudeAccessToken } from './usage.js';
import { modelLoginsFor } from '../autonomy/model-logins.js';
import { boundedStartupProbe, startupStderrSummary } from './startup-diagnostics.js';
import { BRAND } from '../domain/brand.js';
import { claudeCodeExecutableOption } from './provider-cli.js';

/**
 * Claude provider adapter (SPEC §7.1, §9.1: the Claude Agent SDK / Messages API,
 * never the bare CLI). Two auth routes:
 *   - ANTHROPIC_API_KEY → the Messages API tool-use loop (this file).
 *   - ambient Claude Code login → the Agent SDK (same harness as Claude Code),
 *     loaded lazily so its absence never breaks the build.
 */
/** Messages-API tool definitions: every provider-neutral schema, Anthropic-shaped.
 *  Exported so the cross-rail control-tool coverage test reads the SAME list the
 *  rail sends rather than a restatement of it. */
export const MESSAGES_API_TOOLS = TOOL_SCHEMAS.map((t) => ({
  name: t.name, description: t.description, input_schema: t.parameters,
}));

/** A duration in milliseconds from the environment, else `fallback`. */
/** The model Claude Code names on an assistant frame it made itself (an API
 * error's notice), not one a model answered. */
const SYNTHETIC_MODEL = '<synthetic>';

/** A login the provider refused, known by its notice (`loginRefusalNotice`). */
function refusedLogin(text: string, code: string): ProviderFailure {
  return providerFailure(text.trim(), { kind: 'credential', permanence: 'hard', provider: 'claude', source: 'message',
    diagnostic: { code, message: text.trim().slice(0, 500) } });
}

function envMs(name: string, fallback: number): number {
  const value = process.env[name]?.trim();
  const parsed = value ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 2_147_483_647 ? parsed : fallback;
}

/** The API refused a thinking block of a resumed session (#1220's 400): the
 * loop drops them all and asks once more (messages-session.ts). */
class ThinkingRefused extends Error {}

/** A turn's state across its bounded credential recovery: how many messages its
 * session has consumed, and the access token projected into the sandbox. */
interface ClaudeRecovery { deliveredMessages: number; projected?: string }

/** The canonical login's access token now (a managed login's cache synced from the vault first). */
async function currentClaudeAccessToken(configHome: string): Promise<string | undefined> {
  await modelLoginsFor(configHome)?.sync(configHome).catch(() => undefined);
  return claudeAccessToken(configHome);
}

export class ClaudeAdapter implements AgentAdapter {
  readonly provider = 'claude' as const;

  static hasApiKey(): boolean {
    return !!process.env.ANTHROPIC_API_KEY;
  }

  static hasAmbientLogin(): boolean {
    try {
      const dir = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
      return hasClaudeNativeCredential(dir);
    } catch {
      return false;
    }
  }

  async runTurn(input: TurnInput, ctx: PlatformToolContext): Promise<AdapterTurn> {
    // Optional for compatibility with third-party adapters/test harnesses built
    // before structured timeline events were introduced.
    ctx.emitActivity ??= () => {};
    const auth = input.resolvedAuth;
    // Route on the turn's coordinator-resolved auth first: a model gateway →
    // Claude Code pointed at it (wiki features/model-gateways); an API key →
    // the Messages API (metered); a config home → the subscription login
    // (Agent SDK). Only with no explicit lease material do we fall back to the
    // ambient environment.
    if (auth?.gateway) return this.runAgentSdk(input, ctx);
    if (auth?.apiKey) return this.runMessagesApi(input, ctx);
    if (auth?.configHome) return this.runAgentSdk(input, ctx);
    if (ClaudeAdapter.hasApiKey()) return this.runMessagesApi(input, ctx);
    if (ClaudeAdapter.hasAmbientLogin()) return this.runAgentSdk(input, ctx);
    throw new Error('ClaudeAdapter: no ANTHROPIC_API_KEY and no Claude Code login found');
  }

  /** A task without a computer: the Messages API loop with only tavya's own
   * tools, on the key the activity resolved for the organization
   * (computerlessApiKey) — never the worker's environment. A Claude Code
   * login is its CLI, which needs a computer. */
  async runComputerlessTurn(input: TurnInput, ctx: PlatformToolContext): Promise<AdapterTurn> {
    if (!input.resolvedAuth?.apiKey) throw loginNeedsComputer('claude');
    return this.runMessagesApi(input, ctx);
  }

  // ─── Anthropic Messages API (tool-use loop) ─────────────────────────────────
  private async runMessagesApi(input: TurnInput, ctx: PlatformToolContext): Promise<AdapterTurn> {
    const apiKey = input.resolvedAuth?.apiKey ?? process.env.ANTHROPIC_API_KEY!;
    const baseUrl = process.env.KARMAX_ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com';
    // Must match `defaultModel('claude')` — a model-less profile otherwise silently
    // lost its reasoning effort here (the old fallback, claude-sonnet-4-5, is real
    // but not effort-capable, so `claudeMessagesEffort` returned undefined for it).
    const model = input.profile.model ?? CLAUDE_DEFAULT_MODEL;
    (await (await currentTiming())?.mark('provider.selected', { provider: 'claude', model }));
    // Without a computer: tavya's own tools only, and no MCP server to start.
    const computerless = isComputerlessWorld(input.world);
    const mcp = computerless ? { tools: [], handlers: {}, unavailable: [], close: async () => {} }
      : await apiMcpTools(input.world, input.agentMcp, ctx.signal, input.toolsOptional);
    if (mcp.unavailable.length) await ctx.emitActivity?.(toolsUnavailableActivity(mcp.unavailable));
    const reportedUsage = new ReportedUsage();
    try {
    // Without a computer, Ask's own tool set (more_tools turns on the rest).
    const toolset = computerless ? new AskToolset(computerlessToolHandlers(input.world, ctx)) : undefined;
    const handlers: ToolHandlers = toolset ? toolset.asHandlers()
      : { ...turnToolHandlers(input.world, ctx, () => workEnvironment(input)), ...mcp.handlers };
    const staticTools = [...forWorld(input.world, MESSAGES_API_TOOLS, { personScreen: input.personScreen }), ...mcp.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }))];
    const tools = () => toolset ? toolset.schemas().map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })) : staticTools;

    // The conversation the agent had (wiki features/messages-api-sessions):
    // its tool calls and results, its thinking, kept between turns as Claude
    // Code keeps its own (#1252). A turn appends to it as it goes.
    const conversation = messagesConversation(input);
    const session = conversation.session;
    if (conversation.renewed) await ctx.emitActivity({ id: 'messages-session-renewed', kind: 'status', phase: 'completed',
      title: 'Started a fresh session from the conversation', detail: conversation.renewed });
    ctx.onSession?.(session.id);
    const messages = session.messages;

    const maxIters = input.maxTurns ?? input.profile.maxTurns ?? RUNAWAY_BACKSTOP;
    let finalText = '';
    let terminalStatus: string | undefined;
    let terminalReason: string | undefined;
    // How many `input.messages` this turn has consumed: the conversation above
    // holds all of them (resumed, or replayed), so it starts having delivered them
    // all; follow-ups that land mid-turn are folded in at the idle boundary below (SPEC §5.6).
    let deliveredIndex = input.messages.length;
    const system = input.systemPrompt + (mcp.unavailable.length ? `\n\n${toolsUnavailableNotice(mcp.unavailable)}` : '');
    // The API refusing a thinking block anyway (its conversation changed in a
    // way the prefix check below cannot see): drop them all and ask again, once.
    let thinkingRecovered = false;
    let context: number | undefined;
    // Fold any follow-ups queued at/after `deliveredIndex` into the running exchange
    // as fresh user turns — same-activity injection so the agent keeps working instead
    // of ending the turn and re-running from scratch. Returns how many were added.
    const injectFollowUps = async (): Promise<number> => {
      if (!ctx.pullFollowUps) return 0;
      let added = 0;
      try {
        for (const m of await ctx.pullFollowUps(deliveredIndex)) {
          if (m.role !== 'system' && m.role !== 'agent') {
            session.append({ role: 'user', content: anthropicUserContent(m) });
            added++;
          }
          deliveredIndex++;
          ctx.followUpsDelivered?.(deliveredIndex);
        }
      } catch { /* a failed poll must never break the turn */ }
      return added;
    };

    for (let i = 0; i < maxIters; i++) {
      if (ctx.signal?.aborted) break; // cancelled mid-turn (SPEC §5.6)
      ctx.heartbeat?.(); // let Temporal deliver a pending cancellation
      const requestTools = tools();
      // Thinking blocks are bound to the system prompt and tools they were
      // written under: the earlier ones go when either changed (messages-session.ts).
      session.bindTo(requestPrefix(system, requestTools));
      const round = () => timed('provider.roundtrip', () => readStreamOnceMore('Anthropic API', async () => {
        const res = await fetch(`${baseUrl}/v1/messages`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model,
            // A whole coding response (a rewritten file, a long explanation + tool call)
            // can exceed 8192 output tokens; too low a cap truncates mid-response, which
            // the loop below then has to recover from at the cost of an extra billed
            // round trip. Derived per model (see effort.ts) instead of hard-coded.
            max_tokens: claudeMaxTokens(model),
            system,
            messages,
            tools: requestTools,
            // The prefix (tools, system, the conversation so far) is read from cache by
            // every later round: an Ask makes 5–10 (ask-eval 2026-11-19: 0% cached without it).
            // In long-running mode for an hour, the TTL its idle rule counts
            // on (PROMPT_CACHE_TTL_MS): a turn within the hour of the last
            // rereads the kept session from cache, as on a Claude login.
            cache_control: input.longRunning ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' },
            // Reasoning effort (SPEC §10.5) — sent only on models that accept it.
            ...(claudeMessagesEffort(model, input.profile.effort) ? { output_config: { effort: claudeMessagesEffort(model, input.profile.effort) } } : {}),
            // Text reaches the task as it is generated (LT-5); the reader rebuilds
            // the same message object the non-streaming response carries.
            stream: true,
          }),
          signal: ctx.signal,
        });
        if (!res.ok) {
          const body = await res.text();
          if (res.status === 400 && !thinkingRecovered && refusedThinking(body) && session.hasThinking()) throw new ThinkingRefused();
          const message = `Anthropic API ${res.status}: ${body.slice(0, 500)}`;
          throw providerErrorFromMessage('claude', message, 'structured', apiThrottle(res));
        }
        const data = await readAnthropicMessage(res, (text) => ctx.emit(text, 'assistant'));
        (await (await currentTiming())?.markOnce('first.output'));
        return data;
      }));
      let data = await round().catch((error: unknown) => { if (error instanceof ThinkingRefused) return undefined; throw error; });
      if (!data) {
        thinkingRecovered = true;
        session.stripThinking();
        await ctx.emitActivity({ id: 'messages-thinking-dropped', kind: 'status', phase: 'completed',
          title: "Dropped the session's earlier thinking, which the API no longer accepted" });
        data = await round();
      }
      // Usage accounting is required even when timing collection is absent.
      const roundUsage = reportedUsage.add(data.usage, 'claude');
      (await (await currentTiming())?.mark('provider.usage', roundUsage));
      // The session's size: this request's input, cache included (long-running
      // mode's meter), and with its reply what the next request rereads.
      const usage = data.usage ?? {};
      const requestInput = (Number(usage.input_tokens) || 0) + (Number(usage.cache_read_input_tokens) || 0)
        + (Number(usage.cache_creation_input_tokens) || 0);
      if (requestInput) context = requestInput;
      // A reply with no content at all is no message (the API refuses an empty one).
      if (data.content?.length) session.append({ role: 'assistant', content: data.content },
        requestInput ? requestInput + (Number(usage.output_tokens) || 0) : undefined);
      const toolUses = (data.content ?? []).filter((b: any) => b.type === 'tool_use');
      const text = (data.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n');
      if (text) {
        finalText = text;
        ctx.emit(text, 'assistant');
        ctx.emitActivity({ id: `message-${i}`, kind: 'message', phase: 'completed', title: text });
      }
      if (toolUses.length === 0) {
        // A `max_tokens` cut-off is a TRUNCATED response, not a finished turn — the
        // model ran out of output budget mid-thought (often right after narrating an
        // action, before emitting its tool_use). Breaking here treats that chopped-off
        // preamble as completion, which surfaces the task at Review having done nothing
        // — the metered-path twin of the "agent just stopped" bug. Ask it to continue
        // instead; the enclosing maxIters loop bounds this so it can't spin forever.
        if (data.stop_reason === 'max_tokens') {
          session.append({ role: 'user', content: 'Continue.' });
          continue;
        }
        if (data.stop_reason !== 'end_turn') {
          throw new Error(
            `Anthropic Messages turn did not complete successfully (stop_reason=${String(data.stop_reason ?? 'missing')})`,
          );
        }
        // The agent is idle. If a follow-up landed mid-turn, fold it in and keep going
        // in this same activity rather than ending the turn (SPEC §5.6); else finish.
        if (await injectFollowUps()) continue;
        terminalStatus = 'end_turn';
        terminalReason = data.stop_reason;
        break;
      }

      const toolResults: any[] = [];
      let completed = false;
      for (const use of toolUses) {
        const handler = handlers[use.name];
        ctx.emitActivity(claudeToolActivity(use, 'started'));
        let result: unknown;
        let failed = false;
        try {
          if (!handler) throw new Error(`unknown tool ${use.name}`);
          result = await handler(use.input ?? {});
        } catch (error) {
          failed = true;
          result = error instanceof Error ? error.message : String(error);
        }
        ctx.emitActivity(claudeToolActivity(use, 'completed', result));
        toolResults.push({ type: 'tool_result', tool_use_id: use.id, ...(failed ? { is_error: true } : {}),
          content: typeof result === 'string' ? result : isToolOutput(result) ? messagesToolResultContent(result) : JSON.stringify(result) });
        if (!failed && use.name === 'signal_completion') completed = true;
      }
      session.append({ role: 'user', content: toolResults });
      if (completed) {
        terminalStatus = 'tool_use';
        terminalReason = 'signal_completion';
        break;
      }
    }

    if (ctx.signal?.aborted) throw new Error('Anthropic Messages turn cancelled');
    if (!terminalStatus) {
      throw new Error(`Anthropic Messages turn exceeded its ${maxIters}-iteration backstop without a successful terminal response`);
    }

    // The next turn resumes this conversation by its id (SPEC §7.2); its end
    // is where a fork at this turn's reply cuts it.
    session.endTurn();
    return {
      termination: { kind: 'success', status: terminalStatus, ...(terminalReason ? { reason: terminalReason } : {}) },
      session: session.id,
      output: finalText,
      delivered: deliveredIndex,
      usage: reportedUsage.total(),
      ...(context ? { context: { tokens: context } } : {}),
    };
    } finally {
      ctx.reportUsage?.(reportedUsage.total());
      try { await mcp.close(); } catch { /* cleanup must not replace the turn outcome */ }
    }
  }

  // ─── Claude Agent SDK (ambient Claude Code login) ───────────────────────────
  private async runAgentSdk(input: TurnInput, ctx: PlatformToolContext): Promise<AdapterTurn> {
    // One meter for the turn, across a retried attempt: both spent the account's quota.
    const meter = new ClaudeStreamUsage();
    try { return await this.runAgentSdkWithRecovery(input, ctx, meter); }
    catch (error) {
      // A sandbox controls its PTY bytes. Preserve its turn failure, but shared
      // account health must come from a host-side check (confirmSandboxFailure).
      if (isRemoteAgentWorld(input.harnessWorld ?? input.world) && error instanceof ProviderFailure)
        throw new SandboxProviderFailure(error);
      throw error;
    } finally { ctx.reportUsage?.(meter.total()); }
  }

  private async runAgentSdkWithRecovery(input: TurnInput, ctx: PlatformToolContext, meter: ClaudeStreamUsage): Promise<AdapterTurn> {
    const configHome = input.resolvedAuth?.configHome
      ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
    input = { ...input, resolvedAuth: { ...input.resolvedAuth, configHome } };
    if (input.session) {
      // A repair for old imports only: when it cannot run, resume the session as
      // it is rather than stop the turn over it (tavya-error 41e73baa5a24ad6f).
      const repaired = await recoverClaudeToolInputs({ session: input.session, configHome, world: input.harnessWorld ?? input.world })
        .catch((error: unknown) => {
          if (ctx.signal?.aborted) throw error;
          ctx.emitActivity?.({ id: 'claude-history-recovery', kind: 'error', phase: 'failed',
            title: 'Could not check the Claude history for imported tool inputs; resuming it as it is',
            detail: activityDetail(error instanceof Error ? error.message : error) });
          return undefined;
        });
      if (repaired) {
        input = { ...input, session: repaired, fork: false };
        ctx.emitActivity?.({ id: 'claude-history-recovery', kind: 'status', phase: 'completed',
          title: 'Recovered imported Claude tool inputs; resuming a repaired copy' });
      }
    }
    if (!hasClaudeNativeCredential(configHome)) return this.runAgentSdkAttempt(input, ctx, meter);
    const recovery: ClaudeRecovery = { deliveredMessages: input.deliveredMessages ?? 0 };
    const messages = [...input.messages];
    let latestSession = input.session;
    let fork = input.fork;
    const retryCtx: PlatformToolContext = {
      ...ctx,
      ...(ctx.pullFollowUps ? { pullFollowUps: async (from: number) => {
        const news = await ctx.pullFollowUps!(from);
        messages.splice(from, news.length, ...news);
        return news;
      } } : {}),
      onSession: (session) => { latestSession = session; fork = false; ctx.onSession?.(session); },
    };
    try {
      return await this.runAgentSdkAttempt(input, retryCtx, meter, recovery);
    } catch (error) {
      // Native local refresh normally handles expiry; remote projections have
      // no refresh authority. Recover once, before the activity quarantines a
      // refreshable login as a hard credential failure, when the sandbox's copy
      // of the token is merely out of date:
      // - it expired: refresh the canonical login, then project it again;
      // - the canonical login changed since it was projected (another turn's
      //   preflight rotated it, or a person signed in again): Anthropic revokes
      //   the previous access token on rotation, so every turn still holding it
      //   fails with "OAuth token revoked" while the login is fine. Project the
      //   current one; no refresh is spent.
      // A revocation of the token the host still holds is a real sign-out: it
      // stays a credential failure (confirmSandboxFailure judges it).
      if (ctx.signal?.aborted || !(error instanceof ProviderFailure) || error.metadata.kind !== 'credential') throw error;
      const expired = /\b(?:oauth|access) token\b.*\bexpired\b|\bexpired\b.*\b(?:oauth|access) token\b/i.test(error.message);
      const superseded = recovery.projected !== undefined && await currentClaudeAccessToken(configHome) !== recovery.projected;
      if (!expired && !superseded) throw error;
      if (superseded) {
        if (ctx.signal?.aborted) throw error;
        ctx.emitActivity({ id: 'claude-credential-recovery', kind: 'status', phase: 'completed',
          title: 'Claude login was renewed during the turn; resuming with the new token' });
      } else {
        ctx.emitActivity({ id: 'claude-credential-recovery', kind: 'status', phase: 'started',
          title: 'Refreshing Claude access token' });
        try {
          await refreshClaudeAccessToken({ configHome });
        } catch (refreshError) {
          ctx.emitActivity({ id: 'claude-credential-recovery', kind: 'status', phase: 'failed',
            title: 'Could not refresh Claude access token',
            detail: activityDetail(refreshError instanceof Error ? refreshError.message : refreshError) });
          // A signed-out login is the more precise diagnosis than the expiry.
          throw refreshError instanceof ProviderFailure ? refreshError : error;
        }
        if (ctx.signal?.aborted) throw error;
        ctx.emitActivity({ id: 'claude-credential-recovery', kind: 'status', phase: 'completed',
          title: 'Refreshed Claude access token; resuming turn' });
      }
      return this.runAgentSdkAttempt({ ...input, messages, deliveredMessages: recovery.deliveredMessages,
        ...(latestSession ? { session: latestSession, fork } : {}) }, retryCtx, meter, recovery);
    }
  }

  private async runAgentSdkAttempt(input: TurnInput, ctx: PlatformToolContext, meter: ClaudeStreamUsage,
    recovery?: ClaudeRecovery): Promise<AdapterTurn> {
    // A login of a task without a computer has no shell to give an environment to.
    const work = platformOnlyHarness(input) ? { settings: undefined, update: async () => {}, cleanup: async () => {} }
      : await claudeWorkEnvironment(input, !!ctx.onSecretEnvChange);
    const unsubscribe = ctx.onSecretEnvChange?.(work.update);
    try { return await this.runAgentSdkProcess(input, ctx, work.settings, meter, recovery); }
    finally {
      try { unsubscribe?.(); } catch { /* cleanup must not replace the turn outcome */ }
      try { await work.cleanup(); } catch { /* cleanup must not replace the turn outcome */ }
    }
  }

  private async runAgentSdkProcess(input: TurnInput, ctx: PlatformToolContext,
    workSettings: Awaited<ReturnType<typeof claudeWorkEnvironment>>['settings'], meter: ClaudeStreamUsage,
    recovery?: ClaudeRecovery): Promise<AdapterTurn> {
    // A task without a computer runs its login's CLI in a machine of its own
    // (`harnessWorld`), offered only tavya's platform tools (claudeToolSurface).
    const runtimeWorld = input.harnessWorld ?? input.world.withoutProjectEnvironment?.() ?? input.world;
    const platformOnly = platformOnlyHarness(input);
    let sdk: any;
    try {
      sdk = await import('@anthropic-ai/claude-agent-sdk');
    } catch (e) {
      // Distinguish "deps not installed" from the orphaned-instance signature
      // (karmax#3): a karmax booted from a task world keeps running after that
      // worktree is deleted post-merge, so this lazy import fails from a path
      // that no longer exists even though every real install has the SDK. Name
      // the actual problem — the 2026-07-09 incident burned a Resolve turn (and
      // a human) chasing a phantom missing dependency.
      const here = path.dirname(fileURLToPath(import.meta.url));
      if (!fs.existsSync(here)) {
        throw new Error(
          `${BRAND} is running from a deleted directory (${here}) — an orphaned app instance, ` +
            `likely booted from a task world that has since merged and been removed (karmax#3). ` +
            `Kill this process (pid ${process.pid}); it is poisoning the shared task queue. ` +
            `Original error: ${String(e)}`,
        );
      }
      throw new Error(`Claude Agent SDK not installed: ${String(e)}`);
    }
    const { query } = sdk;
    const zod = (await import('zod')).z;
    const handlers = platformOnly ? computerlessToolHandlers(input.world, ctx) : turnToolHandlers(input.world, ctx, () => workEnvironment(input));
    const remote = isRemoteAgentWorld(runtimeWorld);
    const surface = claudeToolSurface({ platformOnly, remote });
    const startupAt = Date.now();
    const startupActivity = async (phase: 'started' | 'updated' | 'completed', step: string) => {
      await ctx.emitActivity?.({ id: 'claude-startup', kind: 'status', phase,
        title: phase === 'completed' ? 'Agent connected' : 'Starting agent',
        detail: JSON.stringify({ step, elapsedMs: Date.now() - startupAt, remote, resumed: !!input.session }) });
    };
    await startupActivity('started', 'prepare-auth');
    const configHome = input.resolvedAuth?.configHome;
    const remoteNativeLogin = !!(remote && configHome && hasClaudeNativeCredential(configHome));
    // Rotate the canonical host credential before projecting it. A token that
    // expires or is rotated away mid-turn is handled by the bounded resume above.
    if (remoteNativeLogin) {
      let preflightStarted = false;
      try {
        const refreshed = await ensureClaudeAccessTokenFresh({
          configHome,
          onRefresh: () => {
            preflightStarted = true;
            ctx.emitActivity({
              id: 'claude-credential-preflight', kind: 'status', phase: 'started',
              title: 'Refreshing Claude login before remote turn',
            });
          },
        });
        if (refreshed) ctx.emitActivity({
          id: 'claude-credential-preflight', kind: 'status', phase: 'completed',
          title: 'Claude login refreshed for remote turn',
        });
      } catch (error) {
        if (preflightStarted) ctx.emitActivity({
          id: 'claude-credential-preflight', kind: 'status', phase: 'failed',
          title: 'Could not refresh Claude login for remote turn',
          ...(activityDetail(error instanceof Error ? error.message : error)
            ? { detail: activityDetail(error instanceof Error ? error.message : error) } : {}),
        });
        throw error;
      }
      // What this attempt's sandbox holds, so a revocation can tell a rotation from a sign-out.
      if (recovery) recovery.projected = claudeAccessToken(configHome);
    }
    await startupActivity('updated', 'prepare-environment');
    const remoteHome = remote
      ? await timed('bootstrap.home', () => seedRemoteAgentHome(runtimeWorld, 'claude', configHome ?? '', input.session, {
        ...(input.profile.mcpConnections === undefined && !platformOnly ? {} : { browser: 'none' as const }),
        onStartupStep: step => startupActivity('updated', step), toolsOptional: input.toolsOptional, agent: turnAgent(input, ctx) }))
      : undefined;
    // The SDK sees a hangup when the sandbox stream drops; the process knows
    // the agent may still be running there (task 348).
    let remoteProcess: RemoteSpawnedProcess | undefined;
    let localStderr = '';
    let localStderrBytes = 0;

    // Only turn-local controls live in-process. Historically this SDK server and
    // the config-home stdio bridge were both registered as `karmax`; the SDK
    // instance shadowed the durable bridge and could lose its transport during a
    // continuation re-init, surfacing only "Stream closed". Separate names and
    // disjoint tool sets remove that collision.
    // A remote CLI cannot launch the control plane's absolute stdio-MCP path.
    // Keep every platform/control tool in the SDK host process instead; the
    // Claude wire protocol already supports SDK MCP servers across custom spawn.
    const controls = controlMcpServer(zod, handlers, forWorld(input.world, surface.controls, { personScreen: input.personScreen }));
    const configuredMcp = input.profile.mcpConnections === undefined && !platformOnly ? configHomeMcpServers(input.resolvedAuth?.configHome) : {};
    if (input.profile.mcpConnections !== undefined) {
      delete configuredMcp['chrome-devtools']; delete configuredMcp.playwright;
    }
    if (input.profile.mcpConnections === undefined && (remoteHome?.browserMcp || remoteHome?.unavailableTools)) {
      delete configuredMcp['chrome-devtools'];
      delete configuredMcp.playwright;
      Object.assign(configuredMcp, remoteHome.browserMcp ?? {});
    }
    // A retry that goes on without the login's browser says so.
    if (remoteHome?.unavailableTools?.length) await ctx.emitActivity?.(toolsUnavailableActivity(remoteHome.unavailableTools, remoteHome.unavailableReasons));
    const unavailableNotice = remoteHome?.unavailableTools?.length ? `\n\n${toolsUnavailableNotice(remoteHome.unavailableTools, remoteHome.unavailableReasons)}` : '';
    const { forwardEnv: _forwardEnv, ...platform } = platformMcpSpec(
      process.env.KARMAX_GATEWAY_URL ?? 'http://127.0.0.1:4505',
    );
    // The stdio server inherits KARMAX_TOKEN from the harness environment, so
    // the token is in no server config at all (CLAUDE_MCP_DELIVERY keeps the
    // others' env and headers off the command line too).

    // Only the messages new since the resumed session last advanced (the whole
    // conversation on a fresh session) — the session already holds the rest, so
    // re-sending it would replay the agent's own past replies back at it (§7.2).
    const convo = messagesToDeliver(input).filter((m) => m.role !== 'system');
    // Attribute agent turns (`assistant:`) so a replayed full transcript — a fork, or
    // a resume whose provider session couldn't be reattached — never folds the agent's
    // OWN prior replies back in as fresh user input (§7.2). The initial delta collapses
    // to one user turn (each message's images right after its own text, never gathered
    // after the newest message); later follow-ups arrive as their own user messages via
    // in-flight injection below.
    const initialContent = anthropicPromptContent(convo,
      { empty: input.session ? 'Continue from the latest instruction.' : 'Begin the task described in the system prompt.' });

    // Streaming-input mode (SPEC §5.6): the SDK's `prompt` is a live async iterable.
    // We yield the initial delta, keep the stream open, and inject follow-ups that land
    // in the workflow WHILE the turn runs — the SDK delivers each to the live agent at
    // its next turn boundary, exactly like a human typing mid-run in the CLI. With no
    // live channel (a resumed retry, or a unit test), we close right after the initial
    // message, collapsing to the old single-shot behaviour.
    //
    // `deliveredIndex` tracks how many `input.messages` this turn has consumed (the
    // initial delta covers everything up to the schedule snapshot); each injected
    // follow-up advances it, and it is reported back so the workflow positions the
    // agent's reply and advances its boundary past exactly what was delivered.
    let deliveredIndex = input.messages.length;
    // Every message we send stays outstanding until the harness echoes its uuid on an
    // assistant frame (`user_message_uuids`) or replays it (`isReplay`, as it folds a
    // mid-turn message into the running turn) — proof the agent actually read it. A
    // producer that never echoes is answered by any result that ran a model turn
    // (the orphan-settling result below has `num_turns: 0`).
    const unanswered = new Set<string>();
    let harnessEchoes = false;
    const sentBoundaries = new Map<string, number>();
    const acknowledgeInput = () => {
      for (const [id, boundary] of sentBoundaries) {
        if (unanswered.has(id)) break;
        if (recovery) recovery.deliveredMessages = boundary;
        sentBoundaries.delete(id);
      }
    };
    const send = (content: string | any[], boundary = deliveredIndex) => {
      const message = toSdkUserMessage(content);
      unanswered.add(message.uuid);
      sentBoundaries.set(message.uuid, boundary);
      return message;
    };
    const injector = createFollowUpInjector([send(initialContent)]);
    const promptArg: any = injector.stream;

    // Fetch + inject any follow-ups queued at/after `deliveredIndex`. Serialized by
    // `pollLock` so the interval poller and the idle-boundary poll can't double-count.
    let pollLock = false;
    const drainFollowUps = async (): Promise<number> => {
      if (!ctx.pullFollowUps || injector.closed || pollLock) return 0;
      pollLock = true;
      try {
        const news = await ctx.pullFollowUps(deliveredIndex);
        let injected = 0;
        for (const m of news) {
          // If the turn ended (injector closed) between the poll and here, leave the
          // rest for the NEXT turn — do NOT advance `deliveredIndex` past a message we
          // couldn't inject, or it would be marked delivered yet never reach the agent.
          if (injector.closed) break;
          // Mid-turn appends are follow-ups (user) or child-event notices (system).
          // Inject user messages into the live session; skip system (the real adapters
          // never send conversation system messages) — but count both so the index
          // stays aligned with the workflow's `msgs` array.
          if (m.role !== 'system' && m.role !== 'agent') {
            injector.push(send(followUpContent(m), deliveredIndex + 1));
            injected++;
          }
          deliveredIndex++;
          ctx.followUpsDelivered?.(deliveredIndex);
        }
        return injected;
      } catch {
        return 0; // a failed poll must never break the turn
      } finally {
        pollLock = false;
      }
    };

    // Scrubbed, config-home-isolated env (SPEC §7.3).
    const { scrubbedEnv } = await import('../autonomy/config-homes.js');
    let env = scrubbedEnv({
      provider: 'claude',
      configHome: input.resolvedAuth?.configHome,
      // A captured setup-token login: re-supply it (scrubbedEnv strips it by default),
      // plus Tavya-owned runtime values (git credentials and platform token).
      // Application secrets reach only work commands through the native hook.
      extra: {
        ...(input.extraEnv ?? {}),
        ...(input.resolvedAuth?.oauthToken ? { CLAUDE_CODE_OAUTH_TOKEN: input.resolvedAuth.oauthToken } : {}),
      },
    });
    if (remoteHome) env = remoteAgentEnv('claude', remoteHome.absolute, {
      ...env,
      KARMAX_GATEWAY_URL: process.env.KARMAX_PUBLIC_URL ?? process.env.KARMAX_GATEWAY_URL,
    });
    // This rail was selected for a login, not a metered API credential. Project
    // secrets are application credentials, never an override of that selection.
    // Keep explicit empty values: the SDK can merge ambient env back at the
    // final subprocess boundary. Runtime worlds bypass resource injection.
    // Through a model gateway, Claude Code sends its requests there with the
    // gateway's credential as a bearer token (OpenRouter's documented setup:
    // ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, an empty ANTHROPIC_API_KEY).
    const gateway = input.resolvedAuth?.gateway;
    const subscriptionAuthEnv: Record<string, string> = gateway ? {
      ...gateway.env,
      ANTHROPIC_BASE_URL: gateway.baseUrl,
      ANTHROPIC_AUTH_TOKEN: gateway.apiKey,
      ANTHROPIC_API_KEY: '',
      CLAUDE_CODE_OAUTH_TOKEN: '',
    } : {
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_AUTH_TOKEN: '',
      CLAUDE_CODE_OAUTH_TOKEN: input.resolvedAuth?.oauthToken ?? '',
    };
    Object.assign(env, subscriptionAuthEnv);
    if (remoteHome?.runtimeBin) env.PATH = `${remoteHome.runtimeBin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;
    // Ask the harness for its authoritative turn-over signal (see `settleInput` below).
    env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS = '1';

    // Mid-turn cancel (SPEC §5.6): kill the agent subprocess when the workflow
    // cancels. The Agent SDK spawns a child harness process (the Claude Code
    // agent); without wiring the abort signal into it, a cancelled task leaves
    // that agent running — the orphaned-agent bug. The SDK's `abortController`
    // option terminates the subprocess when aborted, mirroring the codex CLI
    // adapter's child.kill() and the Messages-API path's fetch(signal).
    const abortController = new AbortController();
    // Once the harness has exited, or been told to stop, the SDK's stream is
    // due to end. One that does not is given up on after the exit grace
    // (`endBoundedStream`, below, once there is a stream), for the reason
    // first given.
    let streamDue: (() => unknown) | undefined;
    let expectStreamEnd = (reason: () => unknown) => { streamDue ??= reason; };
    // Whether this adapter stopped the harness. The SDK also aborts this
    // controller itself, when it cannot write the prompt stream to the
    // harness, and then reports "Claude Code process aborted by user".
    let stopRequested = false;
    const onAbort = () => {
      stopRequested = true;
      try { abortController.abort(); } catch { /* already aborted */ }
      expectStreamEnd(() => Object.assign(new Error('The agent was stopped, but the Agent SDK\'s stream did not end'), { name: 'AbortError' }));
    };
    if (ctx.signal?.aborted) onAbort();
    ctx.signal?.addEventListener?.('abort', onAbort, { once: true });
    // Heartbeat on a timer while the SDK streams. Temporal delivers a pending
    // cancellation to the activity's AbortSignal on heartbeat, so without this a
    // long Agent-SDK turn would never observe a mid-turn cancel (the Messages-API
    // and codex paths already heartbeat) — the subprocess would run to completion.
    const hb = ctx.heartbeat ? setInterval(() => { try { ctx.heartbeat!(); } catch { /* ignore */ } }, 10_000) : undefined;

    // Poll the workflow for mid-turn follow-ups and inject them into the live session
    // (SPEC §5.6). With no live channel there's nothing to poll; the stream then just
    // carries the initial message and closes at the turn's terminal result below.
    let followPoll: ReturnType<typeof setInterval> | undefined;
    if (ctx.pullFollowUps) followPoll = setInterval(() => { void drainFollowUps(); }, 1200);

    let finalText = '';
    let session = input.session;
    let completionSeen = false; // agent called signal_completion → stop injecting, end the turn
    const toolActivities = new Map<string, ReturnType<typeof claudeToolActivity>>();
    // tool_use_id → the raw provider tool name, so the tool_result frame can apply
    // the same credential-bearing denylist the tool_use frame did (the result is
    // where `/api/vault/resolve`'s plaintext `value` actually arrives).
    const toolNames = new Map<string, string>();
    let successfulResult: any;
    // Claude Code 2.1.317+: what a full disk kept it from saving, sent as it exits.
    let writesLost: { error_code?: string; lost?: string[] } | undefined;
    // Track in-harness sub-agents (the Task tool). Claude Code auto-backgrounds long
    // sub-agents, so the main `result` can arrive — completion already signalled —
    // while a sub-agent is still running. We fold every task-lifecycle message in and
    // report the residual count so the workflow won't advance Do→Review mid-flight.
    const subagents = newSubagentTracker();
    // Ending the input stream closes the harness's stdin, and from that instant Claude
    // Code rejects EVERY control request with "Stream closed" (its `sendRequest` guards
    // on `inputClosed`). That channel carries the in-process `karmax_control` MCP tools
    // (create_review_info, signal_completion, …) and the `canUseTool` approver — so it
    // must outlive the agent's work, not just its first idle moment. And a `result` is
    // NOT reliably the end of the harness: while an in-harness sub-agent or backgrounded
    // shell is still running it keeps the session alive, folds the settlement back in,
    // and drives the agent through more exchanges. Closing there left agents working for
    // the rest of the turn against a dead control channel — the "Stream closed" reports.
    // Neither a `result` nor even `idle` reliably means the harness has read OUR input:
    // resuming a session whose previous harness died with a background shell running,
    // Claude Code settles that orphan first and may emit an empty `result` and an `idle`
    // BEFORE it processes the resumed prompt (task #348 — the whole turn then ran with
    // every control tool failing, "interrupted before a result was received").
    // So the turn ends on the harness's own `session_state_changed: idle` (emitted only
    // after held-back results flush and its background-agent loop exits; `result` is the
    // fallback for a harness that doesn't report state) AND only once every message we
    // sent has been answered. Unanswered input and tracked in-harness work both hold the
    // stream open, bounded because a backgrounded shell may be a dev server the task
    // deliberately left running.
    // The grace counts from when the agent last went idle, not from when work was
    // first outstanding: one never-ending shell must not use it up for the rest of
    // the turn (videos #1 — a stuck waiter left a render started 25 minutes later
    // with no grace at all).
    const settleGraceMs = envMs('KARMAX_AGENT_BG_SETTLE_MS', 300_000);
    let settleDeadline: number | undefined;
    // Closing the input does not end the harness: Claude Code (2.1.319) stays alive
    // while a background shell or sub-agent runs, so a dev server left running held the
    // turn open forever and the task showed Working (forecasting #2). Once the input
    // is closed the harness gets this long to exit on its own; then it is stopped and
    // the turn ends with what it reported. A harness that wakes within it still throws
    // AgentChannelLost below.
    const exitGraceMs = envMs('KARMAX_AGENT_EXIT_GRACE_MS', 30_000);
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    let harnessStopped = false;
    // Backgrounded shells still running when the input closed. Closing it stops
    // them (or leaves them to finish unobserved), so their results are lost.
    let stoppedShells: string[] = [];
    const harnessStillWorking = (): boolean => {
      if (!subagents.size && !unanswered.size) return false;
      settleDeadline ??= Date.now() + settleGraceMs;
      return Date.now() < settleDeadline;
    };
    let harnessReportsState = false;
    let harnessIdle = false;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    // The harness went idle: end the turn — UNLESS a follow-up landed in the meantime and
    // the agent hasn't declared completion (inject it and let the session continue
    // in-place), or tracked work will drive the agent again (re-check at the deadline,
    // since a never-settling shell produces no further message to wake us).
    const settleInput = async (): Promise<void> => {
      harnessIdle = true;
      if (settleTimer) { clearTimeout(settleTimer); settleTimer = undefined; }
      if (!completionSeen && await drainFollowUps()) { harnessIdle = false; return; }
      if (!harnessStillWorking()) {
        stoppedShells = backgroundShellDescriptions(subagents);
        await injector.close();
        exitTimer ??= setTimeout(() => { harnessStopped = true; onAbort(); }, exitGraceMs);
        return;
      }
      settleTimer = setTimeout(() => { if (harnessIdle) void settleInput(); },
        Math.max(0, (settleDeadline ?? Date.now()) - Date.now()));
    };
    const startupEnd = (await (await currentTiming())?.start('process.sdk-startup.opaque'));
    await startupActivity('updated', 'sdk-handshake');
    const iterator = query({
      prompt: promptArg,
      options: {
        ...claudeCodeExecutableOption(),
        abortController,
        maxTurns: input.maxTurns ?? input.profile.maxTurns ?? RUNAWAY_BACKSTOP,
        ...(workSettings ? { settings: workSettings } : {}),
        cwd: worldWorkingDirectory(runtimeWorld.handle),
        additionalDirectories: [runtimeWorld.handle.root],
        // The world is already an isolated git worktree (the sandbox boundary) and
        // the agent runs headless — there is no human to approve tool calls, so it
        // must never stall on a permission prompt.
        //
        // We CANNOT rely on `bypassPermissions` for this: an account/org can push a
        // managed policy — `remote-settings.json`:
        //   { "permissions": { "disableBypassPermissionsMode": "disable" } }
        // — that refuses bypass and silently DOWNGRADES the session to `default`.
        // Then every Write/Bash returns "you haven't granted it yet" and the agent
        // reports it has no permission to make edits (the real prod failure). Managed
        // settings override CLI flags, so `allowDangerouslySkipPermissions` can't
        // force it either — and this policy is present on real logins here.
        //
        // The robust mechanism is a programmatic approver. `canUseTool` is the SDK's
        // "human clicking allow": it handles the permission prompts that appear in
        // `default`/`acceptEdits` mode (i.e. exactly when bypass is policy-disabled)
        // and is NOT gated by disableBypassPermissionsMode. We still REQUEST bypass
        // as a fast path for unrestricted accounts (no prompts at all); wherever it's
        // disabled, canUseTool approves each call instead. Explicit `deny` rules in a
        // managed policy still win — as they should; we only auto-grant the "ask" path.
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        // Token deltas, so the task shows text as it is generated (LT-5). The
        // complete assistant frame still follows and records the message.
        includePartialMessages: true,
        canUseTool: async (tool: string, toolInput: Record<string, unknown>) => {
          if (tool === 'Bash' && typeof toolInput?.command === 'string') ctx.emit(`$ ${toolInput.command}`);
          return { behavior: 'allow' as const, updatedInput: toolInput };
        },
        // Run on TOP of Claude Code's own system prompt, not instead of it. A bare
        // string here is a *custom* prompt that REPLACES the default (SDK docs:
        // "string - Use a custom system prompt"), stripping the claude_code harness
        // scaffolding — the persistence/anti-preamble conditioning that makes the CLI
        // keep working through "I'll apply the edit now."-style narration instead of
        // ending the turn. Without it the model reverts to conversational-assistant
        // behavior: it narrates intent, emits no tool call, and the SDK query ends —
        // which karmax records as a finished turn with completed:false → needsInput →
        // Review with an empty diff (the "agent just stopped" reports, only in karmax
        // and never in the CLI, because the CLI always runs this preset). We keep
        // karmax's own task/tooling instructions by APPENDING them to the preset.
        systemPrompt: { type: 'preset', preset: 'claude_code', append: input.systemPrompt + unavailableNotice },
        // The model as the gateway names it (OpenRouter: anthropic/claude-opus-5.5).
        ...((gateway?.model ?? input.profile.model) ? { model: gateway?.model ?? input.profile.model } : {}),
        // Reasoning effort (SPEC §10.5); the SDK silently downgrades for models
        // that don't support the level, so no gating is needed here.
        ...(input.profile.effort ? { effort: input.profile.effort } : {}),
        // Resume the session, or (fork) branch a NEW session id from it, leaving the
        // source untouched — SPEC §10.5 (CLI: --resume <id> [--fork-session]).
        ...(session ? { resume: session, ...(input.fork ? { forkSession: true } : {}) } : {}),
        // Strict mode prevents the same on-disk `karmax` entry from being loaded
        // again. Re-declare the config home's other servers explicitly so its
        // selected browser/user servers are preserved.
        mcpServers: {
          ...configuredMcp,
          ...(platformOnly ? {} : agentMcpToConfig(input.agentMcp)),
          ...(surface.stdioPlatform ? { karmax: { ...platform, alwaysLoad: true } } : {}),
          karmax_control: controls,
        },
        // No shell, files or browser for a task without a computer: tavya's tools only.
        ...(surface.builtIns ? { tools: surface.builtIns } : {}),
        strictMcpConfig: true,
        mcpServersDelivery: CLAUDE_MCP_DELIVERY,
        settingsDelivery: CLAUDE_SETTINGS_DELIVERY,
        extraArgs: CLAUDE_EXTRA_ARGS,
        env,
        // Spawn the agent harness ourselves (same call the SDK makes internally:
        // stdio ['pipe','pipe','ignore'], the SDK's forwarded abort signal) so the
        // subprocess pid is visible to karmax. That buys the two things the SDK's
        // opaque default spawn couldn't give us:
        //  - custody (src/agent/custody.ts): a pidfile + inherited marker (with
        //    the detached process group as fallback), so cleanup crosses tool-
        //    created sessions and a later boot can recover after SIGKILL;
        //  - the live task-manager registry (dashboard Processes panel), with the
        //    task attribution and an escalating kill.
        spawnClaudeCodeProcess: (o: { command: string; args: string[]; cwd?: string; env: Record<string, string | undefined>; signal: AbortSignal }) => {
          if (remote && remoteHome) {
            const remoteEnv = remoteAgentEnv('claude', remoteHome.absolute, o.env);
            Object.assign(remoteEnv, subscriptionAuthEnv);
            if (remoteHome.runtimeBin) remoteEnv.PATH = `${remoteHome.runtimeBin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;
            remoteProcess = spawnRemoteAgentProcess({
              world: runtimeWorld,
              provider: 'claude',
              agent: turnAgent(input, ctx),
              command: o.command,
              args: o.args,
              cwd: worldWorkingDirectory(runtimeWorld.handle),
              env: remoteEnv,
              signal: o.signal,
              ...(input.launchWrapper ? { wrapper: input.launchWrapper } : {}),
            });
            const spawned = remoteProcess;
            spawned.once('exit', () => expectStreamEnd(() => spawned.lost
              ?? new Error('The agent\'s process in the sandbox ended, but the Agent SDK\'s stream did not')));
            return remoteProcess as any;
          }
          const custody = createCustodyEnv({ ...o.env, ...subscriptionAuthEnv });
          const child = spawn(o.command, o.args, {
            cwd: o.cwd,
            env: custody.env,
            signal: o.signal,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            detached: true, // own process group remains the custody fallback
          });
          // The SDK attaches its own transport handling after this callback returns;
          // cover the spawn→return edge so an asynchronous ENOENT never becomes an
          // unhandled EventEmitter error in the host process.
          child.on('error', () => {});
          child.once('exit', () => expectStreamEnd(() => new Error('The agent\'s process ended, but the Agent SDK\'s stream did not')));
          child.stderr?.on('data', (chunk: Buffer) => {
            localStderrBytes += chunk.length;
            localStderr = (localStderr + chunk.toString()).slice(-64 * 1024);
          });
          if (child.pid) {
            const pid = child.pid;
            registerAgent({ pid, cmd: o.command.split('/').pop() ?? o.command, provider: 'claude', taskId: runtimeWorld.handle.id, role: input.role, owner: process.pid, custodyId: custody.custodyId, startedAt: Date.now() });
            const untrack = trackProcess({
              pid,
              kind: 'agent',
              label: `claude agent (${input.role})`,
              taskId: runtimeWorld.handle.id,
              startedAt: Date.now(),
              kill: () => killAgent(pid, 2500, custody.custodyId),
            });
            child.once('exit', () => { untrack(); void releaseAgent(pid, custody.custodyId); });
          }
          return child;
        },
      },
    });
    // At least a second: the stream of a process that exited normally ends a
    // moment after it, never before.
    const messages = endBoundedStream<any>(iterator, Math.max(exitGraceMs, 1_000));
    expectStreamEnd = messages.expectEnd;
    if (streamDue) messages.expectEnd(streamDue);
    let publishedSession = false;
    // The main agent's text block being generated; undefined between blocks.
    let streamingText: string | undefined;
    let firstSdkEvent = true;
    let startupDiagnosticCaptured = false;
    const diagnoseStartup = async (reason: 'timeout' | 'error') => {
      if (startupDiagnosticCaptured) return;
      startupDiagnosticCaptured = true;
      const at = Date.now();
      const snapshot = remoteProcess ? await remoteProcess.startupDiagnostics() : { process: 'not-observed', stderr: startupStderrSummary(localStderr, localStderrBytes) };
      await ctx.emitActivity?.({ id: 'claude-startup-diagnostics', kind: 'error', phase: 'failed',
        title: reason === 'timeout' ? 'Agent startup stalled' : 'Agent startup failed',
        detail: JSON.stringify({ version: 1, at, reason, elapsedMs: at - startupAt,
          remote, resumed: !!input.session, ...snapshot }) });
    };
    try {
      for await (const message of withClaudeStartupDeadline<any>(messages.stream, onAbort, () => diagnoseStartup('timeout'))) {
        meter.observe(message);
        if (firstSdkEvent) {
          firstSdkEvent = false;
          remoteProcess?.startupComplete();
          await startupActivity('completed', 'first-sdk-event');
        }
        (await startupEnd?.());
        (await (await currentTiming())?.markOnce('provider.first-event'));
        if (input.profile.mcpConnections !== undefined && message.type === 'system' && (message as any).subtype === 'init') {
          const inventory = (message as any).mcp_servers ?? [];
          const status = (name: string): string => inventory.find((c: any) => c.name === name)?.status ?? 'missing';
          const missing = (input.agentMcp ?? []).filter((s) => status(s.name) !== 'connected');
          if (missing.length && !input.toolsOptional)
            throw new AgentToolsUnavailable(missing.map((s) => ({ name: s.name, status: status(s.name) })));
          // The retry carries on without them, and says so to the agent and in the conversation.
          if (missing.length) {
            const names = missing.map((s) => s.name);
            injector.push(send(toolsUnavailableNotice(names)));
            await ctx.emitActivity?.(toolsUnavailableActivity(names));
          }
        }
        if (ctx.signal?.aborted) break; // cancelled mid-turn (SPEC §5.6)
        // Publish the session id the moment it's known — the SDK's init message carries
        // it — so the drawer shows a live "fork this agent" command mid-turn (#3).
        const sid: string | undefined = (message as any).session_id;
        if (sid && !publishedSession) { session = sid; publishedSession = true; ctx.onSession?.(sid); }
        // Fold sub-agent (Task tool) lifecycle events into the outstanding set. Draining
        // the stream to its end lets any in-turn settlements clear before we report —
        // only genuinely still-running sub-agents remain (see subagents.ts).
        trackTaskMessage(subagents, message);
        // The harness woke after we ended its input (a background task finished past
        // the settle grace; task 388). Every control tool would now fail with "Stream
        // closed", so stop it and let the retry resume the session with a live channel.
        if (message.type === 'assistant' && injector.closed) {
          onAbort();
          throw new AgentChannelLost(
            'Claude resumed work after its control channel closed; resuming the session with a working channel',
            'a background task you were waiting on finished after your tool channel had closed, so your tools stopped working; they work again now',
          );
        }
        if (message.type === 'assistant') {
          harnessIdle = false; // working again: a pending settle re-check must not close under it
          settleDeadline = undefined; // and the next idle period gets a full grace
          const answered: unknown = (message as any).user_message_uuids ?? [(message as any).user_message_uuid];
          if (Array.isArray(answered)) for (const id of answered) if (typeof id === 'string') { harnessEchoes = true; unanswered.delete(id); }
          acknowledgeInput();
        }
        if (!subagents.size && !unanswered.size) settleDeadline = undefined; // drained ⇒ a fresh grace for the next batch
        if (message.type === 'assistant') {
          const content = (message.message?.content ?? []) as any[];
          const text = content
            .filter((b: any) => b.type === 'text')
            .map((b: any) => b.text)
            .join('\n');
          // Claude Code exposes provider failures on the assistant frame itself.
          // In task #183 a session limit arrived as `error: rate_limit`, followed by
          // a misleading SDK result (`subtype: success`, `is_error: true`,
          // `errors: ['completed']`). Waiting for that result erased the only useful
          // signal and routed the task to human escalation. Preserve the structured
          // error here, before the generic terminal-result handling can flatten it.
          const assistantError = (message as any).error ?? (message as any).message?.error;
          // A network edge's block page answered instead of Anthropic. Claude Code
          // tags any 403 `authentication_failed`, but the page judged this
          // computer's address, not the login (tavya-error 3263761e3afa5929).
          if (/^\s*(?:Failed to authenticate\.\s*)?API Error:/i.test(text) && isNetworkEdgeBlock(text))
            throw new NetworkEdgeBlock('claude', text);
          if (assistantError === 'rate_limit') {
            const cls = classifyLimitError(text, { providerOrigin: true });
            throw providerFailure(text || 'Claude usage limit reached', {
              kind: 'quota',
              permanence: 'transient',
              provider: 'claude',
              source: 'structured',
              window: cls.window ?? '5h',
              ...(cls.resetHint ? { resetHint: cls.resetHint } : {}),
              ...(cls.note ? { note: cls.note } : {}),
            });
          }
          // The provider's own words stay with the code: the login's notice and
          // Settings → Agents show them, with the page that fixes it (#1803).
          const said = text.trim() ? { message: text.trim().slice(0, 500) } : {};
          if (CLAUDE_REFUSAL_CODES.includes(assistantError)) {
            throw providerFailure(text || `Claude credential rejected (${assistantError})`, {
              kind: 'credential', permanence: 'hard', provider: 'claude', source: 'structured',
              diagnostic: { code: assistantError, ...said },
            });
          }
          if (assistantError === 'billing_error') {
            throw providerFailure(text || 'Claude billing account is unavailable', {
              kind: 'quota', permanence: 'hard', provider: 'claude', source: 'structured',
              diagnostic: { code: assistantError, ...said },
            });
          }
          if (assistantError === 'overloaded' || assistantError === 'server_error') {
            throw new HarnessError(`Claude provider ${assistantError}: ${text || 'temporarily unavailable'}`);
          }
          if (assistantError === 'max_output_tokens') {
            // The response was cut at a mechanical output boundary. Retrying the
            // activity resumes the same provider session, so the agent continues
            // rather than asking a human to diagnose a token counter.
            throw new HarnessError(`turn interrupted before completion: Claude reached max_output_tokens${text ? ` · ${text}` : ''}`);
          }
          if (assistantError) throw new HarnessError(`Claude provider ${String(assistantError)}: ${text || 'request failed'}`);
          // Claude Code sometimes carries the only real failure in a text block,
          // then emits the same misleading `success` / `completed` result envelope
          // seen with structured limits. Task #240 was exactly this shape:
          // "API Error: Connection closed mid-response" followed by a nominally
          // successful result. Preserve recognized transport failures before that
          // terminal frame can erase them. Requiring both the provider's API-error
          // prefix and our conservative transport classifier avoids treating an
          // agent merely discussing a connection error as a failed turn.
          if (/^\s*API Error:/i.test(text) && isTransportError(text)) {
            throw new HarnessError(`Claude provider transport interruption: ${text}`);
          }
          if (/^\s*(?:Failed to authenticate\.\s*)?API Error:\s*401\b/i.test(text)) {
            throw providerErrorFromMessage('claude', text);
          }
          // The same refusal as `oauth_org_not_allowed`, as its notice alone (#1803):
          // only on a frame Claude Code wrote itself (its `<synthetic>` model),
          // never on the model's own reply, whatever it says.
          const refusal = message.message?.model === SYNTHETIC_MODEL ? loginRefusalNotice('claude', text) : undefined;
          if (refusal) throw refusedLogin(text, refusal);
          if (text) {
            finalText = text;
            if (text !== streamingText) ctx.emit(text, 'assistant');
            ctx.emitActivity({
              id: String((message as any).uuid ?? `message-${Date.now()}`),
              kind: 'message',
              phase: 'completed',
              title: text,
            });
          }
          // Thinking blocks Claude Code lists here are the server's summaries of the
          // prose the agent wrote between tool calls, not its reasoning: an answer
          // to a person given before a pause arrives this way (indike.org#2).
          const frame = message as { narration_block_indexes?: unknown; uuid?: unknown };
          const narration = new Set<unknown>(Array.isArray(frame.narration_block_indexes) ? frame.narration_block_indexes : []);
          for (const [index, block] of content.entries()) {
            const narrated = block?.type === 'thinking' && narration.has(index)
              ? String(block.thinking ?? '').trim() : '';
            if (narrated) {
              ctx.emitActivity({
                id: String(block.signature ?? `${frame.uuid ?? 'narration'}-${index}`),
                kind: 'message',
                phase: 'completed',
                title: narrated,
              });
            }
            else if (block?.type === 'tool_use') {
              const activity: AgentActivity = { ...claudeToolActivity(block, 'started'),
                ...(message.parent_tool_use_id ? { bySubagent: true } : {}) };
              toolActivities.set(activity.id, activity);
              toolNames.set(activity.id, String(block.name ?? ''));
              ctx.emitActivity(activity);
            }
            else if (block?.type === 'thinking') {
              const detail = activityDetail(block.thinking ?? block.text);
              ctx.emitActivity({
                id: String(block.signature ?? `${(message as any).uuid ?? 'thinking'}-thinking`),
                kind: 'reasoning',
                phase: 'completed',
                title: 'Reasoning',
                ...(detail ? { detail } : {}),
              });
            }
          }
          // The agent's explicit "I'm done" — a signal_completion tool call (the MCP
          // tool name is namespaced, e.g. `mcp__karmax__signal_completion`). Once seen,
          // stop injecting: the agent decided the turn is over, so a follow-up arriving
          // now belongs to the NEXT turn / Review, not crammed into this one.
          if (content.some((b: any) => b.type === 'tool_use' && /signal_completion$/.test(String(b.name ?? '')))) {
            completionSeen = true;
          }
        } else if (message.type === 'stream_event') {
          // A sub-agent streams into its own transcript, never the main bubble.
          const event = (message as any).parent_tool_use_id ? undefined : (message as any).event;
          if (event?.type === 'content_block_start') streamingText = event.content_block?.type === 'text' ? '' : undefined;
          else if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta' && streamingText !== undefined) {
            streamingText += event.delta.text ?? '';
            ctx.emit(streamingText, 'assistant');
          }
        } else if (message.type === 'user') {
          const replay = message as { isReplay?: boolean; uuid?: unknown };
          if (replay.isReplay && typeof replay.uuid === 'string' && unanswered.delete(replay.uuid)) {
            harnessEchoes = true;
            acknowledgeInput();
          }
          const content = Array.isArray((message as any).message?.content) ? (message as any).message.content : [];
          for (const block of content) {
            if (block?.type !== 'tool_result') continue;
            const id = String(block.tool_use_id ?? 'tool-result');
            const detail = toolActivityDetail(toolNames.get(id), block.content ?? (message as any).tool_use_result);
            const prior = toolActivities.get(id);
            ctx.emitActivity({
              id,
              kind: prior?.kind ?? 'tool',
              phase: block.is_error ? 'failed' : 'completed',
              title: prior?.title ?? (block.is_error ? 'Tool failed' : 'Tool completed'),
              ...(detail ? { detail } : {}),
              ...(prior?.bySubagent || message.parent_tool_use_id ? { bySubagent: true } : {}),
            });
          }
        } else if (message.type === 'rate_limit_event') {
          const info = (message as any).rate_limit_info;
          {
            // The scheduler learns each login's quota from these readings (wiki features/quota-scheduling).
            const type = String(info?.rateLimitType ?? 'five_hour');
            const window = type === 'five_hour' ? 'session' : type === 'seven_day' ? 'week' : undefined;
            const used = info?.status === 'rejected' && !(Number(info?.utilization) >= 0) ? 1 : Number(info?.utilization);
            const resets = Number(info?.resetsAt);
            if (window && Number.isFinite(used)) ctx.reportQuota?.({ window, utilization: Math.max(0, used),
              ...(Number.isFinite(resets) && resets > 0 ? { resetsAt: resets < 10_000_000_000 ? resets * 1000 : resets } : {}) });
          }
          // `overageStatus: rejected` only says that paid overage is unavailable;
          // it is commonly paired with `status: allowed` while subscription quota
          // remains. Treating that informational field as a turn rejection parked
          // a login whose live /usage panel showed just 10% used (task #245).
          // Conversely, a rejected base window is still usable when the SDK says
          // overage is allowed/in use.
          const overageUsable = info?.overageStatus === 'allowed' || info?.overageStatus === 'allowed_warning'
            || info?.isUsingOverage === true || info?.overageInUse === true;
          if (info?.status === 'rejected' && !overageUsable) {
            const kind = String(info.rateLimitType ?? 'five_hour');
            // `seven_day_<model>` is that model's own week, whichever model it is:
            // the SDK names only Opus and Sonnet, and a Fable cap read as the
            // login's week used to send Fable turns back to capped logins.
            const modelWeek = /^seven_day_(?!overage|oauth)[a-z]+$/.test(kind);
            const window = kind === 'five_hour' || kind === 'overage'
              ? '5h'
              : modelWeek ? 'model' : 'weekly';
            const reset = Number(info.resetsAt);
            const resetMs = Number.isFinite(reset) ? (reset < 1_000_000_000_000 ? reset * 1000 : reset) : 0;
            const seconds = resetMs > Date.now() ? Math.ceil((resetMs - Date.now()) / 1000) : 0;
            throw providerFailure('Claude usage limit reached', {
              kind: 'quota', permanence: 'transient', provider: 'claude', source: 'structured', window,
              ...(seconds ? { resetHint: `in ${seconds}s` } : {}),
              ...(window === 'model' ? { note: kind.replace(/^seven_day_/, '') } : {}),
            });
          }
        } else if (message.type === 'tool_progress') {
          ctx.emitActivity({
            id: String((message as any).tool_use_id),
            kind: 'tool',
            phase: 'updated',
            title: String((message as any).tool_name ?? 'Tool call'),
            detail: `${Number((message as any).elapsed_time_seconds ?? 0).toFixed(1)}s elapsed`,
          });
        } else if (message.type === 'tool_use_summary') {
          ctx.emitActivity({
            id: String((message as any).preceding_tool_use_ids?.[0] ?? (message as any).uuid ?? 'tool-summary'),
            kind: 'tool',
            phase: 'updated',
            title: 'Tool activity',
            ...(activityDetail((message as any).summary) ? { detail: activityDetail((message as any).summary) } : {}),
          });
        } else if (message.type === 'system' && (message as any).subtype === 'status') {
          const status = (message as any).status;
          if (status) ctx.emitActivity({ id: 'claude-status', kind: 'status', phase: 'updated', title: status === 'compacting' ? 'Compacting conversation context' : 'Contacting Claude' });
        } else if (message.type === 'system' && (message as any).subtype === 'task_started' && !(message as any).skip_transcript) {
          ctx.emitActivity({
            id: String((message as any).task_id),
            kind: 'subagent',
            phase: 'started',
            title: String((message as any).description ?? 'Started sub-agent'),
            ...(activityDetail((message as any).prompt) ? { detail: activityDetail((message as any).prompt) } : {}),
          });
        } else if (message.type === 'system' && (message as any).subtype === 'task_progress') {
          ctx.emitActivity({
            id: String((message as any).task_id),
            kind: 'subagent',
            phase: 'updated',
            title: String((message as any).description ?? 'Sub-agent working'),
            ...(activityDetail((message as any).summary ?? (message as any).last_tool_name) ? { detail: activityDetail((message as any).summary ?? (message as any).last_tool_name) } : {}),
          });
        } else if (message.type === 'system' && (message as any).subtype === 'task_notification' && !(message as any).skip_transcript) {
          const failed = (message as any).status === 'failed';
          ctx.emitActivity({
            id: String((message as any).task_id),
            kind: 'subagent',
            phase: failed ? 'failed' : 'completed',
            title: String((message as any).summary ?? `Sub-agent ${(message as any).status}`),
          });
        } else if (message.type === 'system' && (message as any).subtype === 'permission_denied') {
          ctx.emitActivity({
            id: String((message as any).tool_use_id),
            kind: 'tool',
            phase: 'failed',
            title: `${String((message as any).tool_name ?? 'Tool')} denied`,
            ...(activityDetail((message as any).message) ? { detail: activityDetail((message as any).message) } : {}),
          });
        } else if (message.type === 'system' && (message as any).subtype === 'session_writes_lost') {
          writesLost = message as any;
        } else if (message.type === 'system' && (message as any).subtype === 'session_state_changed') {
          harnessReportsState = true;
          if ((message as any).state === 'idle') await settleInput();
          else harnessIdle = false;
        } else if (message.type === 'result') {
          session = message.session_id ?? session;
          const result = message as any;
          if (result.subtype !== 'success' || result.is_error === true) {
            const detail = Array.isArray(result.errors) ? result.errors.join('; ') : result.error ?? result.terminal_reason ?? '';
            // A refused login can end the turn with only its notice in the result.
            for (const said of [result.result, detail]) {
              const refusal = typeof said === 'string' ? loginRefusalNotice('claude', said) : undefined;
              if (refusal) throw refusedLogin(said, refusal);
            }
            const message =
              `Claude Agent SDK turn failed (${String(result.subtype ?? 'unknown')}): ` +
              String(detail || 'provider reported an unsuccessful result');
            throw new HarnessError(message); // Aggregate execution errors can originate in tools or bootstrap.
          }
          successfulResult = result;
          if (!harnessEchoes && result.num_turns !== 0) { unanswered.clear(); acknowledgeInput(); }
          if (!harnessReportsState) await settleInput();
        }
      }
    } catch (e) {
      // A cancellation aborts the SDK subprocess mid-stream — the query iterator
      // throws an AbortError. The workflow already handled the cancel, so swallow
      // it (return the partial output); rethrow anything else as a real failure.
      // A harness we stopped after its exit grace ends the turn like one that exited.
      // So does a sandbox lost once the agent had answered everything and gone
      // idle, its turn held open only for background work: that work went
      // with the sandbox, and the agent is told so. Lost any earlier, the
      // turn is retried and resumes the session (remoteProcess.lost below).
      const lostAfterTurn = !!remoteProcess?.lost && !!successfulResult && harnessIdle && !unanswered.size
        && !(e instanceof AgentChannelLost) && !(e instanceof ProviderFailure);
      if (lostAfterTurn && !stoppedShells.length) stoppedShells = backgroundShellDescriptions(subagents);
      if (!ctx.signal?.aborted && !lostAfterTurn && !(harnessStopped && successfulResult && !(e instanceof AgentChannelLost))) {
        if (firstSdkEvent) {
          try { await boundedStartupProbe(() => diagnoseStartup('error'), 5000, undefined); }
          catch { /* retain the original startup failure */ }
        }
        if (e instanceof ProviderFailure || e instanceof AgentChannelLost) throw e;
        if (remoteProcess?.lost) throw remoteProcess.lost;
        if (remoteProcess?.unavailable) throw remoteProcess.unavailable;
        // Nobody stopped this turn: the SDK did, having lost its way to write
        // to the harness (tavya-error a4e530f886122123). A channel lost, not
        // the agent's error: the turn retries and resumes its session.
        if (abortController.signal.aborted && !stopRequested) throw sdkStoppedAgent(abortController.signal.reason);
        throw e; // preserve the original stack for unrelated SDK failures
      }
    } finally {
      if (hb) clearInterval(hb);
      if (followPoll) clearInterval(followPoll);
      if (settleTimer) clearTimeout(settleTimer);
      if (exitTimer) clearTimeout(exitTimer);
      messages.close();
      (await injector.close()); // release the input stream so the SDK subprocess can't wedge open
      try { ctx.signal?.removeEventListener?.('abort', onAbort); } catch { /* ignore */ }
      if (remoteHome && input.resolvedAuth?.configHome) {
        const failure = await syncRemoteAgentHomeBestEffort(runtimeWorld, 'claude', remoteHome, input.resolvedAuth.configHome, session);
        if (failure) ctx.emitActivity({
          id: 'claude-remote-state-sync', kind: 'error', phase: 'failed',
          title: 'Could not preserve remote Claude state', detail: failure.message.slice(0, 1000),
        });
      }
    }
    if (ctx.signal?.aborted) throw new Error('Claude Agent SDK turn cancelled');
    if (!successfulResult) {
      if (remoteProcess?.lost) throw remoteProcess.lost;
      if (remoteProcess?.unavailable) throw remoteProcess.unavailable;
      throw new Error('Claude Agent SDK stream ended unexpectedly without a successful result event');
    }
    // The turn's results stand, but the disk is full: the next resume would miss
    // part of the conversation, and the next turn would fail anyway.
    if (writesLost) {
      const lost = (writesLost.lost ?? []).map((what) => what === 'transcript' ? 'the session transcript' : what === 'global_config' ? '~/.claude.json' : what);
      const why = writesLost.error_code === 'EDQUOT' ? 'EDQUOT: disk quota exceeded' : `${writesLost.error_code ?? 'ENOSPC'}: the disk is full`;
      throw new Error(`Claude Code could not save ${lost.join(' or ') || 'its session'} (${why})`);
    }
    // Only a subtype=success result is a turn boundary. `delivered` = every message
    // this turn consumed (initial delta + in-flight injections).
    const pending = pendingSubagentCount(subagents);
    const pendingShells = Math.max(pendingBackgroundShellCount(subagents), stoppedShells.length);
    return {
      termination: {
        kind: 'success',
        status: 'success',
        ...((successfulResult.terminal_reason ?? successfulResult.stop_reason)
          ? { reason: String(successfulResult.terminal_reason ?? successfulResult.stop_reason) }
          : {}),
      },
      session,
      output: finalText,
      delivered: deliveredIndex,
      usage: meter.total(),
      ...(meter.context() ? { context: meter.context() } : {}),
      ...(pending ? { pendingSubagents: pending } : {}),
      ...(pendingShells ? { pendingBackgroundShells: pendingShells } : {}),
      ...(stoppedShells.length ? { stoppedBackgroundShells: stoppedShells } : {}),
    };
  }
}

/** Convert one JSON-schema property into a zod validator (the shapes used by
 *  PLATFORM_TOOL_SCHEMAS: string, enum, number, boolean, object, array).
 *
 *  Nested `items` / `properties` are converted **recursively**. Collapsing them to
 *  `any` erased the member field names from the schema the model is shown — e.g.
 *  `create_review_info.actions` surfaced as `items: {}` even though its source
 *  schema fully specifies `kind`/`label`/`command`/`server`/`openUrls` — so the
 *  model had to guess the shape and its actions were silently discarded. */
function jsonPropToZod(zod: any, prop: any): any {
  let base: any;
  // zod.enum takes strings only: a numeric enum (metrics_report's `days`) became one with no values, refusing every call.
  if (Array.isArray(prop?.enum) && prop.enum.length && prop.enum.every((value: unknown) => typeof value === 'string')) base = zod.enum(prop.enum as [string, ...string[]]);
  else if (Array.isArray(prop?.enum) && prop.enum.length) base = prop.enum.length === 1 ? zod.literal(prop.enum[0])
    : zod.union(prop.enum.map((value: unknown) => zod.literal(value as string | number | boolean)));
  else
    switch (prop?.type) {
      case 'number':
      case 'integer':
        base = zod.number();
        break;
      case 'boolean':
        base = zod.boolean();
        break;
      case 'array':
        base = zod.array(prop.items ? jsonPropToZod(zod, prop.items) : zod.unknown());
        break;
      case 'object':
        // Unknown keys are preserved rather than stripped: a tool boundary should
        // not silently discard arguments it failed to describe.
        base = prop.properties
          ? zod.looseObject(jsonSchemaToZodShape(zod, prop))
          : zod.record(zod.string(), zod.unknown());
        break;
      case 'string':
        base = zod.string();
        break;
      default:
        // No declared type is an empty schema — "anything goes". Coercing it to
        // `string()` rejected structured arguments outright.
        base = zod.unknown();
    }
  // JSON Schema measures maxLength in Unicode code points, while Zod's `.max()`
  // currently uses JavaScript UTF-16 code units. Refine explicitly so the SDK
  // path agrees with the provider schemas and the shared tool handler.
  if (prop?.type === 'string' && Number.isInteger(prop?.maxLength)) {
    base = base.refine((value: string) => [...value].length <= prop.maxLength, {
      message: `Too big: expected string to have <=${prop.maxLength} characters`,
    });
  }
  if (typeof prop?.description === 'string') base = base.describe(prop.description);
  return base;
}

/** Build a zod raw-shape (the SDK `tool()`'s 3rd arg) from a tool's JSON parameters. */
export function jsonSchemaToZodShape(zod: any, schema: any): Record<string, any> {
  const shape: Record<string, any> = {};
  const required = new Set<string>(schema?.required ?? []);
  for (const [key, prop] of Object.entries(schema?.properties ?? {})) {
    let z = jsonPropToZod(zod, prop);
    if (!required.has(key)) z = z.optional();
    shape[key] = z;
  }
  return shape;
}

/** CLI flags for every Agent-SDK turn. `replay-user-messages` re-emits each input
 * message, with our uuid, as the harness consumes it. A message sent while the agent
 * works joins the running model turn and is never named in an assistant frame's
 * `user_message_uuids`; without this receipt the turn waited out the whole settle
 * grace after the agent had finished (#438).
 *
 * `allow-account-switch`: the login that runs a turn is tavya's choice (the
 * scheduler's; `carryClaudeSession` brings the session to it), so Claude Code
 * is told to resume a session another account started instead of refusing it
 * ("This session was started with another account…"). On 2026-12-22 `claude -p`
 * refused such a session on 2.1.348 and 2.1.354 alike, a rollout on Anthropic's
 * side, while the SDK's entrypoint still resumed it; without the flag that
 * rollout reaching the SDK would stop every carried turn. tavya never runs
 * Claude Code on a Console API key (the login rail empties `ANTHROPIC_API_KEY`),
 * the other switch the flag lets through. */
export const CLAUDE_EXTRA_ARGS: Record<string, string | null> = { 'replay-user-messages': null, 'allow-account-switch': null };

/** How the SDK hands Claude Code the MCP servers. By default (`argv`) a host that
 * spawns Claude Code itself, as karmax does, puts them on its command line, where
 * anything on the machine can read each server's env and headers (an agent MCP
 * connection's token); SDK 0.3.326 deprecated that. `initialize` sends them over
 * stdin, which needs a Claude Code at least as new as the SDK's own: remote worlds
 * run exactly that version (`installedClaudeCodeVersion`). */
export const CLAUDE_MCP_DELIVERY = 'initialize' as const;

/** How the SDK hands Claude Code inline `settings` (tavya's work-environment
 * `SessionStart` hook). By default (`argv`) they go on its command line as
 * `--settings`; SDK 0.3.345 deprecated leaving that unset for a host that spawns
 * Claude Code itself (one `DeprecationWarning` per process), and a later SDK
 * switches the default. `initialize` sends them over stdin, like the MCP servers,
 * and needs Claude Code 2.1.327 or newer: remote worlds run the SDK's own. Never
 * add `--settings` to `CLAUDE_EXTRA_ARGS`: Claude Code refuses it beside these. */
export const CLAUDE_SETTINGS_DELIVERY = 'initialize' as const;

/** Read a config home's MCP servers so strict SDK isolation can preserve its
 * browser/user servers while replacing the on-disk karmax entry for this turn. */
export function configHomeMcpServers(home: string | undefined): Record<string, any> {
  if (!home) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
    if (!parsed?.mcpServers || typeof parsed.mcpServers !== 'object' || Array.isArray(parsed.mcpServers)) return {};
    const { karmax: _karmax, karmax_control: _karmaxControl, ...others } = parsed.mcpServers;
    return others;
  } catch {
    return {};
  }
}

/**
 * What a Claude Code turn is offered. A task without a computer
 * (`platformOnly`): no built-in tool at all (`tools: []` — no Bash, files,
 * web, sub-agents) and exactly its platform tools, served in-process.
 * Otherwise: the CLI's own tools, plus the platform tools in-process in a
 * remote world (it cannot launch the host's stdio server) or the turn-local
 * controls beside that stdio server here.
 */
export function claudeToolSurface(options: { platformOnly: boolean; remote: boolean }): {
  controls: typeof PLATFORM_TOOL_SCHEMAS; stdioPlatform: boolean; builtIns?: string[];
} {
  if (options.platformOnly) return { controls: COMPUTERLESS_TOOL_SCHEMAS, stdioPlatform: false, builtIns: [] };
  return { controls: options.remote ? PLATFORM_TOOL_SCHEMAS : SDK_CONTROL_TOOL_SCHEMAS, stdioPlatform: !options.remote };
}

/** The Agent SDK stopped the harness by itself: it aborts its controller when
 * writing the prompt stream to the harness fails (`streamInput`). */
function sdkStoppedAgent(reason: unknown): AgentChannelLost {
  const why = reason instanceof Error ? reason.message : reason === undefined ? '' : String(reason);
  return new AgentChannelLost(`The Agent SDK stopped the agent: it could not write to it${why ? ` (${why})` : ''}; resuming the session`, AGENT_INPUT_LOST);
}

/**
 * The in-process `karmax_control` MCP server: every schema with a handler. Durable
 * platform tools are served by the stdio karmax MCP locally, never registered twice.
 *
 * A low-level `Server` advertises the shared JSON Schemas verbatim, as
 * control-mcp.mjs does. The SDK's own `createSdkMcpServer` converts `tool()` zod
 * shapes with the zod it bundles; shapes built with karmax's zod (4.6.5 against a
 * bundled 4.4.3) made that conversion throw, failing the whole tools/list, so the
 * server connected with no tools at all (task #438). Arguments are still checked
 * with karmax's own zod before a handler runs.
 */
export function controlMcpServer(
  zod: any,
  handlers: ToolHandlers,
  schemas = SDK_CONTROL_TOOL_SCHEMAS,
): { type: 'sdk'; name: string; instance: Server } {
  const exposed = schemas.filter((schema) => typeof handlers[schema.name] === 'function');
  const inputs = new Map(exposed.map((schema) => [schema.name, zod.object(jsonSchemaToZodShape(zod, schema.parameters))]));
  const server = new Server({ name: 'karmax_control', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: exposed.map((schema) => ({ name: schema.name, description: schema.description, inputSchema: { ...schema.parameters, type: 'object' as const } })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const failed = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });
    const input = inputs.get(request.params.name);
    if (!input) return failed(`unknown tool ${request.params.name}`);
    const parsed = input.safeParse(request.params.arguments ?? {});
    if (!parsed.success) return failed(`Invalid arguments for ${request.params.name}: ${parsed.error.message}`);
    try { return { content: mcpContent(await handlers[request.params.name]!(parsed.data)) }; }
    catch (error) { return failed(error instanceof Error ? error.message : String(error)); }
  });
  return { type: 'sdk', name: 'karmax_control', instance: server };
}
