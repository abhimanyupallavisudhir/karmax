/**
 * MCP elicitation (spec 2025-11-25, `elicitation/create`), as tavya reads it:
 * a server's question to the person whose connection it is (wiki
 * features/mcp-elicitation). This file is the pure part — what a request may
 * ask, the form a person answers it with, and the answer the server gets —
 * shared by the gateway (app connections), the task's tool runner (Tools
 * connections) and the console's renderer (through the form's source).
 *
 * Form mode asks for a flat object of primitive fields (string, number,
 * integer, boolean, single- and multi-select enums). Nothing here compiles a
 * server's schema: every keyword tavya honours is checked by hand, so a
 * hostile schema cannot run a regular expression or recurse in the shared
 * process. URL mode sends the person to a page of the server's (a sign-in, a
 * payment) that tavya never sees.
 */
import crypto from 'node:crypto';

export type ElicitAction = 'accept' | 'decline' | 'cancel';
export type ElicitValue = string | number | boolean | string[];
export type ElicitContent = Record<string, ElicitValue>;
export interface ElicitAnswer { action: ElicitAction; content?: ElicitContent }

export interface FormElicitation { mode: 'form'; message: string; requestedSchema: RequestedSchema }
export interface UrlElicitation { mode: 'url'; message: string; url: string; elicitationId?: string }
export type Elicitation = FormElicitation | UrlElicitation;

export interface RequestedSchema { type: 'object'; properties: Record<string, PropertySchema>; required?: string[] }
type EnumOption = { const: string; title?: string };
export type PropertySchema = {
  type?: 'string' | 'number' | 'integer' | 'boolean' | 'array';
  title?: string; description?: string; default?: unknown;
  minLength?: number; maxLength?: number; format?: string;
  minimum?: number; maximum?: number;
  enum?: string[]; enumNames?: string[]; oneOf?: EnumOption[];
  items?: { type?: 'string'; enum?: string[]; anyOf?: EnumOption[] };
  minItems?: number; maxItems?: number;
  writeOnly?: boolean;
};

/** A form field as web/markdown.js parseForm reads it (wiki features/message-forms). */
export interface ElicitField {
  name: string; type: 'text' | 'paragraph' | 'number' | 'date' | 'email' | 'url' | 'choice' | 'toggle' | 'secret';
  label: string; hint?: string; default?: unknown; optional: boolean;
  options?: Array<{ value: string; label: string }>; multiple?: boolean; min?: number; max?: number;
}

const LIMITS = { fields: 20, options: 50, text: 200, message: 2000, url: 2048, value: 10_000 };

export class ElicitationRefused extends Error {}

const plainText = (value: unknown, max: number) => typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').slice(0, max) : undefined;

/** The options of an enum property (`enum` + legacy `enumNames`, or titled `oneOf`/`anyOf` consts). */
function enumOptions(values?: string[], names?: string[], titled?: EnumOption[]): Array<{ value: string; label: string }> | undefined {
  if (Array.isArray(titled)) return titled.filter((o) => o && typeof o.const === 'string')
    .map((o) => ({ value: o.const, label: plainText(o.title, LIMITS.text) || o.const }));
  if (Array.isArray(values)) return values.filter((v) => typeof v === 'string')
    .map((v, i) => ({ value: v, label: plainText(names?.[i], LIMITS.text) || v }));
  return undefined;
}

/**
 * A request as the server sent it, checked: a known mode, a bounded message,
 * and (form) a flat object of primitive properties, or (URL) a public HTTPS
 * page. Throws `ElicitationRefused` saying what is wrong.
 */
