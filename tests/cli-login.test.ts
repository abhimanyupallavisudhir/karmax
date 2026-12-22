import { afterAll, beforeAll, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';

/** The real `tavya` binary signing in to a real hosted gateway (Better Auth,
 * authorization, the OAuth server) and acting as the person afterwards. */
let f: AppGrantFixture;
let config: string;
beforeAll(async () => { f = await appGrantFixture(); config = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-cli-config-')); });
afterAll(async () => { await f.g.close(); fs.rmSync(config, { recursive: true, force: true }); });

function tavya(args: string[], options: { token?: string; url?: string; onStderr?: (text: string) => void } = {}) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve('bin/tavya.js'), ...args], {
      env: { ...process.env, TAVYA_URL: options.url ?? f.g.url, TAVYA_TOKEN: options.token ?? '', KARMAX_TOKEN: '', KARMAX_GATEWAY_URL: '',
        TAVYA_CONFIG_DIR: config, TAVYA_NO_KEYCHAIN: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; options.onStderr?.(stderr); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

it('signs in with the device flow, refreshes, makes a scoped token, and signs out', async () => {
  // Not signed in: a clear error (no terminal, so no automatic sign-in).
  const before = await tavya(['whoami']);
  expect(before.code).toBe(3);
  expect(before.stderr).toContain('tavya login');

  let approved = false;
  const login = await tavya(['login', '--name', 'test laptop', '--no-browser'], { onStderr: (text) => {
    const code = /confirm the code ([A-Z]{4}-[A-Z]{4})/.exec(text)?.[1];
    if (code && !approved) {
      approved = true;
      void f.call('POST', '/api/oauth/device/approve', { cookie: f.cookie }, { code });
    }
  } });
  expect(login.code, login.stderr).toBe(0);
  expect(login.stdout).toContain('Signed in');
  expect(login.stdout).toContain('Ada');
  const stored = JSON.parse(fs.readFileSync(path.join(config, 'accounts.json'), 'utf8'));
  expect(fs.statSync(path.join(config, 'accounts.json')).mode & 0o777).toBe(0o600);
  const credential = stored.servers[f.g.url].accounts[f.user.id].credential;
  expect(credential.accessToken).toMatch(/^tva_/);

  expect(JSON.parse((await tavya(['whoami', '--json'])).stdout)).toMatchObject({ user: { name: 'Ada' } });
  // An access token about to expire is refreshed (and rotated) first.
  stored.servers[f.g.url].accounts[f.user.id].credential.expiresAt = Date.now() - 1;
  fs.writeFileSync(path.join(config, 'accounts.json'), JSON.stringify(stored));
  const projects = await tavya(['api', 'GET', '/api/projects']);
  expect(projects.code, projects.stderr).toBe(0);
  expect(JSON.parse(projects.stdout).map((project: { name: string }) => project.name).sort()).toEqual(['Docs', 'Site']);
  const refreshed = JSON.parse(fs.readFileSync(path.join(config, 'accounts.json'), 'utf8')).servers[f.g.url].accounts[f.user.id].credential;
  expect(refreshed.refreshToken).not.toBe(credential.refreshToken);
  expect(refreshed.expiresAt).toBeGreaterThan(Date.now());

  // A token limited to one project at Viewer, for CI.
  const created = JSON.parse((await tavya(['token', 'create', '--name', 'ci', '--level', 'viewer', '--project', f.site.id, '--expires', '7', '--json'])).stdout);
  expect(created.token).toMatch(/^tvp_/);
  const scoped = await tavya(['api', 'GET', '/api/projects'], { token: created.token });
  expect(JSON.parse(scoped.stdout).map((project: { name: string }) => project.name)).toEqual(['Site']);
  // org/project resolves even though a project-limited token cannot list organizations.
  const listed = await tavya(['task', 'list', '--project', 'acme/site', '--json'], { token: created.token });
  expect(listed.code, listed.stderr).toBe(0);
  // `--role` is the same flag in the console's word (CC-3); `--level` stays.
  const byRole = JSON.parse((await tavya(['token', 'create', '--name', 'ci-role', '--role', 'viewer', '--project', f.site.id, '--expires', '7', '--json'])).stdout);
  expect(JSON.parse((await tavya(['api', 'GET', '/api/projects'], { token: byRole.token })).stdout).map((project: { name: string }) => project.name)).toEqual(['Site']);
  expect((await tavya(['token', 'revoke', byRole.id])).code).toBe(0);
  // `--expires never`: a token that works until revoked; the table says so.
  const endless = JSON.parse((await tavya(['token', 'create', '--name', 'ci-forever', '--expires', 'never', '--json'])).stdout);
  expect(endless).toMatchObject({ token: expect.stringMatching(/^tvp_/), expiresAt: null });
  expect((await tavya(['token', 'list'])).stdout).toMatch(/ci-forever .* never\b/);
  expect((await tavya(['token', 'revoke', endless.id])).code).toBe(0);
  expect((await tavya(['token', 'create', '--name', 'x', '--expires', 'forever'])).code).not.toBe(0);
  const grants = await tavya(['token', 'list', '--json']);
  expect(JSON.parse(grants.stdout).map((grant: { name: string }) => grant.name)).toEqual(expect.arrayContaining(['ci', 'test laptop']));
  expect((await tavya(['token', 'revoke', created.id])).code).toBe(0);
  expect((await tavya(['api', 'GET', '/api/projects'], { token: created.token })).code).toBe(3);

  expect((await tavya(['logout'])).code).toBe(0);
  expect((await tavya(['whoami'])).code).toBe(3);
  // The revoked refresh token no longer works on the server either.
  const reuse = await f.form('/oauth/token', { grant_type: 'refresh_token', refresh_token: refreshed.refreshToken, client_id: 'tavya-cli' });
  expect(reuse.status).toBe(400);
});

const accountsFile = () => path.join(config, 'accounts.json');
const storedCredential = (server = f.g.url) => JSON.parse(fs.readFileSync(accountsFile(), 'utf8')).servers[server]?.accounts[f.user.id]?.credential;

/** A device sign-in stored as `tavya login` stores it, its access token already expired. */
async function expiredSignIn(server = f.g.url, refreshToken?: string) {
  const token = refreshToken ? { access_token: 'tva_stale', refresh_token: refreshToken } : await f.deviceLogin();
  fs.rmSync(path.join(config, 'hosts.json'), { force: true });
  fs.writeFileSync(accountsFile(), JSON.stringify({ version: 2, default: server, servers: { [server]: { active: f.user.id, accounts: { [f.user.id]: {
    user: { id: f.user.id, name: 'Ada' }, keychain: false, addedAt: 1,
    credential: { accessToken: token.access_token, refreshToken: token.refresh_token, expiresAt: Date.now() - 1, clientId: 'tavya-cli' } } } } } }));
  return token.refresh_token;
}

it('refreshes once when one command sends several requests (an org/project reference)', async () => {
  await expiredSignIn();
  // `organization/project` lists organizations and projects at the same time.
  const listed = await tavya(['task', 'list', '--project', 'acme/site', '--json']);
  expect(listed.code, listed.stderr).toBe(0);
  const later = await tavya(['whoami', '--json']);
  expect(later.code, later.stderr).toBe(0);
});

it('refreshes once when several commands share one sign-in', async () => {
  await expiredSignIn();
  const runs = await Promise.all([1, 2, 3, 4].map(() => tavya(['api', 'GET', '/api/projects'])));
  for (const run of runs) expect(run.code, run.stderr).toBe(0);
  expect(storedCredential().expiresAt).toBeGreaterThan(Date.now());
  const later = await tavya(['whoami', '--json']);
  expect(later.code, later.stderr).toBe(0);
});

it('keeps the sign-in when the server cannot refresh it right now, and says why when it refuses', async () => {
  let reply: { status: number; body: string; type: string } = { status: 502, body: '<html>Bad Gateway</html>', type: 'text/html' };
  const server = http.createServer((_req, res) => { res.writeHead(reply.status, { 'content-type': reply.type }); res.end(reply.body); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await expiredSignIn(url, 'tvr_grant_x.secret');
    const outage = await tavya(['api', 'GET', '/api/projects'], { url });
    expect(outage.code).not.toBe(0);
    expect(outage.stderr).not.toContain('expired');
    expect(outage.stderr).toContain('busy or restarting');
    // Without the server's address: its random port may hold "502" (CI run 47294015594, port 45027).
    expect(outage.stderr.replaceAll(url, '')).not.toMatch(/HTTP|502/);
    expect(storedCredential(url)?.refreshToken).toBe('tvr_grant_x.secret');

    reply = { status: 400, type: 'application/json',
      body: JSON.stringify({ error: 'invalid_grant', error_description: 'Refresh token reuse detected; the grant was revoked. Sign in again.' }) };
    const refused = await tavya(['api', 'GET', '/api/projects'], { url });
    expect(refused.code).toBe(3);
    expect(refused.stderr).toContain('Refresh token reuse detected');
    expect(refused.stderr).toContain('tavya login');
    expect(storedCredential(url)).toBeUndefined();
  } finally { server.close(); }
});

it('waits as long as a limit says, then goes on; a long wait is said in words (#1104)', async () => {
  const seen: number[] = [];
  let refusals = 1, wait = 1;
  const server = http.createServer((_req, res) => {
    seen.push(Date.now());
    if (seen.length <= refusals) { res.writeHead(429, { 'retry-after': String(wait) }); return void res.end(); }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('[]');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const waited = await tavya(['api', 'GET', '/api/projects'], { url, token: 'tvp_x' });
    expect(waited.code, waited.stderr).toBe(0);
    expect(seen).toHaveLength(2);
    expect(seen[1]! - seen[0]!).toBeGreaterThanOrEqual(1000);

    seen.length = 0; refusals = 99; wait = 1800;
    const refused = await tavya(['api', 'GET', '/api/projects'], { url, token: 'tvp_x' });
    expect(refused.code).not.toBe(0);
    expect(seen).toHaveLength(1);
    expect(refused.stderr).toContain('Too many requests from this network. Try again in 30 minutes.');
    expect(refused.stderr).not.toMatch(/HTTP|429/);
  } finally { server.close(); }
});
