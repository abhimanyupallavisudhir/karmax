/**
 * What Tab offers (src/cli/completion.ts): `tavya __complete` walking the
 * command spec, and the values only this computer knows — accounts, the
 * workspace, and the completion cache (src/cli/completion-cache.ts) that
 * ordinary commands fill. The real shells driving it: cli-completion-shells.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Api } from '../src/cli/api.js';
import { Credentials } from '../src/cli/config.js';
import { bashEscape, completeCommand, render, shellWords, type LocalSources } from '../src/cli/completion.js';
import { cacheFile, changeCache, readCache, refreshCompletion, refreshLater, remember, type RefreshKey } from '../src/cli/completion-cache.js';
import { Workspace } from '../src/cli/workspace.js';

const SERVER = 'https://tavya.example';
const OTHER = 'https://staging.example';
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-completion-'));
const configDir = path.join(temp, 'config');
const cacheDir = path.join(temp, 'cache');
const credentials = new Credentials(configDir, { keychain: false });
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

const ADA = { id: 'user_ada', name: 'Ada Lovelace', email: 'ada@example.test' };
const NISADA = { id: 'user_nisada', name: 'Niṣāda Hermaphroditarchaṃśa', email: 'nisada@example.test' };
const STAGE = { id: 'user_stage', name: 'Stage Tester', email: 'stage@example.test' };

beforeAll(async () => {
  await credentials.save(SERVER, ADA, { accessToken: 'ada-token' }, { activate: true });
  await credentials.save(SERVER, NISADA, { accessToken: 'nisada-token' }, { activate: false });
  await credentials.save(OTHER, STAGE, { accessToken: 'stage-token' }, { activate: true });
  await credentials.setDefault(SERVER);
  const now = Date.now();
  remember(SERVER, ADA.id, '/api/organizations', [{ id: 'org_acme', name: 'Acme Inc', slug: 'acme' }], cacheDir, now);
  remember(SERVER, ADA.id, '/api/projects', [{ id: 'proj_web', name: 'Web Site', organizationId: 'org_acme' },
    { id: 'proj_api', name: 'Api', organizationId: 'org_acme' }], cacheDir, now);
  remember(SERVER, ADA.id, '/api/projects/proj_web/tasks', [
    { id: 'task_1', num: 1, title: 'Old landing page', lastView: { status: 'done' } },
    { id: 'task_7', num: 7, title: 'Fix the login', lastView: { status: 'running' } },
    { id: 'task_12', num: 12, title: 'Dark mode', status: 'review' }], cacheDir, now);
  remember(SERVER, ADA.id, '/api/projects/proj_web/secrets', { secrets: [{ name: 'STRIPE_KEY' }, { name: 'DATABASE_URL' }] }, cacheDir, now);
  remember(SERVER, NISADA.id, '/api/organizations', [{ id: 'org_n', name: 'Nisada', slug: 'nisada' }], cacheDir, now);
  remember(SERVER, NISADA.id, '/api/projects', [{ id: 'proj_lab', name: 'Lab', organizationId: 'org_n' }], cacheDir, now);
  remember(SERVER, NISADA.id, '/api/projects/proj_lab/tasks', { tasks: [{ id: 'task_n1', num: 3, title: 'Weave' }], total: 1 }, cacheDir, now);
});

/** The candidates (value, then description) `__complete zsh` prints, and what the shell adds itself. */
function zsh(words: string[], options: { workspace?: Workspace; env?: NodeJS.ProcessEnv; refreshed?: RefreshKey[][] } = {}) {
  const sources: Partial<LocalSources> = { credentials, workspace: options.workspace, env: options.env ?? {},
    cache: (server, account) => readCache(server, account, cacheDir),
    refresh: (_server, _account, keys) => { options.refreshed?.push(keys); } };
  const lines = completeCommand(['zsh', ...words], sources).trimEnd().split('\n');
  const adds = lines.pop()!;
  return { values: lines.map((line) => line.split('\t')[0]!), about: Object.fromEntries(lines.map((line) => line.split('\t') as [string, string])), adds };
}

