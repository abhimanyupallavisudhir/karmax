import type { AgentActivity } from '../domain/types.js';
import { desktopActionTitle, isDesktopTool } from './desktop-tool.js';
import { isToolOutput } from './tool-output.js';

const LIMIT = 1600;
/**
 * Field names whose VALUE must never be archived. `value` is here because
 * `/api/vault/resolve` returns an approved reveal as `{status:'granted', itemId,
 * field, value}` — the plaintext lives under the blandest key in the payload.
 * `credential`/`passphrase`/`privateKey`/`totp` cover the other vault shapes.
 * Over-redaction (a benign `{"value": 42}`) is the deliberate trade: an activity
 * detail is a convenience, a durably archived secret is a breach.
 */
const SECRET =
  /notes?|token|secret|password|passphrase|authorization|api[-_]?key|cookie|credential|priv(?:ate)?[-_]?key|totp|(?:^|[^a-z])value(?:[^a-z]|$)/i;

/** Textual `key: value` / `key=value` pairs in a non-JSON string payload. */
const SECRET_PAIR = new RegExp(
  '("?)([A-Za-z0-9_.-]*(?:notes?|token|secret|password|passphrase|authorization|api[-_]?key|cookie|credential|priv(?:ate)?[-_]?key|totp|value)[A-Za-z0-9_.-]*)\\1\\s*([:=])\\s*("(?:[^"\\\\]|\\\\.)*"|[^\\s,;&}]+)',
  'gi',
);

function clean(value: unknown, depth = 0): unknown {
  if (depth > 3) return '…';
  // A screenshot a tool returned (MCP image content, a {text, images} answer,
  // an API image block): never base64 in the timeline.
  if (isImagePart(value)) return '[screenshot]';
  if (isToolOutput(value)) return clean(value.text, depth);
  if (Array.isArray(value)) return value.slice(0, 12).map((v) => clean(v, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .slice(0, 24)
        .map(([key, val]) => [key, SECRET.test(key) ? '[redacted]' : clean(val, depth + 1)]),
    );
  }
  if (typeof value === 'string') return redactString(value);
  return value;
}

const isImagePart = (value: unknown): boolean => !!value && typeof value === 'object' && !Array.isArray(value)
  && ['image', 'inputImage', 'input_image'].includes(String((value as { type?: unknown }).type));

/** The timeline title of a tool call: the desktop tool's in words (wiki features/computer-use), else its name. */
export function toolTitle(name: string, input: unknown): string {
  return isDesktopTool(name) ? desktopActionTitle(input) : name;
}

/**
 * Redact a raw string payload. Several rails hand a tool result through as a
 * plain string (the Messages API passes the platform tool's JSON verbatim), and
 * the old `typeof value === 'string'` short-circuit in `activityDetail` meant NO
 * redaction ran at all on exactly those payloads — so an approved, one-time
 * `get_credential` reveal was archived verbatim in SQLite and rendered in the
 * conversation UI. Re-parse JSON so the key rules apply; otherwise scrub
 * `key: value` / `key=value` pairs textually.
 */
function redactString(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') return JSON.stringify(clean(parsed), null, 2);
    } catch {
      /* not JSON after all — fall through to the textual scrub */
    }
  }
  const scrubbed = text.replace(SECRET_PAIR, (_m, quote, key, sep) => `${quote}${key}${quote}${sep} "[redacted]"`);
  return scrubbed.length > LIMIT ? `${scrubbed.slice(0, LIMIT)}…` : scrubbed;
}

/**
 * The exact values karmax delivered to one task — its platform token, model
 * credential, project and vault secrets, and every value revealed to it while
 * it runs (`src/autonomy/task-secrets.ts`). Key-based redaction above cannot
 * see `echo $DATABASE_URL` or a `.env` printed in full, so wherever the task's
 * text is archived or served these values are replaced outright, in each form
 * `secretForms` lists. Short values are skipped: scrubbing "1" or "true" would
 * mangle ordinary text and protect nothing.
 */
export class SecretScrubber {
  private values: string[] = [];

  /** How many distinct forms are being scrubbed. */
  get size(): number { return this.values.length; }

