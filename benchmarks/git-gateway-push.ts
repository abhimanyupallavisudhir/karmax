/**
 * How much of tavya's server a large push through the Git gateway uses
 * (wiki features/github-gateway): one push of `GATEWAY_BENCH_MB` (default
 * 1100, legibench3#27's size) of incompressible files, then four concurrent
 * pushes of a quarter of that each, through `GithubGitGateway` in this
 * process, to a fake GitHub (`git http-backend`) in another one. This process's
 * resident memory is sampled every 50 ms; the result goes to
 * benchmarks/results/git-gateway-push-<MB>mb-<date>.json.
 *
 *   node --import tsx benchmarks/git-gateway-push.ts
 */
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { GITHUB_GIT_ROUTE, GithubGitGateway, type TransferOutcome } from '../src/gateway/github-git-gateway.js';
import { githubGatewayGitConfig } from '../src/world/github-gateway-config.js';
import { fakeGithub } from '../tests/helpers/fake-github-git.js';

const listen = async (server: http.Server) => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

if (process.argv[2] === 'upstream') {
  const { url } = await fakeGithub(process.argv[3]!, {}, listen);
  process.stdout.write(`${url}\n`);
} else await bench();

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => execFile('git', args, { cwd, env, encoding: 'utf8', maxBuffer: 64 << 20 },
    (error, stdout, stderr) => error ? reject(new Error(`git ${args.join(' ')}: ${stderr}`)) : resolve(stdout.trim())));
}

async function bench() {
  const megabytes = Number(process.env.GATEWAY_BENCH_MB ?? 1100);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-bench-'));
  const identity = { GIT_AUTHOR_NAME: 'Bench', GIT_AUTHOR_EMAIL: 'b@example.com', GIT_COMMITTER_NAME: 'Bench', GIT_COMMITTER_EMAIL: 'b@example.com' };
  try {
    const remotes = path.join(dir, 'github');
    const upstream = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), 'upstream', remotes], { stdio: ['ignore', 'pipe', 'inherit'] });
    const upstreamUrl = await new Promise<string>((resolve) => upstream.stdout.once('data', (chunk) => resolve(String(chunk).trim())));
    const outcomes: TransferOutcome[] = [];
    const gateway = new GithubGitGateway({ upstream: upstreamUrl,
      decide: async (_token, owner, name) => ({ allow: { slug: `${owner}/${name}`, done: (outcome) => { outcomes.push(outcome); } } }) });
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      void gateway.handle(req, res, url.pathname.slice(GITHUB_GIT_ROUTE.length) + url.search);
    });
    server.requestTimeout = 0;
    const tavya = await listen(server);
    const home = path.join(dir, 'home');
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, '.gitconfig'), githubGatewayGitConfig(tavya, ['bench']));
    const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', KARMAX_TOKEN: 'task', ...identity };

    const prepare = async (name: string, bytes: number) => {
      const bare = path.join(remotes, 'bench', `${name}.git`);
      fs.mkdirSync(bare, { recursive: true });
      await git(bare, ['init', '--bare', '-q', '-b', 'main'], process.env);
      await git(bare, ['config', 'http.receivepack', 'true'], process.env);
      const work = path.join(dir, name);
      fs.mkdirSync(path.join(work, 'data'), { recursive: true });
      await git(work, ['init', '-q', '-b', 'main'], env);
      const chunk = 64 << 20;
      for (let written = 0, index = 0; written < bytes; written += chunk, index++)
        fs.writeFileSync(path.join(work, 'data', `part-${index}.bin`), crypto.randomBytes(Math.min(chunk, bytes - written)));
      await git(work, ['add', '.'], env);
      await git(work, ['commit', '-qm', 'data'], env);
      await git(work, ['remote', 'add', 'origin', `https://github.com/bench/${name}.git`], env);
      return work;
    };
    const measure = async (label: string, pushes: Array<() => Promise<unknown>>) => {
      global.gc?.();
      const before = process.memoryUsage();
      let peakRss = before.rss, peakHeap = before.heapUsed;
      const sampler = setInterval(() => {
        const now = process.memoryUsage();
        peakRss = Math.max(peakRss, now.rss); peakHeap = Math.max(peakHeap, now.heapUsed);
      }, 50);
      const started = Date.now();
      const first = outcomes.length;
      try { await Promise.all(pushes.map((push) => push())); } finally { clearInterval(sampler); }
      const ms = Date.now() - started;
      const bytes = outcomes.slice(first).filter((each) => each.refs?.length).reduce((sum, each) => sum + each.bytesIn, 0);
      return { label, pushes: pushes.length, bytes, ms, mbPerSecond: Math.round(bytes / 1e6 / (ms / 1000)),
        rssBeforeMb: Math.round(before.rss / 1e6), rssPeakMb: Math.round(peakRss / 1e6), rssGrowthMb: Math.round((peakRss - before.rss) / 1e6),
        heapPeakMb: Math.round(peakHeap / 1e6) };
    };
    const big = await prepare('one', megabytes << 20);
    const single = await measure(`one push of ${megabytes} MB`, [() => git(big, ['push', '-q', 'origin', 'main'], env)]);
    console.log(single);
    const quarter = Math.round(megabytes / 4);
    const works = await Promise.all([0, 1, 2, 3].map((index) => prepare(`four-${index}`, quarter << 20)));
    const four = await measure(`four concurrent pushes of ${quarter} MB`, works.map((work) => () => git(work, ['push', '-q', 'origin', 'main'], env)));
    console.log(four);
    for (const [index, work] of [big, ...works].entries())
      if (await git(work, ['rev-parse', 'HEAD'], env) !== await git(path.join(remotes, 'bench', `${index ? `four-${index - 1}` : 'one'}.git`), ['rev-parse', 'main'], process.env))
        throw new Error(`push ${index} did not arrive`);
    const result = { date: new Date().toISOString(), node: process.version, cpus: os.cpus().length, memoryMb: Math.round(os.totalmem() / 1e6),
      note: 'RSS is of the process running the gateway; the fake GitHub runs in another process.', runs: [single, four] };
    const out = path.join(path.dirname(fileURLToPath(import.meta.url)), 'results', `git-gateway-push-${megabytes}mb-${result.date.slice(0, 10)}.json`);
    fs.writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
    console.log(`wrote ${out}`);
    server.closeAllConnections(); server.close(); upstream.kill();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