function workspaceOf(manifest: Partial<Workspace['manifest']>, account?: string): Workspace {
  const root = fs.mkdtempSync(path.join(temp, 'ws-'));
  fs.mkdirSync(path.join(root, '.tavya'));
  fs.writeFileSync(path.join(root, '.tavya', 'workspace.json'), JSON.stringify({ version: 1, server: SERVER, resources: {}, secretFiles: {},
    ...(account ? { account } : {}), manifest: { version: 1, organization: { id: 'org_acme', name: 'Acme Inc', slug: 'acme' }, directory: 'web', workdir: 'web',
      repositories: [], resources: [], secrets: [], install: [], ...manifest } }));
  return Workspace.find(root)!;
}

describe('commands, subcommands and flags', () => {
  it('completes commands, and subcommands (`task l` → list, logs)', () => {
    expect(zsh(['']).values).toEqual(expect.arrayContaining(['clone', 'task', 'completion', 'secrets']));
    expect(zsh(['']).values).not.toContain('__complete');
    expect(zsh(['task', 'l']).values).toEqual(expect.arrayContaining(['list', 'logs']));
    expect(zsh(['task', 'status', '']).values).toEqual(expect.arrayContaining(['add', 'set', 'dismiss']));
    expect(zsh(['personal', 'managers', '']).values).toEqual(['list', 'link', 'browse', 'add', 'rm']);
    // An alias of a command, once nothing else matches.
    expect(zsh(['tas']).values).toContain('task');
    expect(zsh(['st']).values).toEqual(expect.arrayContaining(['status', 'setup']));
    // Finish is offered; `confirm`, its former name, still works but is never offered.
    expect(zsh(['task', '']).values).toContain('finish');
    expect(zsh(['task', '']).values).not.toContain('confirm');
    expect(zsh(['task', 'conf']).values).toEqual([]);
  });

  it('completes each command’s own flags (with the global ones), not its neighbours’', () => {
    const flags = zsh(['task', 'new', '--']).values;
    expect(flags).toEqual(expect.arrayContaining(['--title', '--computer', '--region', '--project', '--account', '--json']));
    expect(flags).not.toContain('--follow');
    expect(zsh(['task', 'logs', '-']).values).toContain('--follow');
    expect(zsh(['pull', '--no']).values).toEqual(expect.arrayContaining(['--no-resources', '--no-secrets']));
    expect(zsh(['pull', '--no']).about['--no-resources']).toBe('Without data');
    // Hidden flags (former names, internal ones) are never offered.
    expect(zsh(['resume', '--']).values).not.toContain('--fork');
    expect(zsh(['accounts', '--']).values).not.toContain('--names');
    // A flag given once is not offered again (unless it repeats).
    expect(zsh(['task', 'new', '--draft', '--']).values).not.toContain('--draft');
    expect(zsh(['import', '--data', 'a', '--']).values).toContain('--data');
  });

  it('completes enum values, after a space or an =', () => {
    expect(zsh(['env', '--format', '']).values).toEqual(['dotenv', 'shell', 'json']);
    expect(zsh(['env', '--format=']).values).toEqual(['--format=dotenv', '--format=shell', '--format=json']);
    expect(zsh(['task', 'new', '--region', '']).values).toEqual(['eu', 'us']);
    expect(zsh(['task', 'new', '--computer', '']).values).toEqual(expect.arrayContaining(['any', 'none', 'hetzner']));
    expect(zsh(['completion', '']).values).toEqual(['bash', 'zsh', 'fish']);
    expect(zsh(['task', 'status', 'set', '12', 'item-1', '']).values).toEqual(['todo', 'working', 'blocked', 'done', 'dropped']);
    expect(zsh(['task', 'status', 'set', 'item-1', '']).values).toEqual(['todo', 'working', 'blocked', 'done', 'dropped']);
    expect(zsh(['personal', 'managers', 'link', 'bitwarden', '--region', '']).values).toEqual(['us', 'eu']);
  });

  it('offers nothing, and never file names, for free text; files and folders where paths go', () => {
    for (const words of [['login', '--name', ''], ['task', 'new', '--title', ''], ['task', 'new', 'fix', 'the', ''], ['emit', ''], ['glossary', '']])
      expect(zsh(words), words.join(' ')).toEqual({ values: [], about: {}, adds: ':none' });
    expect(zsh(['add', '']).adds).toBe(':files');
    expect(zsh(['task', 'new', '--prompt-file', '']).adds).toBe(':files');
    expect(zsh(['import', '--skip', '']).adds).toBe(':files');
    expect(zsh(['import', '']).adds).toBe(':dirs');
    expect(zsh(['clone', 'acme/web', '']).adds).toBe(':dirs');
    expect(zsh(['run', '--', '']).adds).toBe(':commands');
    expect(zsh(['run', '--', 'npm', '']).adds).toBe(':files');
    expect(zsh(['run', '']).adds).toBe(':commands');
    expect(zsh(['run', 'npm', '']).adds).toBe(':files');
    expect(zsh(['exec', '12', '--', '']).adds).toBe(':none');
    // Not a command: nothing.
    expect(zsh(['frobnicate', '']).values).toEqual([]);
  });
});

