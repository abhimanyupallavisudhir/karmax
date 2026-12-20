/**
 * `tavya relay --install` / `--uninstall` (wiki features/browsing-relay §
 * Always-on): the systemd user unit and launchd agent it writes, and the
 * commands it runs, against a recorded host: no real systemd or launchd here.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { install } from '../src/cli/commands/relay.js';
import { Credentials } from '../src/cli/config.js';
import { installService, launchdPlist, serviceArgs, servicePaths, systemdUnit, uninstallService, type ServiceHost, type ServiceSpec } from '../src/cli/relay-service.js';

const spec: ServiceSpec = { node: '/usr/bin/node', script: '/home/manyu/.npm/lib/node_modules/tavya/cli/dist/tavya.mjs',
  args: serviceArgs({ name: 'home "server" 100%', 'allow-lan': ['nas.local:8080'], 'max-mbps': '5', url: 'https://other.example' }),
  server: 'https://tavya.io', configDir: '/home/manyu/.config/tavya/relay-service', home: '/home/manyu' };

function recorder(platform: NodeJS.Platform, answers: Record<string, { code: number; output?: string }> = {}) {
  const files = new Map<string, string>();
  const runs: string[] = [];
  const host: ServiceHost = { platform, home: '/home/manyu', uid: 501, user: 'manyu',
    writeFile: (file, content) => { files.set(file, content); }, removeFile: (file) => files.delete(file),
    run: (command, args) => { const line = [command, ...args].join(' '); runs.push(line); const a = answers[line] ?? { code: 0 }; return { code: a.code, output: a.output ?? '' }; } };
  return { host, files, runs };
}

describe('the relay as a service', () => {
  it('keeps the relay’s own flags and marks it a service; never the server flag (the unit names its server)', () => {
    expect(spec.args).toEqual(['relay', '--service', '--name', 'home "server" 100%', '--allow-lan', 'nas.local:8080', '--max-mbps', '5']);
  });

  it('systemd: a user unit that starts after the network, signs in from its own file, and restarts only on a crash', () => {
    expect(systemdUnit(spec)).toBe(`[Unit]
Description=tavya relay: agents’ browsing through this computer
Documentation=https://tavya.io/docs/relay
Wants=network-online.target
After=network-online.target

[Service]
ExecStart="/usr/bin/node" "/home/manyu/.npm/lib/node_modules/tavya/cli/dist/tavya.mjs" "relay" "--service" "--name" "home \\"server\\" 100%%" "--allow-lan" "nas.local:8080" "--max-mbps" "5"
Environment="TAVYA_URL=https://tavya.io"
Environment="TAVYA_CONFIG_DIR=/home/manyu/.config/tavya/relay-service"
Environment="TAVYA_NO_KEYCHAIN=1"
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
`);
    expect(systemdUnit({ ...spec, configDir: '/home/$USER/x' })).toContain('Environment="TAVYA_CONFIG_DIR=/home/$$USER/x"');
  });

  it('launchd: a valid agent plist with escaped arguments, kept alive after a crash, logging to ~/Library/Logs', () => {
    const plist = launchdPlist({ ...spec, home: '/Users/manyu', args: ['relay', '--service', '--name', 'A & B <home>'] });
    expect(plist).toContain('<string>io.tavya.relay</string>');
    expect(plist).toContain('<string>A &amp; B &lt;home&gt;</string>');
    expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
    expect(plist).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    expect(plist).toContain('<string>/Users/manyu/Library/Logs/tavya-relay.log</string>');
    expect(plist).toMatch(/<key>TAVYA_NO_KEYCHAIN<\/key>\s*<string>1<\/string>/);
    // Well formed: every element closes.
    const open = [...plist.matchAll(/<(dict|array|plist)\b/g)].length;
    expect([...plist.matchAll(/<\/(dict|array|plist)>/g)].length).toBe(open);
  });

  it('install on Linux: writes the unit, enables it now, and turns on linger', () => {
    const { host, files, runs } = recorder('linux', { 'loginctl show-user manyu --property=Linger --value': { code: 0, output: 'no' } });
    const result = installService(host, spec);
    expect(result).toEqual({ file: '/home/manyu/.config/systemd/user/tavya-relay.service', notes: [] });
    expect(files.get(result.file)).toBe(systemdUnit(spec));
    expect(runs).toEqual(['systemctl --user daemon-reload', 'systemctl --user enable --now tavya-relay.service',
      'loginctl show-user manyu --property=Linger --value', 'loginctl enable-linger manyu']);
  });

  it('install on Linux without the right to linger says what an administrator runs', () => {
    const { host } = recorder('linux', { 'loginctl enable-linger manyu': { code: 1, output: 'Access denied' } });
    expect(installService(host, spec).notes).toEqual(['To start it at boot with nobody logged in, an administrator runs: sudo loginctl enable-linger manyu']);
  });

  it('install fails plainly when systemd refuses', () => {
    const { host } = recorder('linux', { 'systemctl --user enable --now tavya-relay.service': { code: 1, output: 'Failed to connect to bus' } });
    expect(() => installService(host, spec)).toThrow('systemctl --user enable --now tavya-relay.service failed: Failed to connect to bus');
  });

  it('install on macOS: the agent in ~/Library/LaunchAgents, loaded into the GUI session', () => {
    const { host, files, runs } = recorder('darwin');
    const result = installService(host, { ...spec, home: '/home/manyu' });
    expect(result.file).toBe('/home/manyu/Library/LaunchAgents/io.tavya.relay.plist');
    expect(files.get(result.file)).toContain('<key>ProgramArguments</key>');
    expect(runs).toEqual(['launchctl bootout gui/501/io.tavya.relay', 'launchctl bootstrap gui/501 /home/manyu/Library/LaunchAgents/io.tavya.relay.plist']);
    expect(result.notes[0]).toMatch(/when you log in/);
  });

  it('uninstall stops and removes it; Windows is refused with what to do instead', () => {
    const linux = recorder('linux');
    installService(linux.host, spec);
    linux.runs.length = 0;
    expect(uninstallService(linux.host)).toEqual({ file: '/home/manyu/.config/systemd/user/tavya-relay.service', removed: true });
    expect(linux.runs).toEqual(['systemctl --user disable --now tavya-relay.service', 'systemctl --user daemon-reload']);
    expect(linux.files.size).toBe(0);
    expect(uninstallService(recorder('linux').host).removed).toBe(false);
    expect(servicePaths('win32', { home: 'C:\\Users\\m' })).toBeUndefined();
    expect(() => installService(recorder('win32').host, spec)).toThrow(/Linux \(systemd\) and macOS \(launchd\)\. On Windows, run `tavya relay` from Task Scheduler at logon/);
  });
});

describe('tavya relay --install', () => {
  it('gives the service a sign-in of its own for every account (its directory, never the keychain), then installs it with this tavya’s path', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-install-'));
    try {
      const store = new Credentials(dir, { keychain: false });
      await store.save('https://tavya.io', { id: 'usr_main', name: 'Abhimanyu' }, { accessToken: 'tva_a' });
      await store.save('https://tavya.io', { id: 'usr_nisada', name: 'NiṣādaHermaphroditarchaṃśa' }, { accessToken: 'tva_b' });
      const { host, files } = recorder('linux');
      let minted: { ids: string[]; dir: string } | undefined;
      const results: unknown[] = [];
      const out = { json: false, quiet: true, result: (value: unknown) => results.push(value) } as any;
      expect(await install('https://tavya.io', out, { name: 'home-server' }, store, host,
        async (accounts, serviceDir) => { minted = { ids: accounts.map((a) => a.id), dir: serviceDir }; return accounts; },
        '/opt/tavya/tavya.mjs')).toBe(0);
      expect(minted).toEqual({ ids: ['usr_main', 'usr_nisada'], dir: path.join(dir, 'relay-service') });
      expect((fs.statSync(path.join(dir, 'relay-service')).mode & 0o777).toString(8)).toBe('700');
      // It follows the person's sign-ins from now on.
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'relay-service', 'service.json'), 'utf8'))).toEqual({ follow: true });
      const unit = files.get('/home/manyu/.config/systemd/user/tavya-relay.service')!;
      expect(unit).toContain(`ExecStart="${process.execPath}" "/opt/tavya/tavya.mjs" "relay" "--service" "--name" "home-server"`);
      expect(unit).toContain(`Environment="TAVYA_CONFIG_DIR=${path.join(dir, 'relay-service')}"`);
      expect(unit).toContain('Environment="TAVYA_NO_KEYCHAIN=1"');
      expect(results).toEqual([{ installed: '/home/manyu/.config/systemd/user/tavya-relay.service', accounts: ['usr_main', 'usr_nisada'], notes: [] }]);

      // `--account` pins the set: the service then serves only those (and no longer follows).
      expect(await install('https://tavya.io', out, { account: ['nisada'] }, store, recorder('linux').host,
        async (accounts) => accounts, '/opt/tavya/tavya.mjs')).toBe(0);
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'relay-service', 'service.json'), 'utf8'))).toEqual({ follow: false, accounts: ['usr_nisada'] });
      // Windows has no service: said before anything is signed in.
      await expect(install('https://tavya.io', out, {}, store, recorder('win32').host, async () => { throw new Error('must not mint'); }, '/x'))
        .rejects.toThrow(/Task Scheduler/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
