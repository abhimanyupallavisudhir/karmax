/**
 * Message forms (wiki features/message-forms): what a ```form fence in an
 * agent's message is, and where a form may save. The one source of the policy:
 * the gateway checks every form an agent sends (escalate_to_human, notify,
 * pause's needs_input message, its final message) and every save a person makes
 * with one (POST /api/message-forms/save), and serves the save targets to the
 * console in /api/meta, which draws forms by them.
 *
 * `parseForm` mirrors web/markdown.js parseForm, which draws the form: the two
 * are held equal by tests/message-forms.test.ts over a shared corpus.
 *
 * Pure: no Node imports (workflows, activities, the gateway and tests share it).
 */

export type FormFieldType = 'text' | 'paragraph' | 'number' | 'date' | 'email' | 'url' | 'choice' | 'toggle' | 'secret' | 'code'
  | 'file' | 'voice' | 'spot' | 'draft';
/**
 * `media`: a file of the asking task's world (saved when the question is
 * asked, as an ask's attachments are) or an https URL (copied then too), shown
 * as the option itself. `recommended`: the option the agent suggests.
 */
export interface FormOption { value: string; label: string; hint?: string; media?: string; recommended?: true }
/** What a file answer takes (`accept`): a kind of media, or any file. */
export type FormAccept = 'image' | 'video' | 'audio' | 'pdf' | 'any';
export interface FormField {
  name: string; type: FormFieldType; label: string; hint?: string; placeholder?: string; default?: unknown;
  options?: FormOption[]; multiple?: boolean; min?: number; max?: number; optional: boolean;
  /** file: what it takes. */
  accept?: FormAccept;
  /** spot: the image a person marks. */
  media?: string;
}
/** Shown between fields, answering nothing: Markdown, its images (`![caption](path or https URL)`) drawn as media. `at`: how many fields come before it. */
export interface FormBlock { at: number; markdown: string }
export interface FormSave { method: string; path: string; body: Record<string, unknown> }
export interface MessageForm { title?: string; fields: FormField[]; blocks?: FormBlock[]; submit: string; save?: FormSave; quick: boolean;
  /** A time-limited ask (wiki features/time-limited-asks): what it asks for lapses this many minutes after it is asked. */
  expiresInMinutes?: number;
  /** A time-limited ask's built-in answer that asks for it again (RESEND_ANSWERS): tavya adds it, never the agent. */
  resend?: ResendKind }

const FORM_TYPES: readonly FormFieldType[] = ['text', 'paragraph', 'number', 'date', 'email', 'url', 'choice', 'toggle', 'secret', 'code', 'file', 'voice', 'spot', 'draft'];
/**
 * What one form may hold (wiki features/form-media § Limits): fields,
 * options per field, characters of a label, display blocks and their text, a
 * draft's text, media named (each a file of at most FORM_MEDIA_BYTES, all
 * together at most FORM_MEDIA_TOTAL_BYTES once saved), files per file field
 * and marks per spot field.
 */
export const FORM_LIMITS = { fields: 20, options: 50, text: 200, blocks: 10, blockText: 4000, draft: 20_000, media: 12, files: 5, marks: 5 } as const;
/** A form answer's name, as a file it carries names it (FileRef.answer): `<message>-<n>`. */
export const ANSWER_REF = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/;
export const FORM_MEDIA_BYTES = 25 * 1024 * 1024;
/** All the media of one form together. */
export const FORM_MEDIA_TOTAL_BYTES = 60 * 1024 * 1024;
const ACCEPTS: readonly FormAccept[] = ['image', 'video', 'audio', 'pdf', 'any'];
const clip = (value: unknown, max: number = FORM_LIMITS.text) => String(value ?? '').slice(0, max);
/** How long a one-time code lasts when its form says nothing (SMS and authenticator codes: 5–10 minutes). */
export const CODE_FIELD_MINUTES = 10;
/** The longest time limit an ask may name: beyond an hour it is an ordinary ask. */
export const MAX_ASK_MINUTES = 60;
/**
 * The built-in answer every time-limited ask carries (wiki
 * features/time-limited-asks § Resend): "send it again" — a new code, a new
 * prompt on the phone — without closing the ask, so the person types the new
 * code into the same one. `label`: its button, the same wherever the ask shows
 * (the form, the Status card, a task-list row, a notification); `reply`: what
 * the asking agent reads under the ask's head. `code` for an ask with a
 * one-time code field (or a prose ask for a code), else `again`.
 */
