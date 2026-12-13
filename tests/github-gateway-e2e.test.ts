/**
 * A task's Git, end to end, as in a cloud world (wiki features/github-gateway):
 * its own token, the configuration tavya writes into the world, the gateway,
 * tavya's authorization and GitHub (`git http-backend` that takes only the
 * App's installation tokens). The world has no GitHub connection and no
 * credential: legibench3#27 needed both, and a deploy key.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { GithubGitAccess, recordRepositoryCreator } from '../src/platform/github-git-access.js';
import { GITHUB_GIT_ROUTE, GithubGitGateway } from '../src/gateway/github-git-gateway.js';
import { githubGatewayGitConfig } from '../src/world/github-gateway-config.js';
import { fakeGithub } from './helpers/fake-github-git.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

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

describe('a task\'s Git through tavya, with no GitHub connection and no credential', () => {
  it('creates its own repository and pushes 150 MB of binary files to it; in its project\'s repository it may push only its branch', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-e2e-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = await Store.create(':memory:', { hosted: true });
    cleanups.push(() => store.close());
    const tokens = new TokenAuthority(store);
    const organization = await store.createOrganization({ name: 'Lab', ownerUserId: 'owner' });
    const project = await store.createProject('Paper', {}, organization.id);
    const connection = await store.upsertGitConnection({ organizationId: organization.id, provider: 'github',
      installationId: '7', accountLogin: 'lab', accountType: 'User' });
    const repository = (name: string, id: string) => store.upsertRepository({ organizationId: organization.id, provider: 'github',
      providerId: id, owner: 'lab', name, sshUrl: `git@github.com:lab/${name}.git`, defaultBranch: 'main', private: true, gitConnectionId: connection.id });
    const paper = await repository('paper', '1');
    await store.attachProjectRepository({ projectId: project.id, repositoryId: paper.id });
    const task = await store.createTask({ projectId: project.id, title: 'Publish the code', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'x' } });
    // As POST /api/organizations/:id/repositories/create records it when the task's agent asks.
    const code = await repository('paper-code', '2');
    await recordRepositoryCreator(store, code, task.id, `task:${task.id}`);

    // GitHub: the paper with a history, the new repository empty (never pushed to, as #27's was).
    const remotes = path.join(dir, 'github');
    const identity = { GIT_AUTHOR_NAME: 'Ada', GIT_AUTHOR_EMAIL: 'ada@example.com', GIT_COMMITTER_NAME: 'Ada', GIT_COMMITTER_EMAIL: 'ada@example.com' };
    for (const name of ['paper', 'paper-code']) {
      const bare = path.join(remotes, 'lab', `${name}.git`);
      fs.mkdirSync(bare, { recursive: true });
      await must(bare, ['init', '--bare', '-q', '-b', 'main'], process.env);
    }
    const seed = path.join(dir, 'seed');
    fs.mkdirSync(seed);
    await must(seed, ['init', '-q', '-b', 'main'], { ...process.env, ...identity });
    fs.writeFileSync(path.join(seed, 'paper.tex'), '\\title{Results}\n');
    await must(seed, ['add', '.'], process.env);
    await must(seed, ['commit', '-qm', 'paper'], { ...process.env, ...identity });
    await must(seed, ['push', '-q', path.join(remotes, 'lab', 'paper.git'), 'main'], process.env);
    const github = await fakeGithub(remotes, { 'lab/paper': 'ghs_paper', 'lab/paper-code': 'ghs_paper-code' }, listen);

    const access = new GithubGitAccess({ store,
      caller: async (bearer) => { const record = await tokens.verify(bearer); return record ? { record, apiToken: bearer } : undefined; },
      check: async (bearer, capability, scope) => (await tokens.check(bearer, capability, scope)).ok,
      githubToken: async (repo) => `ghs_${repo.name}` });
    const gateway = new GithubGitGateway({ upstream: github.url, decide: (token, owner, name, service) => access.decide(token, owner, name, service) });
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      void gateway.handle(req, res, url.pathname.slice(GITHUB_GIT_ROUTE.length) + url.search);
    });
    server.requestTimeout = 0;
    const tavya = await listen(server);

    // The world: tavya's configuration, the turn's token, nothing else.
    const caps = ['project:read', 'task:git:publish', 'repository:read'];
    const { token } = await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: 'user:owner', projectId: project.id,
      ceiling: caps, grantorCaps: caps });
    const home = path.join(dir, 'home');
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, '.gitconfig'), githubGatewayGitConfig(tavya, ['lab']));
    const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', KARMAX_TOKEN: token, ...identity };

    // Its own new repository: any branch, the default one included.
    const data = path.join(dir, 'paper-code');
    fs.mkdirSync(path.join(data, 'results'), { recursive: true });
    await must(data, ['init', '-q', '-b', 'main'], env);
    for (let index = 0; index < 3; index++) fs.writeFileSync(path.join(data, 'results', `run-${index}.bin`), crypto.randomBytes(50 * 1024 * 1024));
    fs.writeFileSync(path.join(data, 'train.py'), 'print("train")\n');
    await must(data, ['add', '.'], env);
    await must(data, ['commit', '-qm', 'Experiment code and results'], env);
    await must(data, ['remote', 'add', 'origin', 'git@github.com:lab/paper-code.git'], env);
    await must(data, ['push', '-q', '-u', 'origin', 'main'], env);
    expect(await must(path.join(remotes, 'lab', 'paper-code.git'), ['rev-parse', 'main'], process.env)).toBe(await must(data, ['rev-parse', 'HEAD'], env));

    // Its project's repository: its own branch yes, main no (that lands through Review).
    const clone = path.join(dir, 'paper');
    await must(dir, ['clone', '-q', 'https://github.com/lab/paper.git', clone], env);
    fs.writeFileSync(path.join(clone, 'paper.tex'), '\\title{Results}\n\\author{Ada}\n');
    await must(clone, ['commit', '-qam', 'Authors'], env);
    const main = await run(clone, ['push', 'origin', 'HEAD:main'], env);
    expect(main.code).not.toBe(0);
    expect(main.stderr).toContain('main of lab/paper changes only through tavya\'s landing: finish with open_pr');
    await must(clone, ['push', '-q', 'origin', `HEAD:tavya/${task.id}`], env);
    const elsewhere = await run(clone, ['push', 'origin', 'HEAD:refs/heads/experiment'], env);
    expect(elsewhere.stderr).toContain('request_permission(capabilities: ["repository:write:lab/paper"])');

    // GitHub saw only installation tokens; the world held none.
    expect(new Set(github.seen.map((each) => each.token))).toEqual(new Set(['ghs_paper', 'ghs_paper-code']));
    expect(fs.readFileSync(path.join(home, '.gitconfig'), 'utf8')).not.toContain('ghs_');
    const audit = await store.auditRecentByActionPrefix('github.git.', 20);
    expect(audit.map((row) => row.action).sort()).toEqual(['github.git.push', 'github.git.push', 'github.git.push-refused', 'github.git.push-refused']);
    const pushed = (await store.eventsSince(task.id, 0)).filter((event) => event.type === 'github.git.pushed')
      .map((event) => event.payload as { repository: string; bytesIn: number });
    expect(pushed.find((each) => each.repository === 'lab/paper-code')!.bytesIn).toBeGreaterThan(150 * 1024 * 1024);
  }, 600_000);
});
