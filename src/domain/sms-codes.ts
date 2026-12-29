/**
 * One-time codes texted to a person's phone, answering their open code ask by
 * themselves (wiki features/sms-codes, task #1855). The person's phone — an
 * iPhone Shortcuts automation or the Android app — forwards each incoming text
 * to `POST /api/sms` (src/platform/sms-codes.ts); these are the pure rules that
 * decide what in it is kept:
 *
 * - `codeInText`: a text is a code text only when it says so (code, OTP,
 *   passcode, verification…) and holds exactly one code. Anything else —
 *   a chat, a delivery note, a payment, a promo code, two codes — is nothing,
 *   and the server drops it unstored.
 * - `codeAskOf`: which asks a texted code answers: a form with a one-time
 *   `code` field (wiki features/time-limited-asks), not one asking for a code
 *   from an e-mail or an authenticator app.
 * - `pickCodeAsk`: with one such ask open, that one; with several, the one
 *   that names the sender (`smsSiteWords`: "Google", "Stripe"…); else the
 *   person chooses with one tap on the asks. Never a guess.
 *
 * Shared, by its rules, with the Android app's own filter
 * (mobile/android/…/SmsCodes.java), so a text that is no code never leaves the phone.
 */
import { formFences, parseForm, type FormField } from './message-forms.js';

/** A code text is short: an SMS of up to three segments. Longer is a newsletter, not a code. */
export const SMS_TEXT_MAX = 480;

