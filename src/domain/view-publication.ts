import type { Message, TaskParticipant, TaskView } from './types.js';

export type ViewConversation = Pick<TaskView, 'messages' | 'transcripts'>;
export type PublishedView = Omit<TaskView, 'messages' | 'transcripts'> & Partial<ViewConversation>
  & { conversationPatch?: ConversationPatch;
    /** Earlier snapshots of the run that a delta or a turn may still read;
     * the store keeps them when this publication supersedes them. */
    conversationRetain?: string[] };

/** A transcript as the first `keep` messages of the base snapshot's transcript
 * plus `append`. Conversations mostly grow at the end, so this is the delta. */
interface TranscriptPatch { keep: number; append: Message[] }

/** A conversation expressed against an acknowledged snapshot, so publishing a
 * turn costs its new messages instead of the whole transcript (WF-4). */
export interface ConversationPatch {
  base: string;
  messages: TranscriptPatch;
  /** `sameAsMessages` marks the Do transcript, which is the `messages` array. */
  transcripts?: ({ role: string; label: string } & (TranscriptPatch | { sameAsMessages: true }))[];
}

/** Where a turn's transcript starts: the first `count` messages of `role` in
 * an acknowledged conversation snapshot. The turn's `messages` are the rest. */
export interface TurnConversationBase { reference: string; role: string; count: number }

export function transcriptOf(conversation: ViewConversation, role: string): Message[] {
  return role === 'do' ? conversation.messages
    : conversation.transcripts?.find((transcript) => transcript.role === role)?.messages ?? [];
}

export function applyConversationPatch(base: ViewConversation, patch: ConversationPatch): ViewConversation {
  const apply = (from: Message[], { keep, append }: TranscriptPatch) => [...from.slice(0, keep), ...append];
  const messages = apply(base.messages, patch.messages);
  return {
    messages,
    ...(patch.transcripts ? { transcripts: patch.transcripts.map((transcript) => ({
      role: transcript.role, label: transcript.label,
      messages: 'sameAsMessages' in transcript ? messages : apply(transcriptOf(base, transcript.role), transcript),
    })) } : {}),
  };
}

/** One page of a conversation snapshot, at most `limitBytes` of messages
 * (one larger message still makes progress). `offset` counts messages across
 * the Do transcript and then every other role's transcript, in order, so a
 * continued run can read a transcript larger than one activity payload. */
export function conversationPage(conversation: ViewConversation, offset: number, limitBytes: number)
  : { roles: { role: string; messages: Message[] }[]; next?: number } {
  const transcripts = [{ role: 'do', messages: conversation.messages },
    ...(conversation.transcripts ?? []).filter((transcript) => transcript.role !== 'do')];
  const roles: { role: string; messages: Message[] }[] = [];
  let position = 0, bytes = 0, taken = 0;
  for (const { role, messages } of transcripts) {
    for (const message of messages) {
      if (position++ < offset) continue;
      const size = JSON.stringify(message).length;
      if (taken && bytes + size > limitBytes) return { roles, next: offset + taken };
      if (roles.at(-1)?.role !== role) roles.push({ role, messages: [] });
      roles.at(-1)!.messages.push(message);
      bytes += size;
      taken++;
    }
  }
  return { roles };
}

export type ConversationPublisher = ((view: TaskView) => Promise<void>) & {
  /** How `messages` extends the last acknowledged snapshot, when it does. */
  turnBase(messages: Message[], role: string, holder?: string): { base?: TurnConversationBase; messages: Message[] };
  /** The acknowledged snapshot's reference, if it is exactly this conversation. */
  acknowledges(view: ViewConversation): string | undefined;
  /** How a live read rebuilds this conversation from the store: the
   * acknowledged snapshot that is exactly it, else what it adds to that one.
   * None before the first publication is acknowledged. */
  reading(view: ViewConversation): LiveConversation | undefined;
  /** Adopt a snapshot acknowledged by an earlier run of the same task. */
  seed(reference: string, conversation: ViewConversation): void;
};

/** Where a run's live view says its conversation is: an acknowledged
 * snapshot (`conversationRef`), or how it extends one (`conversationPatch`). */
export type LiveConversation = { conversationRef: string; conversationPatch?: undefined }
  | { conversationRef?: undefined; conversationPatch: ConversationPatch };

