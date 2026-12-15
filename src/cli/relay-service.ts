/**
 * `tavya relay --install` / `--uninstall` (wiki features/browsing-relay §
 * Always-on): the relay as a service of the person's own account, so it runs
 * on an always-on machine with nobody logged in and comes back after a
 * reboot. Laptops sleep with the lid shut; this is the way around that.
 *
 * - Linux: a systemd user unit, and linger, so the user's services start at
 *   boot without a login.
 * - macOS: a launchd agent; it starts at login (with automatic login, after a
 *   reboot too). A LaunchDaemon would need root, and the relay must never run
 *   as root.
 *
 * The service signs in on its own (a device-code sign-in into its own config
 * directory, kept in a file only its owner reads, never the keychain): a
 * keychain is locked while nobody is logged in, and a refresh token works once,
 * so two processes must never share one sign-in.
 *
 * Everything that touches the machine goes through `ServiceHost`, so the files
 * and commands are unit-tested without systemd or launchd.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const SYSTEMD_UNIT = 'tavya-relay.service';
export const LAUNCHD_LABEL = 'io.tavya.relay';

export interface ServiceSpec {
  /** The node binary and the tavya script, as this command was run. */
  node: string;
  script: string;
  /** `relay --service …` and the person's relay flags. */
  args: string[];
  server: string;
  /** The service's own sign-in directory. */
  configDir: string;
  home: string;
}

/** A systemd `ExecStart=` word: quoted, with `\`, `"`, `%` and `$` escaped (systemd.service § Command lines). */
function systemdWord(word: string): string {
  return `"${word.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
}
/** An `Environment=` assignment, quoted whole. */
function systemdEnv(name: string, value: string): string {
  return `Environment=${systemdWord(`${name}=${value}`)}`;
}

/** The systemd user unit (Linux). */
export function systemdUnit(spec: ServiceSpec): string {
  return [
    '[Unit]',
    'Description=tavya relay: agents’ browsing through this computer',
    'Documentation=https://tavya.io/docs/relay',
    'Wants=network-online.target',
    'After=network-online.target',
    '',
    '[Service]',
    `ExecStart=${[spec.node, spec.script, ...spec.args].map(systemdWord).join(' ')}`,
    systemdEnv('TAVYA_URL', spec.server),
    systemdEnv('TAVYA_CONFIG_DIR', spec.configDir),
    systemdEnv('TAVYA_NO_KEYCHAIN', '1'),
    // It waits out a refused sign-in itself; only a crash restarts it.
    'Restart=on-failure',
    'RestartSec=30',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The launchd agent (macOS). */
export function launchdPlist(spec: ServiceSpec): string {
  const strings = (items: string[]) => items.map((item) => `    <string>${xml(item)}</string>`).join('\n');
  const log = path.join(spec.home, 'Library', 'Logs', 'tavya-relay.log');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${strings([spec.node, spec.script, ...spec.args])}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>TAVYA_URL</key>
    <string>${xml(spec.server)}</string>
    <key>TAVYA_CONFIG_DIR</key>
    <string>${xml(spec.configDir)}</string>
    <key>TAVYA_NO_KEYCHAIN</key>
    <string>1</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`;
}