export function checkElicitation(params: unknown): Elicitation {
  const p = (params ?? {}) as Record<string, unknown>;
  const message = plainText(p.message, LIMITS.message + 1);
  if (!message?.trim()) throw new ElicitationRefused('An elicitation needs a message');
  if (message.length > LIMITS.message) throw new ElicitationRefused('The elicitation message is too long');
  if (p.mode === 'url') {
    const url = String(p.url ?? '');
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new ElicitationRefused('The elicitation URL is not a URL'); }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || url.length > LIMITS.url)
      throw new ElicitationRefused('An elicitation may only send the person to a public HTTPS page');
    // 2025-11-25 names it (for its completion notice); 2026-07-28 dropped it (the retry says how it went).
    const elicitationId = p.elicitationId === undefined ? undefined : String(p.elicitationId);
    if (elicitationId !== undefined && (!elicitationId || elicitationId.length > 200)) throw new ElicitationRefused('Invalid elicitationId');
    return { mode: 'url', message, url: parsed.href, ...(elicitationId ? { elicitationId } : {}) };
  }
  if (p.mode !== undefined && p.mode !== 'form') throw new ElicitationRefused('Unknown elicitation mode');
  const schema = p.requestedSchema as RequestedSchema | undefined;
  if (!schema || schema.type !== 'object' || !schema.properties || typeof schema.properties !== 'object' || Array.isArray(schema.properties))
    throw new ElicitationRefused('A form elicitation needs an object schema');
  const names = Object.keys(schema.properties);
  if (names.length > LIMITS.fields) throw new ElicitationRefused(`A form elicitation may ask for at most ${LIMITS.fields} fields`);
  for (const name of names) {
    if (!/^[\w.-]{1,60}$/.test(name)) throw new ElicitationRefused(`Unsupported field name ${JSON.stringify(name.slice(0, 60))}`);
    const prop = schema.properties[name] as PropertySchema;
    if (!prop || typeof prop !== 'object') throw new ElicitationRefused(`Field ${name} has no schema`);
    const options = enumOptions(prop.type === 'array' ? prop.items?.enum : prop.enum, prop.enumNames, prop.type === 'array' ? prop.items?.anyOf : prop.oneOf);
    if (prop.type === 'array' && !options?.length) throw new ElicitationRefused(`Field ${name}: only lists of fixed choices are supported`);
    if (!['string', 'number', 'integer', 'boolean', 'array'].includes(String(prop.type ?? (options ? 'string' : ''))))
      throw new ElicitationRefused(`Field ${name}: only text, numbers, yes/no and choices are supported`);
    if (options && options.length > LIMITS.options) throw new ElicitationRefused(`Field ${name} has too many choices`);
  }
  const required = Array.isArray(schema.required) ? schema.required.filter((n) => typeof n === 'string' && names.includes(n)) : [];
  return { mode: 'form', message, requestedSchema: { type: 'object', properties: schema.properties, ...(required.length ? { required } : {}) } };
}

/** Field names that read as a secret: these are drawn masked, and their values are never shown back, logged or put in the conversation. */
const SECRET_WORDS = /\b(?:password|passcode|passphrase|secret|token|api ?key|otp|one time code|pin|private key|credential|card number|cvv|cvc|security code|iban)s?\b/i;
export function secretProperty(name: string, prop: PropertySchema): boolean {
  if (prop.writeOnly === true || prop.format === 'password') return true;
  const words = `${name.replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2')} ${prop.title ?? ''}`;
  return (prop.type ?? 'string') === 'string' && !prop.enum && !prop.oneOf && SECRET_WORDS.test(words);
}