/** The length of `json` and two independent 32-bit hashes of it (FNV-1a and a
 * Murmur-style mix). */
function hash(json: string): string {
  let a = 0x811c9dc5, b = 0x9747b28c;
  for (let i = 0; i < json.length; i++) {
    const c = json.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
    b ^= b >>> 15;
  }
  return `${json.length.toString(36)}.${(a >>> 0).toString(36)}.${(b >>> 0).toString(36)}`;
}

/** Each message's last fingerprint and what it was computed from. A text is
 * kept by reference (the message holds it anyway); strings are immutable, so
 * the check costs nothing while the message keeps it. */
const fingerprints = new WeakMap<Message, { text: string; rest: string; textHash: string; print: string }>();

/** A message's identity for change detection: a hash of its JSON with the text
 * left out and a hash of its text. Deciding which messages a snapshot already
 * has needs only this, so a publisher keeps these instead of a copy of the
 * conversation (RT-35). Treating a changed message as unchanged takes a 64-bit
 * collision between two versions of the message at the same position, and
 * would only stale that task's own view.
 *
 * Every publication and turn fingerprints the whole conversation, so hashing
 * every message each time made a long run's replay quadratic: 27 s of the
 * 29 s pramana#111's 4,041-event run took to replay. A message's fingerprint is
 * reused while its text and the rest of it (author, `to`, attachments: small,
 * compared as JSON since `to` is assigned after a reply is published) are
 * unchanged. Fingerprints never reach history: only the patches they decide. */
function fingerprint(message: Message): string {
  const { text } = message;
  const rest = JSON.stringify({ ...message, text: 0 });
  const cached = fingerprints.get(message);
  if (cached?.text === text && cached.rest === rest) return cached.print;
  const textHash = cached?.text === text ? cached.textHash : hash(text ?? '');
  const print = `${hash(rest)}:${textHash}`;
  fingerprints.set(message, { text, rest, textHash, print });
  return print;
}

/** The fingerprints of a conversation, shaped like it. */
interface ConversationPrint {
  messages: string[];
  transcripts?: { role: string; label: string; messages: string[] }[];
}

function printOf({ messages, transcripts }: ViewConversation): ConversationPrint {
  const prints = messages.map(fingerprint);
  return { messages: prints, ...(transcripts ? { transcripts: transcripts.map(({ role, label, messages: own }) =>
    ({ role, label, messages: own === messages ? prints : own.map(fingerprint) })) } : {}) };
}

function printedTranscript(print: ConversationPrint, role: string): string[] {
  return role === 'do' ? print.messages : print.transcripts?.find((transcript) => transcript.role === role)?.messages ?? [];
}

function printedPrefix(base: string[], next: string[]): number {
  let keep = 0;
  while (keep < base.length && keep < next.length && base[keep] === next[keep]) keep++;
  return keep;
}

/** How `next` extends the base snapshot, from the base's fingerprints: per
 * transcript, the shared prefix to keep and the messages to append. */
function diffPrinted(base: ConversationPrint, print: ConversationPrint, next: ViewConversation, reference: string): ConversationPatch {
  const patch = (from: string[], to: string[], messages: Message[]): TranscriptPatch => {
    const keep = printedPrefix(from, to);
    return { keep, append: messages.slice(keep) };
  };
  return {
    base: reference,
    messages: patch(base.messages, print.messages, next.messages),
    ...(next.transcripts ? { transcripts: next.transcripts.map(({ role, label, messages }, index) => messages === next.messages
      ? { role, label, sameAsMessages: true as const }
      : { role, label, ...patch(printedTranscript(base, role), print.transcripts![index]!.messages, messages) }) } : {}),
  };
}

/** Keep immutable conversations out of repeated status activity arguments.
 * References are scoped to a workflow run and never depend on the mutable UI
 * projection. Replays rebuild this cache; only acknowledged writes are reused.
 * With `patches`, a changed conversation is written as a delta against the
 * previous snapshot; it is consulted only when a delta would be written.
 *
 * It remembers the last snapshot only as fingerprints: workflows stay cached
 * for weeks in the worker's workflow heap, and a copy of every conversation
 * there was what exhausted it (RT-35). The patches it writes are the ones a
 * copy would produce, so replay schedules the same activities. */
