import os from 'node:os';
import process from 'node:process';
import type { Api } from '../api.js';
import { CliError, EXIT, bytes, table, type Output } from '../util.js';
import { VERSION } from '../version.js';
import { decider } from './personal.js';
import { DEFAULT_CAPS, startRelay, type RelayEvent } from '../../relay/tunnel.mjs';

export const RELAY_HELP = `  relay                                  Route your agents' browsing through this computer, until Ctrl-C:
                                         sites see this computer's address for their browsing, so their actions look like yours
        [--name <label>]                 … shown to you and in tavya (default: this computer's name)
        [--allow-lan <host[:port]>]…     … also reach this LAN host (refused otherwise, like every private address)
        [--max-connections N] [--max-mbps N] [--daily-gb N]   … limits (${DEFAULT_CAPS.maxConnections}, ${DEFAULT_CAPS.mbps} Mbit/s, ${DEFAULT_CAPS.dailyGb} GB a day)
  relay status | log                     Whether your relay is online, and which task reached which host
  relay share [--visible org|private] [--own allow|ask] [--decides me|authorized-agent] [--unshare <user id>]
`;

/** `tavya relay …` (wiki features/browsing-relay). */
export async function relay(api: Api, args: string[], out: Output, flags: Record<string, any>): Promise<number> {
  const [sub] = args;
  if (sub === 'status') return status(api, out);
  if (sub === 'log') return log(api, out);
  if (sub === 'share') return share(api, out, flags);
  if (sub) throw new CliError(`unknown relay command "${sub}"\n${RELAY_HELP}`, EXIT.usage);
  return run(api, out, flags);
}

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
  const handle = startRelay({
    url: url.href, label, version: `cli ${VERSION}`, lan,
    caps: Object.fromEntries(Object.entries(caps).filter(([, v]) => v !== undefined)),
    headers: async () => ({ authorization: `Bearer ${await api.token()}` }),
    onEvent: (event: RelayEvent) => {
      if (event.type === 'status') {
        const words: Record<string, string> = {
          connecting: 'Connecting to tavya…',
          online: `Routing your agents’ browsing through this computer (“${label}”). Ctrl-C stops.`,
          offline: `Offline: ${event.detail}`,
          replaced: event.detail,
          refused: event.detail,
          stopped: 'Stopped. Tasks browse through their own computers again.',
        };
        print(event, `${clock()}  ${words[event.status] ?? event.status}`);
        if (event.status === 'replaced') finished?.(0);
        if (event.status === 'refused') finished?.(EXIT.auth);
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
  const code = await done;
  handle.stop();
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
  return code;
}

interface RelayView {
  relay: { online: boolean; label?: string; version?: string; since?: number; connections?: number; caps?: Record<string, number>;
    tasks?: Array<{ taskNum?: number; taskId: string; host: string }> };
  sharing: { visibility: string; ownTasks: string; decides: string; people?: Record<string, string> };
  log: Array<{ taskId: string; taskNum?: number; taskTitle?: string; host: string; connections: number; bytes: number; refused?: number; last: number }>;
  requests: Array<{ id: string; taskNum?: number; requester?: string; why?: string }>;
}

async function status(api: Api, out: Output): Promise<number> {
  const view = await api.request<RelayView>('GET', '/api/user/relay');
  const r = view.relay;
  const lines = [
    r.online ? `Online: “${r.label}” (${r.version ?? ''}) since ${new Date(r.since!).toLocaleString()}, ${r.connections ?? 0} connections now` : 'Offline: no computer is routing your agents’ browsing.',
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
  out.result(view.sharing, `Visible: ${view.sharing.visibility}; own tasks: ${view.sharing.ownTasks}; decides: ${view.sharing.decides === 'avatar' ? 'your authorized agent' : view.sharing.decides}`);
  return 0;
}