/** Where the service's files go on this platform. */
export function servicePaths(platform: NodeJS.Platform, env: { home: string; xdgConfig?: string; uid?: number }) {
  if (platform === 'linux') return { kind: 'systemd' as const, file: path.join(env.xdgConfig || path.join(env.home, '.config'), 'systemd', 'user', SYSTEMD_UNIT) };
  if (platform === 'darwin') return { kind: 'launchd' as const, file: path.join(env.home, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`),
    domain: `gui/${env.uid ?? 0}` };
  return undefined;
}

/** The relay flags the service keeps (`--name`, `--allow-lan`, limits), plus `--service`. */
export function serviceArgs(flags: Record<string, unknown>): string[] {
  const out = ['relay', '--service'];
  if (flags.name) out.push('--name', String(flags.name));
  for (const entry of [flags['allow-lan'] ?? []].flat()) out.push('--allow-lan', String(entry));
  for (const name of ['max-connections', 'max-mbps', 'daily-gb']) if (flags[name] !== undefined) out.push(`--${name}`, String(flags[name]));
  return out;
}

/** What installing touches on the machine. */
export interface ServiceHost {
  platform: NodeJS.Platform;
  home: string;
  xdgConfig?: string;
  uid?: number;
  user: string;
  writeFile(file: string, content: string): void;
  removeFile(file: string): boolean;
  /** A command's exit code and its output. */
  run(command: string, args: string[]): { code: number; output: string };
}

export function realServiceHost(): ServiceHost {
  return {
    platform: process.platform, home: os.homedir(), ...(process.env.XDG_CONFIG_HOME ? { xdgConfig: process.env.XDG_CONFIG_HOME } : {}),
    ...(typeof process.getuid === 'function' ? { uid: process.getuid() } : {}), user: os.userInfo().username,
    writeFile: (file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content, { mode: 0o644 }); },
    removeFile: (file) => { try { fs.unlinkSync(file); return true; } catch { return false; } },
    run: (command, args) => {
      const result = spawnSync(command, args, { encoding: 'utf8' });
      return { code: result.status ?? (result.error ? 127 : 1), output: `${result.stdout ?? ''}${result.stderr ?? ''}${result.error?.message ?? ''}`.trim() };
    },
  };
}

export class ServiceError extends Error {}

/**
 * Write the service and start it. Returns what to tell the person (a line per
 * step that needs them, e.g. linger needing an administrator).
 */
export function installService(host: ServiceHost, spec: ServiceSpec): { file: string; notes: string[] } {
  const where = servicePaths(host.platform, host);
  if (!where) throw new ServiceError('`tavya relay --install` runs on Linux (systemd) and macOS (launchd). On Windows, run `tavya relay` from Task Scheduler at logon.');
  const notes: string[] = [];
  const must = (command: string, args: string[]) => {
    const result = host.run(command, args);
    if (result.code !== 0) throw new ServiceError(`${command} ${args.join(' ')} failed: ${result.output || `exit ${result.code}`}`);
  };
  if (where.kind === 'systemd') {
    host.writeFile(where.file, systemdUnit(spec));
    must('systemctl', ['--user', 'daemon-reload']);
    must('systemctl', ['--user', 'enable', '--now', SYSTEMD_UNIT]);
    // Linger: the user's services start at boot, with nobody logged in.
    const linger = host.run('loginctl', ['show-user', host.user, '--property=Linger', '--value']);
    if (linger.output.trim() !== 'yes' && host.run('loginctl', ['enable-linger', host.user]).code !== 0)
      notes.push(`To start it at boot with nobody logged in, an administrator runs: sudo loginctl enable-linger ${host.user}`);
  } else {
    host.writeFile(where.file, launchdPlist(spec));
    host.run('launchctl', ['bootout', `${where.domain}/${LAUNCHD_LABEL}`]); // an older copy, if any
    must('launchctl', ['bootstrap', where.domain!, where.file]);
    notes.push('macOS starts it when you log in; turn on automatic login for it to come back after a reboot by itself.');
  }
  return { file: where.file, notes };
}

/** Stop the service and remove its file. Whether there was one. */
export function uninstallService(host: ServiceHost): { file?: string; removed: boolean } {
  const where = servicePaths(host.platform, host);
  if (!where) throw new ServiceError('`tavya relay --uninstall` runs on Linux (systemd) and macOS (launchd).');
  if (where.kind === 'systemd') {
    host.run('systemctl', ['--user', 'disable', '--now', SYSTEMD_UNIT]);
    const removed = host.removeFile(where.file);
    host.run('systemctl', ['--user', 'daemon-reload']);
    return { file: where.file, removed };
  }
  host.run('launchctl', ['bootout', `${where.domain}/${LAUNCHD_LABEL}`]);
  return { file: where.file, removed: host.removeFile(where.file) };
}