  add(...values: Array<string | undefined>): void {
    const next = new Set(this.values);
    for (const value of values) if (value && value.length >= MIN_SECRET_CHARS) for (const form of secretForms(value)) next.add(form);
    if (next.size !== this.values.length) this.values = [...next].sort((a, b) => b.length - a.length);
  }

  scrub(text: string): string;
  scrub(text: string | undefined): string | undefined;
  scrub(text: string | undefined): string | undefined {
    if (!text) return text;
    for (const value of this.values) if (text.includes(value)) text = text.split(value).join('[redacted]');
    return text;
  }

  /** `scrub` every string inside plain JSON data (a journal, review info, a
   * turn result), leaving its shape intact. */
  scrubValue<T>(value: T): T {
    if (!this.values.length) return value;
    if (typeof value === 'string') return this.scrub(value) as T;
    if (Array.isArray(value)) return value.map((item) => this.scrubValue(item)) as T;
    if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype)
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.scrubValue(item)])) as T;
    return value;
  }

  /** Mask every value in a file without moving a single byte: each matched
   * byte becomes `*`. Native transcripts stay valid JSONL, and Codex history
   * that refers to byte offsets in an ancestor rollout still lines up. */
  mask(data: Buffer): Buffer {
    if (!this.values.length) return data;
    let text = data.toString('latin1');
    let changed = false;
    for (const value of this.values) {
      const bytes = Buffer.from(value).toString('latin1');
      if (!text.includes(bytes)) continue;
      text = text.split(bytes).join('*'.repeat(bytes.length));
      changed = true;
    }
    return changed ? Buffer.from(text, 'latin1') : data;
  }

  /** `mask` over a stream, holding back only what could still begin a value. */
  async *maskStream(chunks: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
    const hold = Math.max(0, ...this.values.map((value) => Buffer.byteLength(value))) - 1;
    if (hold <= 0) { yield* chunks; return; }
    let carry: Buffer = Buffer.alloc(0);
    for await (const chunk of chunks) {
      const joined = this.mask(Buffer.concat([carry, chunk]));
      const cut = Math.max(0, joined.length - hold);
      if (cut) yield joined.subarray(0, cut);
      carry = joined.subarray(cut);
    }
    if (carry.length) yield carry;
  }

  /** The length of the longest start of `text` that cannot end inside a
   * value: a tail that begins one (at least PARTIAL_SECRET_CHARS of it) may
   * still become that value when more text arrives. */
  safeEnd(text: string): number {
    let end = text.length;
    for (let held = true; held;) {
      held = false;
      for (const value of this.values) {
        for (let length = Math.min(value.length - 1, end); length >= Math.min(PARTIAL_SECRET_CHARS, value.length); length--) {
          if (!text.startsWith(value.slice(0, length), end - length)) continue;
          end -= length;
          held = true;
          break;
        }
      }
    }
    return end;
  }

  /** `scrub` for the text so far of a block still being generated. A cut can
   * fall inside a value, which then cannot match whole, so the tail that could
   * still become one is held back until more text arrives. */
  scrubPartial(text: string): string {
    return this.scrub(text.slice(0, this.safeEnd(text)));
  }
}

/** The shortest value worth scrubbing. */
export const MIN_SECRET_CHARS = 8;

/**
 * Every form of `value` the scrubber can cheaply recognize: as is; JSON-escaped
 * once (a tool result) and twice (that result inside a JSON transcript line);
 * URL-encoded (a query string, a form body); and base64/base64url at each of
 * the three byte alignments a value can have inside a longer encoded payload
 * (`Authorization: Basic …`, a data URL). For an alignment, only the characters
 * determined by the value's own bits are kept, so the form matches whatever
 * surrounds it. Forms shorter than MIN_SECRET_CHARS are dropped.
 */