describe('accounts (local)', () => {
  it('offers every account after use, logout and --account, each named as `tavya use` takes it', () => {
    for (const words of [['use', ''], ['logout', ''], ['--account', ''], ['task', 'list', '--account', ''], ['relay', '--account', '']]) {
      const { values } = zsh(words);
      expect(values, words.join(' ')).toEqual(expect.arrayContaining(['ada', 'nisada', 'stage']));
    }
    const { about } = zsh(['use', '']);
    expect(about.nisada).toContain('Niṣāda');
    expect(about.stage).toContain('staging.example');
  });
});

describe('projects, tasks and secrets (from the cache)', () => {
  it('offers the active account’s projects for --project, clone and open', () => {
    expect(zsh(['task', 'list', '--project', '']).values).toEqual(['acme/web-site', 'acme/api']);
    expect(zsh(['clone', '']).values).toEqual(expect.arrayContaining(['acme/web-site', 'acme/api']));
    expect(zsh(['open', '']).about['acme/web-site']).toBe('Web Site');
    expect(zsh(['projects', '--organization', '']).values).toEqual(['acme']);
  });

  it('respects --account and TAVYA_ACCOUNT on the line', () => {
    expect(zsh(['--account', 'nisada', 'clone', '']).values).toEqual(['nisada/lab']);
    expect(zsh(['clone', '--account', 'nisada', '']).values).toEqual(['nisada/lab']);
    expect(zsh(['clone', ''], { env: { TAVYA_ACCOUNT: 'nisada' } }).values).toEqual(['nisada/lab']);
    // An account of another server: that server's cache (nothing kept for it yet).
    expect(zsh(['--account', 'nisada', 'open', 'nisada/lab#']).values).toEqual(['nisada/lab#3']);
    expect(zsh(['clone', '--account', 'stage', '']).values).toEqual([]);
    // An account nobody here has: nothing, not the active one's.
    expect(zsh(['clone', '--account', 'nobody', '']).values).toEqual([]);
  });

  it('offers a workspace’s recent tasks by number, with their titles, open ones first', () => {
    const workspace = workspaceOf({ project: { id: 'proj_web', name: 'Web Site' } });
    const { values, about } = zsh(['task', 'show', ''], { workspace });
    expect(values).toEqual(['12', '7', '1']);
    expect(about['7']).toBe('Fix the login');
    expect(about['1']).toBe('Old landing page (done)');
    for (const words of [['task', 'cat', ''], ['attach', ''], ['fork', ''], ['task', 'status', 'add', ''], ['bookmark', 'show', ''], ['task', 'say', '']])
      expect(zsh(words, { workspace }).values, words.join(' ')).toEqual(['12', '7', '1']);
    // `tavya todo 1…` names a task where a subcommand may stand.
    expect(zsh(['todo', '1'], { workspace }).values).toEqual(['12', '7', '1']);
    expect(zsh(['todo', 'se'], { workspace }).values).toEqual(expect.arrayContaining(['set', 'seen']));
  });

  it('offers `<org>/<project>#<n>` outside a workspace: the recent tasks of every project kept, or one project’s', () => {
    expect(zsh(['task', 'show', '']).values).toEqual(['acme/web-site#12', 'acme/web-site#7', 'acme/web-site#1']);
    expect(zsh(['open', 'acme/web-site#']).values).toEqual(['acme/web-site#12', 'acme/web-site#7', 'acme/web-site#1']);
    expect(zsh(['task', 'show', '--project', 'acme/web-site', '']).values).toEqual(['12', '7', '1']);
  });

  it('offers secret names for secrets rm/set, from the cache and the workspace', () => {
    const workspace = workspaceOf({ project: { id: 'proj_web', name: 'Web Site' }, secrets: [{ id: 's1', name: 'LOCAL_ONLY', configured: true }] });
    expect(zsh(['secrets', 'rm', ''], { workspace }).values).toEqual(['STRIPE_KEY', 'DATABASE_URL', 'LOCAL_ONLY']);
    expect(zsh(['secrets', 'rm', '--project', 'acme/web-site', '']).values).toEqual(['STRIPE_KEY', 'DATABASE_URL']);
  });

  it('offers the workspace’s data and repositories (diff, --repository)', () => {
    const workspace = workspaceOf({ project: { id: 'proj_web', name: 'Web Site' },
      resources: [{ id: 'r', name: 'corpus', driver: 'restic', path: 'data/corpus', shape: 'directory', access: 'read', transferable: true }],
      repositories: [{ name: 'web', role: 'development', sshUrl: '', branch: 'main' }] });
    expect(zsh(['diff', ''], { workspace }).values).toEqual(['corpus']);
    expect(zsh(['secrets', 'set', 'X', '--repository', ''], { workspace }).values).toEqual(['web']);
  });

  it('with no cache: no suggestions and no error, and a background refresh is asked for', () => {
    const refreshed: RefreshKey[][] = [];
    const empty = new Credentials(path.join(temp, 'config-fresh'), { keychain: false });
    return empty.save(SERVER, { id: 'user_new' }, { accessToken: 't' }, { activate: true }).then(() => {
      const lines = completeCommand(['zsh', 'clone', ''], { credentials: empty, workspace: undefined, env: {},
        cache: (server, account) => readCache(server, account, path.join(temp, 'no-cache-here')),
        refresh: (_s, _a, keys) => { refreshed.push(keys); } });
      expect(lines).toBe(':none\n');
      expect(refreshed).toEqual([['projects']]);
    });
  });

  it('a stale cache still answers, and asks for a refresh; a fresh one does not', () => {
    const refreshed: RefreshKey[][] = [];
    const workspace = workspaceOf({ project: { id: 'proj_web', name: 'Web Site' } });
    expect(zsh(['task', 'show', ''], { workspace, refreshed }).values).toEqual(['12', '7', '1']);
    expect(refreshed).toEqual([]);
    changeCache(SERVER, ADA.id, (data) => { data.tasks!.proj_web!.at -= 10 * 60_000; }, cacheDir);
    expect(zsh(['task', 'show', ''], { workspace, refreshed }).values).toEqual(['12', '7', '1']);
    expect(refreshed).toEqual([['tasks:proj_web']]);
  });

  it('a broken cache file offers nothing and never fails', () => {
    const broken = path.join(temp, 'broken');
    fs.mkdirSync(broken, { recursive: true });
    fs.writeFileSync(cacheFile(SERVER, ADA.id, broken), '{ not json');
    expect(completeCommand(['zsh', 'clone', ''], { credentials, workspace: undefined, env: {},
      cache: (server, account) => readCache(server, account, broken), refresh: () => undefined })).toBe(':none\n');
  });
});

