import os from 'node:os';
import process from 'node:process';
import { SignedOutError, type Api } from '../api.js';
import { CliError, EXIT, bytes, table, type Output } from '../util.js';
import { VERSION } from '../version.js';
import { decider } from './personal.js';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_CAPS, startRelay, type RelayEvent } from '../../relay/tunnel.mjs';
import { configDir } from '../config.js';
import { login, logout } from './auth.js';
import { installService, realServiceHost, serviceArgs, ServiceError, uninstallService, type ServiceHost } from '../relay-service.js';

export const RELAY_HELP = `  relay                                  Route your agents' browsing through this computer, until Ctrl-C:
                                         sites see this computer's address for their browsing, so their actions look like yours
        [--name <label>]                 … shown to you and in tavya (default: this computer's name)
        [--allow-lan <host[:port]>]…     … also reach this LAN host (refused otherwise, like every private address)
        [--max-connections N] [--max-mbps N] [--daily-gb N]   … limits (${DEFAULT_CAPS.maxConnections}, ${DEFAULT_CAPS.mbps} Mbit/s, ${DEFAULT_CAPS.dailyGb} GB a day)
  relay --install [--name …] [--allow-lan …]   Keep it running on this computer as a service (systemd, launchd): for an
                                         always-on machine. Laptops sleep with the lid shut; with both on, a task keeps the computer it began on
  relay --uninstall                      Stop and remove that service, and its sign-in
  relay status | log                     Whether your relay is online, and which task reached which host
  relay share [--visible org|private] [--own allow|ask] [--decides me|authorizer] [--unshare <user id>]
`;

/** `tavya relay …` (wiki features/browsing-relay). */
export async function relay(api: Api, args: string[], out: Output, flags: Record<string, any>): Promise<number> {
  const [sub] = args;
  if (sub === 'status') return status(api, out);
  if (sub === 'log') return log(api, out);
  if (sub === 'share') return share(api, out, flags);
  if (sub) throw new CliError(`unknown relay command "${sub}"\n${RELAY_HELP}`, EXIT.usage);
  if (flags.install) return install(api.server, out, flags);
  if (flags.uninstall) return uninstall(api.server, out);
  return run(api, out, flags);
}

/** The service's own sign-in lives here: a file only its owner reads, never the keychain (locked while nobody is logged in). */
export const serviceConfigDir = () => path.join(configDir(), 'relay-service');

/** Sign in as the service and write its unit (or agent), then start it. */
export async function install(server: string, out: Output, flags: Record<string, any>, host: ServiceHost = realServiceHost(),
  signIn: (dir: string) => Promise<void> = () => login(server, quiet(out), { name: `tavya relay on ${os.hostname()}`, browser: flags.browser !== false }),
  script = process.argv[1] ? fs.realpathSync(process.argv[1]) : ''): Promise<number> {
  if (!script) throw new CliError('cannot tell where this tavya is installed', EXIT.failed);
  const dir = serviceConfigDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  process.stderr.write('Sign in for the service (it keeps its own sign-in, which you can revoke on its own):\n');
  await asService(dir, () => signIn(dir));
  try {
    const { file, notes } = installService(host, { node: process.execPath, script, args: serviceArgs(flags), server, configDir: dir, home: host.home });
    out.result({ installed: file, notes }, [`Installed ${file}: your agents’ browsing can go through this computer whenever it is on.`, ...notes].join('\n'));
    return 0;
  } catch (error) {
    if (error instanceof ServiceError) throw new CliError(error.message, EXIT.failed);
    throw error;
  }
}

export async function uninstall(server: string, out: Output, host: ServiceHost = realServiceHost()): Promise<number> {
  let result;
  try { result = uninstallService(host); } catch (error) {
    if (error instanceof ServiceError) throw new CliError(error.message, EXIT.failed);
    throw error;
  }
  const dir = serviceConfigDir();
  if (fs.existsSync(dir)) {
    await asService(dir, () => logout(server, quiet(out))).catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  out.result(result, result.removed ? `Removed ${result.file}; the service’s sign-in is revoked.` : 'No relay service was installed here.');
  return 0;
}

/** Run with the service's sign-in (its directory, no keychain). */
async function asService<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const saved = { dir: process.env.TAVYA_CONFIG_DIR, keychain: process.env.TAVYA_NO_KEYCHAIN };
  process.env.TAVYA_CONFIG_DIR = dir;
  process.env.TAVYA_NO_KEYCHAIN = '1';
  try { return await work(); } finally {
    if (saved.dir === undefined) delete process.env.TAVYA_CONFIG_DIR; else process.env.TAVYA_CONFIG_DIR = saved.dir;
    if (saved.keychain === undefined) delete process.env.TAVYA_NO_KEYCHAIN; else process.env.TAVYA_NO_KEYCHAIN = saved.keychain;
  }
}
const quiet = (out: Output): Output => ({ ...out, result: () => undefined } as Output);

