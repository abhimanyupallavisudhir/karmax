import type http from 'node:http';
import { IdentityRequirementError, personDecides, type CallerIdentity } from '../platform/identity.js';
import { SmsCodes, SmsCodesError } from '../platform/sms-codes.js';
import { appLinkSettings } from '../platform/app-links.js';
import type { Store } from '../store/db.js';

/**
 * Codes texted to a person's phone (wiki features/sms-codes, task #1855):
 *
 * - `POST /api/sms` — the phone's one call: `Authorization: Bearer tvs_…`
 *   (the Android app), or `POST /api/sms/tvs_…` (the iPhone Shortcut's one
 *   pasted link), with `{text, from?}`. Answers 204 whatever became of the text (the phone learns
 *   nothing: its token reads nothing), 401 for a token that is not a live
 *   phone's, 429 past SMS_PER_MINUTE.
 * - `/api/user/sms…` — the person's own setup, from their browser or the app:
 *   `GET` (their phones, the codes waiting for a tap, the forwarded-codes log,
 *   the iPhone Shortcut's link), `POST /devices` (a phone and its token, shown
 *   once), `DELETE /devices/:id`, `POST /devices/:id/test`,
 *   `POST /offers/:id/use` and `/offers/:id/filled` (a tap on a waiting code).
 *   Only the person, present: an agent never sets up or reads their texts.
 */
export const SMS_PATH = '/api/sms';
const SMS_BODY_MAX = 16 * 1024;

/** Route → capability for the gateway's table: the person's own, checked in the handler. */
export function smsRouteCapability(p: string): 'none' | undefined {
  return p === '/api/user/sms' || p.startsWith('/api/user/sms/') ? 'none' : undefined;
}

type Json = (res: http.ServerResponse, status: number, body: unknown, headers?: Record<string, string>) => void;

export class SmsRoutes {
  constructor(private readonly deps: { store: Store; codes: SmsCodes; json: Json; body(req: http.IncomingMessage): Promise<any> }) {}

  /** `POST /api/sms`, before any session is read: the phone has none. */
  async handlePublic(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
    // The token in a header, or as the link's last part: the iPhone Shortcut is given one link to paste, as an
    // incoming webhook's URL is its credential (its power is the same: submit, never read).
    const inPath = url.pathname.startsWith(`${SMS_PATH}/`) ? url.pathname.slice(SMS_PATH.length + 1) : undefined;
    if (url.pathname !== SMS_PATH && inPath === undefined) return false;
    const { json } = this.deps;
    if (req.method !== 'POST') { json(res, 405, { error: 'POST a text' }, { allow: 'POST' }); return true; }
    const bearer = inPath ?? /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''))?.[1];
    const device = bearer ? await this.deps.codes.device(bearer) : undefined;
    if (!device) { json(res, 401, { error: 'Not a phone of yours: set it up again in tavya' }); return true; }
    if (!this.deps.codes.allow(device)) { json(res, 429, { error: 'Too many texts' }, { 'retry-after': '60' }); return true; }
    const raw = await readText(req, SMS_BODY_MAX);
    if (raw === undefined) { json(res, 413, { error: 'A text is at most 16 KB' }); return true; }
    const sms = parseSms(raw, String(req.headers['content-type'] ?? ''));
    if (!sms) { json(res, 400, { error: 'Send {"text": "…", "from": "…"}' }); return true; }
    await this.deps.codes.receive(device, sms);
    res.writeHead(204, { 'cache-control': 'no-store' });
    res.end();
    return true;
  }

  /** The person's own routes, once the gateway authenticated the request. */
  async handleApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL, identity: CallerIdentity): Promise<boolean> {
    const p = url.pathname, method = req.method ?? 'GET';
    if (!smsRouteCapability(p)) return false;
    const { json, codes } = this.deps;
    try {
      // The person themself, in their browser or the app (personDecides): a CLI, an MCP client or an agent never.
      if (!personDecides(identity)) throw new IdentityRequirementError('deciding-person', 'Set up your phone from tavya in your browser or the app');
      const userId = identity.humanSubject!.userId;
      if (p === '/api/user/sms' && method === 'GET') {
        const [devices, offers, log, links] = await Promise.all([codes.devices(userId), codes.offers(userId), codes.log(userId), appLinkSettings(this.deps.store)]);
        json(res, 200, { devices, offers, log, ...(links.smsShortcutUrl ? { shortcutUrl: links.smsShortcutUrl } : {}) }, { 'cache-control': 'no-store' });
        return true;
      }
      if (p === '/api/user/sms/devices' && method === 'POST') {
        const body = await this.deps.body(req);
        json(res, 201, await codes.addDevice(userId, { platform: body?.platform, name: body?.name }), { 'cache-control': 'no-store' });
        return true;
      }
      const device = p.match(/^\/api\/user\/sms\/devices\/([^/]+)(\/test)?$/);
      if (device && !device[2] && method === 'DELETE') {
        const removed = await codes.removeDevice(userId, decodeURIComponent(device[1]!));
        json(res, removed ? 200 : 404, removed ? { removed: true } : { error: 'no such phone of yours' });
        return true;
      }
      if (device?.[2] && method === 'POST') {
        json(res, 200, { test: await codes.startTest(userId, decodeURIComponent(device[1]!)) });
        return true;
      }
      const offer = p.match(/^\/api\/user\/sms\/offers\/([^/]+)\/(use|filled)$/);
      if (offer && method === 'POST') {
        const body = await this.deps.body(req);
        const choice = { taskId: body?.taskId, item: body?.item };
        if (offer[2] === 'use') json(res, 200, await codes.useOffer(userId, decodeURIComponent(offer[1]!), choice));
        else { await codes.offerFilled(userId, decodeURIComponent(offer[1]!), choice); json(res, 200, { filled: true }); }
        return true;
      }
      json(res, 404, { error: 'not found' });
      return true;
    } catch (error) {
      if (error instanceof SmsCodesError) { json(res, error.status, { error: error.message }); return true; }
      if (error instanceof IdentityRequirementError) { json(res, error.status, { error: error.message }); return true; }
      throw error;
    }
  }
}

/** The text a phone sent: JSON `{text, from}` (`message`/`body` and `sender` too, as Shortcuts and SMS apps name them), or plain text. */
export function parseSms(raw: string, contentType: string): { text: string; from?: string } | undefined {
  if (/json/i.test(contentType) || /^\s*\{/.test(raw)) {
    let body: any;
    try { body = JSON.parse(raw); } catch { return undefined; }
    const text = [body?.text, body?.message, body?.body, body?.content].find((value) => typeof value === 'string');
    if (typeof text !== 'string') return undefined;
    const from = [body?.from, body?.sender].find((value) => typeof value === 'string' && value.trim());
    return { text, ...(from ? { from: String(from).trim().slice(0, 120) } : {}) };
  }
  if (/x-www-form-urlencoded/i.test(contentType)) {
    const form = new URLSearchParams(raw);
    const text = form.get('text') ?? form.get('message') ?? form.get('body');
    const from = form.get('from') ?? form.get('sender');
    return text === null ? undefined : { text, ...(from?.trim() ? { from: from.trim().slice(0, 120) } : {}) };
  }
  return raw.trim() ? { text: raw } : undefined;
}

async function readText(req: http.IncomingMessage, max: number): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}
