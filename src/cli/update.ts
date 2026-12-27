import fs from 'node:fs';
import path from 'node:path';
import { olderVersion } from '../domain/cli-version.js';
import { cacheDir, DEFAULT_SERVER, normalizeServer } from './config.js';

const LATEST = 'https://registry.npmjs.org/@tavya/cli/latest';
/** The notice is printed at most this often, whatever runs: a relay running for days, or many commands a day. */
export const UPDATE_NOTICE_EVERY_MS = 24 * 60 * 60 * 1000;
/** npm is asked at most this often: tavya publishes several releases a day (a day's cache once named 1.4.13 while 1.4.18 was out). */
export const UPDATE_CHECK_EVERY_MS = 60 * 60 * 1000;
/** After a failed lookup (offline, npm slow), the next one waits this long, so commands do not each wait on it. */
const RETRY_AFTER_FAILURE_MS = 10 * 60 * 1000;
/** The whole lookup (server and npm together) never takes longer than this: a command's exit waits on it at most this long. */
export const UPDATE_CHECK_BUDGET_MS = 1500;
/** The tavya server is asked first; npm too only if the server has not answered by then (or cannot say). */
export const SERVER_HEAD_START_MS = 400;

/** How this copy was installed, stamped by scripts/build-cli.mjs (`define` replaces the global
 * `process.env.TAVYA_PACKAGING`): `npm` (the package) or `binary` (a single executable). Unset when
 * run from a checkout, which never looks for updates. */
export const PACKAGING: string | undefined = process.env.TAVYA_PACKAGING;

/** The command that updates this copy of tavya (a released copy keeps itself current unless TAVYA_NO_AUTO_UPDATE: src/cli/self-update.ts). */
export function updateCommand(how = PACKAGING, script = process.argv[1] ?? '', platform = process.platform): string {
  if (how === 'binary') return platform === 'win32'
    ? 'download tavya-windows-x64.exe from https://github.com/abhimanyupallavisudhir/karmax/releases/latest'
    : 'curl -fsSL https://tavya.io/cli/install.sh | sh';
  // npx keeps using an installed copy over the newest one unless asked for @latest.
  return /[\\/]_npx[\\/]/.test(script) ? 'npx @tavya/cli@latest' : 'npm install -g @tavya/cli@latest';
}

/** Look for updates only where someone will read the notice: a released copy on a terminal, not --json, not -q. */
export function updateCheckWanted(argv: string[], interactive: boolean, how = PACKAGING, env: NodeJS.ProcessEnv = process.env): boolean {
  const own = argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv;
  const quiet = own.some((arg) => arg === '--quiet' || /^-[a-zA-Z]*q[a-zA-Z]*$/.test(arg));
  return Boolean(how) && !env.TAVYA_NO_UPDATE_CHECK && interactive && !own.includes('--json') && !quiet
    && own[0] !== 'git-credential';
}

/** The server this command talks to, as far as it can be told without reading the sign-in (`--url`, TAVYA_URL, else tavya.io). */
export function updateServer(argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): string {
  const own = argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv;
  const at = own.findIndex((arg) => arg === '--url' || arg.startsWith('--url='));
  const flag = at < 0 ? undefined : own[at]!.startsWith('--url=') ? own[at]!.slice(6) : own[at + 1];
  try { return normalizeServer(flag || env.TAVYA_URL || DEFAULT_SERVER); } catch { return DEFAULT_SERVER; }
}

/**
 * The newest @tavya/cli, asked at most once an hour (remembered in the cache directory) while the
 * command runs: the tavya server it talks to (`GET /api/cli/latest`, so a network that blocks npm
 * still hears of it), and npm as well if the server has not answered within SERVER_HEAD_START_MS or
 * cannot say (an older server, a self-host without the route): the first version either gives wins,
 * and the whole lookup ends within `timeoutMs` (UPDATE_CHECK_BUDGET_MS) whatever happens. `notice()` names
 * it when this copy is older, at most once a day; a slow or failed lookup is silent and never makes
 * an old answer count as fresh (`failedAt` only spaces out the next try).
 */
export function updateCheck(current: string, options: { now?: number; fetch?: typeof fetch; timeoutMs?: number; server?: string } = {}) {
  const file = path.join(cacheDir(), 'update-check.json');
  const now = options.now ?? Date.now();
  let state: { checkedAt?: number; latest?: string; failedAt?: number; toldAt?: number } = {};
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* never checked */ }
  const recent = (at: number | undefined, within: number) => typeof at === 'number' && at <= now && now - at < within;
  const fresh = recent(state.checkedAt, UPDATE_CHECK_EVERY_MS) || recent(state.failedAt, RETRY_AFTER_FAILURE_MS);
  const latest: Promise<string | undefined> = fresh ? Promise.resolve(state.latest) : (async () => {
    const budget = options.timeoutMs ?? UPDATE_CHECK_BUDGET_MS;
    const timers: NodeJS.Timeout[] = [];
    const after = <T>(ms: number, value: T) => new Promise<T>((resolve) => { const t = setTimeout(resolve, ms, value); t.unref?.(); timers.push(t); });
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(budget)]);
    const ask = async (url: string, field: 'latest' | 'version') => {
      try {
        const response = await (options.fetch ?? fetch)(url, { headers: { accept: 'application/json' }, signal });
        const version = response.ok ? (await response.json() as Record<string, unknown>)[field] : undefined;
        return typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version) ? version : undefined;
      } catch { return undefined; /* offline, or unreachable: ask again after a while */ }
    };
    const SLOW = Symbol('slow');
    const lookup = (async () => {
      const server = ask(`${options.server ?? updateServer()}/api/cli/latest`, 'latest');
      const first = await Promise.race([server, after(Math.min(SERVER_HEAD_START_MS, budget), SLOW)]);
      if (first !== SLOW) return first ?? ask(LATEST, 'version');
      // The server is slow: npm too, and whichever names a version first.
      const npm = ask(LATEST, 'version');
      return new Promise<string | undefined>((resolve) => {
        let left = 2;
        for (const answer of [server, npm]) void answer.then((version) => { if (version) resolve(version); else if (!--left) resolve(undefined); });
      });
    })();
    // The budget holds even if a request ignores its abort signal.
    const found = await Promise.race([lookup, after(budget, undefined)]);
    stop.abort();
    for (const timer of timers) clearTimeout(timer);
    save(found ? { ...state, checkedAt: now, latest: found, failedAt: undefined } : { ...state, failedAt: now });
    return found ?? state.latest;
  })();
  function save(next: typeof state) {
    state = next;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(next)}\n`);
    } catch { /* an unwritable cache only means asking (and telling) again */ }
  }
  return {
    /** The newest version, as this lookup found it (or remembered it). */
    latest: () => latest,
    /** One line when this copy is behind, at most once a day (the line is taken as printed). */
    async notice(): Promise<string | undefined> {
      const version = await latest;
      if (!version || !olderVersion(current, version) || recent(state.toldAt, UPDATE_NOTICE_EVERY_MS)) return undefined;
      save({ ...state, toldAt: now });
      return `tavya ${version} is out (this is ${current}): ${updateCommand()}`;
    },
  };
}

/** Commands that run until stopped (`tavya relay`): their notice is printed when known, not at an exit that may never come. */
export function longRunning(argv: string[]): boolean {
  const own = argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv;
  return own[0] === 'relay' && !['status', 'log', 'share'].includes(own[1] ?? '') && !own.some((a) => a === '--install' || a === '--uninstall');
}