describe('bash', () => {
  const bash = (line: string, wordbreaks?: string) => completeCommand(['bash', line, ...(wordbreaks !== undefined ? [wordbreaks] : [])],
    { credentials, workspace: undefined, env: {}, cache: (server, account) => readCache(server, account, cacheDir), refresh: () => undefined }).trimEnd().split('\n');

  it('splits the line as bash does', () => {
    expect(shellWords('tavya task new "fix the')).toEqual(['tavya', 'task', 'new', 'fix the']);
    expect(shellWords("tavya use 'Ni")).toEqual(['tavya', 'use', 'Ni']);
    expect(shellWords('tavya add my\\ fi')).toEqual(['tavya', 'add', 'my fi']);
    expect(shellWords('tavya task ')).toEqual(['tavya', 'task', '']);
  });

  it('gets matching candidates only, escaped, ending in a space; several with their descriptions in a column', () => {
    expect(bash('tavya task li')).toEqual(['list ', ':none']);
    expect(bash('tavya env --format=j')).toEqual(['json ', ':none']);
    // `:` breaks words for bash too: what follows it is what bash replaces.
    expect(bash('tavya --url https://tav')).toEqual(['//tavya.example ', ':none']);
    expect(bash('tavya --url https://tav', '"\'><=;|&(')).toEqual(['https://tavya.example ', ':none']);
    expect(bash('tavya task l')).toEqual(['list  (Open tasks)', 'logs  (Its events)', ':none']);
    expect(bash('tavya add my\\ fi')).toEqual([':files\tmy fi']);
    expect(bash('tavya add --data=sr')).toEqual([':files\tsr']);
    expect(bash('tavya login --name ')).toEqual([':none']);
    expect(bashEscape("it's a (test)")).toBe("it\\'s\\ a\\ \\(test\\)");
  });

  it('renders the other shells’ lines as value and description', () => {
    expect(render('fish', { candidates: [{ value: 'a', about: 'two\nlines' }, { value: 'b' }], adds: 'none' }, '')).toEqual(['a\ttwo lines', 'b', ':none']);
  });
});

