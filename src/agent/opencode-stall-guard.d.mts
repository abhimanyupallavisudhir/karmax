/** Types of tavya's OpenCode stall guard (opencode-stall-guard.mjs). */
export interface StallRecord { sessionID: string; attempts: number; message: string; at: number }
/** Responses lost before anything ran, in a row (task #1337). */
export interface LostRecord { sessionID: string; kind: 'lost'; responses: number; finish: string; outputTokens: number; at: number }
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
}
declare const plugin: StallGuard;
export default plugin;
