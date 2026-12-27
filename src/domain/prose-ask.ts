/**
 * Whether an agent's reply asks a person for something (wiki features/task-status
 * § Waits nobody could see): the sentence that does, or undefined.
 *
 * Read when an agent ends its turn with a pause that asks no one — a timer or a
 * job wait — while its reply asks the person to do or decide something.
 * Nothing would ever list such a question: the task waits on its timer, out of
 * everyone's For you, though it cannot go on without them (admin-docs #12,
 * 2026-12-26: "finish signup in the open Tello tab and let me know", then a
 * seven-day pause). The turn's pause is then made an ask with the same
 * deadline (`runAgentTurn`), and the agent is told so, to withdraw it if it
 * was not one.
 *
 * Deliberately narrow: a request addressed to the reader ("please…", "let me
 * know", "send me…", "until you approve…", "once you sign in, I'll…"), a wait
 * stated on the reader ("waiting for your approval", "needs your OK"), or on
 * the task's person by role ("on hold until the owner answers"). Saying
 * nothing needs them, reporting, or offering an option ("if you'd like, you
 * can…") is not an ask. English only. Measured on the 5,788 timed pauses of
 * 30 days on tavya.io (task #1800): see tests/prose-ask.test.ts for the
 * phrasings it was tuned on, both ways.
 */

/** Sentences of a reply, without code, quotes, links' targets or markup. */
function sentences(text: string): string[] {
  const plain = String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/^>.*$/gm, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[*_#]+/g, '')
    .replace(/[’‘]/g, "'");
  return plain.split(/(?<=[.!?:;])\s+|\n+/).map((s) => s.replace(/^[-•\d.)\s]+/, '').trim()).filter((s) => s.length > 3);
}

/** Says nothing needs them, or that they need not act. */
const NOTHING_FOR_YOU = /\b(?:no(?:thing)?|none|without)\b[^.?!]{0,40}\b(?:needs?|needed|asks?|waits?|required|requires?)\b[^.?!]{0,20}\byou\b|\byou (?:do not|don't|won't|will not|never) (?:need|have) to\b|\bno (?:action|input|answer|reply) (?:is )?(?:needed|required)\b|\bnothing (?:for you )?to do\b|\bno need (?:for you )?to\b/i;
/** An option offered, not a wait: "if you'd like…", "if you want…", "if you prefer…". */
const OPTIONAL = /\bif you(?:'d| would)? (?:like|want|prefer|rather|wish)\b|\bif you'd rather\b/i;
/** The reader is asked to act or answer. */
const REQUESTS: RegExp[] = [
  /\b(?:please|kindly),? (?!note\b|see\b|find\b|ignore\b|wait\b|don't\b|do not\b|never\b|still\b|know\b|keep in mind\b|be aware\b|bear\b)[a-z]/i,
  /(?<!(?:will|would|to|can|could|should|may|might|that|which|it|they|he|she) )\blet me know\b/i,
  // Imperative only: "tell me…", "and send me…", never "the monitor will tell me".
  /(?:^|\b(?:please|and|then|just|or|so)\s+|[,;]\s*)(?:tell me|send me|get back to me|reply (?:with|here|to (?:this|me))|answer (?:the|this|my) (?:form|question)|fill (?:in|out) the form)\b/i,
  /\b(?:could|can|would|will) you (?:please )?(?:approve|confirm|decide|choose|pick|check|send|share|give|reply|answer|sign|log|top|pay|finish|complete|update|install|open|click|enter|type|paste|turn|switch|restart|accept|review|read|reconnect|add|create|set|tell|let)\b/i,
  /\bi (?:need|'ll need|will need|still need) (?:you|your)\b/i,
];
/** A wait stated on the reader. */
const WAITS_ON_YOU: RegExp[] = [
  /\b(?:wait(?:s|ing)?|paused|blocked|on hold|holding(?: off)?|stays? (?:off|parked|paused|stopped))\b[^.?!]{0,40}\b(?:for|on|until)\s+(?:you\b|your (?:approval|answer|reply|ok|okay|go-?ahead|decision|word|input|sign-?off|confirmation|choice|review|yes|response))/i,
  /\b(?:needs?|requires?) your (?:approval|answer|reply|ok|okay|go-?ahead|decision|word|input|sign-?off|confirmation|choice|review|yes|action|click|code|login|sign-?in)\b/i,
  /\buntil you (?:approve|answer|reply|respond|decide|confirm|say|tell|give|choose|pick|send|sign|log|finish|complete|update|install|open|click|enter|turn|switch|restart|accept|review|read|reconnect|add|create|set|top|pay|lift|let)\b/i,
];
/** "once/when/as soon as you <act>, I'll…": the agent goes on only after the reader acts. */
const AFTER_YOU = /\b(?:once|when|as soon as|after) you(?:'ve| have|'re| are)? (?:approved?|answer(?:ed)?|repl(?:y|ied)|respond(?:ed)?|decided?|confirm(?:ed)?|say|said|tell|told|give|gave|chosen|choose|pick(?:ed)?|sen[dt]|sign(?:ed)?|log(?:ged)?|finish(?:ed)?|complete[ds]?|update[ds]?|install(?:ed)?|click(?:ed)?|enter(?:ed)?|turn(?:ed)?|switch(?:ed)?|restart(?:ed)?|accept(?:ed)?|review(?:ed)?|reconnect(?:ed)?|add(?:ed)?|create[ds]?|set|top(?:ped)? up|paid|pay|signed in|logged in|done|ready|back)\b[^.?!]*\b(?:i'll|i will|i can|i'm ready|i resume|i'll resume|i start|i continue|i go on|then i|i then)\b|\b(?:i'll|i will|i can) (?:resume|start|continue|go on|finish|proceed|pay|merge|build|ship|send|open)\b[^.?!]*\b(?:once|when|as soon as|after) you\b/i;
/** A wait on the task's person, named by role. */
const WAITS_ON_PERSON = /\b(?:wait(?:s|ing)?|paused|blocked|on hold|holding(?: off)?)\b[^.?!,:;]{0,20}\b(?:for|on|until)\s+(?:the )?(?:owner|user|person|customer|client)(?:'s)?\s*(?:approval|answer|reply|ok|okay|go-?ahead|decision|word|input|sign-?off|confirmation|choice|review|yes|response|to\b|answers|replies|approves|decides|says|responds|confirms)?/i;

export function proseAsksPerson(text: string | undefined): string | undefined {
  for (const sentence of sentences(text ?? '')) {
    if (NOTHING_FOR_YOU.test(sentence) || OPTIONAL.test(sentence)) continue;
    if (REQUESTS.some((re) => re.test(sentence)) || WAITS_ON_YOU.some((re) => re.test(sentence))
      || AFTER_YOU.test(sentence) || WAITS_ON_PERSON.test(sentence)) return sentence.length > 300 ? `${sentence.slice(0, 299)}…` : sentence;
  }
  return undefined;
}
