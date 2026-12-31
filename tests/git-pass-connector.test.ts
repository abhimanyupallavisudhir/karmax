import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { GitPassConnector } from '../src/autonomy/connectors.js';

const run = (cmd: string, args: string[], options: { cwd?: string; input?: string } = {}) =>
  execFileSync(cmd, args, { cwd: options.cwd, input: options.input, encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' } });

function encryptedRemote(storePath = '.password-store') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-git-pass-'));
  const gpgHome = path.join(root, 'source-gpg');
  const remote = path.join(root, 'remote.git');
  const seed = path.join(root, 'seed');
  fs.mkdirSync(gpgHome, { mode: 0o700 });
  const passphrase = 'test key passphrase';
  run('gpg', ['--homedir', gpgHome, '--batch', '--pinentry-mode', 'loopback', '--passphrase', passphrase,
    '--quick-generate-key', 'Karmax Pass Test <pass-test@karmax.invalid>', 'rsa2048', 'encr', '0']);
  const listing = run('gpg', ['--homedir', gpgHome, '--batch', '--with-colons', '--list-secret-keys']);
  const fingerprint = listing.split('\n').find((line) => line.startsWith('fpr:'))?.split(':')[9];
  if (!fingerprint) throw new Error('test GPG key has no fingerprint');
  const privateKey = run('gpg', ['--homedir', gpgHome, '--batch', '--armor', '--pinentry-mode', 'loopback',
    '--passphrase', passphrase, '--export-secret-keys', fingerprint]);

  run('git', ['init', '--bare', remote]);
  run('git', ['init', seed]);
  run('git', ['config', 'user.name', 'Karmax Test'], { cwd: seed });
  run('git', ['config', 'user.email', 'test@karmax.invalid'], { cwd: seed });
  run('git', ['checkout', '-b', 'main'], { cwd: seed });
  const store = path.join(seed, storePath);
  fs.mkdirSync(path.join(store, 'sites'), { recursive: true });
  fs.writeFileSync(path.join(store, '.gpg-id'), `${fingerprint}\n`);
  run('gpg', ['--homedir', gpgHome, '--batch', '--yes', '--trust-model', 'always', '--recipient', fingerprint,
    '--output', path.join(store, 'sites', 'example.com.gpg'), '--encrypt'],
  { input: 'old-password\nusername: alice\nkeep this note\notpauth://totp/example?secret=OLDSEED\n' });
  run('git', ['add', '.'], { cwd: seed });
  run('git', ['commit', '-m', 'seed pass store'], { cwd: seed });
  run('git', ['remote', 'add', 'origin', remote], { cwd: seed });
  run('git', ['push', '-u', 'origin', 'main'], { cwd: seed });
  run('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: remote });

  const secret = JSON.stringify({ repositoryUrl: remote, ...(storePath ? { storePath } : {}), gpgPrivateKey: privateKey, gpgPassphrase: passphrase });
  const decrypt = (file: string) => run('gpg', ['--homedir', gpgHome, '--batch', '--yes', '--pinentry-mode', 'loopback',
    '--passphrase-fd', '0', '--decrypt', file], { input: `${passphrase}\n` });
  return { root, remote, seed, secret, decrypt };
}

describe('Git-backed unix pass connector', () => {
  it('verifies a store kept at the repository root and names the check that fails', async () => {
    const fixture = encryptedRemote('');
    const connector = new GitPassConnector(() => fixture.secret, 'org_test', () => ({}),
      path.join(fixture.root, 'connector-state'), { allowLocalRepository: true });
    const config = JSON.parse(fixture.secret);
    expect((await connector.validateSecret(fixture.secret)).checks).toEqual([
      { store: 'root', entry: 'sites/example.com', read: 'verified', encryption: true, push: true },
    ]);
    expect((await connector.list()).map((item) => item.externalId)).toEqual(['sites/example.com']);

    await expect(connector.validateSecret(JSON.stringify({ ...config, gpgPassphrase: 'wrong' })))
      .rejects.toThrow('Password store root: Git-backed pass could not use the supplied GPG key or passphrase');
    await expect(connector.validateSecret(JSON.stringify({ ...config, validationEntry: 'missing' })))
      .rejects.toThrow('Password store root: Selected verification entry was not found');
    await expect(connector.validateSecret(JSON.stringify({ ...config, storePath: 'nowhere' })))
      .rejects.toThrow('Password store root: password-store path "nowhere" is not a directory in the repository');
    const unreachable = connector.validateSecret(JSON.stringify({ ...config, repositoryUrl: path.join(fixture.root, 'missing.git') }));
    await expect(unreachable).rejects.toThrow(/^Password store root: cannot fetch the repository/);
    await expect(unreachable).rejects.not.toThrow(fixture.root);
  });

  it('reads the store without blocking the event loop', async () => {
    // At a deploy the host's disk is saturated: a synchronous walk of the
    // checkout held tavya.io's new app still for 1.8 s (#1897).
    const fixture = encryptedRemote('');
    const state = path.join(fixture.root, 'connector-state');
    const connector = new GitPassConnector(() => fixture.secret, 'org_test', () => ({}), state, { allowLocalRepository: true });
    const inState = (target: unknown) => typeof target === 'string' && target.startsWith(state) && !path.basename(target).startsWith('.git-auth-');
    const readdir = vi.spyOn(fs, 'readdirSync');
    const readFile = vi.spyOn(fs, 'readFileSync');
    const stat = vi.spyOn(fs, 'statSync');
    try {
      const items = await connector.list();
      expect(items.map((item) => item.externalId)).toEqual(['sites/example.com']);
      expect(items[0]!.revision).toMatch(/^[0-9a-f]{64}$/);
      expect(readdir.mock.calls.filter(([target]) => inState(target))).toEqual([]);
      expect(readFile.mock.calls.filter(([target]) => inState(target))).toEqual([]);
      expect(stat.mock.calls.filter(([target]) => inState(target))).toEqual([]);
    } finally {
      readdir.mockRestore(); readFile.mockRestore(); stat.mockRestore();
    }
  });

  it('clones, decrypts, updates, commits and pushes a password store', async () => {
    const fixture = encryptedRemote();
    const hooks = path.join(fixture.root, 'hooks');
    fs.mkdirSync(hooks);
    // Exercise the credential during the asynchronous push, after GPG has run.
    fs.writeFileSync(path.join(hooks, 'pre-push'), '#!/bin/sh\n[ -x "$GIT_ASKPASS" ] && [ "$("$GIT_ASKPASS" Password)" = test-transport-token ]\n', { mode: 0o700 });
    const connectorRoot = path.join(fixture.root, 'connector-state');
    const connector = new GitPassConnector(() => fixture.secret, 'org_test', () => ({
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: hooks,
    }), connectorRoot, { allowLocalRepository: true,
      repositoryCredential: async () => ({ httpsToken: 'test-transport-token' }),
    });

    expect(await connector.describe()).toMatchObject({ available: true, canPush: true });
    expect((await connector.list()).map((item) => item.externalId)).toEqual(['sites/example.com']);
    // Assert the whole result: a failed pull reports its reason only in `failures`.
    const pulled = await connector.pull(['sites/example.com']);
    expect(pulled).toMatchObject({ failures: [], items: [{ externalId: 'sites/example.com' }] });
    const first = pulled.items[0]!;
    expect(first.revision).toMatch(/^[a-f0-9]{64}$/);
    // A fresh checkout has new mtimes but identical encrypted source content.
    const fresh = new GitPassConnector(() => fixture.secret, 'org_test', () => ({}),
      path.join(fixture.root, 'fresh-state'), { allowLocalRepository: true });
    expect((await fresh.list())[0]!.revision).toBe(first.revision);
    expect(first.secrets).toEqual({ password: 'old-password', note: 'keep this note\notpauth://totp/example?secret=OLDSEED\n', totp: 'otpauth://totp/example?secret=OLDSEED' });

    await connector.updateSecret('sites/example.com', 'password', 'rotated-password');
    expect((await connector.list())[0]!.revision).not.toBe(first.revision);
    await connector.push({ externalId: '', type: 'login', label: 'Created account', username: 'new-user',
      domains: ['created.example'], folder: '', fields: ['password'], secrets: { password: 'generated-password', note: 'username: new-user\n  retain this too  ' } });

    const audit = path.join(fixture.root, 'audit');
    run('git', ['clone', fixture.remote, audit]);
    const updated = fixture.decrypt(path.join(audit, '.password-store', 'sites', 'example.com.gpg'));
    expect(updated).toContain('rotated-password\nusername: alice\nkeep this note');
    expect(updated).toContain('secret=OLDSEED');
    const created = fs.readdirSync(path.join(audit, '.password-store', 'tavya')).filter((file) => file.endsWith('.gpg'));
    expect(created).toHaveLength(1);
    expect(fixture.decrypt(path.join(audit, '.password-store', 'tavya', created[0]!)))
      .toBe('generated-password\nusername: new-user\n  retain this too  ');
    expect(Number(run('git', ['rev-list', '--count', 'HEAD'], { cwd: audit }).trim())).toBe(3);

    expect(fs.readdirSync(connectorRoot).filter((name) => name.startsWith('.git-auth-'))).toEqual([]);
    // A note never holds the entry's `Key: value` lines (they are its fields): one written into it is dropped, the
    // field's own line kept.
    await connector.updateSecret('sites/example.com', 'note', 'Username: administrator\r\n  free text  ');
    expect(await connector.pull(['sites/example.com'])).toMatchObject({ failures: [], items: [{ secrets: {
      password: 'rotated-password', note: '  free text  \notpauth://totp/example?secret=OLDSEED\n', totp: 'otpauth://totp/example?secret=OLDSEED',
    }, username: 'alice' }] });
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }, 30_000);

  // AU-41: an owner moved their store out of the connected repository, and
  // every sync after that said only "check its connection".
  it('names why a store it syncs from became unusable', async () => {
    const fixture = encryptedRemote();
    const connector = new GitPassConnector(() => fixture.secret, 'org_test', () => ({}),
      path.join(fixture.root, 'connector-state'), { allowLocalRepository: true });
    expect((await connector.pull(['sites/example.com'])).items).toHaveLength(1);
    run('git', ['rm', '-rq', '.password-store'], { cwd: fixture.seed });
    run('git', ['commit', '-qm', 'move the store to its own repository'], { cwd: fixture.seed });
    run('git', ['push', '-q', 'origin', 'main'], { cwd: fixture.seed });
    const moved = 'password-store path ".password-store" is not a directory in the repository';
    expect((await connector.pull(['sites/example.com'])).failures).toEqual([
      { externalId: 'sites/example.com', error: `Store root: ${moved}` }]);
    expect((await connector.catalog()).failures).toEqual([{ store: 'root', error: moved }]);
    // Git's own output names server paths, so a fetch failure keeps its fixed wording.
    fs.rmSync(fixture.remote, { recursive: true, force: true });
    const unreachable = new GitPassConnector(() => fixture.secret, 'org_test', () => ({}),
      path.join(fixture.root, 'fresh-state'), { allowLocalRepository: true });
    expect((await unreachable.catalog()).failures).toEqual([
      { store: 'root', error: 'cannot fetch the repository; select a Git profile that can access it' }]);
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }, 30_000);

  it('refuses host filesystem repositories outside explicit test mode', async () => {
    const connector = new GitPassConnector(() => JSON.stringify({
      repositoryUrl: '/etc', gpgPrivateKey: 'not-a-key',
    }), 'org_test', () => ({}), fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-git-pass-state-')));
    await expect(connector.list()).rejects.toThrow(/HTTPS or SSH repository URL/i);
  });
});

it('rejects arbitrary hosted Git transport hosts (AU-16)', async () => {
  const connector = new GitPassConnector(() => JSON.stringify({ repositoryUrl: 'https://127.0.0.1/passwords.git', gpgPrivateKey: 'key' }),
    'org', undefined, undefined, { hosted: true });
  await expect(connector.list()).rejects.toThrow(/hosted.*Git|public/);
});

it('fetches SSH-form GitHub, GitLab and Bitbucket stores over HTTPS when hosted', async () => {
  const hosted = (repositoryUrl: string, repositoryCredential?: (url: string) => Promise<undefined>) =>
    new GitPassConnector(() => JSON.stringify({ repositoryUrl, gpgPrivateKey: 'key' }), 'org', undefined,
      fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-git-pass-state-')), { hosted: true, repositoryCredential });
  for (const [repositoryUrl, https] of [
    ['git@github.com:srajma/password-store.git', 'https://github.com/srajma/password-store.git'],
    ['ssh://git@github.com/srajma/password-store', 'https://github.com/srajma/password-store'],
    ['git@gitlab.com:group/sub/store.git', 'https://gitlab.com/group/sub/store.git'],
    ['ssh://git@bitbucket.org:22/team/store.git', 'https://bitbucket.org/team/store.git'],
  ]) {
    expect((await hosted(repositoryUrl!).describe()).detail).toBe(`connected to ${https}`);
    // The brokered GitHub App credential is looked up by, and git clones, the HTTPS URL.
    const fetched: string[] = [];
    await expect(hosted(repositoryUrl!, async (url) => { fetched.push(url); throw new Error('stop'); }).list()).rejects.toThrow();
    expect(fetched).toEqual([https]);
  }
});

it('names the accepted form instead of "Invalid URL" for a hosted store URL it cannot read', async () => {
  for (const repositoryUrl of ['github.com/srajma/password-store', 'git@example.com:you/store.git', 'ssh://git@github.com:2222/you/store.git']) {
    const info = await new GitPassConnector(() => JSON.stringify({ repositoryUrl, gpgPrivateKey: 'key' }),
      'org', undefined, undefined, { hosted: true }).describe();
    expect(info).toMatchObject({ available: false, detail: expect.stringMatching(/hosted.*https:\/\/github\.com\//i) });
  }
});
