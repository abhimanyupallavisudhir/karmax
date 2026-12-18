import fs from 'node:fs';
import { isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';

function canonical(address: string): string | undefined {
  if (isIP(address) === 4) return address;
  if (isIP(address) !== 6 || address.includes('%')) return undefined;
  const normalized = new URL(`http://[${address}]`).hostname.slice(1, -1);
  const [left, right] = normalized.split('::');
  const head = left ? left.split(':') : [];
  const tail = right ? right.split(':') : [];
  const parts = right === undefined ? head : [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail];
  if (parts.slice(0, 5).every(part => part === '0') && parts[5] === 'ffff') {
    const bytes = parts.slice(6).flatMap(part => [parseInt(part, 16) >> 8, parseInt(part, 16) & 255]);
    return bytes.join('.');
  }
  return parts.map(part => part.padStart(4, '0')).join(':');
}

/** The IPv4 default gateway in a Linux route table (`/proc/net/route`: little-endian
 *  hex, flag 0x2 marks a gateway route); the lowest metric wins. */
export function defaultGateway(routeTable: string): string | undefined {
  let best: { gateway: string; metric: number } | undefined;
  for (const line of routeTable.split('\n').slice(1)) {
    const [, destination, gateway, flags, , , metric] = line.trim().split(/\s+/);
    if (destination !== '00000000' || !gateway || !/^[0-9A-Fa-f]{8}$/.test(gateway) || !(parseInt(flags ?? '0', 16) & 0x2)) continue;
    const address = [6, 4, 2, 0].map((at) => parseInt(gateway.slice(at, at + 2), 16)).join('.');
    if (!best || Number(metric) < best.metric) best = { gateway: address, metric: Number(metric) };
  }
  return best?.gateway;
}

/** The one peer whose X-Forwarded-For is believed: an exact address, or `gateway`,
 *  this container's bridge gateway. Host-network Caddy reaches the app's loopback
 *  port from there, and so does nothing else, without pinning a subnet. */
export function resolveTrustedProxy(value: string, readRouteTable = () => fs.readFileSync('/proc/net/route', 'utf8')): string | undefined {
  if (value !== 'gateway') return canonical(value);
  try { return defaultGateway(readRouteTable()); } catch { return undefined; }
}

let trustedProxy: { value: string; address: string | undefined } | undefined;
function currentTrustedProxy(): string | undefined {
  const value = process.env.KARMAX_TRUSTED_PROXY_IP ?? '';
  if (trustedProxy?.value !== value) {
    trustedProxy = { value, address: resolveTrustedProxy(value) };
    if (value && !trustedProxy.address)
      console.warn(`[gateway] KARMAX_TRUSTED_PROXY_IP=${value} names no usable address; forwarded client addresses are ignored`);
  }
  return trustedProxy.address;
}

/** Caddy overwrites XFF with one peer address; no implicit trust of a subnet or hosted mode. */
export function clientAddress(req: IncomingMessage): string {
  const peer = canonical(req.socket.remoteAddress ?? '');
  const trusted = currentTrustedProxy();
  const forwarded = req.headers['x-forwarded-for'];
  const address = peer && trusted === peer && typeof forwarded === 'string'
    ? canonical(forwarded.trim()) ?? peer : peer;
  return address?.includes(':') ? `${address.split(':').slice(0, 4).join(':')}::/64` : address ?? 'unknown';
}

/** The console's own files, as the edge lists them (deploy/Caddyfile, karmax_static;
 *  a trailing or middle `*` as in Caddy's path matcher). One by one, never by
 *  extension, and no video: a budget this large is for small, cacheable files.
 *  Attachments are content-addressed and cached for a year. */
export const STATIC_PATHS = ['/app.js', '/task-title.js', '/recipients.js', '/markdown.js', '/file-view.js', '/selection-share.js', '/shared-files.js', '/resumable-upload.js', '/offline-files.js', '/site.js', '/totp-qr.js', '/release-check.js',
  '/register-service-worker.js', '/service-worker.js', '/shared-conversation.js', '/styles.css', '/shared-conversation.css', '/app.webmanifest',
  '/social-card.png', '/brand/*', '/fonts/*', '/vendor/*', '/media/*.jpg', '/media/badges/*', '/media/download/*', '/media/landing/*', '/api/attachments/*'];
const STATIC_PATTERNS = STATIC_PATHS.map((path) => new RegExp(`^${path.replace(/[.]/g, '\\.').replace(/\*$/, '.*').replace(/\*(?=\\)/, '[^/]*')}$`));
export function isStaticRequest(method: string | undefined, pathname: string): boolean {
  return (method === 'GET' || method === 'HEAD') && STATIC_PATTERNS.some((pattern) => pattern.test(pathname));
}

/** The edge's `static` zone. */
export const STATIC_REQUESTS_PER_MINUTE = 3000;
/** The edge's `api` zone (deploy/Caddyfile). */
export const EDGE_REQUESTS_PER_MINUTE = 1800;

/** A second bound groups IPv6 privacy addresses which the edge meters individually.
 *  A single address already gets exactly these budgets from Caddy's zones. */
export class ClientRequestLimits {
  private buckets = new Map<string, { count: number; until: number }>();
  private sweepAt = 0;

  allow(address: string, pathname: string, now = Date.now()): boolean {
    return !this.exceeded(address, pathname, now);
  }

  /** Counts the request; the zone it exceeds, if any, and the seconds until that lifts. */
  exceeded(address: string, pathname: string, now = Date.now(), method = 'GET'): { zone: string; retryAfter: number } | undefined {
    if (!address.endsWith('::/64')) return undefined;
    if (now >= this.sweepAt) {
      for (const [key, value] of this.buckets) if (value.until <= now) this.buckets.delete(key);
      this.sweepAt = now + 60_000;
    }
    const zones: Array<[string, number, number]> = [isStaticRequest(method, pathname)
      ? ['static', STATIC_REQUESTS_PER_MINUTE, 60_000] : ['api', EDGE_REQUESTS_PER_MINUTE, 60_000]];
    if (pathname === '/api/signup' || pathname === '/api/setup') zones.push(['signup', 10, 3_600_000]);
    if (pathname === '/api/login' || pathname.startsWith('/api/auth/') || pathname === '/api/invitations/accept')
      zones.push(['auth', 30, 60_000]);
    for (const [zone, max, window] of zones) {
      const key = `${zone}:${address}`;
      let bucket = this.buckets.get(key);
      if (!bucket || bucket.until <= now) {
        if (!bucket && this.buckets.size >= 100_000) return { zone, retryAfter: 60 };
        bucket = { count: 0, until: now + window };
        this.buckets.set(key, bucket);
      }
      if (++bucket.count > max) return { zone, retryAfter: Math.ceil((bucket.until - now) / 1000) };
    }
    return undefined;
  }
}
