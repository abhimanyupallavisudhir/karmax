import { afterEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { GITHUB_GIT_ROUTE, GithubGitGateway, reportedResults, type GatewayDecision, type GithubGitGatewayOptions,
  type TransferOutcome } from '../src/gateway/github-git-gateway.js';
import { GITHUB_GATEWAY_CONFIG, githubGatewayGitConfig, installGithubGateway } from '../src/world/github-gateway-config.js';
import { fakeGithub } from './helpers/fake-github-git.js';

const cleanups: Array<() => Promise<void> | void> = [];
const pktHex = (length: number) => length.toString(16).padStart(4, '0');
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const identity = { GIT_AUTHOR_NAME: 'Nadia', GIT_AUTHOR_EMAIL: 'nadia@example.com', GIT_COMMITTER_NAME: 'Nadia', GIT_COMMITTER_EMAIL: 'nadia@example.com' };
/** Git as a world runs it: tavya's file as its global configuration, the task's token in the environment. */
const worldGit = (home: string, token = 'task-token') => ({ ...process.env, ...identity, HOME: home, GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_TERMINAL_PROMPT: '0', KARMAX_TOKEN: token });
/** Git runs as its own process: the servers it talks to are in this one, so it must not block it. */
const run = (cwd: string, args: string[], env: NodeJS.ProcessEnv) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile('git', args, { cwd, env, encoding: 'utf8', timeout: 300_000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) =>
      resolve({ code: error ? Number((error as { code?: unknown }).code) || 1 : 0, stdout, stderr }));
  });
const must = async (cwd: string, args: string[], env: NodeJS.ProcessEnv) => {
  const result = await run(cwd, args, env);
  if (result.code !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};
const listen = async (server: http.Server) => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

async function fixture(options: Partial<GithubGitGatewayOptions> & { decide?: GithubGitGatewayOptions['decide'] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-gateway-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const remotes = path.join(dir, 'github');
  const bare = async (slug: string, branches: string[] = ['main']) => {
    const repo = path.join(remotes, `${slug}.git`);
    fs.mkdirSync(repo, { recursive: true });
    await must(repo, ['init', '--bare', '-q', '-b', 'main'], process.env);
    await must(repo, ['config', 'http.receivepack', 'true'], process.env);
    const seed = fs.mkdtempSync(path.join(dir, 'seed-'));
    await must(seed, ['init', '-q', '-b', 'main'], { ...process.env, ...identity });
    fs.writeFileSync(path.join(seed, 'README.md'), `# ${slug}\n`);
    await must(seed, ['add', '.'], process.env);
    await must(seed, ['commit', '-qm', 'first'], { ...process.env, ...identity });
    for (const branch of branches) await must(seed, ['push', '-q', repo, `HEAD:refs/heads/${branch}`], process.env);
    return repo;
  };
  await bare('acme/app', ['main', 'release']);
  await bare('acme/public-thing');
  const github = await fakeGithub(remotes, { 'acme/app': 'ghs_app' }, listen);
  const outcomes: Array<TransferOutcome & { slug: string }> = [];
  const decide: GithubGitGatewayOptions['decide'] = options.decide ?? (async (token, owner, name, service): Promise<GatewayDecision> => {
    if (token !== 'task-token') return { refuse: { status: 401, message: 'tavya did not accept this token' } };
    const slug = `${owner}/${name}`;
    if (slug === 'acme/public-thing') return service === 'git-upload-pack' ? { allow: { slug } }
      : { refuse: { status: 404, message: `${slug} is not reachable through tavya` } };
    if (slug !== 'acme/app') return { refuse: { status: 404, message: 'not found' } };
    return { allow: { slug, upstreamToken: async () => 'ghs_app', done: (outcome) => { outcomes.push({ ...outcome, slug }); },
      refusal: (update) => update.ref === 'refs/heads/main'
        ? 'main is acme/app\'s default branch: it changes only through tavya\'s landing (finish with open_pr)'
        : update.ref.startsWith('refs/heads/tavya/task_mine') ? undefined
          : `pushing ${update.ref} needs repository:write:acme/app: ask with request_permission(capabilities: ["repository:write:acme/app"])` } };
  });
  const gateway = new GithubGitGateway({ upstream: github.url, decide, ...options });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!url.pathname.startsWith(GITHUB_GIT_ROUTE)) { res.writeHead(404); return void res.end(); }
    void gateway.handle(req, res, url.pathname.slice(GITHUB_GIT_ROUTE.length) + url.search);
  });
  server.requestTimeout = 0;
  const base = await listen(server);
  const home = fs.mkdtempSync(path.join(dir, 'home-'));
  fs.writeFileSync(path.join(home, '.gitconfig'), githubGatewayGitConfig(base, ['acme']));
  const work = (name: string) => fs.mkdtempSync(path.join(dir, `${name}-`));
  return { dir, remotes, github, gateway, base, home, env: worldGit(home), work, outcomes, server };
}

