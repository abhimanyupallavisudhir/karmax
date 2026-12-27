import os from 'node:os';
import process from 'node:process';
import fs from 'node:fs';
import { Api, selectorFor, SignedOutError } from '../api.js';
import { CliError, EXIT, bytes, interactive, table, type Output } from '../util.js';
import { VERSION } from '../version.js';
import { PACKAGING, updateCheck } from '../update.js';
import { autoUpdates, keepCurrent, RESTART_EXIT, run as runKept, type Kept } from '../self-update.js';
import { decider } from './personal.js';
import { createBudget, DEFAULT_CAPS, startRelay, type RelayEvent, type RelayHandle } from '../../relay/tunnel.mjs';
import { findBrowser, LocalBrowser, noDisplay, profileDir, type LocalBrowserEvent } from '../../relay/local-browser.mjs';
import { accountName, Credentials, matchAccounts, type Account } from '../config.js';
import { login, pickAccount } from './auth.js';
import { installService, realServiceHost, serviceArgs, servicePaths, ServiceError, uninstallService, type ServiceHost } from '../relay-service.js';
import { exchangeForService, exchangeSupported, revokeCredential, serviceConfigDir, serviceCredentials, serviceSettings, writeServiceSettings } from '../service-accounts.js';

export const RELAY_HELP = `  relay                                  Route your agents' browsing through this computer, until Ctrl-C:
                                         sites see this computer's address for their browsing, so their actions look like yours.
                                         Serves every account you are signed in to here (one connection each)
        [--account <account>]…           … only these accounts
        [--name <label>]                 … shown to you and in tavya (default: this computer's name)
        [--allow-lan <host[:port]>]…     … also reach this LAN host (refused otherwise, like every private address)
        [--max-connections N] [--max-mbps N] [--daily-gb N]   … limits (${DEFAULT_CAPS.maxConnections}, ${DEFAULT_CAPS.mbps} Mbit/s, ${DEFAULT_CAPS.dailyGb} GB a day)
                                         It also opens tavya’s browser here: a Chrome of its own per account that agents drive (person_browser
                                         browser "computer"), each action as your Autonomy settings say. Closing its window stops it
        [--no-tavya-browser]             … route browsing only
  relay --install [--account …] [--name …] [--allow-lan …]   Keep it running on this computer as a service (systemd, launchd): for an
                                         always-on machine. Laptops sleep with the lid shut; with both on, a task keeps the computer it began on
  relay --uninstall                      Stop and remove that service, and its sign-ins
  relay status | log                     Whether your relay is online, and which task reached which host
  relay share [--visible org|private] [--own allow|ask] [--decides me|authorizer] [--unshare <user id>]
`;

/** `tavya relay …` (wiki features/browsing-relay). `api`: the one account `status`, `log` and `share` act as. */
export async function relay(context: RelayContext, args: string[], out: Output, flags: Record<string, any>): Promise<number> {
  const [sub] = args;
  if (sub === 'status') return status(await context.api(), out);
  if (sub === 'log') return log(await context.api(), out);
  if (sub === 'share') return share(await context.api(), out, flags);
  if (sub) throw new CliError(`unknown relay command "${sub}"\n${RELAY_HELP}`, EXIT.usage);
  if (flags.uninstall) return uninstall(context.server, out);
  if (!context.bearer && context.accounts?.length) await signInNamed(context.server, context.store, context.accounts, out, flags);
  if (flags.install) return install(context.server, out, flags, context.store);
  return run(context, out, flags);
}

export interface RelayContext {
  server: string;
  store: Credentials;
  /** The single account a subcommand acts as. */
  api: () => Promise<Api>;
  /** `--account` (repeatable): only these accounts; default every signed-in one. */
  accounts?: string[];
  /** A token from the environment: the relay serves that one sign-in, as before. */
  bearer?: string;
}

export { serviceConfigDir };

/**
 * `tavya relay --account nisada` works from any state (wiki features/person-devices § Exact commands): an account it names
 * that is not signed in here signs in first, as that account only (another is refused and nothing saved), then it relays.
 * With no terminal it says the exact command instead. A service waits out an ended sign-in of an account it knows.
 */
