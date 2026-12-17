import type { AgentSpec, Message } from './types.js';
import { MAIN_AGENT, participantLabel } from './participants.js';
/**
 * A task-agent fork is stored on the NEW task as `resumeFrom.taskId`. Agent
 * specs appear in several parameter fields (Do/Merge overrides and nested
 * confirmation layers), so the relationship is discovered by shape rather than
 * by today's field names. A raw provider-session continuation has no taskId and
 * is not a fork. Mirrors `taskForkSourceIds` in web/app.js.
 */
export function taskForkSourceIds(params: unknown): string[] {
  const sources = new Set<string>();
  const seen = new Set<object>();
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    const resumeFrom = (value as { resumeFrom?: unknown }).resumeFrom;
    if (resumeFrom && typeof resumeFrom === 'object' && typeof (resumeFrom as { taskId?: unknown }).taskId === 'string')
      sources.add((resumeFrom as { taskId: string }).taskId);
    for (const child of Object.values(value)) visit(child);
  };
  visit(params);
  return [...sources];
}

/** The source agent a fork reads: the one it names, else the agent of the same
 * role — and for an agent called in with `@` (role `agent`, which keys no
 * session), the source task's main agent. */
export function forkSourceRole(resumeFrom: { role?: string }, role: string): string {
  return resumeFrom.role ?? (role === 'agent' ? 'do' : role);
}

/**
 * What a Responder or Reviewer forked from ANOTHER task's agent is told at the
 * start of every turn, before anything else it reads (#1391). It carries that
 * agent's whole conversation and habits; told only once, in its system prompt,
 * a forked Responder took its own tool errors (it cannot edit its source's
 * Notes or Status card) as proof that it was the task's agent impersonating
 * its source, retracted a correct answer and asked a person. Undefined for any
 * other agent, or a fork of the task's own agent.
 */
export function forkedRoleNotice(role: string, task: number | string, from: { taskId?: string; role?: string } | undefined,
  source: { num?: number | null; lastView?: { participants?: Array<{ key: string }> } } | undefined, taskId: string): string | undefined {
  if ((role !== 'responder' && role !== 'confirm') || !from?.taskId || from.taskId === taskId) return undefined;
  const origin = `#${source?.num ?? from.taskId}`;
  const agent = participantLabel(forkSourceRole(from, role), source?.lastView?.participants?.map((p) => p.key));
  const head = `You are task #${task}'s ${role === 'responder' ? 'Responder' : 'Reviewer'}, forked from task ${origin}'s ${agent}: `
    + `what came before this turn happened there, as that agent. Here you are not it.`;
  const part = role === 'responder'
    ? ' Answer the question you were asked by your reply: it goes straight back to the agent that asked. If only a person can answer, escalate it to them.'
    : ' Review this task\'s work and decide with confirm_decision: "confirm", "revise" with what to change, or "reject".';
  return `${head}${part} Task ${origin}'s working memory and Status card are not yours to edit here: your tools act on task #${task}, `
    + `so they refuse edits to ${origin}'s. A refusal means only that, not that you are someone else.`;
}

/** The harness, model and effort a fork of an agent starts on: the agent that
 * last ran its session (`ran`, from the turn or session record), else the
 * source's configured agent (`configured`). Only that agent can take the
 * session as it is, so a fork that names no harness of its own runs on it,
 * never on the project's default. A record from before sessions kept their
 * model borrows it from the configured agent of the same harness. */
export function forkedAgent(ran: Partial<AgentSpec> | undefined, configured: Partial<AgentSpec> | undefined): AgentChoice | undefined {
  const pick = (spec: Partial<AgentSpec> & Pick<AgentSpec, 'provider'>): AgentChoice => ({ provider: spec.provider,
    ...(spec.model ? { model: spec.model } : {}), ...(spec.effort ? { effort: spec.effort } : {}) });
  if (!ran?.provider) return configured?.provider ? pick({ ...configured, provider: configured.provider }) : undefined;
  if (ran.model || !configured || configured.provider !== ran.provider) return pick({ ...ran, provider: ran.provider });
  return pick({ provider: ran.provider, model: configured.model, effort: ran.effort ?? configured.effort });
}
export type AgentChoice = Pick<AgentSpec, 'provider'> & Partial<Pick<AgentSpec, 'model' | 'effort'>>;

/** A fork that names no model runs on its source's (`source`, `forkedAgent`):
 * its harness too when it names none, and its effort when it names none. A
 * model belongs to its harness, so a fork that names another harness keeps
 * only what it names, and resolves the rest as any agent does (its role's
 * Task default, else the harness's). Undefined `source`: the spec as it is.
 * Mirrors `agentRuns` in web/app.js. */
export function inheritForkAgent<T extends Partial<AgentSpec>>(spec: T, source: AgentChoice | undefined): T {
  if (spec.model || !source?.provider || (spec.provider && spec.provider !== source.provider)) return spec;
  return { ...spec, provider: source.provider, ...(source.model ? { model: source.model } : {}),
    ...(!spec.effort && source.effort ? { effort: source.effort } : {}) };
}