const number = (value: unknown, name: string) => {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new CliError(`--${name} must be a positive number`, EXIT.usage);
  return n;
};
const clock = (at = Date.now()) => new Date(at).toTimeString().slice(0, 5);
const taskName = (task?: { num?: number | null; id?: string }) => task?.num != null ? `#${task.num}` : task?.id ?? 'a task';

async function run(api: Api, out: Output, flags: Record<string, any>): Promise<number> {
  await api.token(); // signed in, and fresh, before anything is shown
  const url = new URL('/ws/relay', api.server);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const label = String(flags.name ?? os.hostname()).slice(0, 80);
  const caps = { maxConnections: number(flags['max-connections'], 'max-connections'), mbps: number(flags['max-mbps'], 'max-mbps'),
    dailyGb: number(flags['daily-gb'], 'daily-gb') };
  const lan = [flags['allow-lan'] ?? []].flat().map(String);
  const print = (value: Record<string, unknown>, text: string) => {
    if (out.json) process.stdout.write(`${JSON.stringify(value)}\n`); else if (!out.quiet) process.stderr.write(`${text}\n`);
  };
  let finished: ((code: number) => void) | undefined;
  const done = new Promise<number>((resolve) => { finished = resolve; });
  // Installed as a service: it waits out a refused sign-in instead of exiting (the person signs it in again, or uninstalls it).
  const service = Boolean(flags.service);
  let retry: NodeJS.Timeout | undefined;
  const handle = startRelay({
    url: url.href, label, version: `cli ${VERSION}${service ? ' service' : ''}`, lan, service,
    caps: Object.fromEntries(Object.entries(caps).filter(([, v]) => v !== undefined)),
    headers: async ({ renew = false } = {}) => {
      try { return { authorization: `Bearer ${renew ? await api.renewToken() : await api.token()}` }; } catch (error) {
        // The sign-in is gone (its renewal was refused): the relay stops and says why.
        if (error instanceof SignedOutError) throw Object.assign(new Error(signedOutText(error.reason)), { refused: true, reason: signedOutReason(error.reason) });
        throw error;
      }
    },
    onEvent: (event: RelayEvent) => {
      if (event.type === 'status') {
        const words: Record<string, string> = {
          connecting: event.detail === 'renewing the sign-in' ? 'Renewing the sign-in and reconnecting…' : 'Connecting to tavya…',
          online: `Routing your agents’ browsing through this computer (“${label}”). Ctrl-C stops.`,
          offline: `Offline: ${event.detail}`,
          replaced: event.detail,
          refused: event.detail,
          stopped: 'Stopped. Tasks browse through their own computers again.',
        };
        print(event, `${clock()}  ${words[event.status] ?? event.status}`);
        if (event.status === 'refused' && !out.json && !out.quiet) process.stderr.write(`       ${refusedHint(event.reason, service)}\n`);
        if (event.status === 'replaced') finished?.(0);
        if (event.status === 'refused' && !service) finished?.(EXIT.auth);
        if (event.status === 'refused' && service) { clearTimeout(retry); retry = setTimeout(() => handle.reconnect(), 5 * 60_000); }
      } else if (event.type === 'open') {
        // Which task reaches which host, as it happens (never a path or what it carries).
        print(event, `${clock()}  ${taskName(event.task)}  ${event.host}`);
      } else if (event.type === 'close' && (event.outcome === 'refused' || event.outcome === 'failed')) {
        print(event, `${clock()}  ${taskName(event.task)}  ${event.host}  ${event.outcome}: ${event.message}`);
      } else if (event.type === 'close' && out.json) print(event, '');
    },
  });
  const stop = () => { handle.stop(); finished?.(0); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (lan.length && !out.json) process.stderr.write(`LAN hosts it may reach: ${lan.join(', ')}\n`);
  // The relay's own timers do not hold a process (an app embeds it): while it is offline between attempts nothing
  // else would, and `tavya relay` used to exit silently on any lost connection (a tavya restart, a network drop).
  const keepAlive = setInterval(() => {}, 60 * 60_000);
  const code = await done;
  clearInterval(keepAlive);
  clearTimeout(retry);
  handle.stop();
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
  return code;
}

/** Why the sign-in's renewal was refused, as the relay's last line (the server's words, made a sentence). */
export function signedOutText(reason: string): string {
  const words = reason.trim().replace(/[.;]+$/, '');
  return `Stopped: ${words ? words[0]!.toLowerCase() + words.slice(1) : 'this computer’s sign-in to tavya ended'}.`;
}
const signedOutReason = (reason: string) => /account was closed/i.test(reason) ? 'account-closed' : 'revoked';

/** What to do after a refused relay stops: sign in again (unless the account is gone). */
export function refusedHint(reason: string | undefined, service: boolean): string {
  if (reason === 'account-closed') return 'Nothing more can run on this account.';
  return service ? 'Sign the service in again: `tavya relay --install` (it retries every 5 minutes meanwhile).'
    : 'To route your agents’ browsing through this computer again: `tavya login`, then `tavya relay`.';
}

interface RelayView {
  relay: { online: boolean; label?: string; version?: string; since?: number; connections?: number; caps?: Record<string, number>;
    computers?: Array<{ label: string; version: string; since: number; service: boolean; connections: number }>;
    tasks?: Array<{ taskNum?: number; taskId: string; host: string }> };
  sharing: { visibility: string; ownTasks: string; decides: string; people?: Record<string, string> };
  log: Array<{ taskId: string; taskNum?: number; taskTitle?: string; host: string; connections: number; bytes: number; refused?: number; last: number }>;
  requests: Array<{ id: string; taskNum?: number; requester?: string; why?: string }>;
}

async function status(api: Api, out: Output): Promise<number> {
  const view = await api.request<RelayView>('GET', '/api/user/relay');
  const r = view.relay;
  const lines = [
    ...(r.online ? (r.computers?.length ? r.computers : [{ label: r.label!, version: r.version ?? '', since: r.since!, service: false, connections: r.connections ?? 0 }])
      .map((c) => `Online: “${c.label}” (${c.version}${c.service ? ', installed' : ''}) since ${new Date(c.since).toLocaleString()}, ${c.connections} connections now`)
      : ['Offline: no computer is routing your agents’ browsing. On a computer that stays on: tavya relay --install']),
    `Serves: ${view.sharing.ownTasks === 'allow' ? 'your own tasks' : 'your own tasks, once you allow each'}${view.sharing.visibility === 'organization' ? '; others may ask' : ''}`,
    ...view.requests.map((q) => `Asks: ${q.requester ?? 'someone'}’s task ${q.taskNum != null ? `#${q.taskNum}` : ''} (${q.id})${q.why ? ` — ${q.why}` : ''}`),
  ];
  out.result(view, lines.join('\n'));
  return 0;
}

async function log(api: Api, out: Output): Promise<number> {
  const view = await api.request<RelayView>('GET', '/api/user/relay');
  const rows = view.log.map((row) => [new Date(row.last).toLocaleString(), row.taskNum != null ? `#${row.taskNum}` : row.taskId, row.host,
    String(row.connections), bytes(row.bytes), row.refused ? `${row.refused} refused` : '']);
  out.result(view.log, rows.length ? table([['Last', 'Task', 'Host', 'Connections', 'Data', ''], ...rows]) : 'No task has browsed through your computer.');
  return 0;
}

async function share(api: Api, out: Output, flags: Record<string, any>): Promise<number> {
  const current = (await api.request<RelayView>('GET', '/api/user/relay')).sharing;
  const sharing: Record<string, unknown> = {};
  if (flags.visible) sharing.visibility = flags.visible === 'org' ? 'organization' : flags.visible;
  if (flags.own) sharing.ownTasks = flags.own;
  if (flags.decides) sharing.decides = decider(String(flags.decides));
  if (flags.unshare) { const people = { ...current.people }; delete people[String(flags.unshare)]; sharing.people = people; }
  if (!Object.keys(sharing).length) throw new CliError('say what to change: --visible, --own, --decides or --unshare', EXIT.usage);
  const view = await api.request<RelayView>('PATCH', '/api/user/relay', { sharing });
  out.result(view.sharing, `Visible: ${view.sharing.visibility}; own tasks: ${view.sharing.ownTasks}; decides: ${view.sharing.decides === 'avatar' ? 'your Authorizer' : view.sharing.decides}`);
  return 0;
}