describe('Git in a world, through tavya\'s gateway', () => {
  it('clones, fetches and pushes the task\'s branch by GitHub\'s own URLs, with no GitHub token in the world', async () => {
    const { github, env, work, outcomes, remotes } = await fixture();
    const clone = path.join(work('clone'), 'app');
    // The URL a world's checkout has as origin, and the one a person would paste.
    await must(path.dirname(clone), ['clone', '-q', 'git@github.com:acme/app.git', clone], env);
    expect(fs.readFileSync(path.join(clone, 'README.md'), 'utf8')).toBe('# acme/app\n');
    await must(clone, ['fetch', '-q', 'https://github.com/acme/app', 'release'], env);
    fs.writeFileSync(path.join(clone, 'change.txt'), 'hello\n');
    await must(clone, ['add', '.'], env);
    await must(clone, ['commit', '-qm', 'change'], env);
    await must(clone, ['push', '-q', 'origin', 'HEAD:refs/heads/tavya/task_mine'], env);
    const tip = await must(clone, ['rev-parse', 'HEAD'], env);
    expect(await must(path.join(remotes, 'acme/app.git'), ['rev-parse', 'refs/heads/tavya/task_mine'], process.env)).toBe(tip);
    // GitHub saw only the installation token, which never reached the world.
    expect(new Set(github.seen.map((each) => each.token))).toEqual(new Set(['ghs_app']));
    expect(JSON.stringify(env)).not.toContain('ghs_app');
    const pushed = outcomes.find((each) => each.service === 'git-receive-pack');
    expect(pushed).toMatchObject({ status: 200, refs: [{ ref: 'refs/heads/tavya/task_mine', new: tip, result: 'ok' }] });
    expect(pushed!.bytesIn).toBeGreaterThan(100);
    expect(outcomes.filter((each) => each.service === 'git-upload-pack').length).toBeGreaterThanOrEqual(2);
  }, 60_000);

  it('refuses a push to the default branch, and one it needs a grant for, saying exactly what to ask for', async () => {
    const { env, work, remotes, outcomes } = await fixture();
    const clone = path.join(work('clone'), 'app');
    await must(path.dirname(clone), ['clone', '-q', 'https://github.com/acme/app.git', clone], env);
    fs.writeFileSync(path.join(clone, 'change.txt'), 'straight to main\n');
    await must(clone, ['add', '.'], env);
    await must(clone, ['commit', '-qm', 'skip review'], env);
    const before = await must(path.join(remotes, 'acme/app.git'), ['rev-parse', 'main'], process.env);
    const main = await run(clone, ['push', 'origin', 'HEAD:main'], env);
    expect(main.code).not.toBe(0);
    expect(main.stderr).toContain('[remote rejected]');
    expect(main.stderr).toContain('it changes only through tavya\'s landing (finish with open_pr)');
    const other = await run(clone, ['push', 'origin', 'HEAD:refs/heads/feature'], env);
    expect(other.stderr).toContain('request_permission(capabilities: ["repository:write:acme/app"])');
    // Both at once: nothing of the push lands.
    const both = await run(clone, ['push', 'origin', 'HEAD:refs/heads/tavya/task_mine', 'HEAD:main'], env);
    expect(both.code).not.toBe(0);
    expect(await must(path.join(remotes, 'acme/app.git'), ['rev-parse', 'main'], process.env)).toBe(before);
    expect((await run(path.join(remotes, 'acme/app.git'), ['rev-parse', '--verify', '-q', 'refs/heads/tavya/task_mine'], process.env)).code).not.toBe(0);
    expect(outcomes.filter((each) => each.service === 'git-receive-pack').map((each) => each.refs!.map((ref) => ref.result)))
      .toEqual([['refused'], ['refused'], ['refused', 'refused']]);
  }, 60_000);

  it('refuses a token tavya does not accept, and reads a public repository of the account anonymously', async () => {
    const { work, home, env, github } = await fixture();
    const denied = await run(work('denied'), ['clone', '-q', 'https://github.com/acme/app.git', 'app'], worldGit(home, 'stolen'));
    expect(denied.code).not.toBe(0);
    expect(denied.stderr).toContain('tavya did not accept this token');
    const target = work('public');
    await must(target, ['clone', '-q', 'https://github.com/acme/public-thing', 'thing'], env);
    expect(github.seen.filter((each) => each.slug === 'acme/public-thing').every((each) => !each.token)).toBe(true);
    const push = await run(path.join(target, 'thing'), ['push', 'origin', 'HEAD:refs/heads/x'], env);
    expect(push.stderr).toContain('acme/public-thing is not reachable through tavya');
  }, 60_000);

  it('is installed into a world once, however many turns rewrite it', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-gateway-home-'));
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const env = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
    const world = { exec: (command: string, args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
      execFile(command, args, { env, encoding: 'utf8' }, (error, stdout, stderr) => resolve({ code: error ? 1 : 0, stdout, stderr }))) };
    await installGithubGateway(world as any, 'https://tavya.example', ['acme']);
    await installGithubGateway(world as any, 'https://tavya.example', ['acme', 'lab']);
    expect(await must(home, ['config', '--global', '--get-all', 'include.path'], env)).toBe(path.join(home, GITHUB_GATEWAY_CONFIG));
    expect(await must(home, ['config', '--get-urlmatch', 'credential.helper', 'https://tavya.example/git/github/lab/x.git'], env)).toContain('KARMAX_TOKEN');
    const rewritten = await must(home, ['ls-remote', '--get-url', 'git@github.com:lab/paper.git'], env);
    expect(rewritten).toBe('https://tavya.example/git/github/lab/paper.git');
    expect(await must(home, ['ls-remote', '--get-url', 'https://github.com/someone/else.git'], env)).toBe('https://github.com/someone/else.git');
  });

  it('leaves the repositories of other GitHub accounts to GitHub', () => {
    const config = githubGatewayGitConfig('https://tavya.example/', ['Acme', 'bad owner', 'acme']);
    expect(config).toContain('[url "https://tavya.example/git/github/Acme/"]');
    expect(config).toContain('\tinsteadOf = git@github.com:acme/');
    expect(config).not.toContain('bad owner');
    expect(config).not.toMatch(/insteadOf = https:\/\/github\.com\/\n/);
    expect(config).toContain('[credential "https://tavya.example"]');
  });

  it('waits for a turn when the gateway is at its cap, and refuses at once when the server is low on memory or disk', async () => {
    let free = { freeMemory: 8e9, freeDisk: 1e12 };
    const { env, work, gateway } = await fixture({ maxTransfers: 1, resources: () => free });
    const first = work('one'), second = work('two');
    const both = await Promise.all([run(first, ['clone', '-q', 'https://github.com/acme/app', 'app'], env),
      run(second, ['clone', '-q', 'https://github.com/acme/app', 'app'], env)]);
    expect(both.map((each) => each.code)).toEqual([0, 0]);
    expect(gateway.load()).toMatchObject({ active: 0, waiting: 0, max: 1 });
    free = { freeMemory: 10e6, freeDisk: 1e12 };
    const low = await run(work('low'), ['clone', '-q', 'https://github.com/acme/app', 'app'], env);
    expect(low.code).not.toBe(0);
    expect(low.stderr).toContain('low on memory');
    free = { freeMemory: 8e9, freeDisk: 10e6 };
    expect((await run(work('disk'), ['clone', '-q', 'https://github.com/acme/app', 'app'], env)).stderr).toContain('low on disk');
  }, 60_000);

  it('streams a push of 150 MB of binary files to GitHub without holding it', async () => {
    const { env, work, remotes, outcomes } = await fixture();
    const clone = path.join(work('clone'), 'app');
    await must(path.dirname(clone), ['clone', '-q', 'https://github.com/acme/app.git', clone], env);
    fs.mkdirSync(path.join(clone, 'data'));
    // Random bytes do not compress: the pack is as large as the files.
    for (let index = 0; index < 3; index++) fs.writeFileSync(path.join(clone, 'data', `part-${index}.bin`), crypto.randomBytes(50 * 1024 * 1024));
    await must(clone, ['add', '.'], env);
    await must(clone, ['commit', '-qm', 'data'], env);
    const rss = process.memoryUsage().rss;
    let peak = rss;
    const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 50);
    try { await must(clone, ['push', '-q', 'origin', 'HEAD:refs/heads/tavya/task_mine'], env); }
    finally { clearInterval(sampler); }
    expect(await must(path.join(remotes, 'acme/app.git'), ['rev-parse', 'refs/heads/tavya/task_mine'], process.env))
      .toBe(await must(clone, ['rev-parse', 'HEAD'], env));
    const pushed = outcomes.find((each) => each.service === 'git-receive-pack' && each.refs?.length)!;
    expect(pushed.bytesIn).toBeGreaterThan(150 * 1024 * 1024);
    // The gateway and the fake GitHub share this process: both together stay far below the push.
    expect(peak - rss).toBeLessThan(80 * 1024 * 1024);
  }, 300_000);

  it('times out a transfer only when it stalls', async () => {
    const stalled: http.ServerResponse[] = [];
    const silent = http.createServer((req, res) => { req.resume(); stalled.push(res); });
    const upstream = await listen(silent);
    const gateway = new GithubGitGateway({ upstream, stallMs: 300,
      decide: async (_token, owner, name) => ({ allow: { slug: `${owner}/${name}`, upstreamToken: async () => 'x' } }) });
    const server = http.createServer((req, res) => void gateway.handle(req, res, (req.url ?? '').slice(GITHUB_GIT_ROUTE.length)));
    const base = await listen(server);
    const started = Date.now();
    const status = await new Promise<number | string>((resolve) => {
      const request = http.request(`${base}${GITHUB_GIT_ROUTE}acme/app.git/git-upload-pack`, { method: 'POST',
        headers: { authorization: 'Bearer t', 'content-type': 'application/x-git-upload-pack-request' } }, (res) => {
        res.resume(); res.on('end', () => resolve(res.statusCode ?? 0));
      });
      request.on('error', (error) => resolve(error.message));
      request.end('0000');
    });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(status).toBe(504);
    expect(gateway.load().active).toBe(0);
  }, 30_000);

  it('reads a push\'s pkt-line lengths exactly as Git does, and its refs as bytes', async () => {
    const { base } = await fixture();
    const post = (body: Buffer) => new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
      const request = http.request(`${base}${GITHUB_GIT_ROUTE}acme/app.git/git-receive-pack`, { method: 'POST',
        headers: { authorization: 'Bearer task-token', 'content-type': 'application/x-git-receive-pack-request' } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      });
      request.on('error', reject);
      request.end(body);
    });
    // Number.parseInt takes each of these (0, 0x4a, -0, 0 = a flush); Git takes none.
    for (const length of ['0x00', ' 04a', '-000', '00zz']) {
      const answer = await post(Buffer.from(`${length}${'a'.repeat(40)} ${'b'.repeat(40)} refs/heads/main\0report-status\n0000`, 'latin1'));
      expect([length, answer.status, answer.body.toString()]).toEqual([length, 400, 'not a Git push: a bad pkt-line length\n']);
    }
    const command = (ref: Buffer, pad: number) => Buffer.concat([Buffer.from(`${'a'.repeat(40)} ${'b'.repeat(40)} `), ref,
      Buffer.from(`\0report-status agent=${'g'.repeat(pad)}\n`)]);
    // Upper-case hex digits are Git's too: the command is read (and refused, as main).
    const main = command(Buffer.from('refs/heads/main'), 0);
    const padded = command(Buffer.from('refs/heads/main'), 0xa0 - 4 - main.length);
    const upper = await post(Buffer.concat([Buffer.from('00A0'), padded, Buffer.from('0000')]));
    expect(upper.status).toBe(200);
    expect(upper.body.toString('latin1')).toContain('ng refs/heads/main main is acme/app\'s default branch');
    // A ref's bytes reach the check, and come back in its answer, unchanged.
    const accented = Buffer.from('refs/heads/dévelop', 'utf8');
    const line = command(accented, 1);
    const answer = await post(Buffer.concat([Buffer.from(pktHex(line.length + 4)), line, Buffer.from('0000')]));
    expect(answer.body.includes(Buffer.concat([Buffer.from('ng '), accented, Buffer.from(' pushing ')]))).toBe(true);
  }, 30_000);

  it('protects the branch GitHub advertises as HEAD when tavya has not recorded a default branch, and pushes no other branch when it advertises none', async () => {
    const seen: Array<string | undefined> = [];
    const { env, work, remotes } = await fixture({ decide: async (_token, owner, name) => ({ allow: { slug: `${owner}/${name}`,
      upstreamToken: async () => 'ghs_app', needsDefaultBranch: true,
      refusal: (update, context) => {
        seen.push(context?.defaultBranch);
        if (!context?.defaultBranch) return 'tavya could not learn the default branch';
        return update.ref === `refs/heads/${context.defaultBranch}` ? 'the default branch changes only through tavya\'s landing' : undefined;
      } } }) });
    const clone = path.join(work('clone'), 'app');
    await must(path.dirname(clone), ['clone', '-q', 'https://github.com/acme/app.git', clone], env);
    fs.writeFileSync(path.join(clone, 'change.txt'), 'x\n');
    await must(clone, ['add', '.'], env);
    await must(clone, ['commit', '-qm', 'x'], env);
    const main = await run(clone, ['push', 'origin', 'HEAD:main'], env);
    expect(main.code).not.toBe(0);
    expect(main.stderr).toContain('the default branch changes only through tavya\'s landing');
    await must(clone, ['push', '-q', 'origin', 'HEAD:refs/heads/feature'], env);
    expect(seen).toEqual(['main', 'main']);
    // GitHub's HEAD names a branch that does not exist: it advertises none, and the push is refused.
    await must(path.join(remotes, 'acme/app.git'), ['symbolic-ref', 'HEAD', 'refs/heads/nothing'], process.env);
    const unknown = await run(clone, ['push', 'origin', 'HEAD:refs/heads/feature-2'], env);
    expect(unknown.code).not.toBe(0);
    expect(unknown.stderr).toContain('tavya could not learn the default branch');
    expect(seen.at(-1)).toBeUndefined();
  }, 60_000);

  it('gives each task at most its share of the transfers, so one task cannot make the others wait', async () => {
    const held: http.ServerResponse[] = [];
    const upstream = await listen(http.createServer((req, res) => { req.resume(); req.on('end', () => held.push(res)); }));
    const gateway = new GithubGitGateway({ upstream, maxTransfers: 3, maxTransfersPerTask: 1, maxQueuedPerTask: 1,
      resources: () => ({ freeMemory: 8e9, freeDisk: 1e12 }),
      decide: async (token, owner, name) => ({ allow: { slug: `${owner}/${name}`, holder: token, upstreamToken: async () => 'x' } }) });
    const base = await listen(http.createServer((req, res) => void gateway.handle(req, res, (req.url ?? '').slice(GITHUB_GIT_ROUTE.length))));
    const fetchAs = (token: string) => new Promise<{ status: number; text: string }>((resolve) => {
      const request = http.request(`${base}${GITHUB_GIT_ROUTE}acme/app.git/git-upload-pack`, { method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/x-git-upload-pack-request' } }, (res) => {
        let text = '';
        res.on('data', (chunk: Buffer) => { text += chunk.toString(); });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      });
      request.on('error', (error) => resolve({ status: -1, text: error.message }));
      request.end('0000');
    });
    const until = async (condition: () => boolean) => {
      for (let waited = 0; !condition(); waited += 10) {
        if (waited > 10_000) throw new Error(`still ${JSON.stringify(gateway.load())}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    const a = [fetchAs('task-a'), fetchAs('task-a')];
    await until(() => gateway.load().active === 1 && gateway.load().waiting === 1);
    // A slot is free, but not for task-a: its own cap is reached, and so is its queue.
    const third = await fetchAs('task-a');
    expect(third.status).toBe(503);
    expect(third.text).toContain('this task already has 1 Git transfers running and 1 waiting');
    // Another task's fetch goes at once.
    const b = fetchAs('task-b');
    await until(() => gateway.load().active === 2);
    expect(gateway.load()).toMatchObject({ active: 2, waiting: 1, maxPerTask: 1 });
    const answer = setInterval(() => {
      for (const res of held.splice(0)) { res.writeHead(200, { 'content-type': 'application/x-git-upload-pack-result' }); res.end('0000'); }
    }, 10);
    try { expect((await Promise.all([...a, b])).map((each) => each.status)).toEqual([200, 200, 200]); }
    finally { clearInterval(answer); }
    expect(gateway.load()).toMatchObject({ active: 0, waiting: 0 });
  }, 30_000);

  it('reads each ref\'s result from a push\'s answer, inside side-band or not', () => {
    const text = '0030\x01000eunpack ok\n0019ok refs/heads/a\n0021ng refs/heads/b protected\n00000000';
    expect([...reportedResults(text)]).toEqual([['refs/heads/a', { ok: true }], ['refs/heads/b', { ok: false, reason: 'protected' }]]);
  });
});
