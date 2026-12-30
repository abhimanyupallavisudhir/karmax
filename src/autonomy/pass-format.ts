import { isMap, parseDocument } from 'yaml';
import { ITEM_FIELDS, BUILT_IN_FIELD_NAMES, isNamedKey, namedKey, type ItemFieldKey, type VaultItemType, type VaultFieldName } from './vault-items.js';
import { hostOf } from './pass-path.js';
import { BRAND } from '../domain/brand.js';

type Secrets = Partial<Record<VaultFieldName, string>>;
const isTotp = (value: string) => /^otpauth:\/\/totp\//.test(value.trim());
const isOtp = (value: string) => /^otpauth:\/\//.test(value.trim());

function split(body: string) {
  const newline = body.indexOf('\n');
  return { first: (newline < 0 ? body : body.slice(0, newline)).replace(/\r$/, ''),
    note: newline < 0 ? '' : body.slice(newline + 1) };
}

function yamlNote(note: string) {
  if (!/^---\r?\n/.test(note)) return undefined;
  const doc = parseDocument(note);
  // Treat arbitrary notes as opaque. Do not expand aliases or deserialize tags.
  return !doc.errors.length && isMap(doc.contents) ? doc : undefined;
}

/** Resolve the representation gopass actually uses: otpauth field, bare URI,
 * then totp field. Read and rotation must use the same selection. */
function otpLocation(body: string): { value: unknown; key?: string; index?: number; doc?: ReturnType<typeof yamlNote> } | undefined {
  const { note } = split(body);
  const doc = yamlNote(note);
  const lines = body.split(/\r?\n/);
  const field = (key: string) => {
    if (doc?.has(key)) return { value: doc.get(key), doc, key };
    if (doc) return undefined;
    const index = lines.findIndex((line, i) => i > 0 && new RegExp(`^${key}:(?:\\s|$)`).test(line));
    return index < 0 ? undefined : { value: lines[index]!.slice(key.length + 1).trim(), key, index };
  };
  const explicit = field('otpauth');
  if (explicit) return explicit;
  const index = lines.findIndex(isOtp);
  if (index >= 0) return { value: lines[index]!.trim(), index };
  return field('totp');
}

// ── Named fields: `Key: value` lines (wiki features/blind-use § Bank sign-ins) ──
// pass has no schema beyond line one; browserpass, passff and gopass read every later `key: value` line as a field.
// tavya does too: each becomes a named field of the login, `url`/`login`/`user`/`email` plain and the rest secret,
// `username:` the login's username. Every other line stays in the note, byte for byte.

/** Keys whose values are not secret: they say who or where, as a username does. */
export const PLAIN_PASS_KEYS = ['url', 'login', 'user', 'username', 'email'];

/** One `Key: value` line of an entry, where it is in `parts` (the body split with its line endings kept). */
interface PassField { name: string; value: string; secret: boolean; part: number; quoted?: '"' | "'" }

/** The body as `split(/(\r?\n)/)` gives it: line i is parts[2i], its ending parts[2i + 1]. */
const partsOf = (body: string) => body.split(/(\r?\n)/);

/**
 * The `Key: value` lines after line one, first of each key (any case) only. A line is one when its key (before the
 * first colon) starts the line and is a short name, and its value is not empty and is no address's `//` (an
 * `https://…` line is a note). The OTP keys and built-in names stay as they are; `username` is read as the username.
 * In a gopass YAML note (after `---`), a quoted value is unquoted, and a block or nested value is no field.
 */
