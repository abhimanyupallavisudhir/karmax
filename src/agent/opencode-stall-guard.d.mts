/** Types of tavya's OpenCode stall guard (opencode-stall-guard.mjs). */
export interface StallRecord { sessionID: string; attempts: number; message: string; at: number }
/** Responses lost before anything ran, in a row (task #1337). */
export interface LostRecord { sessionID: string; kind: 'lost'; responses: number; finish: string; outputTokens: number; at: number }
/** What the provider did to a session's requests in this process (so-arena#6). */
export interface ProviderTrace { sessionID: string; drops: number; dropsSinceStep: number; finished: number; context: number; error: string; at: number }
/** The session stopped at a provider failure where one already failed it (so-arena#6). */
export interface StuckRecord { sessionID: string; kind: 'stuck'; drops: number; context: number; error: string; at: number }
interface StallGuard {
  (input: { client: { session: { abort(options: { path: { id: string } }): Promise<unknown> } } }):
    Promise<{ event(input: { event: unknown }): Promise<void>;
      'experimental.chat.messages.transform'(input: unknown, output: { messages: unknown[] }): Promise<void> }>;
  /** The record once a session's request and its retry both got nothing, else undefined. */
  stallRecord(seen: Map<string, number>, event: unknown, now?: number): StallRecord | undefined;
  STALLED_ATTEMPTS: number;
  /** Add the note after the model's newest lost responses (in place); the record when the session must stop. */
  noteLostResponses(messages: unknown[], now?: number): LostRecord | undefined;
  /** What the model reads after lost responses. */
  lostResponseNote(lost: unknown[]): string;
  LOST_RESPONSES_LIMIT: number;
  /** Count one bus event into `traces`; the session's trace when it changed. */
  providerTrace(traces: Map<string, ProviderTrace & { steps?: Set<string> }>, event: unknown, now?: number): (ProviderTrace & { steps?: Set<string> }) | undefined;
  stuckRecord(trace: ProviderTrace | undefined, stuck: number, now?: number): StuckRecord | undefined;
  scrub(text: unknown): string;
  sameContext(a: number, b: number): boolean;
  messagesContext(messages: unknown[]): number;
}
declare const plugin: StallGuard;
export default plugin;