export const RESEND_ANSWERS = {
  code: { label: 'Resend code', reply: 'Resend the code' },
  again: { label: 'Send again', reply: 'Send it again' },
} as const;
export type ResendKind = keyof typeof RESEND_ANSWERS;
/**
 * Words that ask for it again: a reply typed instead of pressing the button
 * ("resend", "send it again", "new code please"), or an option an agent added
 * to a time-limited form, which the built-in answer replaces. A whole reply
 * only: "I didn't get it, resend" is the person's words, read by the agent.
 */
export const RESEND_WORDS = /^(?:please[,\s]+)?(?:re-?send(?:\s+(?:it|that|the\s+code|(?:a\s+)?(?:new\s+)?code|(?:the\s+)?(?:sms|text|e-?mail|prompt|notification)))?(?:\s+again)?|send\s+(?:it|that|the\s+code|a\s+new\s+code|(?:the\s+)?(?:sms|text|e-?mail|prompt|notification))?\s*again|send\s+(?:me\s+)?a\s+new\s+(?:code|one)|(?:a\s+)?new\s+code)(?:[,\s]+please)?\s*[.!]?$/i;
/** A yes/no field an agent added to a time-limited form for "it never came, send it again" (#1519's "No text arrived (I'll have Google resend it)"). */
export const RESEND_FIELD_WORDS = /\bre-?send\b|\bsend\b.*\bagain\b|\bnew code\b|\b(?:didn'?t|did not|never)\s+(?:get|receive|arrive|come)|\bno\s+(?:text|code|sms|e-?mail|message|prompt|notification)\b.*\b(?:arrived|came|received|showed)/i;
/** Whether a reply, or an option's label, only asks for the code (or prompt) again. */
export const asksResend = (words: unknown): boolean => RESEND_WORDS.test(String(words ?? '').replace(/\s+/g, ' ').trim());
/** Which built-in resend a time-limited ask gets: `code` when it asks for a one-time code. */
export function resendKind(asksCode: boolean): ResendKind { return asksCode ? 'code' : 'again'; }

/** A form's or a tool's `expiresInMinutes` → whole minutes in 1…MAX_ASK_MINUTES, else undefined. */
export function askMinutes(value: unknown): number | undefined {
  const minutes = Math.round(Number(value));
  return value !== null && value !== '' && value !== undefined && Number.isFinite(minutes) && minutes >= 1 ? Math.min(minutes, MAX_ASK_MINUTES) : undefined;
}
/**
 * A text field that asks for a one-time code (an SMS, authenticator or e-mail
 * code), by its words: "code" with a word that makes it one ("verification",
 * "6-digit", "SMS"…), or "OTP"/"passcode". Not a zip, postal, promo or country
 * code. Such a field is drawn and treated as `code` even when the agent wrote
 * `text` (#1519: "6-digit code from Google's text").
 */
export function looksLikeOneTimeCode(field: { name?: unknown; label?: unknown; placeholder?: unknown; hint?: unknown }): boolean {
  const words = [field.name, field.label, field.placeholder, field.hint].map((part) => String(part ?? '').replace(/[_-]+/g, ' ')).join(' ');
  if (/\b(?:otp|totp|passcode|one time (?:pass ?)?code)\b/i.test(words)) return true;
  return /\bcodes?\b/i.test(words)
    && /\b(?:verification|verify|security|confirmation|sign ?in|log ?in|login|auth\w*|2fa|mfa|two factor|sms|text(?:ed)?|\d+ ?digits?)\b/i.test(words);
}
function humanize(name: string): string {
  const words = String(name).replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, (_, a: string, b: string) => `${a} ${b.toLowerCase()}`).trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : '';
}
/** "(Recommended)" as agents write it at a label's end: the label without it. */
const RECOMMENDED_SUFFIX = /\s*[([]\s*recommended\s*[)\]]\s*$/i;
/** A media reference's file name, as a label when the agent gave none ("logo-a.png" → "Logo a"). */
const mediaName = (ref: string) => humanize(ref.split(/[?#]/)[0]!.split('/').pop()!.replace(/\.[a-z0-9]+$/i, ''));
function formOption(option: unknown): FormOption | null {
  if (option && typeof option === 'object') {
    const o = option as Record<string, unknown>;
    const media = typeof o.media === 'string' && o.media.trim() ? o.media.trim() : undefined;
    const said = clip(o.label ?? o.value ?? (media ? mediaName(media) : ''));
    const label = said.replace(RECOMMENDED_SUFFIX, '') || said;
    const value = clip(o.value ?? label);
    return value ? { value, label, ...(o.hint ? { hint: clip(o.hint) } : {}), ...(media ? { media } : {}),
      ...(o.recommended === true || label !== said ? { recommended: true as const } : {}) } : null;
  }
  const said = clip(option);
  const label = said.replace(RECOMMENDED_SUFFIX, '') || said;
  return label ? { value: label, label, ...(label !== said ? { recommended: true as const } : {}) } : null;
}
const accepted = (raw: unknown, type: string): FormAccept => {
  if (type === 'photo' || type === 'image') return 'image';
  const said = String(raw ?? '').toLowerCase().replace(/\/\*$/, '').replace(/^application\//, '');
  return ACCEPTS.includes(said as FormAccept) ? said as FormAccept : 'any';
};
const TYPE_ALIASES: Record<string, FormFieldType> = { boolean: 'toggle', checkbox: 'toggle', textarea: 'paragraph', password: 'secret',
  photo: 'file', image: 'file', upload: 'file', audio: 'voice', recording: 'voice', mark: 'spot', point: 'spot', otp: 'code', 'one-time-code': 'code' };

/** A path in the asking task's world or an https URL; anything else is why not. */
export function mediaRefProblem(ref: string): string | undefined {
  if (/^https:\/\/[^\s/]+\S*$/i.test(ref)) return ref.length > 2000 ? 'is a URL over 2000 characters' : undefined;
  if (/^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith('//')) return 'is neither a path in your world nor an https:// URL';
  if (/[\0\n\r]/.test(ref) || ref.split(/[\\/]/).includes('..') || ref.startsWith('~')) return 'is not a plain path inside your world';
  return undefined;
}
/** The kind of media a reference names, by its name (a saved copy's own type wins where it is known). */
export type FormMediaKind = 'image' | 'video' | 'audio' | 'pdf' | 'markdown' | 'html' | 'text' | 'file';
export function formMediaKind(ref: string): FormMediaKind {
  const ext = /\.([a-z0-9]+)$/i.exec(String(ref).split(/[?#]/)[0]!)?.[1]?.toLowerCase() ?? '';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg'].includes(ext)) return 'image';
  if (['mp4', 'webm', 'mov', 'm4v'].includes(ext)) return 'video';
  if (['mp3', 'wav', 'ogg', 'oga', 'm4a', 'flac', 'opus', 'weba', 'aac'].includes(ext)) return 'audio';
  if (ext === 'pdf') return 'pdf';
  if (['md', 'markdown'].includes(ext)) return 'markdown';
  if (['html', 'htm'].includes(ext)) return 'html';
  if (['txt', 'csv', 'json', 'log'].includes(ext)) return 'text';
  return /^https:/i.test(ref) && !ext ? 'image' : 'file';
}
/** The images a display block's Markdown shows (`![caption](ref)`), as written. */
const blockMedia = (markdown: string) => [...markdown.matchAll(/!\[[^\]]*\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)/g)].map((match) => match[1]!);
/** Every media reference a form shows, once each, in the order it shows them. */
export function formMediaRefs(form: Pick<MessageForm, 'fields' | 'blocks'>): string[] {
  const refs: string[] = [];
  const blocks = form.blocks ?? [];
  form.fields.forEach((field, index) => {
    for (const block of blocks) if (block.at === index) refs.push(...blockMedia(block.markdown));
    if (field.media) refs.push(field.media);
    for (const option of field.options ?? []) if (option.media) refs.push(option.media);
  });
  for (const block of blocks) if (block.at >= form.fields.length) refs.push(...blockMedia(block.markdown));
  return [...new Set(refs)];
}
/** Whether a form's answer carries files (a photo, a file, a recording): answered only through tavya, never saved by a form. */
export const formTakesFiles = (form: Pick<MessageForm, 'fields'>) => form.fields.some((field) => field.type === 'file' || field.type === 'voice');

type Parsed = { form: MessageForm; error?: undefined; problem?: undefined } | { error: string; problem?: string; form?: undefined };
/** A form the person cannot be shown: `error` where it would be, `problem` (the rule) for its agent. */
const refuse = (problem: string): Parsed => ({ error: 'This form could not be shown.', problem });

/** A form fence's source → `{form}` (normalized) or `{error}` (said where the form would be; `problem`: the rule its agent broke). */
export function parseForm(source: string): Parsed {
  let raw: any;
  try { raw = JSON.parse(String(source)); } catch { return { error: 'This form could not be read.' }; }
  if (Array.isArray(raw)) raw = { fields: raw };
  if (!raw || typeof raw !== 'object') return { error: 'This form could not be read.' };
  const listed: unknown[] = Array.isArray(raw.options) ? [{ name: 'answer', label: raw.label || raw.question || '', type: 'choice', options: raw.options }]
    : Array.isArray(raw.fields) ? raw.fields : [];
  const seen = new Set<string>();
  const fields: FormField[] = [];
  const blocks: FormBlock[] = [];
  for (const [index, entry] of listed.slice(0, FORM_LIMITS.fields + FORM_LIMITS.blocks).entries()) {
    // A string between fields is shown, not asked: Markdown (older consoles skip it).
    if (typeof entry === 'string') {
      if (!entry.trim()) continue;
      if (blocks.length >= FORM_LIMITS.blocks) return refuse(`it has more than ${FORM_LIMITS.blocks} text or media blocks`);
      if (entry.length > FORM_LIMITS.blockText) return refuse(`a block between fields is over ${FORM_LIMITS.blockText} characters`);
      blocks.push({ at: fields.length, markdown: entry.trim() });
      continue;
    }
    if (!entry || typeof entry !== 'object' || fields.length >= FORM_LIMITS.fields) continue;
    const field = entry as Record<string, any>;
    let name = clip(field.name || `field${index + 1}`, 60).replace(/[^\w.-]/g, '_');
    while (seen.has(name)) name += '_';
    seen.add(name);
    const options = Array.isArray(field.options) ? field.options.slice(0, FORM_LIMITS.options).map(formOption).filter((o): o is FormOption => !!o) : [];
    let type: FormFieldType = FORM_TYPES.includes(field.type) ? field.type : options.length ? 'choice'
      : TYPE_ALIASES[String(field.type)] ?? 'text';
    if (type === 'choice' && !options.length) type = 'text';
    if (type === 'text' && looksLikeOneTimeCode(field)) type = 'code';
    const bound = (value: unknown) => type === 'number' && Number.isFinite(Number(value)) && value !== null && value !== '';
    const media = typeof field.media === 'string' && field.media.trim() ? field.media.trim() : undefined;
    const label = clip(field.label ?? (raw.options ? '' : humanize(name)));
    if (type === 'spot' && (!media || formMediaKind(media) !== 'image'))
      return refuse(`field "${label || name}" (spot) needs "media": the image to mark`);
    if (type === 'draft' && (typeof field.default !== 'string' || !field.default.trim()))
      return refuse(`field "${label || name}" (draft) needs the draft's text in "default"`);
    if (type === 'draft' && field.default.length > FORM_LIMITS.draft) return refuse(`field "${label || name}" (draft) is over ${FORM_LIMITS.draft} characters`);
    fields.push({
      name, type, label,
      ...(field.hint ? { hint: clip(field.hint) } : {}),
      ...(field.placeholder ? { placeholder: clip(field.placeholder) } : {}),
      ...(field.default !== undefined && type !== 'secret' && type !== 'file' && type !== 'voice' && type !== 'spot'
        ? { default: type === 'draft' ? String(field.default) : field.default } : {}),
      ...(type === 'choice' ? { options, multiple: field.multiple === true } : {}),
      ...(type === 'file' || type === 'spot' ? { multiple: field.multiple === true } : {}),
      ...(type === 'file' ? { accept: accepted(field.accept, String(field.type)) } : {}),
      ...(type === 'spot' ? { media } : {}),
      ...(bound(field.min) ? { min: Number(field.min) } : {}),
      ...(bound(field.max) ? { max: Number(field.max) } : {}),
      optional: field.optional === true || field.required === false || type === 'toggle',
    });
  }
  if (!fields.length) return { error: 'This form asks for nothing.' };
  const shown = { fields, blocks };
  for (const ref of formMediaRefs(shown)) {
    const problem = mediaRefProblem(ref);
    if (problem) return refuse(`its media "${ref.slice(0, 80)}" ${problem}`);
  }
  const refs = formMediaRefs(shown).length;
  if (refs > FORM_LIMITS.media) return refuse(`it shows ${refs} media files; at most ${FORM_LIMITS.media} per form`);
  let save: FormSave | undefined;
  if (raw.save != null) {
    const method = String(raw.save.method || 'POST').toUpperCase();
    const path = String(raw.save.path || '');
    if (!['POST', 'PUT', 'PATCH'].includes(method) || !/^\/api\/[\w./:@%?=&-]+$/.test(path) || path.includes('..'))
      return { error: 'This form saves somewhere it may not.' };
    save = { method, path, body: raw.save.body && typeof raw.save.body === 'object' ? raw.save.body : {} };
  }
  if (fields.some((field) => field.type === 'secret') && !save)
    return { error: 'This form asks for a secret without saying where it is kept, so it was not shown.' };
  if (save && fields.some((field) => field.type === 'file' || field.type === 'voice' || field.type === 'spot'))
    return refuse('it saves to settings but asks for a file, a recording or a mark: those come back in the answer only, so ask for them in a form without "save"');
  const expiresInMinutes = askMinutes(raw.expiresInMinutes) ?? (fields.some((field) => field.type === 'code') ? CODE_FIELD_MINUTES : undefined);
  // A time-limited ask carries tavya's own Resend: an option the agent added for it goes (one stays, whatever it says).
  const resend = expiresInMinutes ? resendKind(fields.some((field) => field.type === 'code')) : undefined;
  if (resend) {
    for (const field of fields) {
      const kept = field.options?.filter((option) => !asksResend(option.label) && !asksResend(option.value));
      if (kept?.length && kept.length < field.options!.length) field.options = kept;
    }
    const asked = fields.filter((field) => !(field.type === 'toggle' && RESEND_FIELD_WORDS.test(`${field.label} ${field.name}`)));
    if (asked.length && asked.length < fields.length) fields.splice(0, fields.length, ...asked);
  }
  const quick = !save && fields.length === 1 && fields[0]!.type === 'choice' && !fields[0]!.multiple && fields[0]!.options!.length <= 6;
  return { form: { ...(raw.title ? { title: clip(raw.title) } : {}), fields, ...(blocks.length ? { blocks } : {}),
    submit: clip(raw.submit || (save ? 'Save' : 'Send'), 40), ...(save ? { save } : {}), quick, ...(expiresInMinutes ? { expiresInMinutes, resend } : {}) } };
}

// ── where a form may save ────────────────────────────────────────────────────

/**
 * A settings write a form may make: `route` is `METHOD /api/path` where `:name`
 * is one path segment and a final `*` any rest of the path; `label` says where
 * it saves, drawn under the form from the path's ids — `{project}`,
 * `{organization}`, `{provider}` become their names, `{body.x}` a literal value
 * of the body's `x`, and a `[…]` part is left out when a value in it is missing
 * — never from the agent's words. `secret`: a secret store, whose write-only
 * keys (SECRET_FIELD_KEYS) may take a secret field.
 *
 * A new write-only secret setting needs its own row here, marked a secret store,
 * before an agent's form may save to it: the catch-all `PUT /api/settings/*` is not one.
 * The first row that matches decides. Not the project's environment recipe:
 * an agent proposes that with propose_environment_change, whose commands it
 * must have run (wiki features/project-environment).
 */
export interface FormSaveTarget { route: string; label: string; secret?: true }
export const FORM_SAVE_TARGETS: readonly FormSaveTarget[] = [
  { route: 'POST /api/projects/:project/secrets', label: '[{body.name} · ]{project} secrets', secret: true },
  { route: 'PATCH /api/projects/:project', label: '{project} settings' },
  { route: 'PUT /api/settings/project/:project/:workflow', label: '{project} task defaults' },
  { route: 'PATCH /api/settings/project/:project/:workflow', label: '{project} task defaults' },
  { route: 'PUT /api/settings/managed-compute/:provider', label: 'Managed compute · {provider}', secret: true },
  { route: 'PUT /api/settings/native-push', label: 'Phone apps · Firebase key', secret: true },
  { route: 'PUT /api/settings/included-model', label: 'Managed compute · Included model', secret: true },
  { route: 'POST /api/settings/model-gateways', label: 'Managed compute · Model gateways', secret: true },
  { route: 'PUT /api/settings/model-gateways/:gateway', label: 'Managed compute · Model gateways', secret: true },
  { route: 'PUT /api/settings/generation-providers/:generator', label: 'Managed compute · Generation', secret: true },
  { route: 'PUT /api/settings/oauth-apps/:app', label: 'Sign-in apps', secret: true },
  { route: 'PUT /api/settings/*', label: 'Installation settings' },
  { route: 'PATCH /api/organizations/:organization', label: '{organization} settings' },
  { route: 'POST /api/organizations/:organization/accounts', label: '{organization} agent accounts', secret: true },
  { route: 'PATCH /api/organizations/:organization/accounts/keys/:kind/:key', label: '{organization} agent accounts', secret: true },
  { route: 'PUT /api/organizations/:organization/world-providers/:provider', label: '{provider} computers · {organization}', secret: true },
  { route: 'POST /api/organizations/:organization/storage', label: '{organization} storage', secret: true },
  { route: 'POST /api/vault/items', label: 'Passwords[ · {body.label}]', secret: true },
  { route: 'POST /api/mcp', label: 'MCP servers[ · {body.label}]', secret: true },
  { route: 'PUT /api/connections/config', label: 'App connections', secret: true },
  { route: 'PATCH /api/user/preferences', label: 'Your preferences' },
];

/** The keys a secret field may be saved under, as a whole value: write-only in every secret store. */
export const SECRET_FIELD_KEYS: readonly string[] = ['value', 'secret', 'secrets', 'key', 'apiKey', 'api_key', 'managementKey',
  'token', 'password', 'clientSecret', 'privateKey', 'totp', 'serviceAccount'];
const SECRET_FIELD_KEY = new RegExp(`^(?:${SECRET_FIELD_KEYS.join('|')})$`, 'i');

/** `METHOD /api/a/:b/*` → its method and the path's pattern (named groups for `:b`). */
export function compileFormRoute(route: string): { method: string; pattern: RegExp } {
  const [method, path] = route.split(' ') as [string, string];
  const source = path.split('/').map((segment) => segment === '*' ? '[\\w/-]+'
    : segment.startsWith(':') ? `(?<${segment.slice(1)}>[^/?]+)` : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/');
  return { method, pattern: new RegExp(`^${source}$`) };
}
const COMPILED = FORM_SAVE_TARGETS.map((target) => ({ target, ...compileFormRoute(target.route) }));

/** The target a form's save writes to, with the ids its path names — or undefined when a form may not write there. */
export function formSaveTarget(save: Pick<FormSave, 'method' | 'path'>): { target: FormSaveTarget; params: Record<string, string> } | undefined {
  for (const { target, method, pattern } of COMPILED) {
    const match = save.method === method ? pattern.exec(save.path) : null;
    if (match) return { target, params: { ...match.groups } };
  }
  return undefined;
}

/** The secret fields a form saves where they could be read back, if any (as the agent should hear it). */
function secretLeak(form: MessageForm, target: FormSaveTarget): string | undefined {
  const secrets = new Set(form.fields.filter((field) => field.type === 'secret').map((field) => field.name));
  if (!secrets.size) return undefined;
  const where = `${form.save!.method} ${form.save!.path}`;
  if (!target.secret) return `it saves a secret field to ${where}, which is not a secret store, so it could be read back`;
  let leak: string | undefined;
  const walk = (value: unknown, key: string) => {
    if (typeof value === 'string') {
      for (const [, name] of value.matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)) {
        if (!secrets.has(name!) || leak) continue;
        if (!/^\{\{\s*[\w.-]+\s*\}\}$/.test(value)) leak = `secret field "${name}" must be the whole value of its key, not part of a longer string`;
        else if (!SECRET_FIELD_KEY.test(key)) leak = `secret field "${name}" is saved under "${key || '(the body)'}", which can be read back; use a write-only key (${SECRET_FIELD_KEYS.join(', ')})`;
      }
    } else if (Array.isArray(value)) value.forEach((item) => walk(item, key));
    else if (value && typeof value === 'object') Object.entries(value).forEach(([k, item]) => walk(item, k));
  };
  walk(form.save!.body, '');
  return leak;
}

/** A form's verdict: where it saves, or what is wrong with it — `outside` when its save is no settings route. */
export type FormVerdict =
  | { ok: true; form: MessageForm; target?: { target: FormSaveTarget; params: Record<string, string> } }
  | { ok: false; problem: string; outside?: true };

/** Check a form fence's source: readable, a settings target, and secrets only into write-only keys of a secret store. */
export function checkForm(source: string): FormVerdict {
  const parsed = parseForm(source);
  if (parsed.error !== undefined) return { ok: false, problem: parsed.problem ?? parseProblem(parsed.error, source) };
  const form = parsed.form;
  if (!form.save) return { ok: true, form };
  const target = formSaveTarget(form.save);
  if (!target) return { ok: false, outside: true, problem: `save ${form.save.method} ${form.save.path} isn't an allowed settings route` };
  const leak = secretLeak(form, target.target);
  return leak ? { ok: false, problem: leak } : { ok: true, form, target };
}

/** parseForm's words are for the person reading where the form would be; the agent needs the rule. */
function parseProblem(error: string, source: string): string {
  if (/could not be read/.test(error)) {
    try { JSON.parse(source); } catch (e) { return `its JSON could not be read (${(e as Error).message})`; }
    return 'it is not a JSON object or list of fields';
  }
  if (/asks for nothing/.test(error)) return 'it has no fields (give "fields": [...] or "options": [...])';
  if (/saves somewhere/.test(error)) return 'its save must be POST, PUT or PATCH to an /api/… path without ".."';
  if (/secret/.test(error)) return 'it has a secret field but no "save": a secret is only asked for to be saved into settings';
  return error;
}

/** What the agent should do about a refused form, after what was wrong. */
export function formProblemAdvice(verdict: Extract<FormVerdict, { ok: false }>): string {
  return verdict.outside ? `; allowed: ${FORM_SAVE_TARGETS.map((target) => target.route).join(', ')}` : '';
}

// ── forms in a message ───────────────────────────────────────────────────────

/** Every fence in a message the console draws as a form, as web/markdown.js reads fences. */
export function formFences(text: string): Array<{ index: number; length: number; source: string }> {
  const fences: Array<{ index: number; length: number; source: string }> = [];
  for (const match of String(text).matchAll(/```([^\n]*)\n([\s\S]*?)```/g)) {
    const lang = String(match[1]).trim().split(/\s+/)[0]!.toLowerCase().replace(/[^a-z0-9-]/g, '');
    if (lang === 'form') fences.push({ index: match.index!, length: match[0].length, source: match[2]!.replace(/\n$/, '') });
  }
  return fences;
}

/** A message holding a form asks something: whoever reads it answers with the form. */
export function asksWithForm(text: string | undefined): boolean {
  return !!text && formFences(text.replace(/\r\n?/g, '\n')).length > 0;
}

/**
 * How many minutes what a message asks for lasts, when it is a time-limited ask
 * (wiki features/time-limited-asks): `explicit` (a tool's expires_in_minutes),
 * else the shortest of its forms' (`expiresInMinutes`, or a one-time code
 * field's default). Undefined: an ordinary ask.
 */
export function askTimeLimit(text: string | undefined, explicit?: unknown): number | undefined {
  const given = askMinutes(explicit);
  if (given) return given;
  let shortest: number | undefined;
  for (const fence of formFences(String(text ?? '').replace(/\r\n?/g, '\n'))) {
    const minutes = parseForm(fence.source).form?.expiresInMinutes;
    if (minutes && (!shortest || minutes < shortest)) shortest = minutes;
  }
  return shortest;
}

/** The problems of a message's forms, each as the agent should read it ("form 2: …; allowed: …"). */
export function messageFormProblems(text: string): string[] {
  const fences = formFences(String(text).replace(/\r\n?/g, '\n'));
  return fences.flatMap((fence, at) => {
    const verdict = checkForm(fence.source);
    return verdict.ok ? [] : [`${fences.length > 1 ? `form ${at + 1}` : 'the form'}: ${verdict.problem}${formProblemAdvice(verdict)}`];
  });
}

/** Refuse an agent's message whose forms are bad, saying why (a tool call's error). */
export function assertMessageForms(text: string): void {
  const problems = messageFormProblems(text);
  if (problems.length) throw new MessageFormError(`${problems.join('. ')}. Nothing was sent: fix the form and try again.`);
}
/** A 400 (the gateway answers with an error's `status`): the agent's to fix. */
export class MessageFormError extends Error {
  code = 'invalid_request';
  status = 400;
}

/** The fence a refused form becomes: the console folds its source under the reason; anything else shows it as code. */
export const REFUSED_FORM_LANG = 'form-refused';
export const REFUSED_FORM_PREFIX = 'Form not shown: ';

/**
 * A message as it is kept when it was said without a tool call that could
 * refuse it (an agent's final message): each bad form becomes a
 * ```form-refused fence saying why, its source kept below. `problems` are for
 * the agent, told at its next turn. Idempotent.
 */
export function withRefusedForms(text: string, refused?: ReadonlyMap<number, string>): { text: string; problems: string[] } {
  const normalized = String(text).replace(/\r\n?/g, '\n');
  const fences = formFences(normalized);
  if (!fences.length) return { text, problems: [] };
  const problems: string[] = [];
  let out = '';
  let at = 0;
  fences.forEach((fence, n) => {
    // A form whose media could not be saved (src/store/form-media.ts) is refused as a bad one is.
    const media = refused?.get(n);
    const verdict: FormVerdict = media ? { ok: false, problem: media } : checkForm(fence.source);
    if (verdict.ok) return;
    problems.push(`${fences.length > 1 ? `form ${n + 1}` : 'the form'}: ${verdict.problem}${formProblemAdvice(verdict)}`);
    out += `${normalized.slice(at, fence.index)}\`\`\`${REFUSED_FORM_LANG}\n${REFUSED_FORM_PREFIX}${verdict.problem}.\n${fence.source}\n\`\`\``;
    at = fence.index + fence.length;
  });
  return problems.length ? { text: out + normalized.slice(at), problems } : { text, problems: [] };
}

/** What the agent is told at its next turn about forms it sent that were not shown. */
export function refusedFormsNotice(problems: string[]): string {
  return `Your last message's form was not shown to anyone (${problems.join('. ')}). Ask again with a corrected form.`;
}

// ── saving ───────────────────────────────────────────────────────────────────

/** `{{name}}` in a save's body → that field's value (a whole "{{name}}" keeps the value's type). */
export function fillFormTemplate(body: unknown, values: Record<string, unknown>): unknown {
  if (typeof body === 'string') {
    const whole = /^\{\{\s*([\w.-]+)\s*\}\}$/.exec(body);
    if (whole) return values[whole[1]!] ?? '';
    return body.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, name: string) => values[name] == null ? '' : String(values[name]));
  }
  if (Array.isArray(body)) return body.map((item) => fillFormTemplate(item, values));
  if (body && typeof body === 'object') return Object.fromEntries(Object.entries(body).map(([key, item]) => [key, fillFormTemplate(item, values)]));
  return body;
}

/** The values a person may submit for a form: its fields' only, of the shapes they take. */
export function formValues(form: MessageForm, values: unknown): Record<string, unknown> {
  const given = values && typeof values === 'object' && !Array.isArray(values) ? values as Record<string, unknown> : {};
  const out: Record<string, unknown> = {};
  for (const field of form.fields) {
    const value = given[field.name];
    if (value === undefined || value === null) continue;
    const scalar = (v: unknown) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
    if (Array.isArray(value) ? value.every(scalar) : scalar(value)) out[field.name] = value;
  }
  return out;
}

/** The policy the console draws forms by (served in /api/meta). */
export function messageFormPolicy(): { targets: readonly FormSaveTarget[]; secretKeys: readonly string[] } {
  return { targets: FORM_SAVE_TARGETS, secretKeys: SECRET_FIELD_KEYS };
}