function passFieldLines(body: string): PassField[] {
  const parts = partsOf(body);
  const yaml = !!yamlNote(split(body).note);
  const out: PassField[] = [];
  const seen = new Set<string>();
  for (let part = 2; part < parts.length; part += 2) {
    const line = parts[part]!;
    const match = /^([^\s:#-][^:]{0,63}?)[ \t]*:(.*)$/.exec(line);
    if (!match) continue;
    const name = match[1]!.trim();
    const key = name.toLowerCase();
    let value = match[2]!.trim();
    if (!value || value.startsWith('//') || seen.has(key)) continue;
    if (key !== 'username' && BUILT_IN_FIELD_NAMES.includes(key)) continue;
    let quoted: PassField['quoted'];
    if (yaml) {
      if (/^[|>[{&*!]/.test(value)) continue;
      const q = value[0];
      if ((q === '"' || q === "'") && value.length > 1 && value.endsWith(q)) {
        const doc = parseDocument(`v: ${value}`);
        const parsed = doc.errors.length ? undefined : doc.get('v');
        if (typeof parsed !== 'string') continue;
        value = parsed;
        quoted = q;
      }
    }
    seen.add(key);
    out.push({ name, value, secret: !PLAIN_PASS_KEYS.includes(key), part, ...(quoted ? { quoted } : {}) });
  }
  return out;
}

/** The note without the field lines (each with its line ending), every other byte as it was. */
function noteWithoutFields(body: string, fields: PassField[]): string {
  const { note } = split(body);
  if (!fields.length) return note;
  const parts = partsOf(body);
  const skip = new Set(fields.map((field) => field.part));
  let out = '';
  for (let part = 2; part < parts.length; part += 2) if (!skip.has(part)) out += parts[part]! + (parts[part + 1] ?? '');
  return out;
}

/** Line one is a password unless it is an OTP URI. Preserve all remaining bytes. */
export function passSecrets(body: string): Secrets {
  const { first } = split(body);
  const value = otpLocation(body)?.value;
  const candidate = typeof value === 'string' ? (value.startsWith('//') ? `otpauth:${value}` : value) : undefined;
  const totp = candidate && (!isOtp(candidate) || isTotp(candidate)) ? candidate : undefined;
  return { ...(!isOtp(first) ? { password: first } : {}), note: noteWithoutFields(body, passFieldLines(body)), ...(totp ? { totp } : {}) };
}

/**
 * The hosts of every `url:` line after line one, in order, each once: browserpass and passff read an entry's sites so
 * (one `url:` line per site), and so does tavya. The first stays the `url` named field; the others stay in the note.
 */
export function passUrlHosts(body: string): string[] {
  const hosts: string[] = [];
  for (const line of body.split(/\r?\n/).slice(1)) {
    const match = /^url[ \t]*:[ \t]*(.*?)[ \t]*$/i.exec(line);
    const value = match?.[1]?.replace(/^(["'])(.*)\1$/, '$2').trim();
    if (!value || value.startsWith('//')) continue;
    const host = hostOf(value).toLowerCase();
    if (host && !hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

/** A native login's named fields and what they say of it: the `username` line (else `login`, `user`, `email`) and
 *  every `url` line's host. The `username` line is the username, never a named field of its own. */
export function passNamed(body: string): { named: Array<{ name: string; value: string; secret: boolean }>; username?: string; domains?: string[] } {
  const fields = passFieldLines(body);
  const of = (key: string) => fields.find((field) => field.name.toLowerCase() === key)?.value;
  const username = of('username') ?? of('login') ?? of('user') ?? of('email');
  const hosts = passUrlHosts(body);
  return { named: fields.filter((field) => field.name.toLowerCase() !== 'username').map(({ name, value, secret }) => ({ name, value, secret })),
    ...(username && !/[\r\n]/.test(username) ? { username } : {}), ...(hosts.length ? { domains: hosts } : {}) };
}

/** Rewrite one named field's line: only its value changes; a new field is a line added after the others. */
function updatePassField(body: string, name: string, value: string): string {
  if (/[\r\n]/.test(value)) throw new Error('A pass field holds one line');
  if (!value.trim()) throw new Error('A pass field cannot be empty');
  const key = name.trim().toLowerCase();
  const field = passFieldLines(body).find((candidate) => candidate.name.toLowerCase() === key);
  const parts = partsOf(body);
  if (field) {
    const line = parts[field.part]!;
    const colon = line.indexOf(':');
    const before = line.slice(0, colon + 1) + (/^[ \t]*/.exec(line.slice(colon + 1))?.[0] ?? '');
    const text = field.quoted || (yamlNote(split(body).note) && /^[\s"'|>[{&*!#%@`]|:\s|\s#|\s$/.test(value)) ? JSON.stringify(value) : value;
    parts[field.part] = `${before}${text}`;
    return parts.join('');
  }
  const ending = body.includes('\r\n') ? '\r\n' : '\n';
  const line = `${name.trim()}: ${yamlNote(split(body).note) && /^[\s"'|>[{&*!#%@`]|:\s|\s#|\s$/.test(value) ? JSON.stringify(value) : value}`;
  // After the last field line, else at the end; never inside a gopass YAML block it would break.
  const fields = passFieldLines(body);
  if (fields.length) {
    const at = fields.at(-1)!.part;
    parts.splice(at + 1, 0, parts[at + 1] ?? ending, line);
    if (parts.at(-1) === line) parts.push(ending);
    return parts.join('');
  }
  if (!body.includes('\n')) return `${body}${ending}${line}${ending}`;
  return `${body}${body.endsWith('\n') ? '' : ending}${line}${ending}`;
}

/** Replace the note (the lines that are not fields), keeping every field line where it was: the new note takes
 *  the place of the old one's first line (else goes after the fields). */
function replaceNoteKeepingFields(body: string, note: string): string {
  const { first } = split(body);
  const fields = passFieldLines(body);
  if (!fields.length) return `${first}\n${note}`;
  const parts = partsOf(body);
  const ending = body.includes('\r\n') ? '\r\n' : '\n';
  const kept = new Set(fields.map((field) => field.part));
  // A field is its own line: the note cannot say it again (a note tavya writes for a login of its own says the username).
  const keys = new Set(fields.map((field) => field.name.toLowerCase()));
  note = note.split(/(?<=\n)/).filter((line) => {
    const key = /^([^\s:#-][^:]{0,63}?)[ \t]*:/.exec(line)?.[1]?.trim().toLowerCase();
    return !key || !keys.has(key);
  }).join('');
  let out = parts[0]! + (parts[1] ?? ending);
  let placed = false;
  const place = () => {
    if (placed) return;
    placed = true;
    out += note;
    if (note && !note.endsWith('\n')) out += ending;
  };
  for (let part = 2; part < parts.length; part += 2) {
    if (kept.has(part)) out += parts[part]! + (parts[part + 1] ?? ending);
    else if (parts[part] !== '' || parts[part + 1] !== undefined) place();
  }
  place();
  return out;
}

/** What one field of a pass entry holds now (a named field by its key). */
export function passFieldValue(body: string, field: ItemFieldKey): string | undefined {
  if (isNamedKey(field)) return passFieldLines(body).find((candidate) => namedKey(candidate.name) === namedKey(field.slice('named:'.length)))?.value;
  return (parsePassItem(body).secrets as Record<string, string | undefined>)[field];
}

/** The `username` a note carries: a gopass YAML key or a `username:` line. */
function noteUsername(note: string): string | undefined {
  const doc = yamlNote(note);
  if (doc) return doc.has('username') ? String(doc.get('username') ?? '') : undefined;
  const line = note.split(/\r?\n/).find((candidate) => /^username:(?:\s|$)/.test(candidate));
  return line?.slice('username:'.length).trim();
}

/** A note that also says the username (in its YAML when it is YAML, else as
 * the `username:` line gopass reads), unless it says one already. */
export function withUsername(note: string, username: string | undefined): string {
  if (!username || /[\r\n]/.test(username) || noteUsername(note) !== undefined) return note;
  const doc = yamlNote(note);
  if (doc) { doc.set('username', username); return doc.toString(); }
  return `username: ${username}\n${note}`;
}

function totpUri(value: string): string {
  const trimmed = value.trim();
  if (isTotp(trimmed)) {
    try {
      if (new URL(trimmed).searchParams.get('secret')) return trimmed;
    } catch { /* report without echoing the secret */ }
  } else if (/^[A-Z2-7]+=*$/i.test(trimmed)) {
    return `otpauth://totp/${BRAND}?secret=${encodeURIComponent(trimmed)}`;
  }
  throw new Error('TOTP must be a base32 seed or an otpauth://totp URI with a secret');
}

/** Update a field without losing OTP-only entries or gopass YAML metadata. A named field (`named:<name>`) is its
 *  `Name: value` line, rewritten in place: the rest of the file stays byte for byte. */
export function updatePassSecret(body: string, field: ItemFieldKey, value: string): string {
  const typed = typedPassItem(body);
  if (typed) {
    if (isNamedKey(field) || !ITEM_FIELDS[typed.type].includes(field)) throw new Error('Field does not belong to this password-store item');
    return createPassItem({ ...typed, secrets: { ...typed.secrets, [field]: value } });
  }
  if (isNamedKey(field)) {
    // The key may carry the field's own capitals (`named:PIN`, Connectors.storeKey): a new line is written so.
    const named = passFieldLines(body).find((candidate) => namedKey(candidate.name) === namedKey(field.slice('named:'.length)));
    return updatePassField(body, named?.name ?? field.slice('named:'.length), value);
  }
  const { first, note } = split(body);
  if (field === 'password') {
    if (/[\r\n]/.test(value)) throw new Error('Native pass passwords must occupy one line');
    return isOtp(first) ? `${value}\n${body}` : `${value}\n${note}`;
  }
  if (field === 'note') {
    const updated = replaceNoteKeepingFields(body, value);
    // Notes and appended/YAML tokens share the same physical text. A notes
    // replacement must not delete or implicitly rotate the separate TOTP field.
    const token = passSecrets(body).totp;
    return token && passSecrets(updated).totp !== token ? updatePassSecret(updated, 'totp', token) : updated;
  }
  if (field !== 'totp') throw new Error(`pass write-back does not support the "${field}" field`);
  // Every TOTP tavya writes is a bare `otpauth://` line: the only form pass-otp
  // reads (a line whose first word starts so), and one gopass and passSecrets
  // read before a `totp` field. A token held in a `totp` or `otpauth` field
  // moves to such a line; the other fields stay as they were.
  const uri = totpUri(value);
  const location = otpLocation(body);
  if (location?.doc) {
    // Not inside the YAML: on line two, before its `---` (gopass still parses it).
    location.doc.delete(location.key!);
    const rest = isMap(location.doc.contents) && !location.doc.contents.items.length && !location.doc.commentBefore && !location.doc.comment
      ? '' : location.doc.toString();
    return `${first}\n${uri}\n${rest}`;
  }
  if (location?.index !== undefined) {
    // Keep line endings and all unrelated notes byte-for-byte.
    const parts = body.split(/(\r?\n)/);
    parts[location.index * 2] = uri;
    return parts.join('');
  }
  if (yamlNote(note)) return `${first}\n${uri}\n${note}`;
  return `${body}${body.endsWith('\n') ? '' : '\n'}${uri}\n`;
}

export function createPassBody(secrets: Secrets, username?: string, named: Array<{ name: string; value: string }> = []): string {
  const note = withUsername(secrets.note ?? '', username);
  let body = secrets.password === undefined && secrets.totp ? `${totpUri(secrets.totp)}\n${note}` : `${secrets.password ?? ''}\n${note}`;
  if (secrets.totp && secrets.password !== undefined) body = updatePassSecret(body, 'totp', secrets.totp);
  for (const field of named) body = updatePassField(body, field.name, field.value);
  return body;
}


export interface PassItem {
  type: VaultItemType;
  label?: string;
  username?: string;
  domains?: string[];
  secrets: Secrets;
  /** A native login's `Key: value` lines (`passNamed`); a typed item has none. */
  named?: Array<{ name: string; value: string; secret: boolean }>;
}

const typedMarker = 'karmax-vault-item:';

/** Non-login entries need an explicit type; pass itself only defines line one.
 * The payload is inside the encrypted file, never a plaintext sidecar. API
 * keys retain a useful first line for `pass -c`; multiline values stay exact. */
export function createPassItem(item: PassItem): string {
  if (!Object.hasOwn(ITEM_FIELDS, item.type)) throw new Error('Unsupported password-store item type');
  for (const [field, value] of Object.entries(item.secrets)) {
    if (!ITEM_FIELDS[item.type].includes(field as VaultFieldName) || typeof value !== 'string')
      throw new Error('Invalid password-store secret field');
  }
  if (item.type === 'login') {
    if (item.secrets.password && /[\r\n]/.test(item.secrets.password))
      throw new Error('Native pass passwords must occupy one line');
    return createPassBody(item.secrets, item.username, item.named);
  }
  if (item.secrets[ITEM_FIELDS[item.type][0]!] === undefined) throw new Error('Password-store item has no secret');
  const firstField =
    item.type === 'api-key' && item.secrets.secret !== undefined && !/[\r\n]/.test(item.secrets.secret)
      ? 'secret'
      : undefined;
  const secrets = { ...item.secrets };
  if (firstField) delete secrets.secret;
  return `${firstField ? item.secrets.secret : ''}\n${typedMarker}1\n${JSON.stringify({
    type: item.type,
    ...(item.label !== undefined ? { label: item.label } : {}),
    ...(item.username !== undefined ? { username: item.username } : {}),
    ...(item.domains !== undefined ? { domains: item.domains } : {}),
    secrets,
    ...(firstField ? { firstField } : {}),
  })}\n`;
}

function typedPassItem(body: string): PassItem | undefined {
  const { first, note } = split(body);
  if (!note.startsWith(typedMarker)) return undefined;
  const newline = note.indexOf('\n');
  if (newline < 0 || note.slice(0, newline).replace(/\r$/, '') !== `${typedMarker}1`)
    throw new Error('Unsupported password-store item format');
  let data: any;
  try {
    data = JSON.parse(note.slice(newline + 1));
  } catch {
    throw new Error('Invalid password-store item payload');
  }
  if (
    !data ||
    typeof data !== 'object' ||
    !Object.hasOwn(ITEM_FIELDS, data.type) ||
    data.type === 'login' ||
    !data.secrets ||
    typeof data.secrets !== 'object' ||
    Array.isArray(data.secrets) ||
    (data.label !== undefined && typeof data.label !== 'string') ||
    (data.username !== undefined && typeof data.username !== 'string') ||
    (data.domains !== undefined &&
      (!Array.isArray(data.domains) || data.domains.some((v: unknown) => typeof v !== 'string'))) ||
    (data.firstField !== undefined && (data.type !== 'api-key' || data.firstField !== 'secret'))
  )
    throw new Error('Invalid password-store item payload');
  for (const [field, value] of Object.entries(data.secrets)) {
    if (!ITEM_FIELDS[data.type as VaultItemType].includes(field as VaultFieldName) || typeof value !== 'string')
      throw new Error('Invalid password-store secret field');
  }
  const primary = ITEM_FIELDS[data.type as VaultItemType][0]!;
  if (
    (data.firstField && data.secrets.secret !== undefined) ||
    (!data.firstField && (first !== '' || data.secrets[primary] === undefined))
  )
    throw new Error('Invalid password-store primary field');
  // Never spread untrusted payload keys into a connector item: routing and
  // revision metadata belong to the encrypted file that was actually read.
  return {
    type: data.type,
    ...(data.label !== undefined ? { label: data.label } : {}),
    ...(data.username !== undefined ? { username: data.username } : {}),
    ...(data.domains !== undefined ? { domains: data.domains } : {}),
    secrets: { ...data.secrets, ...(data.firstField ? { secret: first } : {}) },
  };
}

/** A typed item as tavya wrote it, else a native login: its secrets, and its named fields, username and site as its
 *  lines say (an entry's path, when it says them, comes first: the connectors' to decide). */
export function parsePassItem(body: string): PassItem {
  const typed = typedPassItem(body);
  if (typed) return typed;
  const { named, username, domains } = passNamed(body);
  return { type: 'login', secrets: passSecrets(body), ...(named.length ? { named } : {}), ...(username ? { username } : {}), ...(domains ? { domains } : {}) };
}
