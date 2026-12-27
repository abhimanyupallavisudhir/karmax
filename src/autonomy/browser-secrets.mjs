/**
 * Secrets tavya types into a task's browser (a vault password through
 * fill_credential, a card number through fill_payment_card) never come back
 * to the agent through its browser tools (wiki features/browser-secret-redaction).
 *
 * The fill keeps the value out of the agent's context, but the page then
 * uses it: a form POST carries it in its body (`password=…`), a GET form in
 * its URL, a script may log it. chrome-devtools-mcp returns all of that as it
 * is (get_network_request, list_network_requests, list_console_messages,
 * evaluate_script…), so a filled password reached the model as soon as the
 * agent looked at the sign-in request (tavya-error c8c5f5dc052d5e08).
 *
 * So every browser-tool result passes through the launcher
 * (chrome-cdp-launcher.mjs), which replaces each value filled into its
 * browser, in each form a page or tool can carry it (`secretForms`), with
 * `[redacted]`. A fill tells the launchers of its browser before typing, over
 * a Unix socket each one listens on in a directory only this user can enter:
 * `/tmp/tavya-browser-<uid>/<port>/<pid>-<random>.sock` (two agents of a task
 * can drive one browser, each through a launcher of its own). The channel only adds values;
 * nothing can read them back from it. A launcher keeps them in memory for its
 * own lifetime.
 *
 * Plain Node built-ins: this file runs in task computers too, shipped beside
 * the launcher and the in-world fill helper (cdp-fill.mjs).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

/** The shortest value worth scrubbing from archived text. */
export const MIN_SECRET_CHARS = 8;
/** The shortest filled value a browser redacts: a password is often shorter than
 * MIN_SECRET_CHARS, and browser output is all that is scrubbed for it. */
export const MIN_BROWSER_SECRET_CHARS = 6;
/** What a redacted value becomes. */
export const REDACTED = '[redacted]';

/**
 * Every form of `value` the scrubber can cheaply recognize: as is; JSON-escaped
 * once (a tool result) and twice (that result inside a JSON transcript line);
 * URL-encoded as `encodeURIComponent` does (a query string) and as an HTML form
 * does (`application/x-www-form-urlencoded`: also `!'()~`, and space as `+`);
 * and base64/base64url at each of the three byte alignments a value can have
 * inside a longer encoded payload (`Authorization: Basic …`, a data URL). For
 * an alignment, only the characters determined by the value's own bits are
 * kept, so the form matches whatever surrounds it. Forms shorter than `min`
 * are dropped.
 */