export async function signInNamed(server: string, store: Credentials, selectors: string[], out: Output, flags: Record<string, any>,
  signIn: typeof login = login): Promise<void> {
  for (const selector of selectors) {
    const found = matchAccounts(store.accounts(server), selector);
    if (found.length > 1) continue; // pickAccount refuses with the choices
    const account = found[0];
    if (account && (!account.signedOut || flags.service)) continue;
    const name = account ? accountName(account, store.accounts(server)) : selector;
    if (!interactive()) {
      throw new CliError(`${account ? `${name}’s sign-in to ${server} ended` : `no account “${selector}” is signed in to ${server} here`}; `
        + `run \`tavya login --account ${selector}\`, then \`tavya relay${flags.install ? ' --install' : ''} --account ${selector}\``, EXIT.auth);
    }
    process.stderr.write(`Sign in to ${server} as ${name} first.\n`);
    await signIn(server, quiet(out), { browser: flags.browser !== false, credentials: store, account: account?.id ?? selector });
  }
}

/**
 * Give the relay service its own sign-in for each account it serves (minted
 * without a browser from the person's sign-in of that account), then write its
 * unit (or agent) and start it. `--account` pins the accounts it serves;
 * without it the service follows the person's `tavya login` and `logout`.
 */
export async function install(server: string, out: Output, flags: Record<string, any>, store = new Credentials(), host: ServiceHost = realServiceHost(),
  mint: (accounts: Account[], dir: string) => Promise<Account[]> = (accounts, dir) => mintServiceSignIns(server, store, accounts, dir),
  script = process.argv[1] ? fs.realpathSync(process.argv[1]) : ''): Promise<number> {
  if (!script) throw new CliError('cannot tell where this tavya is installed', EXIT.failed);
  if (!servicePaths(host.platform, host)) throw new CliError('`tavya relay --install` runs on Linux (systemd) and macOS (launchd). On Windows, run `tavya relay` from Task Scheduler at logon.', EXIT.failed);
  const dir = serviceConfigDir(store.dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const selectors = [flags.account ?? []].flat().map(String);
  let accounts = store.signedIn(server);
  if (!accounts.length && interactive()) {
    process.stderr.write(`Sign in to ${server} first.\n`);
    await login(server, quiet(out), { browser: flags.browser !== false, credentials: store });
    accounts = store.signedIn(server);
  }
  if (selectors.length) accounts = selectors.map((selector) => pickAccount(store.accounts(server), selector, server));
  if (!accounts.length) throw new CliError(`not signed in to ${server}; run \`tavya login\`, then \`tavya relay --install\``, EXIT.auth);
  const served = await mint(accounts, dir);
  writeServiceSettings(selectors.length ? { follow: false, accounts: served.map((account) => account.id) } : { follow: true }, dir);
  try {
    const { file, notes } = installService(host, { node: process.execPath, script, args: serviceArgs(flags), server, configDir: dir, home: host.home });
    const names = served.map((account) => accountName(account, store.accounts(server))).join(', ');
    out.result({ installed: file, accounts: served.map((account) => account.id), notes },
      [`Installed ${file}: browsing for ${names}’s agents can go through this computer whenever it is on.`,
        ...(selectors.length ? [] : ['It serves every account you sign in to here (`tavya login`), and stops serving one you sign out of.']), ...notes].join('\n'));
    return 0;
  } catch (error) {
    if (error instanceof ServiceError) throw new CliError(error.message, EXIT.failed);
    throw error;
  }
}

/** The service's own sign-in for each account, by token exchange: never a browser sign-in (a server too old for it is said so). */
async function mintServiceSignIns(server: string, store: Credentials, accounts: Account[], dir: string): Promise<Account[]> {
  const service = serviceCredentials(dir);
  if (!(await exchangeSupported(server)))
    throw new CliError(`${server} cannot give the relay service sign-ins of its own (it needs a newer tavya). Until it is updated, run \`tavya relay\` in a terminal.`, EXIT.failed);
  const served: Account[] = [];
  for (const account of accounts) {
    const known = service.get(server, account.id);
    if (!known) {
      const token = await new Api(server, store, '', account.id, { pinned: true }).token();
      await service.save(server, { id: account.id, ...(account.name ? { name: account.name } : {}), ...(account.email ? { email: account.email } : {}) },
        await exchangeForService(server, token));
    }
    served.push(account);
  }
  // Accounts the service no longer serves: their sign-ins are revoked.
  for (const stale of service.accounts(server).filter((account) => !served.some((s) => s.id === account.id))) {
    const credential = service.get(server, stale.id);
    if (credential) await revokeCredential(server, credential);
    await service.remove(server, stale.id);
  }
  return served;
}

export async function uninstall(server: string, out: Output, host: ServiceHost = realServiceHost(), store = new Credentials()): Promise<number> {
  let result;
  try { result = uninstallService(host); } catch (error) {
    if (error instanceof ServiceError) throw new CliError(error.message, EXIT.failed);
    throw error;
  }
  const dir = serviceConfigDir(store.dir);
  if (fs.existsSync(dir)) {
    const service = serviceCredentials(dir);
    // A service from before several accounts kept one sign-in in hosts.json: moved in first, so it is revoked too.
    await service.migrate(async () => undefined).catch(() => undefined);
    for (const account of service.accounts()) {
      const credential = service.get(account.server, account.id);
      if (credential) await revokeCredential(account.server, credential);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
  out.result(result, result.removed ? `Removed ${result.file}; the service’s sign-ins are revoked.` : 'No relay service was installed here.');
  return 0;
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

/** How often a running relay looks at the accounts again (besides watching their file). */
export const ACCOUNTS_POLL_MS = 5_000;

interface Served {
  account: Account;
  api: Api;
  handle: RelayHandle;
  /** tavya's browser for this account, while it is open. */
  browser?: LocalBrowser;
  /** Its status last printed. */
  browserSaid?: string;
  /** What was last said of each large upload arriving (said again only when it moves on). */
  transferSaid?: Map<string, string>;
  /** online/connecting/offline: still serving; refused/replaced/stopped: not, until something changes. */
  status: string;
  /** The sign-in it last connected with (a new one reconnects a refused relay). */
  credential: string;
  retry?: NodeJS.Timeout;
}

/**
 * The relay for every signed-in account of the server (or those `--account`
 * names): one WebSocket per account, each with its own backoff,
 * dead-connection detector, renewal and refusal; one set of limits for the
 * computer. Signing in or out of an account while it runs starts or stops that
 * account's relay. A refused account stops alone; an interactive relay ends
 * once none is left serving.
 */
async function run(context: RelayContext, out: Output, flags: Record<string, any>): Promise<number> {
  const { server, store } = context;
  const url = new URL('/ws/relay', server);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const label = String(flags.name ?? os.hostname()).slice(0, 80);
  const caps = { maxConnections: number(flags['max-connections'], 'max-connections'), mbps: number(flags['max-mbps'], 'max-mbps'),
    dailyGb: number(flags['daily-gb'], 'daily-gb') };
  const lan = [flags['allow-lan'] ?? []].flat().map(String);
  // Installed as a service: it waits out a refused sign-in instead of exiting (the person signs it in again, or uninstalls it).
  const service = Boolean(flags.service);
  const budget = createBudget(Object.fromEntries(Object.entries(caps).filter(([, v]) => v !== undefined)));
  const settings = service ? serviceSettings(store.dir) : undefined;
  const pinned = context.accounts?.length ? context.accounts.map((selector) => pickAccount(store.accounts(server), selector, server, { signedOutToo: true }).id)
    : settings && !settings.follow && settings.accounts ? settings.accounts : undefined;
  const wanted = (account: Account) => !pinned || pinned.includes(account.id);
  const print = (value: Record<string, unknown>, text: string) => {
    if (out.json) process.stdout.write(`${JSON.stringify(value)}\n`); else if (!out.quiet) process.stderr.write(`${text}\n`);
  };
  const served = new Map<string, Served>();
  // tavya's browser (wiki features/computer-browser): for a person at this computer, not an installed service.
  const browserWanted = flags['tavya-browser'] !== false && !service && !context.bearer;
  const chrome = browserWanted ? findBrowser() : undefined;
  const cannotOpen = !browserWanted ? undefined : noDisplay() ?? (chrome ? undefined : 'no Chrome, Chromium or Edge found (set TAVYA_BROWSER to one)');
  if (cannotOpen && !out.json && !out.quiet) process.stderr.write(`tavya’s browser: not opened here: ${cannotOpen}.\n`);
  let finished: ((code: number) => void) | undefined;
  const done = new Promise<number>((resolve) => { finished = resolve; });
  // How long no agent has used this relay (no stream open, no browser action): it updates itself only then.
  let lastUse = Date.now();
  let streams = 0;
  // A large upload arriving, or one a page may still be sending, is use too (an update would restart tavya's browser).
  const idleFor = () => streams > 0 || [...served.values()].some((entry) => entry.browser?.busy()) ? 0 : Date.now() - lastUse;
  /** More than one account: each line says whose. */
  const several = () => served.size > 1 || store.signedIn(server).filter(wanted).length > 1;
  const tag = (entry: Served) => several() ? `  ${accountName(entry.account, store.accounts(server))}` : '';
  const stamp = (id: string) => JSON.stringify(store.get(server, id) ?? null);

  const start = (account: Account, bearer?: string) => {
    const api = bearer ? new Api(server, store, bearer) : new Api(server, store, '', account.id, { pinned: true });
    const entry = { account, api, status: 'connecting', credential: stamp(account.id) } as Served;
    const who = { account: { id: account.id, name: account.name ?? null } };
    entry.handle = startRelay({
      url: url.href, label, version: `cli ${VERSION}${service ? ' service' : ''}`, lan, service, budget,
      headers: async ({ renew = false } = {}) => {
        try { return { authorization: `Bearer ${renew ? await api.renewToken() : await api.token()}` }; } catch (error) {
          // The sign-in is gone (its renewal was refused): this account's relay stops and says why; the others go on.
          if (error instanceof SignedOutError) throw Object.assign(new Error(signedOutText(error.reason)), { refused: true, reason: signedOutReason(error.reason) });
          throw error;
        }
      },
      onEvent: (event: RelayEvent) => {
        if (event.type === 'status') {
          entry.status = event.status;
          const words: Record<string, string> = {
            connecting: event.detail === 'renewing the sign-in' ? 'Renewing the sign-in and reconnecting…' : 'Connecting to tavya…',
            online: `Routing ${several() ? `${accountName(account, store.accounts(server))}’s` : 'your'} agents’ browsing through this computer (“${label}”).${served.size > 1 ? '' : ' Ctrl-C stops.'}`,
            offline: `Offline: ${event.detail}`,
            replaced: event.detail,
            refused: event.detail,
            stopped: 'Stopped. Tasks browse through their own computers again.',
          };
          if (event.status === 'stopped' && !served.has(account.id)) return;
          print({ ...event, ...who }, `${clock()}${tag(entry)}  ${words[event.status] ?? event.status}`);
          if (event.status === 'refused' && !out.json && !out.quiet) process.stderr.write(`       ${refusedHint(event.reason, service, account, store.accounts(server))}\n`);
          if (event.status === 'refused' && service) { clearTimeout(entry.retry); entry.retry = setTimeout(() => { entry.api.reload(); entry.handle.reconnect(); }, 5 * 60_000); }
          if (event.status === 'replaced' || event.status === 'refused') settle();
        } else if (event.type === 'took') {
          print({ ...event, ...who }, `${clock()}${tag(entry)}  Took over from this computer’s other tavya relay, which stops serving this account.`);
        }
        if (event.type === 'open') { streams++; lastUse = Date.now(); }
        if (event.type === 'close') { streams = Math.max(0, streams - 1); lastUse = Date.now(); }
        if (event.type === 'status' || event.type === 'took') return;
        if (event.type === 'open') {
          // Which task reaches which host, as it happens (never a path or what it carries).
          print({ ...event, ...who }, `${clock()}${tag(entry)}  ${taskName(event.task)}  ${event.host}`);
        } else if (event.type === 'close' && (event.outcome === 'refused' || event.outcome === 'failed')) {
          print({ ...event, ...who }, `${clock()}${tag(entry)}  ${taskName(event.task)}  ${event.host}  ${event.outcome}: ${event.message}`);
        } else if (event.type === 'close' && out.json) print({ ...event, ...who }, '');
      },
    });
    served.set(account.id, entry);
    if (browserWanted && !cannotOpen) openBrowser(entry);
  };

  /** Open tavya's browser for an account: its own profile, connected to tavya as that account's browser. */
  const openBrowser = (entry: Served) => {
    const { account, api } = entry;
    const who = { account: { id: account.id, name: account.name ?? null } };
    const browser = new LocalBrowser({
      server, chrome, profile: profileDir(store.dir, server, account.id), version: VERSION, app: 'cli',
      title: `tavya — ${accountName(account, store.accounts(server))}`,
      token: async ({ renew = false } = {}) => {
        try { return renew ? await api.renewToken() : await api.token(); } catch (error) {
          if (error instanceof SignedOutError) throw Object.assign(new Error(signedOutText(error.reason)), { refused: true });
          throw error;
        }
      },
      onEvent: (event: LocalBrowserEvent) => {
        if (event.type === 'action') {
          lastUse = Date.now();
          // What an agent did in it, as it happens (never what a page holds).
          print({ ...event, browser: true, ...who }, `${clock()}${tag(entry)}  ${taskName(event.task)}  browser  ${event.action}${event.site ? `  ${event.site}` : ''}${event.outcome && event.outcome !== 'done' ? `  ${event.outcome}` : ''}`);
          return;
        }
        if (event.type === 'transfer') {
          lastUse = Date.now();
          // A large upload arriving for an agent: said as it starts, each quarter, and as it ends.
          const quarter = event.size ? Math.floor((event.received / event.size) * 4) : 4;
          const said = `${event.name}:${event.state}:${event.state === 'receiving' ? quarter : ''}`;
          if (entry.transferSaid?.get(event.name) === said) return;
          (entry.transferSaid ??= new Map()).set(event.name, said);
          const mb = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;
          const words = event.state === 'ready' ? 'received' : event.state === 'failed' ? `not received: ${event.error ?? ''}`
            : `receiving  ${mb(event.received)} of ${mb(event.size)}`;
          print({ ...event, ...who }, `${clock()}${tag(entry)}  file  ${event.name}  ${words}`);
          return;
        }
        const words: Record<string, string> = {
          opening: 'Opening tavya’s browser…',
          online: `tavya’s browser${browser.label ? ` (${browser.label})` : ''} is ready for ${several() ? `${accountName(account, store.accounts(server))}’s` : 'your'} agents. Closing its window stops it.`,
          offline: `tavya’s browser: offline (${event.detail ?? 'reconnecting'}).`,
          closed: event.detail ?? 'tavya’s browser closed.',
          ended: event.detail ?? 'tavya’s browser stopped.',
          // The desktop app (or another relay) has it open: agents use that one; this relay opens it once that one stops.
          elsewhere: `tavya’s browser${several() ? ` for ${accountName(account, store.accounts(server))}` : ''} is ${event.detail ?? 'open elsewhere'}: `
            + ((event.detail ?? '').startsWith('closed') ? 'open it there again for your agents.' : 'your agents use that one. It opens here if that one stops.'),
          unavailable: `tavya’s browser: not opened: ${event.detail ?? ''}`,
        };
        // Said once per change (it reconnects quietly after a drop that heals).
        if (event.status === 'offline' && entry.browserSaid === 'offline') return;
        entry.browserSaid = event.status;
        print({ ...event, type: 'browser', ...who }, `${clock()}${tag(entry)}  ${words[event.status] ?? event.status}`);
      },
    });
    entry.browser = browser;
    browser.start().catch((error: Error) => {
      if (entry.browser === browser) entry.browser = undefined;
      print({ type: 'browser', status: 'unavailable', detail: error.message, ...who }, `${clock()}${tag(entry)}  tavya’s browser: not opened: ${error.message}`);
      void browser.stop();
    });
  };

  /** An interactive relay with nothing left to serve ends (3 when a sign-in was refused). */
  const settle = () => {
    if (service) return;
    const serving = [...served.values()].some((entry) => !['refused', 'replaced', 'stopped'].includes(entry.status));
    if (serving) return;
    finished?.([...served.values()].some((entry) => entry.status === 'refused') ? EXIT.auth : 0);
  };

  /** Start, stop or reconnect relays as the accounts here changed. */
  const sync = () => {
    const accounts = store.accounts(server).filter(wanted);
    for (const account of accounts) {
      const entry = served.get(account.id);
      if (!entry) { if (!account.signedOut) start(account); continue; }
      entry.account = account;
      const now = stamp(account.id);
      // Signed in again after a refusal (or a replacement): reconnect with the new sign-in.
      if (now !== entry.credential && !account.signedOut && ['refused', 'replaced'].includes(entry.status)) {
        entry.credential = now;
        entry.api.reload();
        entry.status = 'connecting';
        entry.handle.reconnect();
      } else entry.credential = now;
    }
    for (const [id, entry] of served) {
      if (accounts.some((account) => account.id === id)) continue;
      served.delete(id);
      clearTimeout(entry.retry);
      entry.handle.stop();
      void entry.browser?.stop();
      print({ type: 'status', status: 'removed', account: { id, name: entry.account.name ?? null } },
        `${clock()}  ${accountName(entry.account, [entry.account])}: signed out here; its agents’ browsing no longer comes through this computer.`);
    }
    settle();
  };

  if (context.bearer) start({ id: 'token', server, active: true }, context.bearer);
  else {
    const accounts = store.signedIn(server).filter(wanted);
    if (!accounts.length && !service) {
      const signedOut = store.accounts(server).filter(wanted).filter((account) => account.signedOut);
      throw new CliError(signedOut.length ? `${signedOut.map((a) => accountName(a, store.accounts(server))).join(', ')}: sign-in ended; run \`tavya login\``
        : `not signed in to ${server}; run \`tavya login\``, EXIT.auth);
    }
    // Signed in, and fresh, before anything is shown (a refused renewal ends only that account).
    for (const account of accounts) await new Api(server, store, '', account.id, { pinned: true }).token().catch(() => undefined);
    sync();
  }
  // Logging in to or out of an account while it runs is picked up: the file is watched, and read again every few seconds.
  let seen = store.version();
  const look = () => { const now = store.version(); if (now !== seen) { seen = now; sync(); } };
  const poll = context.bearer ? undefined : setInterval(look, ACCOUNTS_POLL_MS);
  let watcher: fs.FSWatcher | undefined;
  if (!context.bearer) try { watcher = fs.watch(store.dir, () => setTimeout(look, 100)); } catch { /* the poll is enough */ }
  const stop = () => { for (const entry of served.values()) { entry.handle.stop(); void entry.browser?.stop(); } finished?.(0); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (lan.length && !out.json) process.stderr.write(`LAN hosts it may reach: ${lan.join(', ')}\n`);
  // The relay's own timers do not hold a process (an app embeds it): while it is offline between attempts nothing
  // else would, and `tavya relay` used to exit silently on any lost connection (a tavya restart, a network drop).
  const keepAlive = setInterval(() => {}, 60 * 60_000);
  // A newer release: fetched and checked as it comes out, moved to once no agent uses this relay (wiki features/browsing-relay § Updates).
  let moveTo: Kept | undefined;
  const stopUpdates = autoUpdates(PACKAGING) && !context.bearer ? keepCurrent({
    current: VERSION, how: PACKAGING, idleFor,
    latest: () => updateCheck(VERSION, { server }).latest(),
    restart: (next) => { moveTo = next; finished?.(RESTART_EXIT); },
    say: (line) => print({ type: 'update', detail: line }, `${clock()}  ${line}`),
  }) : undefined;
  const code = await done;
  stopUpdates?.();
  clearInterval(keepAlive);
  clearInterval(poll);
  watcher?.close();
  for (const entry of served.values()) { clearTimeout(entry.retry); entry.handle.stop(); }
  await Promise.all([...served.values()].map((entry) => entry.browser?.stop()));
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
  // The process that ran this one (self-update.ts run) or the service's manager (systemd, launchd) starts the kept
  // version in its place; a relay started in a terminal runs it here.
  if (moveTo && code === RESTART_EXIT && PACKAGING && autoUpdates(PACKAGING)) {
    return service || process.env.TAVYA_KEPT_PARENT ? RESTART_EXIT : runKept(PACKAGING, moveTo, process.argv.slice(2));
  }
  return code;
}

/** Why the sign-in's renewal was refused, as the relay's last line (the server's words, made a sentence). */
export function signedOutText(reason: string): string {
  const words = reason.trim().replace(/[.;]+$/, '');
  return `Stopped: ${words ? words[0]!.toLowerCase() + words.slice(1) : 'this computer’s sign-in to tavya ended'}.`;
}
const signedOutReason = (reason: string) => /account was closed/i.test(reason) ? 'account-closed' : 'revoked';

/** What to do after a refused relay stops: sign in again (unless the account is gone). */
export function refusedHint(reason: string | undefined, service: boolean, account?: Account, among: Account[] = []): string {
  if (reason === 'account-closed') return 'Nothing more can run on this account.';
  const again = account && account.id !== 'token' ? `tavya login --account ${selectorFor(account, among)}` : 'tavya login';
  return service ? `Sign the service in again: \`${again}\` (it retries every 5 minutes meanwhile).`
    : `To route its agents’ browsing through this computer again: \`${again}\` (a running \`tavya relay\` picks it up).`;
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
