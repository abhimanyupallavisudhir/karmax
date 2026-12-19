// What an agent showed people while it worked, and when it must stay
// (pramana#231). Its streamed text — a draft, `agent.output` from the
// assistant — is kept one row per agent and attempt: each publication replaces
// that attempt's last, and the task's end deletes what is left. When an attempt
// is over without the message that completes its draft, the draft is kept as an
// interrupted message (Store.settleLiveOutput). Pure, so the rules are tested
// without a database.

/** One publication of an agent's streamed text (what onEmit records). */
export interface LiveDraft {
  text?: unknown;
  source?: unknown;
  role?: unknown;
  participant?: unknown;
  turnId?: unknown;
  attempt?: unknown;
  workflowRunId?: unknown;
}

/** Who said it: the participant of a shared conversation (Agent 1 and the
 * main agent share the role `do`), else the role, as the console keys it. */
export function liveSpeaker(payload: { participant?: unknown; role?: unknown }): string {
  return String(payload.participant ?? payload.role ?? '');
}

/** The step id of an attempt's interrupted messages: one, kept as its draft
 * grows; another only for a draft that is not the first one's continuation. */
export const INTERRUPTED_STEP = 'interrupted';

type Attempt = { turnId?: unknown; attempt?: unknown };

/** One turn's same attempt: attempts compare as numbers (an event's JSON may say 2 or "2"). */
export function sameAttempt(a: Attempt, b: Attempt): boolean {
  return a.turnId === b.turnId && a.attempt != null && b.attempt != null && Number(a.attempt) === Number(b.attempt);
}

/** `draft` is of an attempt `turn` made old: an earlier attempt of the same turn. */
function olderAttempt(draft: Attempt, turn: Attempt): boolean {
  return draft.turnId === turn.turnId && Number(draft.attempt) < Number(turn.attempt);
}

/**
 * The drafts a turn marker settles: those of attempts it shows to be over,
 * never one still streaming.
 * - `failed` or `stopped`: that attempt's own (a late marker of an old attempt
 *   leaves the attempt after it alone);
 * - `started`: its agent's drafts of an earlier turn (an agent's turns run one
 *   after another), and of an earlier attempt of this turn (Temporal ran a new
 *   attempt: the old one's outcome never counts again, whether a deploy killed
 *   it or it still runs unheard);
 * - `completed`: earlier attempts' of its turn. Its own draft is carried by its
 *   answer and goes with the next publication.
 */
export function settlesLiveOutput(ev: { type: string; payload: unknown }):
  { speaker: string; which: (draft: LiveDraft) => boolean } | undefined {
  if (ev.type !== 'agent.activity') return undefined;
  const turn = ev.payload as { id?: unknown; kind?: unknown; phase?: unknown; turnId?: unknown; attempt?: unknown; role?: unknown; participant?: unknown };
  if (turn?.id !== 'turn' || turn.kind !== 'turn' || typeof turn.turnId !== 'string' || turn.attempt == null) return undefined;
  const speaker = liveSpeaker(turn);
  if (turn.phase === 'failed' || turn.phase === 'stopped') return { speaker, which: (draft) => sameAttempt(draft, turn) };
  if (turn.phase === 'started') return { speaker, which: (draft) => draft.turnId !== turn.turnId || olderAttempt(draft, turn) };
  if (turn.phase === 'completed') return { speaker, which: (draft) => olderAttempt(draft, turn) };
  return undefined;
}

/** A completed message of an attempt: its interrupted copies it carries are dropped (Store.settleLiveOutput). */
export function completesMessage(ev: { type: string; payload: unknown }): (Attempt & { title: string; role?: unknown; participant?: unknown }) | undefined {
  if (ev.type !== 'agent.activity') return undefined;
  const said = ev.payload as { kind?: unknown; phase?: unknown; interrupted?: unknown; bySubagent?: unknown; title?: unknown; turnId?: unknown; attempt?: unknown;
    role?: unknown; participant?: unknown };
  if (said?.kind !== 'message' || said.phase !== 'completed' || said.interrupted || said.bySubagent) return undefined;
  if (typeof said.title !== 'string' || typeof said.turnId !== 'string' || said.attempt == null) return undefined;
  return { title: said.title, turnId: said.turnId, attempt: said.attempt, role: said.role,
    ...(said.participant != null ? { participant: said.participant } : {}) };
}

/** A message's text with its forms taken out: a completed message's bad form
 * is rewritten as refused (withRefusedForms), and a draft may end in a form
 * still being written, so forms never decide whether a message carries a draft. */
export function withoutForms(text: string): string {
  // Fences as formFences reads them (src/domain/message-forms.ts): ```<lang>\n…```.
  const form = (lang: string) => /^(form|form-refused)$/.test(lang.trim().split(/\s+/)[0]!.toLowerCase().replace(/[^a-z0-9-]/g, ''));
  return text.replace(/\r\n?/g, '\n')
    .replace(/```([^\n]*)\n[\s\S]*?```/g, (fence, lang: string) => form(lang) ? '' : fence)
    // One still being written when the draft was last shown.
    .replace(/```([^\n`]*)(?:\n(?![\s\S]*```)[\s\S]*)?$/, (fence, lang: string) => form(lang) ? '' : fence)
    .trimEnd();
}

/** `message` holds the whole of `shown` (a message completes as the draft it streamed, or with more after it). */
export function carries(message: string, shown: string): boolean {
  const bare = withoutForms(shown);
  return bare ? withoutForms(message).includes(bare) : message.replace(/\r\n?/g, '\n').includes(shown.replace(/\r\n?/g, '\n').trimEnd());
}

/** What one attempt recorded that decides whether its draft is carried. */
export interface AttemptRecord {
  /** It completed: its answer is the turn's result. */
  completed: boolean;
  /** Its completed messages (not a sub-agent's, not interrupted ones). */
  messages: readonly string[];
  /** Its interrupted messages as they stand: step id and text ('' once a message carried it). */
  kept: readonly { step: string; title: string }[];
}

/**
 * The interrupted message `draft` becomes, given what its own turn and
 * attempt recorded, or undefined when nothing must be written:
 * - it names no turn and attempt (written before drafts did): nothing could
 *   tell whether it was carried, so it is left as before;
 * - the attempt completed, or a completed message of it holds its whole text;
 * - an interrupted message of the attempt holds it already (settled before).
 * Its step is the attempt's interrupted message it continues (it grew since
 * it was kept), else a new one.
 */
export function unsettledDraft(draft: LiveDraft, attempt: AttemptRecord): Record<string, unknown> | undefined {
  const text = typeof draft.text === 'string' ? draft.text : '';
  if (!text.trim() || typeof draft.turnId !== 'string' || draft.attempt == null) return undefined;
  if (attempt.completed || attempt.messages.some((message) => carries(message, text))) return undefined;
  if (attempt.kept.some((kept) => kept.title && carries(kept.title, text))) return undefined;
  // (One a completed message emptied stays where it was: what follows is new.)
  const continued = attempt.kept.find((kept) => kept.title && text.startsWith(kept.title.trimEnd()));
  const id = continued?.step ?? (attempt.kept.length ? `${INTERRUPTED_STEP}:${attempt.kept.length + 1}` : INTERRUPTED_STEP);
  return {
    id, kind: 'message', phase: 'completed', interrupted: true, title: text,
    role: draft.role,
    ...(draft.participant != null ? { participant: draft.participant } : {}),
    turnId: draft.turnId, attempt: draft.attempt,
    ...(draft.workflowRunId != null ? { workflowRunId: draft.workflowRunId } : {}),
  };
}
