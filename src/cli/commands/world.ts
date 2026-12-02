import process from 'node:process';
import type { Api } from '../api.js';
import { CliError, EXIT, type Output } from '../util.js';
import { openUrl } from './tasks.js';

/** Run one command in the task's cloud world, streaming its output; exits
 * with the command's exit code. For an interactive shell use `tavya attach`. */
export async function exec(api: Api, taskId: string, argv: string[], out: Output, cwd?: string): Promise<number> {
  if (!argv.length) throw new CliError('usage: tavya exec [<task>] -- <command> [args…]', EXIT.usage);
  const command = argv.length === 1 ? argv[0]! : argv.map((part) => /^[A-Za-z0-9_./:@%+=,-]+$/.test(part) ? part : `'${part.replace(/'/g, `'\\''`)}'`).join(' ');
  const response = await api.request<Response>('POST', `/api/tasks/${encodeURIComponent(taskId)}/exec`, { command, ...(cwd ? { cwd } : {}) }, { raw: true });
  if (!response.body) throw new CliError('the server sent no output');
  const decoder = new TextDecoder();
  let pending = '';
  let code: number | null = null;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split('\n'); pending = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const frame = JSON.parse(line) as { type: string; data?: string; code?: number | null; error?: string };
      if (frame.type === 'output' && frame.data) (out.json ? process.stderr : process.stdout).write(frame.data);
      else if (frame.type === 'error') throw new CliError(frame.error ?? 'the command failed to start');
      else if (frame.type === 'exit') code = frame.code ?? null;
    }
  }
  if (out.json) out.result({ code });
  return code ?? 1;
}

interface DiagnosticLog { file: string; bytes: number; modifiedAt: number; truncated: boolean; lines: string[]; agent?: string; legacy?: boolean }
interface AgentDiagnostics {
  world: { id: string; kind: string }; readAt: number; bootId?: string; homesFound: number;
  memoryGuard?: { running: boolean; log?: DiagnosticLog };
  homes: Array<{ path: string; provider: string; counts: { processes: number; startupJournals: number; stderr: number };
    processes: Array<{ file: string; agent?: string; legacy?: boolean; pid?: number; launchedAt?: number; sameBoot?: boolean; running: boolean }>;
    startupJournals: Array<{ file: string; modifiedAt: number; truncated: boolean; omitted?: number;
      entries: Array<{ phase: string; pid?: number; at?: number; exitCode?: number | null; code?: string; child?: number }> }>;
    stderr: DiagnosticLog[] }>;
}

/** What the task's agents left in its running world (startup journals,
 * process records, stderr and memory-guard tails), read-only: the first look
 * before `tavya exec`, and all it needs is diagnostic:read. */
export async function diagnose(api: Api, taskId: string, out: Output): Promise<void> {
  const report = await api.get<AgentDiagnostics>(`/api/tasks/${encodeURIComponent(taskId)}/agent-diagnostics`);
  out.result(report, diagnosticsText(report));
}

export function diagnosticsText(report: AgentDiagnostics): string {
  const time = (ms?: number) => ms ? new Date(ms).toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z') : '?';
  const clock = (seconds?: number) => seconds ? new Date(seconds * 1000).toISOString().slice(11, 19) : '        ';
  const tail = (log: DiagnosticLog, indent: string) => [
    ...(log.truncated ? [`${indent}…`] : []), ...(log.lines.length ? log.lines.map((line) => `${indent}${line}`) : [`${indent}(empty)`])];
  const lines = [`World ${report.world.kind} ${report.world.id} · boot ${report.bootId ?? 'unknown'} · read ${time(report.readAt)}`];
  if (report.memoryGuard) {
    lines.push('', `Memory guard: ${report.memoryGuard.running ? 'running' : 'not running'}`);
    if (report.memoryGuard.log) lines.push(...tail(report.memoryGuard.log, '  '));
  }
  if (!report.homes.length) lines.push('', 'No agent homes in this world.');
  for (const home of report.homes) {
    lines.push('', `${home.provider}  ${home.path}`);
    const more = (shown: number, total: number) => total > shown ? ` (newest ${shown} of ${total})` : '';
    lines.push(`  Processes${more(home.processes.length, home.counts.processes)}`);
    if (!home.processes.length) lines.push('    none recorded');
    for (const record of home.processes)
      lines.push(`    ${record.agent ?? (record.legacy ? 'shared record (older release)' : record.file)}  pid ${record.pid ?? '?'}  `
        + `launched ${time(record.launchedAt)}  ${record.running ? 'running' : record.sameBoot === false ? 'stopped (earlier boot)' : 'stopped'}`);
    lines.push(`  Startup journals${more(home.startupJournals.length, home.counts.startupJournals)}`);
    for (const journal of home.startupJournals) {
      lines.push(`    ${journal.file}  ${time(journal.modifiedAt)}${journal.truncated ? '  (tail)' : ''}`);
      for (const entry of journal.entries)
        lines.push(`      ${clock(entry.at)}  ${entry.phase}${entry.pid ? `  pid ${entry.pid}` : ''}${entry.child ? `  child ${entry.child}` : ''}`
          + `${entry.exitCode !== undefined ? `  exit ${entry.exitCode}` : ''}${entry.code ? `  ${entry.code}` : ''}`);
      if (journal.omitted) lines.push(`      (${journal.omitted} unrecognised ${journal.omitted === 1 ? 'line' : 'lines'} left out)`);
    }
    lines.push(`  stderr${more(home.stderr.length, home.counts.stderr)}`);
    for (const log of home.stderr) {
      lines.push(`    ${log.agent ?? (log.legacy ? 'shared log (older release)' : log.file)}  ${log.bytes} B  ${time(log.modifiedAt)}`);
      lines.push(...tail(log, '      '));
    }
  }
  if (report.homesFound > report.homes.length) lines.push('', `${report.homesFound - report.homes.length} older agent homes not shown.`);
  return lines.join('\n');
}

interface ReviewAction { label?: string; server?: boolean; openUrls?: string[] }

/** Open a port of the task's world: one a review action declared (the same
 * rule as the console's Preview). */
export async function preview(api: Api, taskId: string, out: Output, port?: string) {
  let chosen = port ? Number(port) : undefined;
  if (!chosen) {
    const view = await api.get<{ reviewInfo?: { actions?: ReviewAction[] }; lastView?: { reviewInfo?: { actions?: ReviewAction[] } } }>(
      `/api/tasks/${encodeURIComponent(taskId)}`);
    const actions = (view.reviewInfo ?? view.lastView?.reviewInfo)?.actions ?? [];
    // The ports the server accepts (reviewPorts in src/gateway/server.ts): loopback URLs a review action opens.
    const ports = [...new Set(actions.flatMap((action) => (action.openUrls ?? []).map((value) => {
      try {
        const url = new URL(value);
        return ['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]'].includes(url.hostname) ? Number(url.port || (url.protocol === 'https:' ? 443 : 80)) : 0;
      } catch { return 0; }
    })).filter((value) => value > 0))];
    if (ports.length !== 1) throw new CliError(ports.length ? `the task serves ${ports.join(', ')}; choose one with --port` : 'the task declares no preview port; start its server from Review first', EXIT.usage);
    chosen = ports[0]!;
  }
  const lease = await api.post<{ id: string; url: string; expiresAt: number }>(`/api/tasks/${encodeURIComponent(taskId)}/preview-leases`, { port: chosen });
  const url = new URL(lease.url, api.server).toString();
  openUrl(url);
  out.result({ ...lease, url }, url);
}