export function conversationPublisher(
  runId: string,
  write: (view: PublishedView, reference: string) => Promise<unknown>,
  options: { patches?: () => boolean } = {},
): ConversationPublisher {
  let previous: { key: string; reference: string; print: ConversationPrint } | undefined;
  let revision = 0;
  // What the run may still read, so the store never drops it: each write in
  // flight and its delta base, each role's current turn base, and, once deltas
  // are written, the acknowledged snapshot the next delta will be based on.
  let deltas = false;
  const inFlight = new Map<number, string[]>();
  const turnBases = new Map<string, string>();
  let writes = 0;
  const publish = async (view: TaskView) => {
    const { messages, transcripts, ...status } = view;
    const print = printOf({ messages, transcripts });
    const key = JSON.stringify(print);
    const cached = previous?.key === key ? previous : undefined;
    const reference = cached?.reference ?? `${runId}:${revision++}`;
    const delta = !cached && previous && options.patches?.();
    if (delta) deltas = true;
    const id = writes++;
    inFlight.set(id, delta ? [reference, previous!.reference] : [reference]);
    const conversationRetain = [...new Set([...(deltas && previous ? [previous.reference] : []),
      ...[...inFlight.values()].flat(), ...turnBases.values()])].filter((held) => held !== reference);
    try {
      await write({ ...(cached ? status
        : delta ? { ...status, conversationPatch: diffPrinted(previous!.print, print, { messages, transcripts }, previous!.reference) }
          // A full write still serializes once at the activity boundary, so
          // later in-place edits of `messages` cannot reach a pending write.
          : { ...status, ...JSON.parse(JSON.stringify({ messages, transcripts })) as ViewConversation }), conversationRetain }, reference);
    } finally { inFlight.delete(id); }
    previous = { key, reference, print };
  };
  return Object.assign(publish, {
    turnBase(messages: Message[], role: string, holder: string = role) {
      const count = previous ? printedPrefix(printedTranscript(previous.print, role), messages.map(fingerprint)) : 0;
      // A holder (a role, or a concurrent agent) runs one turn at a time: its
      // next turn releases this base.
      if (count && previous) turnBases.set(holder, previous.reference);
      else turnBases.delete(holder);
      return count && previous
        ? { base: { reference: previous.reference, role, count }, messages: messages.slice(count) }
        : { messages };
    },
    acknowledges(conversation: ViewConversation) {
      return previous?.key === JSON.stringify(printOf(conversation)) ? previous.reference : undefined;
    },
    // A conversation changes between publications: a message that reaches a
    // run mid-turn is published only when the turn ends (tavya-error
    // afc5c00300b75c52). `previous` is the last write the store acknowledged,
    // never one still in flight; a read that finds it already superseded asks again.
    reading(conversation: ViewConversation) {
      if (!previous) return undefined;
      const print = printOf(conversation);
      return previous.key === JSON.stringify(print) ? { conversationRef: previous.reference }
        : { conversationPatch: diffPrinted(previous.print, print, conversation, previous.reference) };
    },
    seed(reference: string, conversation: ViewConversation) {
      const print = printOf(conversation);
      previous = { key: JSON.stringify(print), reference, print };
      deltas = true;
    },
  });
}

/** Only lifecycle routing/state crosses the maintenance activity boundary. */
export type LifecyclePublication = Pick<TaskView, 'world' | 'stage' | 'status' | 'waitingFor' | 'updatedAt'> & {
  state: { recoveryWorld?: unknown };
  /** Agents waiting on their own jobs (software-dev-participant-waits-v1). */
  participants?: Array<Pick<TaskParticipant, 'key' | 'waitingFor'>>;
};

export function lifecyclePublication(view: PublishedView): LifecyclePublication {
  const watching = (view.participants ?? []).filter((p) => p.waitingFor?.jobs?.length)
    .map(({ key, waitingFor }) => ({ key, waitingFor }));
  return { world: view.world, stage: view.stage, status: view.status,
    waitingFor: view.waitingFor, updatedAt: view.updatedAt,
    state: { recoveryWorld: view.state?.recoveryWorld },
    ...(watching.length ? { participants: watching } : {}) };
}