/** Where a fork at a message ("Fork from here") leaves its source. */
export interface ForkCut {
  /** What the forked agent remembers, in order. */
  kept: Message[];
  /** The agent's reply its session ends with; absent when it starts over. */
  last?: Message;
  /** The message forked at, when it is not the agent's: the fork starts before
   * it, and it is sent again (edited, perhaps). */
  resend?: Message;
  /** Messages before `resend` the fork leaves out: the agent read them in the
   * same turn, and a session is cut only between turns. */
  skipped: Message[];
}

/** The messages `role`'s agent had with people, and the key it signs them
 * with: everyone's in a shared conversation, else its own transcript's, where
 * no reply is signed. */
export function forkConversation(view: { messages?: Message[]; participants?: unknown[];
  transcripts?: { role: string; messages: Message[] }[] } | undefined | null, role: string): { messages: Message[]; agent: string } {
  if (view?.participants?.length) return { messages: view.messages ?? [], agent: role };
  return { agent: MAIN_AGENT, messages: view?.transcripts?.find((transcript) => transcript.role === role)?.messages
    ?? (role === MAIN_AGENT ? view?.messages ?? [] : []) };
}

/**
 * Cut `agent`'s conversation at a message. After a message of its own, that is
 * the end of the turn that said it; before anyone else's, the end of its last
 * turn by then. Everything a fork takes from its source (session, transcript,
 * attachments, files, shown history) is cut by this one rule. Undefined: no
 * such message, or it is another agent's reply (fork that agent).
 */
export function forkCut(messages: readonly Message[], at: string, agent: string): ForkCut | undefined {
  const index = messages.findIndex((message) => message.id === at);
  if (index < 0) return undefined;
  const target = messages[index]!;
  const own = (message: Message) => message.role === 'agent' && (message.author ?? MAIN_AGENT) === agent;
  if (own(target)) return { kept: messages.slice(0, index + 1), last: target, skipped: [] };
  if (target.role === 'agent') return undefined;
  let end = index;
  while (end > 0 && !own(messages[end - 1]!)) end--;
  return { kept: messages.slice(0, end), ...(end ? { last: messages[end - 1]! } : {}), resend: target,
    skipped: messages.slice(end, index).filter((message) => message.role !== 'system') };
}

/**
 * Once a person has confirmed a task's proposal it is sealed: it lands (or has
 * landed) exactly as approved. Talking to its agent then carries the work on in
 * a new task that forks the agent — its session, and its world while the
 * proposal is still landing — instead of pulling the proposal back to Do. While
 * landing waits on people (a repair it could not make, a merge only they may
 * authorize) a message is about that proposal and still goes to the agent.
 * Top-level software-dev tasks with an agent only: a sub-task's work belongs to
 * its parent, and a command task has no agent to continue.
 */
export function continuesInNewTask(
  task: { workflow: string; parentTaskId?: string; params?: Record<string, unknown> },
  view: { stage: string; status: string; waitingFor?: { kind: string }; state?: Record<string, unknown> } | undefined,
): boolean {
  if (!view || task.workflow !== 'software-dev' || task.parentTaskId || task.params?.command) return false;
  if (view.stage === 'done') return view.status === 'done' && !view.state?.manuallyDoneFrom;
  return view.stage === 'merge' && (view.status === 'active' || view.status === 'waiting')
    && view.waitingFor?.kind !== 'human' && view.waitingFor?.kind !== 'parent';
}

/** What a task that has ended was asked to do: say something to its agents,
 * Retry, change its settings, or anything else (a decision, Stop…). */
export type EndedTaskAsk = 'message' | 'retry' | 'change' | 'other';

/** The ask a task workflow signal makes. */
export function endedTaskAsk(signal: string): EndedTaskAsk {
  return signal === 'followUp' ? 'message' : signal === 'retry' ? 'retry' : 'other';
}

/**
 * What a task that has ended answers when it is asked to act: plain words and
 * what to do instead, never the engine's "workflow execution already
 * completed" (nonvf#3, 2026-12-07). `continues`: a message to one of its agents
 * carries the work on in a new task (`continuesInNewTask`); otherwise Fork
 * from here, on any message, does. Undefined while the task has not ended.
 */
export function endedTaskAnswer(view: { stage?: string; status?: string } | undefined, ask: EndedTaskAsk,
  continues = false): string | undefined {
  const status = view?.status === 'done' || view?.stage === 'done' ? 'done'
    : view?.status === 'cancelled' || view?.stage === 'cancelled' ? 'cancelled'
      : view?.status === 'failed' ? 'failed' : undefined;
  if (!status) return undefined;
  const ended = { done: 'This task is finished', cancelled: 'This task was cancelled', failed: 'This task failed' }[status];
  if (ask === 'message') return continues
    ? `${ended}: message one of its agents to carry on in a new task.`
    : `${ended}: to carry on, use Fork from here on one of its messages.`;
  if (ask === 'retry') return `${ended}: there is nothing to retry.`;
  if (ask === 'change') return `${ended}: its settings can no longer change.`;
  return `${ended}: it can no longer act on this.`;
}

/** What `message_agent` tells the agent that sent a message. */
export function continuedReply(continuedIn?: { id: string; num?: number }, queued?: boolean): string {
  return continuedIn
    ? `That task's proposal is confirmed, so its agent continues in a fork (a new task that remembers it): ${continuedIn.num != null ? `#${continuedIn.num} ` : ''}(${continuedIn.id}).`
    : queued ? 'message queued: that task is between stages, and its agent gets it as soon as it can take messages'
      : 'message delivered';
}