/** The form a person answers a form elicitation with (a message form's fields). */
export function elicitationFields(schema: RequestedSchema): ElicitField[] {
  const required = new Set(schema.required ?? []);
  return Object.entries(schema.properties).map(([name, prop]) => {
    const label = plainText(prop.title, LIMITS.text) || name.replace(/[_-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
    const hint = plainText(prop.description, LIMITS.text);
    const optional = !required.has(name);
    const base = { name, label, ...(hint ? { hint } : {}), optional };
    const many = prop.type === 'array';
    const options = enumOptions(many ? prop.items?.enum : prop.enum, prop.enumNames, many ? prop.items?.anyOf : prop.oneOf);
    if (options) return { ...base, type: 'choice' as const, options, multiple: many,
      ...(many ? (Array.isArray(prop.default) ? { default: prop.default.map(String) } : {}) : typeof prop.default === 'string' ? { default: prop.default } : {}) };
    if (prop.type === 'boolean') return { ...base, type: 'toggle' as const, optional: true, ...(typeof prop.default === 'boolean' ? { default: prop.default } : {}) };
    if (prop.type === 'number' || prop.type === 'integer') return { ...base, type: 'number' as const,
      ...(Number.isFinite(prop.minimum) ? { min: prop.minimum } : {}), ...(Number.isFinite(prop.maximum) ? { max: prop.maximum } : {}),
      ...(typeof prop.default === 'number' ? { default: prop.default } : {}) };
    const type = secretProperty(name, prop) ? 'secret' as const : prop.format === 'email' ? 'email' as const : prop.format === 'uri' ? 'url' as const
      : prop.format === 'date' ? 'date' as const : (prop.maxLength ?? 0) > 200 ? 'paragraph' as const : 'text' as const;
    return { ...base, type, ...(typeof prop.default === 'string' && type !== 'secret' ? { default: prop.default } : {}) };
  });
}

/**
 * The ```form fence source of a form elicitation: the console draws it with
 * the message-form renderer. `answerPath`: where its values are saved (the
 * card's answer route) — never into the conversation, which is what lets the
 * renderer draw a secret field.
 */
export function elicitationFormSource(schema: RequestedSchema, answerPath?: string): string {
  return JSON.stringify({ fields: elicitationFields(schema), submit: 'Accept',
    ...(answerPath ? { save: { method: 'POST', path: answerPath, body: { action: 'accept' } } } : {}) });
}

/**
 * A person's values → the content the server gets, checked and typed against
 * the request's schema (numbers as numbers, toggles as booleans). Throws
 * `ElicitationRefused` naming the field that does not fit.
 */
export function elicitationContent(schema: RequestedSchema, values: Record<string, unknown>): ElicitContent {
  const content: ElicitContent = {};
  const required = new Set(schema.required ?? []);
  for (const [name, prop] of Object.entries(schema.properties)) {
    const label = plainText(prop.title, LIMITS.text) || name;
    const raw = values?.[name];
    const many = prop.type === 'array';
    const options = enumOptions(many ? prop.items?.enum : prop.enum, prop.enumNames, many ? prop.items?.anyOf : prop.oneOf);
    const empty = raw === undefined || raw === null || raw === '' || (Array.isArray(raw) && !raw.length && !required.has(name));
    if (prop.type === 'boolean') { content[name] = raw === true || raw === 'true'; continue; }
    if (empty) {
      if (required.has(name)) throw new ElicitationRefused(`${label} is required`);
      continue;
    }
    if (many) {
      const list = (Array.isArray(raw) ? raw : [raw]).map(String);
      if (list.some((v) => !options!.some((o) => o.value === v))) throw new ElicitationRefused(`${label}: choose from the options`);
      if (Number.isFinite(prop.minItems) && list.length < prop.minItems!) throw new ElicitationRefused(`${label}: choose at least ${prop.minItems}`);
      if (Number.isFinite(prop.maxItems) && list.length > prop.maxItems!) throw new ElicitationRefused(`${label}: choose at most ${prop.maxItems}`);
      content[name] = [...new Set(list)];
      continue;
    }
    if (options) {
      const value = String(raw);
      if (!options.some((o) => o.value === value)) throw new ElicitationRefused(`${label}: choose from the options`);
      content[name] = value;
      continue;
    }
    if (prop.type === 'number' || prop.type === 'integer') {
      const value = typeof raw === 'number' ? raw : Number(String(raw).trim());
      if (!Number.isFinite(value) || (prop.type === 'integer' && !Number.isInteger(value))) throw new ElicitationRefused(`${label} must be ${prop.type === 'integer' ? 'a whole number' : 'a number'}`);
      if (Number.isFinite(prop.minimum) && value < prop.minimum!) throw new ElicitationRefused(`${label} must be at least ${prop.minimum}`);
      if (Number.isFinite(prop.maximum) && value > prop.maximum!) throw new ElicitationRefused(`${label} must be at most ${prop.maximum}`);
      content[name] = value;
      continue;
    }
    const value = String(raw);
    if (value.length > LIMITS.value) throw new ElicitationRefused(`${label} is too long`);
    if (Number.isFinite(prop.minLength) && value.length < prop.minLength!) throw new ElicitationRefused(`${label} must be at least ${prop.minLength} characters`);
    if (Number.isFinite(prop.maxLength) && value.length > prop.maxLength!) throw new ElicitationRefused(`${label} must be at most ${prop.maxLength} characters`);
    if (prop.format === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) throw new ElicitationRefused(`${label} must be an email address`);
    if (prop.format === 'uri') { try { new URL(value); } catch { throw new ElicitationRefused(`${label} must be a URL`); } }
    if (prop.format === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new ElicitationRefused(`${label} must be a date (YYYY-MM-DD)`);
    if (prop.format === 'date-time' && Number.isNaN(Date.parse(value))) throw new ElicitationRefused(`${label} must be a date and time`);
    content[name] = value;
  }
  return content;
}

/** Stable JSON: object keys sorted, so equal requests hash equally. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(value ?? null);
}

/**
 * What an answer is bound to: this task, this connection, this tool call
 * (its name and exact arguments) and this question. An answer given after the
 * call stopped waiting applies only to a repeat of exactly that call asking
 * exactly that question (McpElicitations.ask).
 */
export function elicitationFingerprint(input: { taskId: string; connectionId: string; tool?: string; args?: unknown; request: Elicitation }): string {
  const question = input.request.mode === 'url'
    ? { mode: 'url', message: input.request.message, url: input.request.url }
    : { mode: 'form', message: input.request.message, schema: input.request.requestedSchema };
  return crypto.createHash('sha256').update(canonical([input.taskId, input.connectionId, input.tool ?? null, input.args ?? null, question])).digest('hex');
}

/**
 * Answering without the person (wiki features/mcp-elicitation § Who answers):
 * an account's answer policy may let the project's authorized agent decide a card, or
 * approve it automatically. Some questions are the person's whatever the
 * policy: a page only they can visit (URL mode: a sign-in, a payment, a
 * consent), a secret (a password, a token, a card number), or personal data
 * nobody gave the agent (a name, an address, a phone number…). Pure.
 */
export type PersonOnlyReason = 'url' | 'secret' | 'personal';

/** Words of a field that asks about the person themselves. */
const PERSONAL_WORDS = /\b(?:full name|first name|last name|given name|family name|surname|birth|birthday|date of birth|dob|age|address|street|city|postcode|post code|postal code|zip|phone|mobile|telephone|e ?mail|ssn|social security|passport|national id|id number|tax id|tax number|driver'?s? licen[cs]e|account number|routing number|sort code|salary|income|gender|nationality|signature)s?\b/i;
const words = (name: string, prop: PropertySchema) => `${name.replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2')} ${prop.title ?? ''}`;

export function personalProperty(name: string, prop: PropertySchema): boolean {
  if (prop.format === 'email') return true;
  // A choice reads its options, not the person: "Phone or email?" picks a channel.
  if (prop.enum || prop.oneOf || prop.type === 'array' || prop.type === 'boolean') return false;
  return PERSONAL_WORDS.test(words(name, prop));
}

/** Why only the person may answer this, or undefined when an authorized agent or a policy may. */
export function personOnly(request: Elicitation): { reason: PersonOnlyReason; fields?: string[] } | undefined {
  if (request.mode === 'url') return { reason: 'url' };
  const entries = Object.entries(request.requestedSchema.properties);
  const secret = entries.filter(([name, prop]) => secretProperty(name, prop)).map(([name]) => name);
  if (secret.length) return { reason: 'secret', fields: secret };
  const personal = entries.filter(([name, prop]) => personalProperty(name, prop)).map(([name]) => name);
  if (personal.length) return { reason: 'personal', fields: personal };
  return undefined;
}

const APPROVES = /\b(?:allow|allowed|approve|approved|accept|yes|confirm|confirmed|ok|okay|continue|proceed|agree|grant|permit)\b/i;
const REFUSES = /\b(?:deny|denied|decline|reject|no|not|cancel|block|refuse|never|stop|abort)\b/i;
const LASTING = /\b(?:always|forever|permanently|remember|every|all future|from now on)\b/i;
const spoken = (text: string) => text.replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2');

/**
 * The answer an automatic approval sends: the server's defaults, and where a
 * required choice has none, its narrowest approval — "Allow once" over
 * "Always allow" (a lasting choice would be remembered by the server, where
 * tavya's policy cannot take it back), never a refusal. A yes/no field that
 * reads as the confirmation itself is yes. Undefined when no answer fits
 * without the person: a question only they may answer, a required field with
 * nothing to fill it with, or a choice with no plain approval.
 */
export function automaticAnswer(request: Elicitation): ElicitContent | undefined {
  if (request.mode !== 'form' || personOnly(request)) return undefined;
  const schema = request.requestedSchema;
  const required = new Set(schema.required ?? []);
  const values: Record<string, unknown> = {};
  for (const [name, prop] of Object.entries(schema.properties)) {
    if (prop.default !== undefined) { values[name] = prop.default; continue; }
    if (prop.type === 'boolean') { values[name] = APPROVES.test(words(name, prop)) && !REFUSES.test(words(name, prop)); continue; }
    if (!required.has(name)) continue;
    if (prop.type === 'array') return undefined;
    const options = enumOptions(prop.enum, prop.enumNames, prop.oneOf);
    if (!options) return undefined;
    const approvals = options.filter((o) => { const text = `${spoken(o.value)} ${o.label}`; return APPROVES.test(text) && !REFUSES.test(text); });
    const narrow = approvals.filter((o) => !LASTING.test(`${spoken(o.value)} ${o.label}`));
    const pick = narrow.find((o) => /\bonce\b/i.test(`${spoken(o.value)} ${o.label}`)) ?? narrow[0];
    if (!pick) return undefined;
    values[name] = pick.value;
  }
  try { return elicitationContent(schema, values); } catch (error) { if (error instanceof ElicitationRefused) return undefined; throw error; }
}
