/**
 * How much of a model's context window tavya hands a session it starts, and
 * when it starts one (wiki features/long-running § A conversation never
 * outgrows the model). Pure: the window comes from the harness's own report
 * (`SessionContext.window`), the model catalogue (`modelWindowTokens`), or the
 * family table below.
 *
 * Characters stand in for tokens wherever tavya cuts text before sending it:
 * about four characters a token for English and code. Scripts that take more
 * tokens per character, and pictures, are why a refused session is cut again,
 * tighter (`refusedTails`), rather than trusted to the estimate.
 */

export const CHARS_PER_TOKEN = 4;

/** A window tavya does not know: the smallest that any model it offers has had. */
export const DEFAULT_WINDOW_TOKENS = 128_000;

/** The most conversation text a starting session is ever handed (about 80k
 *  tokens): a larger window does not make a larger first message wise — every
 *  request of the turn rereads it (#1802, #1898). */
export const MAX_HANDED_CHARS = 320_000;

/** Share of the window a starting session's conversation may take: the rest
 *  is the system prompt and tools (about 45k tokens on Claude Code) and the
 *  turn's own work. */
const HANDED_SHARE = 0.4;

/** Past this share of its window a session the harness did not compact is
 *  replaced before the next turn: every harness that compacts does it below
 *  this (Claude Code about 80%, Codex and OpenCode by 90–94%), so only one
 *  that does not is replaced here, one turn before its next request would be
 *  refused. */
export const RENEW_WINDOW_SHARE = 0.95;

/** Families' windows when the catalogue cannot say (tokens). Most specific first. */
const FAMILY_WINDOWS: ReadonlyArray<[RegExp, number]> = [
  [/\[1m\]$/i, 1_000_000],
  [/claude|opus|sonnet|haiku|fable/i, 200_000],
  [/gemini/i, 1_000_000],
  [/gpt-4\.1/i, 1_000_000],
  [/gpt-[5-9]|codex|\bo[34]\b|o[34]-/i, 272_000],
  [/grok|kimi|k2|k3/i, 256_000],
];

/** A model's window by its family (tokens), or the default. */
export function familyWindowTokens(model: string | undefined): number {
  const id = model ?? '';
  for (const [pattern, tokens] of FAMILY_WINDOWS) if (pattern.test(id)) return tokens;
  return DEFAULT_WINDOW_TOKENS;
}

export interface ContextBudget {
  windowTokens: number;
  /** The most conversation (characters, any briefing included) a starting session is handed. */
  handedMax: number;
  /** Past that: the newest messages it still reads word for word. */
  handedTail: number;
  /** After each refusal, the next session's newest messages (characters): tighter each time. */
  refusedTails: number[];
  /** The most of one message sent inline: the rest is a file in the world (or read_history). */
  messageInline: number;
  /** A session this large (tokens) that its harness has not compacted is replaced before the next turn. */
  renewAtTokens: number;
}

/** The budget for a model of `windowTokens` (absent: the default). */
export function contextBudget(windowTokens?: number): ContextBudget {
  const window = Number.isFinite(windowTokens) && windowTokens! > 0 ? Math.floor(windowTokens!) : DEFAULT_WINDOW_TOKENS;
  const handedMax = Math.max(8_000, Math.min(MAX_HANDED_CHARS, Math.floor(window * CHARS_PER_TOKEN * HANDED_SHARE)));
  return {
    windowTokens: window,
    handedMax,
    handedTail: Math.floor(handedMax / 2),
    // 40k, 10k, then little more than the newest message (clipped) for a 200k window.
    refusedTails: [Math.floor(handedMax / 8), Math.floor(handedMax / 32), Math.min(2_000, Math.floor(handedMax / 32))],
    messageInline: Math.max(4_000, Math.min(64_000, Math.floor(handedMax / 5))),
    renewAtTokens: Math.floor(window * RENEW_WINDOW_SHARE),
  };
}