export function secretForms(value, min = MIN_SECRET_CHARS) {
  const forms = new Set([value]);
  const escaped = JSON.stringify(value).slice(1, -1);
  forms.add(escaped);
  forms.add(JSON.stringify(escaped).slice(1, -1));
  const encoded = encodeURIComponent(value);
  forms.add(encoded);
  forms.add(encoded.replace(/%20/g, '+'));
  forms.add(new URLSearchParams([['', value]]).toString().slice(1));
  const bytes = Buffer.from(value);
  for (let offset = 0; offset < 3; offset++) {
    const base64 = Buffer.concat([Buffer.alloc(offset), bytes]).toString('base64');
    const core = base64.slice(Math.ceil((offset * 8) / 6), Math.floor(((offset + bytes.length) * 8) / 6));
    forms.add(core);
    forms.add(core.replace(/\+/g, '-').replace(/\//g, '_'));
  }
  return [...forms].filter((form) => form.length >= min);
}

const uid = () => (typeof process.getuid === 'function' ? process.getuid() : undefined);

/** Where the launchers of the browser on `port` listen. */
export function redactionDir(port, root = '/tmp') {
  return path.join(root, `tavya-browser-${uid() ?? 'user'}`, String(Number(port)));
}

/** Is `dir` a real directory of this user that no one else may enter or write? */
function private_(dir) {
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && (uid() === undefined || stat.uid === uid()) && (stat.mode & 0o077) === 0;
  } catch { return false; }
}

/** The filled values one launcher redacts, and its socket. */
export class BrowserSecrets {
  constructor(min = MIN_BROWSER_SECRET_CHARS) { this.min = min; this.forms = []; }

  get size() { return this.forms.length; }

  add(values) {
    const next = new Set(this.forms);
    for (const value of values) if (typeof value === 'string' && value.length >= this.min) for (const form of secretForms(value, this.min)) next.add(form);
    // Longest first: a value's form never leaves a fragment another form would have matched whole.
    if (next.size !== this.forms.length) this.forms = [...next].sort((a, b) => b.length - a.length);
  }

  scrub(text) {
    if (typeof text !== 'string' || !this.forms.length) return text;
    for (const form of this.forms) if (text.includes(form)) text = text.split(form).join(REDACTED);
    return text;
  }

  /** `scrub` every string in a parsed MCP message, its shape intact. An image's
   * or audio's bytes are left alone: text cannot be read from them by matching. */
  scrubMessage(value, depth = 0) {
    if (!this.forms.length || depth > 64) return value;
    if (typeof value === 'string') return this.scrub(value);
    if (Array.isArray(value)) return value.map((item) => this.scrubMessage(item, depth + 1));
    if (!value || typeof value !== 'object') return value;
    const media = value.type === 'image' || value.type === 'audio';
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, media && key === 'data' ? item : this.scrubMessage(item, depth + 1)]));
  }

  /** Take values from fills of the browser on `port`. Resolves to a `close`
   * function, or undefined when no private directory can be had (another
   * user's, or a link): the launcher then runs without the channel. */
  async listen(port, root = '/tmp') {
    if (process.platform === 'win32') return undefined;
    const dir = redactionDir(port, root);
    try {
      fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      // One this user made before with a wider mode: narrowed (a link or another's fails the check below).
      for (const own of [path.dirname(dir), dir]) if (fs.lstatSync(own).isDirectory() && fs.lstatSync(own).uid === uid()) fs.chmodSync(own, 0o700);
    } catch { return undefined; }
    if (!private_(path.dirname(dir)) || !private_(dir)) return undefined;
    const file = path.join(dir, `${process.pid}-${crypto.randomBytes(4).toString('hex')}.sock`);
    const server = net.createServer((socket) => {
      let buffered = '';
      socket.setEncoding('utf8');
      socket.on('error', () => socket.destroy());
      socket.on('data', (chunk) => {
        buffered += chunk;
        if (buffered.length > 1024 * 1024) { socket.destroy(); return; }
        let end;
        while ((end = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, end);
          buffered = buffered.slice(end + 1);
          let values;
          try { values = JSON.parse(line)?.secrets; } catch { /* below */ }
          if (!Array.isArray(values)) { socket.end('error\n'); return; }
          this.add(values);
          socket.write('ok\n');
        }
      });
    });
    const listening = await new Promise((resolve) => {
      server.once('error', () => resolve(false));
      server.listen(file, () => resolve(true));
    });
    if (!listening) return undefined;
    server.unref();
    return () => { server.close(); try { fs.unlinkSync(file); } catch { /* gone */ } };
  }
}

/**
 * Tell every launcher of the browser on `port` to redact `values`, before
 * they are typed. Best effort: a browser no launcher of ours drives (the pipe
 * fallback, playwright) has nothing to tell, and a fill never fails for it.
 * Resolves to how many launchers took them.
 */
export async function registerBrowserSecrets(port, values, { root = '/tmp', timeoutMs = 2_000 } = {}) {
  const secrets = values.filter((value) => typeof value === 'string' && value.length >= MIN_BROWSER_SECRET_CHARS);
  if (!secrets.length || process.platform === 'win32') return 0;
  const dir = redactionDir(port, root);
  if (!private_(path.dirname(dir)) || !private_(dir)) return 0;
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.sock')); } catch { return 0; }
  const told = await Promise.all(names.map((name) => new Promise((resolve) => {
    const file = path.join(dir, name);
    const socket = net.connect(file);
    let answer = '';
    const done = (ok) => { clearTimeout(timer); socket.destroy(); resolve(ok); };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify({ secrets })}\n`));
    socket.on('data', (chunk) => { answer += chunk; if (answer.includes('\n')) done(answer.startsWith('ok')); });
    socket.on('error', (error) => {
      // A launcher that exited without closing (killed): its socket answers no one.
      if (error?.code === 'ECONNREFUSED') { try { fs.unlinkSync(file); } catch { /* gone */ } }
      done(false);
    });
  })));
  return told.filter(Boolean).length;
}
