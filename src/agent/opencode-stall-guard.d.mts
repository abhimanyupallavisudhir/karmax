/** Types of tavya's OpenCode stall guard (opencode-stall-guard.mjs). */
export interface StallRecord { sessionID: string; attempts: number; message: string; at: number }
interface StallGuard {
  (input: { client: { session: { abort(options: { path: { id: string } }): Promise<unknown> } } }):
    Promise<{ event(input: { event: unknown }): Promise<void> }>;
  /** The record once a session's request and its retry both got nothing, else undefined. */
  stallRecord(seen: Map<string, number>, event: unknown, now?: number): StallRecord | undefined;
  STALLED_ATTEMPTS: number;
}
declare const plugin: StallGuard;
export default plugin;