/** Words that make a text a code text (code/OTP/passcode/PIN/verify, a few languages). */
const CODE_WORDS = /(?<![\p{L}\p{N}])(?:codes?|otp|passcode|pass code|pin|verification|verify|verif[a-zé]*|one[- ]time|2fa|mfa|código|codigo|kod|kode|bestätigungscode|sicherheitscode|anmeldecode|zugangscode|einmalcode|verificatiecode|bevestigingscode|код|验证码|驗證碼|認証|인증)(?![\p{L}\p{N}])/iu;
/** A word that names the kind of code that is no sign-in code. */
const NOT_SIGN_IN = /(?<![\p{L}\p{N}])(?:promo|promotional|discount|coupon|voucher|referral|gift|postal|zip)\s+codes?(?![\p{L}\p{N}])/iu;
/** Words just before a number that make it something else: an order, a parcel, an amount… */
const NOT_A_CODE_BEFORE = /(?:order|package|parcel|tracking|invoice|ref|reference|booking|ticket|flight|acct|account|card|ending|policy|member|id|no\.?|number|room|table|seat|gate|platform|flat|apt|unit|suite|amount|total|balance|rs\.?|inr|usd|eur|gbp)\s*[:#]?\s*$/i;
/** Strong forms: "code is 123456", "code: 123456", "123456 is your … code", "Use 123456 to", WebOTP's "@host #123456". */
const STRONG_BEFORE = /(?:codes?|otp|\p{L}+code|passcode|pin|código|codigo|kod|код)\s*(?:is|es|est|ist|lautet|är|er|:|=|-)?\s*$/iu;
const STRONG_AFTER = /^\s*(?:is|es|est|ist)\s+(?:your|tu|su|votre|dein|ihr)\b/iu;
const USE_BEFORE = /(?:use|enter|type)\s*$/i;

export interface TextCode {
  code: string;
}

interface Candidate { code: string; strong: boolean; near: boolean }

/** Whether text around a match makes the digits part of something longer (a phone number, a date, a time, an amount). */
function partOfSomethingElse(text: string, start: number, end: number): boolean {
  const before = text.slice(Math.max(0, start - 2), start);
  const after = text.slice(end, end + 2);
  if (/\d[ \-/.:]?$/.test(before) || /^[ \-/.:]?\d/.test(after)) return true;
  if (/[$€£¥₹#%]$/.test(before.trimEnd()) || /^\s?%/.test(after)) return true;
  if (/^[,.]\d/.test(after)) return true;
  return false;
}

/**
 * The one-time code a text carries, or undefined: not a code text, no code in
 * it, or two different codes it does not tell apart (never a guess).
 */
export function codeInText(raw: string): TextCode | undefined {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!text || text.length > SMS_TEXT_MAX) return undefined;
  if (!CODE_WORDS.test(text.replace(NOT_SIGN_IN, ' '))) return undefined;
  const candidates: Candidate[] = [];
  const near = (start: number, end: number) => {
    const around = `${text.slice(Math.max(0, start - 60), start)} ${text.slice(end, end + 60)}`;
    return CODE_WORDS.test(around.replace(NOT_SIGN_IN, ' '));
  };
  // WebOTP's origin-bound line (https://wicg.github.io/sms-one-time-codes/): "@example.com #123456".
  for (const match of text.matchAll(/(?:^|\s)@[a-z0-9.-]+\.[a-z]{2,}\s+#([A-Za-z0-9]{4,10})(?![\p{L}\p{N}])/giu))
    candidates.push({ code: match[1]!, strong: true, near: true });
  // Digits: 4–8 in a row, or two groups of 3–4 split by a space or a dash ("123 456", "330-918"); a letter prefix as Google's "G-".
  for (const match of text.matchAll(/(?<![\p{L}\p{N}])(?:\p{Lu}-)?(\d{3,4})[ -](\d{3,4})(?![\p{L}\p{N}])|(?<![\p{L}\p{N}])(?:\p{Lu}-)?(\d{4,8})(?![\p{L}\p{N}])/gu)) {
    const digits = match[3] ?? `${match[1]}${match[2]}`;
    if (digits.length < 4 || digits.length > 8) continue;
    const start = match.index!, end = start + match[0].length;
    const digitsStart = start + match[0].indexOf(match[3] ?? match[1]!);
    if (partOfSomethingElse(text, digitsStart, end)) continue;
    const before = text.slice(Math.max(0, start - 30), start);
    if (NOT_A_CODE_BEFORE.test(before)) continue;
    const after = text.slice(end, end + 30);
    const strong = STRONG_BEFORE.test(before) || STRONG_AFTER.test(after) || USE_BEFORE.test(before);
    // A year is a code only when the text says so right beside it.
    if (digits.length === 4 && /^(?:19|20)\d\d$/.test(digits) && !strong) continue;
    candidates.push({ code: digits, strong, near: near(start, end) });
  }
  // Letters and digits only right after "code is" / "code:" ("Your code is X7K9P2").
  for (const match of text.matchAll(/(?:codes?|otp|passcode|pin)\s*(?:is|:)\s*([A-Z0-9]{4,10})(?![\p{L}\p{N}])/giu)) {
    const code = match[1]!;
    if (/\d/.test(code) && /[A-Z]/.test(code) && code === code.toUpperCase()) candidates.push({ code, strong: true, near: true });
  }
  const usable = candidates.filter((candidate) => candidate.near);
  const distinct = (list: Candidate[]) => [...new Set(list.map((candidate) => candidate.code))];
  const all = distinct(usable);
  if (all.length === 1) return { code: all[0]! };
  const strong = distinct(usable.filter((candidate) => candidate.strong));
  return strong.length === 1 && all.length <= 2 ? { code: strong[0]! } : undefined;
}

/** Words of every code text, which name nobody. */
const GENERIC = new Set(('your you the and for use code codes verification verify verified is are this that with anyone share sharing not dont don '
  + 'never will call calls ask asks expires expire expiring minutes mins min valid one time one-time passcode password otp pin security secure '
  + 'login log sign signin sign-in account number enter please here from our ours request requested requesting did was has been reply stop help '
  + 'team support message msg sms text data rates may apply confirm confirmation authentication auth access new device recover recovery reset '
  + 'temporary temp two factor step ignore someone else tried trying attempt link app web online mobile phone only again today now within hour '
  + 'hours seconds other any all can should must also via who what when where why how their they them its it\'s order mail email e-mail '
  + 'código codigo verificación verificacion para tu su usa usar este esta pas votre ton est vous ihr dein ist bitte nicht '
  + 'questions question balance ref hello hi dear thanks thank note warning alert notice info important reminder welcome '
  + 'lautet dieser votre vous tap click visit open download g-').split(/\s+/));
/** Labels of a WebOTP host that name no service. */
const HOST_LABELS = new Set(['www', 'accounts', 'account', 'login', 'auth', 'id', 'secure', 'mail', 'm', 'app', 'sso', 'signin', 'verify', 'com', 'net', 'org', 'io', 'co']);

/**
 * A text's sender and the service it names, as lowercase words an ask may say ("google", "stripe"): an alphanumeric
 * sender id, a WebOTP host, Google's "G-" prefix, and the text's names — capitalized words ("Your Uber code") and
 * the word right before "code"/"OTP"/"verification" ("your lyft code"). Links and every word of an ordinary code
 * text are left out, so two asks are told apart by a name, not by chance.
 */
export function smsSiteWords(text: string, from: string | undefined): string[] {
  const words: string[] = [];
  const add = (word: string) => {
    const w = word.toLowerCase().replace(/['’-]+$/, '');
    if (w.length >= 3 && /^\p{L}[\p{L}\p{N}]*$/u.test(w) && !GENERIC.has(w) && !words.includes(w)) words.push(w);
  };
  // An alphanumeric sender ("Google", "AMAZON", India's "VM-HDFCBK" with its operator prefix).
  const sender = String(from ?? '').trim();
  if (/\p{L}/u.test(sender) && !sender.includes('@')) for (const part of sender.replace(/^[A-Z]{2}-/, '').split(/[^\p{L}\p{N}]+/u)) add(part);
  const said = String(text ?? '');
  for (const match of said.matchAll(/@([a-z0-9.-]+\.[a-z]{2,})/gi))
    for (const label of match[1]!.toLowerCase().split('.').slice(0, -1)) if (!HOST_LABELS.has(label)) add(label);
  if (/(?<![\p{L}\p{N}])G-\d{4,8}(?![\p{L}\p{N}])/u.test(said)) add('google');
  const plain = said.replace(/@\S+/g, ' ').replace(/\b(?:https?:\/\/|www\.)\S+/gi, ' ').replace(/\S+\.[a-z]{2,}\/\S*/gi, ' ');
  const tokens = plain.split(/[^\p{L}\p{N}'’-]+/u).filter(Boolean);
  tokens.forEach((token, index) => {
    if (!/^\p{L}/u.test(token)) return;
    const next = (tokens[index + 1] ?? '').toLowerCase();
    if (/^\p{Lu}/u.test(token) || /^(?:codes?|otp|passcode|pin|verification|account|login|sign-in|security)$/.test(next)) add(token);
  });
  return words;
}

/** An ask a texted code may answer, as the platform reads it from a person's open asks. */
export interface CodeAskCandidate {
  taskId: string;
  /** Its Needs-you item id (`form:<message>:<n>`). */
  item: string;
  /** The agent that asked it (participant key), whom the answer is addressed to. */
  asker: string;
  createdAt: number;
  title: string;
  body?: string;
  /** Its form's source (the fence's JSON, or a message holding the fence). */
  form: string;
  taskTitle?: string;
  taskNum?: number;
}

/** What a code ask's form asks of a texted code: its code field, and whether the code answers it alone. */
export interface CodeAskForm { field: string; label: string; alone: boolean }

/** A code asked from an e-mail or an authenticator app is not in a text. */
const NOT_TEXTED = /(?<![\p{L}\p{N}])(?:e-?mail(?:ed)?|inbox|authenticator|totp|authy|backup|recovery)(?![\p{L}\p{N}])/iu;

const fieldWords = (field: Pick<FormField, 'name' | 'label' | 'hint' | 'placeholder'>) =>
  [field.name, field.label, field.hint, field.placeholder].filter(Boolean).join(' ').replace(/[_]+/g, ' ');

/** The form of an ask a texted code answers, or undefined (no code field, a code from elsewhere, a form that saves). */
export function codeAskOf(source: string): CodeAskForm | undefined {
  const raw = String(source ?? '');
  const fenced = formFences(raw.replace(/\r\n?/g, '\n'))[0]?.source;
  const form = parseForm(fenced ?? raw).form;
  if (!form || form.save) return undefined;
  const codes = form.fields.filter((field) => field.type === 'code');
  if (codes.length !== 1) return undefined;
  const field = codes[0]!;
  if (NOT_TEXTED.test(`${form.title ?? ''} ${fieldWords(field)}`)) return undefined;
  const alone = form.fields.every((other) => other === field || other.optional);
  return { field: field.name, label: field.label || field.name, alone };
}

/** Whether an ask's words name one of the sender's words (a whole word: "googleapis" is not "google"). */
function names(ask: CodeAskCandidate, words: string[]): boolean {
  const said = [ask.title, ask.body, ask.form, ask.taskTitle].filter(Boolean).join(' ').toLowerCase();
  return words.some((word) => new RegExp(`(?<![\\p{L}\\p{N}])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u').test(said));
}

/**
 * Which open ask a texted code is for: `{ask}` to answer it now, `{choose}` to
 * show the code on these asks for the person to pick with one tap, or
 * undefined when no open ask takes a texted code.
 */
export function pickCodeAsk(sms: { text: string; from?: string }, asks: readonly CodeAskCandidate[]):
  { ask: CodeAskCandidate } | { choose: CodeAskCandidate[] } | undefined {
  const usable = asks.filter((ask) => !!codeAskOf(ask.form));
  if (!usable.length) return undefined;
  const one = (ask: CodeAskCandidate) => codeAskOf(ask.form)!.alone ? { ask } : { choose: [ask] };
  if (usable.length === 1) return one(usable[0]!);
  const words = smsSiteWords(sms.text, sms.from);
  const named = words.length ? usable.filter((ask) => names(ask, words)) : [];
  if (named.length === 1) return one(named[0]!);
  return { choose: named.length > 1 ? named : usable };
}

/** The answer to a code ask, as the person's own form answer reads (web/app.js messageFormAnswer), and where it came from. */
export function codeAnswerText(ask: Pick<CodeAskCandidate, 'item' | 'form'>, code: string, siteName = 'tavya'): string {
  const form = codeAskOf(ask.form);
  return `> Re: Question · ${ask.item}\n\n- ${form?.label ?? 'Code'}: ${code}\n\nForwarded from my phone by ${siteName}.`;
}
