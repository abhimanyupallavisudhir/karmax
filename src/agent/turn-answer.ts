import type { AgentActivity } from '../domain/types.js';

/**
 * What a turn says to people: the text it ends with.
 *
 * An agent narrates as it works ("Now the tests."), then answers. The narration
 * folds away with the work; the answer is the turn's message in the
 * conversation, what reviewers, parents and later turns read. Harnesses report
 * only the last text segment as the turn's output, but an agent commonly
 * writes its report, then calls open_pr or pause (whose replies say "finish
 * this turn now"), then adds a line ("I've opened the pull request"). Keeping
 * the last segment alone dropped the report itself (#1099).
 *
 * So the answer is every text segment after the agent's last piece of work.
 * The calls that hand the turn over (open_pr, pause, signal_completion, an
 * ask) or record it (update_status, update_notes, create_review_info, notify) are not work,
 * nor is the harness looking such a tool up or keeping its own to-do list:
 * text on either side of them is one answer. Any other tool, command, file
 * edit, search or sub-agent the agent starts begins new work, and the text
 * before it was narration. What a sub-agent itself does or says is neither.
 *
 * Joining them let an agent's report appear twice (#1119, #1121): told to
 * answer in full, it wrote its report, called open_pr or pause, then wrote the
 * report again in other words. So a part that a later part restates — nearly
 * every word of it said again there — is left out of the answer, its later
 * version kept (`restates`). Only a part the answer still says is dropped, so
 * a report followed by a short closing line keeps both (#1099); the dropped
 * part stays in the turn's timeline.
 */
/**
 * What a tool that ends the turn tells the agent about its reply, so it writes
 * the reply once (#1134): the system prompt says the same (TOOLS_PREAMBLE).
 */
export const REPLY_ONCE = 'Your reply is everything you wrote since your last other tool call, before and after this one, '
  + 'posted as one message. If you already wrote it, end your turn without restating it; if not, write it now, in full.';

export class TurnAnswer {
  private parts: { id: string; text: string }[] = [];
  private readonly started = new Set<string>();
  private lastMessage?: { id: string; text: string };

  observe(activity: AgentActivity): void {
    if (activity.bySubagent) return;
    if (activity.kind === 'message') {
      const text = activity.title?.trim();
      if (!text) return;
      this.lastMessage = { id: activity.id, text: activity.title! };
      // An item re-published (by id) or repeated (by text) is said once, at its latest.
      this.parts = this.parts.filter((part) => part.id !== activity.id && part.text.trim() !== text);
      this.parts.push({ id: activity.id, text: activity.title! });
      return;
    }
    // A tool's first item begins it (a harness may report it already done);
    // progress on one is never new work, even when it arrives late.
    if (!WORK_KINDS.has(activity.kind) || activity.phase === 'updated' || this.started.has(activity.id)) return;
    this.started.add(activity.id);
    if (HARNESS_BOOKKEEPING.has(activity.title) || (activity.kind === 'tool' && handsOver(activity.title))) return;
    this.parts = [];
  }

  /**
   * The turn's answer and the message items it is made of; undefined when the
   * harness reported no message items (the adapter's own output stands).
   */
  answer(): { text: string; ids: string[] } | undefined {
    // A turn that ended on work, not words: its last words are what it said.
    const parts = this.parts.length
      ? this.parts.filter((part, i) => !this.parts.slice(i + 1).some((later) => restates(later.text, part.text)))
      : this.lastMessage ? [this.lastMessage] : [];
    if (!parts.length) return undefined;
    return { text: parts.map((part) => part.text.trim()).join('\n\n'), ids: parts.map((part) => part.id) };
  }
}

const WORK_KINDS = new Set<AgentActivity['kind']>(['tool', 'command', 'file', 'search', 'subagent']);

/** Harness tools that do no work: Claude Code loading a deferred tool (open_pr
 * itself often is one), and its and OpenCode's private to-do lists. */
const HARNESS_BOOKKEEPING = new Set(['ToolSearch', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'todowrite']);

/** tavya's tools that end, ask from or record a turn rather than do its work. */
export const HAND_OVER_TOOLS = new Set([
  'open_pr', 'pause', 'signal_completion', 'confirm_decision', 'raise_to_parent', 'wait_for_subtasks',
  'escalate_to_human', 'escalate', 'update_status', 'update_todo', 'update_working_memory', 'update_notes', 'create_review_info', 'notify',
]);

/**
 * Whether a tool activity's title names one of HAND_OVER_TOOLS on tavya's
 * control server, as each harness writes it: Claude Code `mcp__karmax_control__open_pr`,
 * Codex `karmax_control · open_pr`, OpenCode `karmax_control_open_pr`, and the
 * API-key rails, which serve tavya's tools themselves, plain `open_pr`.
 */
export function handsOver(title: string | undefined): boolean {
  const name = /^(?:(?:mcp__)?karmax_control(?:__|\s*·\s*|[._]))?([a-z_]+)$/.exec(String(title ?? '').trim())?.[1];
  return !!name && HAND_OVER_TOOLS.has(name);
}

/** Of the words a part says, the share another must say again to restate it.
 * Restatements measured 0.88 (#1119) and 1.00 (#1121); a report's closing line
 * 0.12 (#1099), distinct remarks around a pause 0.22 (#1121). */
const RESTATED_SHARE = 0.8;

/**
 * Whether `later` says again what `earlier` said: at least RESTATED_SHARE of
 * `earlier`'s words (four letters or more, plural and tense endings ignored)
 * appear in `later`. A rewording keeps its nouns and names; a different remark
 * does not. A part with no such words is never restated.
 */
export function restates(later: string, earlier: string): boolean {
  const said = contentWords(earlier);
  if (!said.size) return false;
  const again = contentWords(later);
  let kept = 0;
  for (const word of said) if (again.has(word)) kept++;
  return kept / said.size >= RESTATED_SHARE;
}

function contentWords(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => word.length >= 4).map(stem));
}

const ENDINGS = ['ing', 'ed', 'es', 's', 'ly'];

function stem(word: string): string {
  const ending = ENDINGS.find((end) => word.endsWith(end) && word.length - end.length >= 4);
  return ending ? word.slice(0, -ending.length) : word;
}