describe('the cache, filled by ordinary commands', () => {
  let server: http.Server;
  let url: string;
  const seen: string[] = [];
  beforeAll(async () => {
    server = http.createServer((request, response) => {
      seen.push(`${request.url} ${request.headers.authorization}`);
      const json = (value: unknown) => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(value)); };
      if (request.url === '/api/projects') return json([{ id: 'proj_x', name: 'X Ray', organizationId: 'org_x' }]);
      if (request.url === '/api/organizations') return json([{ id: 'org_x', name: 'Xen', slug: 'xen' }]);
      if (request.url?.startsWith('/api/projects/proj_x/tasks')) return json({ tasks: [{ id: 't', num: 4, title: 'Four' }], total: 1 });
      if (request.url === '/api/projects/proj_x/secrets') return json({ secrets: [{ name: 'TOKEN' }] });
      if (request.url === '/api/slow') return void setTimeout(() => json([]), 10_000);
      response.statusCode = 404; response.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('keeps the lists any command reads through Api (projects, tasks, secrets)', async () => {
    const store = new Credentials(path.join(temp, 'config-api'), { keychain: false });
    await store.save(url, { id: 'user_x' }, { accessToken: 'x-token' }, { activate: true });
    const before = process.env.TAVYA_COMPLETION_DIR;
    process.env.TAVYA_COMPLETION_DIR = path.join(temp, 'cache-api');
    try {
      const api = new Api(url, store, '');
      await api.get('/api/projects');
      await api.get('/api/projects/proj_x/tasks');
      await api.get('/api/projects/proj_x/secrets');
      const data = readCache(url, 'user_x', path.join(temp, 'cache-api'));
      expect(data.projects?.items).toEqual([{ id: 'proj_x', name: 'X Ray', organizationId: 'org_x' }]);
      expect(data.tasks?.proj_x?.items).toEqual([{ id: 't', num: 4, title: 'Four' }]);
      expect(data.secrets?.proj_x?.items).toEqual(['TOKEN']);
      // A token from the environment is nobody's account here: nothing is kept for it.
      await new Api(url, store, 'env-token').get('/api/organizations');
      expect(readCache(url, 'user_x', path.join(temp, 'cache-api')).organizations).toBeUndefined();
    } finally {
      if (before === undefined) delete process.env.TAVYA_COMPLETION_DIR; else process.env.TAVYA_COMPLETION_DIR = before;
    }
  });

  it('refreshes in the background with the stored access token only, never renewing it', async () => {
    const store = new Credentials(path.join(temp, 'config-refresh'), { keychain: false });
    await store.save(url, { id: 'user_r' }, { accessToken: 'r-token', refreshToken: 'never-spent', expiresAt: Date.now() + 3_600_000 }, { activate: true });
    const dir = path.join(temp, 'cache-refresh');
    seen.length = 0;
    await refreshCompletion([url, 'user_r', 'projects', 'tasks:proj_x', 'secrets:proj_x'], store, dir);
    const data = readCache(url, 'user_r', dir);
    expect(data.organizations?.items[0]?.slug).toBe('xen');
    expect(data.tasks?.proj_x?.items[0]?.title).toBe('Four');
    expect(data.secrets?.proj_x?.items).toEqual(['TOKEN']);
    expect(seen.every((line) => line.endsWith('Bearer r-token'))).toBe(true);
    expect(seen.some((line) => line.includes('oauth'))).toBe(false);
    // About to expire: left for an ordinary command to renew.
    await store.save(url, { id: 'user_r' }, { accessToken: 'r-token', refreshToken: 'never-spent', expiresAt: Date.now() + 10_000 }, { activate: true });
    seen.length = 0;
    await refreshCompletion([url, 'user_r', 'projects'], store, path.join(temp, 'cache-refresh-2'));
    expect(seen).toEqual([]);
  });

  it('starts one background refresh for what is stale, at most every 20 seconds', () => {
    const dir = path.join(temp, 'cache-later');
    const started: string[][] = [];
    const start = (_command: string, args: string[]) => { started.push(args.slice(-4)); };
    const now = Date.now();
    expect(refreshLater(url, 'user_l', ['projects', 'tasks:p1'], dir, now, start)).toBe(true);
    expect(refreshLater(url, 'user_l', ['projects', 'tasks:p1'], dir, now + 1000, start)).toBe(false);
    expect(refreshLater(url, 'user_l', ['projects', 'tasks:p1'], dir, now + 25_000, start)).toBe(true);
    remember(url, 'user_l', '/api/projects', [], dir, now + 26_000);
    expect(refreshLater(url, 'user_l', ['projects'], dir, now + 60_000, start)).toBe(false);
    expect(started[0]).toEqual([url, 'user_l', 'projects', 'tasks:p1']);
  });

  it('the real `tavya __complete` answers well under 150 ms and starts a refresh that fills the cache', async () => {
    const config = path.join(temp, 'config-real');
    const store = new Credentials(config, { keychain: false });
    await store.save(url, { id: 'user_real' }, { accessToken: 'real-token' }, { activate: true });
    const out = path.join(temp, 'bundle');
    execFileSync(process.execPath, ['-e', `require('esbuild').buildSync({ entryPoints: ['src/cli/bin.ts'], bundle: true, platform: 'node', format: 'esm',
      target: 'node22', outfile: ${JSON.stringify(path.join(out, 'tavya.mjs'))}, logLevel: 'error' })`], { cwd: path.join(__dirname, '..') });
    const env: NodeJS.ProcessEnv = { ...process.env, TAVYA_CONFIG_DIR: config, TAVYA_COMPLETION_DIR: path.join(temp, 'cache-real'), TAVYA_URL: url };
    delete env.TAVYA_COMPLETION_REFRESH;
    const times: number[] = [];
    let first = '';
    for (let i = 0; i < 7; i++) {
      const started = process.hrtime.bigint();
      const run = spawnSync(process.execPath, [path.join(out, 'tavya.mjs'), '__complete', 'zsh', 'clone', ''], { encoding: 'utf8', env });
      times.push(Number(process.hrtime.bigint() - started) / 1e6);
      if (i === 0) first = run.stdout;
    }
    times.sort((a, b) => a - b);
    console.log(`tavya __complete: median ${times[3]!.toFixed(0)} ms (${times.map((t) => t.toFixed(0)).join(', ')})`);
    expect(times[3]).toBeLessThan(150);
    // Nothing kept yet: nothing offered — and the refresh it started fills the cache for the next Tab.
    expect(first).toBe(':none\n');
    for (let i = 0; i < 50 && !readCache(url, 'user_real', path.join(temp, 'cache-real')).projects; i++) await new Promise((resolve) => setTimeout(resolve, 100));
    const next = spawnSync(process.execPath, [path.join(out, 'tavya.mjs'), '__complete', 'zsh', 'clone', ''], { encoding: 'utf8', env });
    expect(next.stdout).toBe('xen/x-ray\tX Ray\n:none\n');
  }, 60_000);
});