export function secretForms(value: string): string[] {
  const forms = new Set<string>([value]);
  const escaped = JSON.stringify(value).slice(1, -1);
  forms.add(escaped);
  forms.add(JSON.stringify(escaped).slice(1, -1));
  const encoded = encodeURIComponent(value);
  forms.add(encoded);
  forms.add(encoded.replace(/%20/g, '+'));
  const bytes = Buffer.from(value);
  for (let offset = 0; offset < 3; offset++) {
    const base64 = Buffer.concat([Buffer.alloc(offset), bytes]).toString('base64');
    const core = base64.slice(Math.ceil((offset * 8) / 6), Math.floor(((offset + bytes.length) * 8) / 6));
    forms.add(core);
    forms.add(core.replace(/\+/g, '-').replace(/\//g, '_'));
  }
  return [...forms].filter((form) => form.length >= MIN_SECRET_CHARS);
}

/** The shortest start of a secret a live publication may not end with. */
const PARTIAL_SECRET_CHARS = 4;

/**
 * Tools whose arguments OR results carry plaintext secrets end-to-end. Their
 * `detail` is suppressed outright rather than trusted to key-based redaction:
 * a *correctly approved* reveal must not be durably archived where the item's
 * reveal policy has no further say, and provider rails disagree about whether
 * the payload arrives as a string, `{text}`, or `{value}` — none of which a key
 * denylist can see through. The tool NAME is the one thing every rail agrees on.
 */
export const SECRET_TOOL_NAMES = new Set([
  // Generic requests can return mail bodies or secret-bearing connector data.
  'platform_request',
  'get_credential',
  'check_agent_mail',
  'use_passkey',
  'fill_credential',
  'store_credential',
  'fill_payment_card',
]);

/** Does this (possibly MCP-namespaced, e.g. `mcp__karmax__get_credential`) tool
 *  name belong to the credential-bearing denylist? */
export function isSecretTool(name: string | undefined): boolean {
  if (!name) return false;
  const bare = String(name).split(/__|[.·\s]+/).filter(Boolean).pop() ?? String(name);
  return SECRET_TOOL_NAMES.has(bare) || SECRET_TOOL_NAMES.has(String(name));
}

/** A bounded, secret-conscious detail string suitable for the conversation UI. */
export function activityDetail(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const text = typeof value === 'string' ? redactString(value) : JSON.stringify(clean(value), null, 2);
  const trimmed = text.trim();
  return trimmed ? (trimmed.length > LIMIT ? `${trimmed.slice(0, LIMIT)}…` : trimmed) : undefined;
}

/** Whether a turn's activity says anything its step has not already said. Some
 * harnesses (OpenCode, through ACP) report a command's whole output each time it
 * prints; past the detail's limit every report is the same, and recording each
 * made one command hundreds of identical events. */
export function recordsNewActivity(): (activity: AgentActivity) => boolean {
  const latest = new Map<string, string>();
  return (activity) => {
    if (activity.phase !== 'updated') { latest.delete(activity.id); return true; }
    const said = JSON.stringify(activity);
    if (latest.get(activity.id) === said) return false;
    latest.set(activity.id, said);
    return true;
  };
}

/** `activityDetail`, but suppressed entirely for a credential-bearing tool. */
export function toolActivityDetail(name: string | undefined, value: unknown): string | undefined {
  return isSecretTool(name) ? undefined : activityDetail(value);
}

const paths = (changes: any[]) =>
  changes
    .map((change) => change?.path ?? change?.file ?? change?.filePath ?? change?.move_path)
    .filter((path): path is string => typeof path === 'string' && !!path)
    .slice(0, 6);

/** Translate a Codex app-server ThreadItem into the stable Karmax timeline shape. */
export function codexItemActivity(item: any, phase: AgentActivity['phase']): AgentActivity | undefined {
  if (!item || typeof item.type !== 'string') return undefined;
  const id = String(item.id ?? `${item.type}-${Math.random().toString(36).slice(2)}`);
  switch (item.type) {
    case 'agentMessage':
      return item.text ? { id, kind: 'message', phase, title: String(item.text) } : undefined;
    case 'reasoning': {
      const text = [...(item.summary ?? []), ...(item.content ?? [])].filter(Boolean).join('\n');
      return { id, kind: 'reasoning', phase, title: 'Reasoning', ...(activityDetail(text) ? { detail: activityDetail(text) } : {}) };
    }
    case 'plan':
      return { id, kind: 'status', phase, title: 'Updated plan', ...(activityDetail(item.text) ? { detail: activityDetail(item.text) } : {}) };
    case 'commandExecution': {
      const failed = item.status === 'failed' || (typeof item.exitCode === 'number' && item.exitCode !== 0);
      const detail = activityDetail(item.aggregatedOutput);
      return {
        id,
        kind: 'command',
        phase: failed ? 'failed' : phase,
        title: String(item.command || 'Run command'),
        ...(detail ? { detail } : {}),
      };
    }
    case 'fileChange': {
      const files = paths(item.changes ?? []);
      const failed = item.status === 'failed' || item.status === 'declined';
      return {
        id,
        kind: 'file',
        phase: failed ? 'failed' : phase,
        title: files.length ? `Changed ${files.join(', ')}` : 'Changed files',
        ...(files.length < (item.changes?.length ?? 0) ? { detail: `${item.changes.length} files total` } : {}),
      };
    }
    case 'mcpToolCall':
    case 'dynamicToolCall': {
      const failed = item.status === 'failed' || item.success === false || !!item.error;
      const name = [item.server ?? item.namespace, item.tool].filter(Boolean).join(' · ') || 'Tool call';
      // Suppress the detail entirely for credential-bearing tools (see SECRET_TOOL_NAMES).
      const detail = toolActivityDetail(item.tool ?? name, failed ? item.error?.message ?? item.error : item.arguments);
      return { id, kind: 'tool', phase: failed ? 'failed' : phase, title: isDesktopTool(item.tool) ? desktopActionTitle(item.arguments) : name, ...(detail ? { detail } : {}) };
    }
    case 'collabAgentToolCall':
    case 'subAgentActivity': {
      const detail = activityDetail(item.prompt ?? item.agentsStates ?? item.agentPath);
      return { id, kind: 'subagent', phase, title: item.tool ? `Agent · ${item.tool}` : 'Sub-agent activity', ...(detail ? { detail } : {}) };
    }
    case 'webSearch': {
      const query = item.query ?? item.action?.query ?? item.action?.url;
      return { id, kind: 'search', phase, title: query ? `Search · ${query}` : 'Web search' };
    }
    case 'imageView':
      return { id, kind: 'tool', phase, title: `Viewed ${String(item.path ?? 'image')}` };
    case 'imageGeneration':
      return { id, kind: 'tool', phase, title: 'Generated image' };
    case 'contextCompaction':
      return { id, kind: 'status', phase, title: 'Compacted conversation context' };
    case 'sleep':
      return { id, kind: 'status', phase, title: `Waiting ${Math.round(Number(item.durationMs ?? 0) / 1000)}s` };
    case 'enteredReviewMode':
    case 'exitedReviewMode':
      return { id, kind: 'status', phase, title: item.type === 'enteredReviewMode' ? 'Entered review mode' : 'Exited review mode' };
    default:
      return undefined;
  }
}

/** Compact a Claude/Anthropic tool name into the same item vocabulary as Codex. */
export function claudeToolActivity(block: any, phase: AgentActivity['phase'], result?: unknown): AgentActivity {
  const name = String(block?.name ?? block?.tool_name ?? 'Tool call');
  const input = block?.input ?? block?.tool_input;
  // Suppress the detail entirely for credential-bearing tools (see SECRET_TOOL_NAMES).
  const detail = toolActivityDetail(name, result ?? input);
  const command = name === 'Bash' && typeof input?.command === 'string' ? input.command : undefined;
  const isFile = /^(Read|Write|Edit|MultiEdit|NotebookEdit)$/i.test(name);
  return {
    id: String(block?.id ?? block?.tool_use_id ?? `${name}-tool`),
    kind: command ? 'command' : isFile ? 'file' : /^(Task|Agent)$/i.test(name) ? 'subagent' : /search|fetch/i.test(name) ? 'search' : 'tool',
    phase,
    title: command ?? (isFile && typeof input?.file_path === 'string' ? `${name} ${input.file_path}` : toolTitle(name, input)),
    ...(detail ? { detail } : {}),
  };
}