/** The payload of a `view.updated` event: the task lifecycle feed that
 * dependency triggers, the inbox, completion stamps, collaboration requests
 * and live consoles follow. One builder, so every writer reports alike. */
export function lifecycleEventPayload(view: Pick<TaskView, 'stage' | 'status' | 'waitingFor' | 'agentTurn'> & Partial<Pick<TaskView, 'error'>>) {
  // Why people are asked, and what stopped a task that waits on them: what
  // the attention record reads (wiki features/attention). Only when present,
  // so a payload that says nothing new is the same as before.
  const reason = view.waitingFor?.kind === 'human' ? view.waitingFor.reason : undefined;
  const stopped = view.status === 'failed' || view.status === 'blocked' || reason === 'error';
  return {
    ...(reason ? { waitingReason: reason } : {}),
    ...(stopped && view.error ? { error: String(view.error).slice(0, 300) } : {}),
    stage: view.stage,
    status: view.status,
    waitingFor: view.waitingFor?.kind ?? null,
    waitingDetail: view.waitingFor?.detail ?? null,
    waitingSummary: view.waitingFor?.summary ?? null,
    waitingProvider: view.waitingFor?.provider ?? null,
    waitingResetAt: view.waitingFor?.earliestResetAt ?? null,
    waitingUntil: view.waitingFor?.until ?? null,
    // Only an ask that states its urgency carries one: the inbox keeps the
    // level an ask was raised at when a later tick says nothing.
    ...(view.waitingFor?.urgency ? { urgency: view.waitingFor.urgency } : {}),
    ...(view.waitingFor?.kind === 'human' && view.waitingFor.headline ? { headline: view.waitingFor.headline } : {}),
    agentTurn: view.agentTurn?.state ?? null,
    agentRole: view.agentTurn?.role ?? null,
  };
}

/** A wait on durable jobs needs its world running: parking would freeze them.
 * `job` waits before `jobs` was recorded still say so by their kind. Any of
 * the task's agents may be waiting on its own jobs while the task waits on
 * something else (software-dev-participant-waits-v1). */
export function watchesJobs(view: Pick<TaskView, 'waitingFor'> & { participants?: Array<Pick<TaskParticipant, 'waitingFor'>> }): boolean {
  return view.waitingFor?.kind === 'job' || Boolean(view.waitingFor?.jobs?.length)
    || Boolean(view.participants?.some((p) => p.waitingFor?.kind === 'job' || p.waitingFor?.jobs?.length));
}

/** Whether a task in this state leaves its world idle: waiting, with no turn
 * about to run in it and no job of its agents' running there. */
export function leavesWorldIdle(view: Pick<TaskView, 'status' | 'waitingFor'> & { participants?: Array<Pick<TaskParticipant, 'waitingFor'>> }): boolean {
  return (view.status === 'waiting' || view.status === 'blocked') && !hasLiveWorldWork(view) && !watchesJobs(view);
}

/** The wait for credits, as workflows say it ("Out of compute" before credits
 * were named so; histories that said it still replay). */
export const OUT_OF_CREDITS_WAITS = ['Out of credits', 'Out of compute'];
/** A refusal for spent credits (src/world/managed-compute.ts exhausted()). */
export const OUT_OF_CREDITS = /^Out of (?:credits|compute)\b/;

/** These waits still own live work or are about to enter a turn (a retry after
 * an infrastructure failure is seconds to minutes away). Waiting for compute
 * credit is not: only a person (a pack, auto top-up, the next month) ends it,
 * and the world must not run up the very bill it waits on, so it parks. */
export function hasLiveWorldWork(view: Pick<TaskView, 'waitingFor'>): boolean {
  return hadLiveWorldWork(view) && !(view.waitingFor?.kind === 'retry' && OUT_OF_CREDITS_WAITS.includes(view.waitingFor.summary ?? ''));
}

/** hasLiveWorldWork before out-of-compute waits parked (workflow histories
 * without the `out-of-compute-parks-v1` marker). */
export function hadLiveWorldWork(view: Pick<TaskView, 'waitingFor'>): boolean {
  return view.waitingFor?.kind === 'agentSlot' || view.waitingFor?.kind === 'subagent'
    || view.waitingFor?.kind === 'shell' || view.waitingFor?.kind === 'retry';
}
