import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// web/cli/install.sh (served at /cli/install.sh) against a fake GitHub: `curl`
// and `uname` on PATH answer from a folder of releases.
const script = path.resolve('web/cli/install.sh');
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

/** Releases newest first: each tag with the files it has. */
function fakeGithub(releases: Record<string, string[]>, machine = { os: 'Darwin', arch: 'arm64' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'install-sh-'));
  dirs.push(dir);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  // The releases list mixes in a desktop release, as GitHub's does.
  const listing = JSON.stringify([{ tag_name: 'desktop-v1.0.2' }, ...Object.keys(releases).map((tag) => ({ tag_name: tag }))], null, 2);
  fs.writeFileSync(path.join(dir, 'releases.json'), listing);
  for (const [tag, files] of Object.entries(releases)) {
    fs.mkdirSync(path.join(dir, tag));
    const sums = files.map((name) => {
      const body = `#!/bin/sh\necho "tavya ${tag} ${name}"\n`;
      fs.writeFileSync(path.join(dir, tag, name), body);
      return `${crypto.createHash('sha256').update(body).digest('hex')}  ${name}`;
    });
    fs.writeFileSync(path.join(dir, tag, 'SHA256SUMS'), `${sums.join('\n')}\n`);
  }
  // curl [-fsSL|-fsIL -o /dev/null|-fSL --progress-bar] URL [-o FILE]
  fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh
out=; url=; head=
while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift ;; -fsIL) head=1 ;; -*) ;; *) url=$1 ;; esac; shift; done
echo "$url" >> "${dir}/requests"
case "$url" in
  https://api.github.com/*/releases*) file="${dir}/releases.json" ;;
  https://github.com/*/releases/download/*) rest=\${url#*/releases/download/}; file="${dir}/\${rest%%/*}/\${rest#*/}" ;;
  *) exit 22 ;;
esac
[ -f "$file" ] || exit 22
[ -n "$head" ] && exit 0
if [ -n "$out" ] && [ "$out" != /dev/null ]; then cat "$file" > "$out"; else cat "$file"; fi
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'uname'), `#!/bin/sh\ncase "$1" in -s) echo ${machine.os} ;; -m) echo ${machine.arch} ;; esac\n`, { mode: 0o755 });
  const install = (env: Record<string, string> = {}) => spawnSync('sh', [script], { encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: dir, TAVYA_INSTALL_DIR: path.join(dir, 'installed'), ...env } });
  const installed = () => fs.readFileSync(path.join(dir, 'installed', 'tavya'), 'utf8');
  return { install, installed };
}

const all = ['tavya-linux-x64', 'tavya-linux-arm64', 'tavya-darwin-arm64', 'tavya-darwin-x64', 'tavya-windows-x64.exe'];

describe('install.sh', () => {
  it('installs the newest release\'s executable for this machine, checked against its checksums', () => {
    const github = fakeGithub({ 'cli-v1.4.10': all, 'cli-v1.4.8': all });
    const result = github.install();
    expect(result.status, result.stderr).toBe(0);
    expect(github.installed()).toContain('tavya cli-v1.4.10 tavya-darwin-arm64');
    expect(result.stderr).toContain('Installed tavya 1.4.10');
  });

  it('skips a newer release whose build for this platform failed', () => {
    const github = fakeGithub({ 'cli-v1.4.10': all.filter((name) => name !== 'tavya-darwin-arm64'), 'cli-v1.4.8': all });
    const result = github.install();
    expect(result.status, result.stderr).toBe(0);
    expect(github.installed()).toContain('tavya cli-v1.4.8 tavya-darwin-arm64');
    // Other platforms still get the newest.
    const linux = fakeGithub({ 'cli-v1.4.10': all.filter((name) => name !== 'tavya-darwin-arm64'), 'cli-v1.4.8': all },
      { os: 'Linux', arch: 'x86_64' });
    expect(linux.install().status).toBe(0);
    expect(linux.installed()).toContain('tavya cli-v1.4.10 tavya-linux-x64');
  });

  it('installs a pinned version, and says what to do when no release has this platform', () => {
    const github = fakeGithub({ 'cli-v1.4.10': all, 'cli-v1.4.8': all });
    expect(github.install({ TAVYA_VERSION: '1.4.8' }).status).toBe(0);
    expect(github.installed()).toContain('tavya cli-v1.4.8');
    const none = fakeGithub({ 'cli-v1.4.10': ['tavya-linux-x64'] });
    const result = none.install();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('could not find a release for darwin-arm64; use: npm install -g @tavya/cli');
  });
});
