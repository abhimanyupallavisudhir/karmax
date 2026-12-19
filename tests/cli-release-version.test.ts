import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { PLATFORMS, nextCliVersion, npmVersions, releaseAssets, releaseNotes, releaseProblems, writeCliVersion } from '../scripts/cli-release-version.mjs';

// Pull requests no longer pick CLI versions: two in flight always conflicted
// on cli/package.json's version line (GL-5). The release computes it instead.
describe('the next @tavya/cli release version', () => {
  it('releases the next patch after the newest tag when what the CLI ships changed', () => {
    expect(nextCliVersion({ floor: '1.4.0', released: ['1.2.2', '1.4.0', '1.3.0'], shippedChanged: true }))
      .toEqual({ version: '1.4.1', release: true });
    expect(nextCliVersion({ floor: '1.4.0', released: ['1.4.0', '1.4.9', '1.4.10'], shippedChanged: true }))
      .toEqual({ version: '1.4.11', release: true });
  });

  // 2026-11-07 → 12-09: 1.4.9 reached npm but its GitHub release (the tag)
  // never ran, so every release computed 1.4.9 from the tags, found it on npm
  // and published nothing. What npm has counts as released.
  it('never picks a version npm already has, even when its tag is missing', () => {
    const tags = ['1.4.7', '1.4.8'];
    const npm = ['1.4.7', '1.4.8', '1.4.9'];
    expect(nextCliVersion({ floor: '1.4.0', released: [...tags, ...npm], shippedChanged: true }))
      .toEqual({ version: '1.4.10', release: true });
  });

  it('releases nothing when the CLI did not change', () => {
    expect(nextCliVersion({ floor: '1.4.0', released: ['1.4.0', '1.4.3'], shippedChanged: false }))
      .toEqual({ version: '1.4.3', release: false });
  });

  it('releases a raised floor: a minor or major bump is the one version a pull request still sets', () => {
    expect(nextCliVersion({ floor: '1.5.0', released: ['1.4.3'], shippedChanged: true }))
      .toEqual({ version: '1.5.0', release: true });
    expect(nextCliVersion({ floor: '2.0.0', released: ['1.9.9'], shippedChanged: false }))
      .toEqual({ version: '2.0.0', release: true });
  });

  it('releases the floor when nothing was released yet, and ignores tags that are not versions', () => {
    expect(nextCliVersion({ floor: '1.0.0', released: [], shippedChanged: true })).toEqual({ version: '1.0.0', release: true });
    expect(nextCliVersion({ floor: '1.0.0', released: ['1.0.0-rc.1', 'latest'], shippedChanged: true }))
      .toEqual({ version: '1.0.0', release: true });
  });

  it('writes the version into the package and its lock for the release build', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-version-'));
    try {
      fs.mkdirSync(path.join(root, 'cli'));
      fs.writeFileSync(path.join(root, 'cli/package.json'), JSON.stringify({ name: '@tavya/cli', version: '1.4.0' }));
      fs.writeFileSync(path.join(root, 'cli/package-lock.json'), JSON.stringify({
        name: '@tavya/cli', version: '1.4.0', packages: { '': { name: '@tavya/cli', version: '1.4.0' }, 'node_modules/esbuild': { version: '0.28.1' } },
      }));
      writeCliVersion(root, '1.4.7');
      expect(JSON.parse(fs.readFileSync(path.join(root, 'cli/package.json'), 'utf8')).version).toBe('1.4.7');
      const lock = JSON.parse(fs.readFileSync(path.join(root, 'cli/package-lock.json'), 'utf8'));
      expect([lock.version, lock.packages[''].version, lock.packages['node_modules/esbuild'].version]).toEqual(['1.4.7', '1.4.7', '0.28.1']);
      expect(() => writeCliVersion(root, '1.4')).toThrow(/not a release version/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports this checkout without changing it', () => {
    const before = fs.readFileSync('cli/package.json', 'utf8');
    const out = JSON.parse(execFileSync(process.execPath, ['scripts/cli-release-version.mjs'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .trim().split('\n').at(-1)!);
    expect(out).toMatchObject({ version: expect.stringMatching(/^\d+\.\d+\.\d+$/), release: expect.any(Boolean) });
    expect(out.tag).toBe(`cli-v${out.version}`);
    expect(fs.readFileSync('cli/package.json', 'utf8')).toBe(before);
  }, 60_000);

  it('reads npm\'s record: each version, the commit it was built from and when', async () => {
    const fetcher = (async () => new Response(JSON.stringify({
      versions: { '1.4.8': { gitHead: 'c0a70373' }, '1.4.9': { gitHead: 'a1850ec1' }, '1.5.0': {} },
      time: { created: '2026-10-07T00:00:00Z', '1.4.8': '2026-10-30T00:41:43Z', '1.4.9': '2026-11-07T21:24:20Z' },
    }))) as unknown as typeof fetch;
    expect(await npmVersions(fetcher)).toEqual([
      { version: '1.4.8', gitHead: 'c0a70373', publishedAt: Date.parse('2026-10-30T00:41:43Z') },
      { version: '1.4.9', gitHead: 'a1850ec1', publishedAt: Date.parse('2026-11-07T21:24:20Z') },
      { version: '1.5.0', gitHead: undefined, publishedAt: 0 },
    ]);
    expect(await npmVersions((async () => new Response('', { status: 404 })) as unknown as typeof fetch)).toEqual([]);
    await expect(npmVersions((async () => new Response('', { status: 503 })) as unknown as typeof fetch)).rejects.toThrow(/503/);
  });
});

describe('the CLI release check', () => {
  const hour = 3_600_000;
  const now = Date.parse('2026-12-09T20:00:00Z');
  const latest = { version: '1.4.9', publishedAt: now - 30 * 24 * hour, gitHead: 'a1850ec1ad4c' };
  const complete = releaseAssets();

  it('fails once master has had CLI changes no npm version carries for more than 24 h', () => {
    const change = (hoursAgo: number, sha: string) => ({ sha, at: now - hoursAgo * hour, subject: `Merge ${sha}` });
    expect(releaseProblems({ now, latest, unreleased: [change(23, 'b'), change(2, 'c')], releaseAssets: complete })).toEqual([]);
    const [problem, ...rest] = releaseProblems({ now, latest, unreleased: [change(2, 'c'), change(25, 'b')], releaseAssets: complete });
    expect(rest).toEqual([]);
    expect(problem).toMatch(/for 25 h: 2 merge\(s\) since @tavya\/cli@1\.4\.9 .*from a1850ec1.*the first b "Merge b"/);
    expect(releaseProblems({ now, latest, unreleased: [], releaseAssets: complete })).toEqual([]);
    expect(releaseProblems({ now, maxAgeHours: 1, latest, unreleased: [change(2, 'c')], releaseAssets: complete })).toHaveLength(1);
  });

  it('fails when the newest npm version has had no complete GitHub release for more than 24 h', () => {
    expect(releaseProblems({ now, latest, unreleased: [], releaseAssets: null }))
      .toEqual([expect.stringMatching(/GitHub has no release cli-v1\.4\.9/)]);
    expect(releaseProblems({ now, latest, unreleased: [], releaseAssets: complete.filter((name) => name !== 'tavya-darwin-arm64') }))
      .toEqual([expect.stringMatching(/cli-v1\.4\.9 lacks tavya-darwin-arm64 /)]);
    // A release still being built is not late.
    expect(releaseProblems({ now, latest: { ...latest, publishedAt: now - hour }, unreleased: [], releaseAssets: null })).toEqual([]);
  });

  it('lists every platform\'s executable, the bundle and the checksums', () => {
    expect(complete).toEqual(['tavya-linux-x64', 'tavya-linux-arm64', 'tavya-darwin-arm64', 'tavya-darwin-x64',
      'tavya-windows-x64.exe', 'tavya.mjs', 'SHA256SUMS']);
  });
});

describe('the CLI release workflow', () => {
  const workflow = parse(fs.readFileSync('.github/workflows/cli-release.yml', 'utf8'));
  const check = parse(fs.readFileSync('.github/workflows/cli-release-check.yml', 'utf8'));

  it('builds every platform the release lists, on runner labels GitHub does not retire under it', () => {
    const { strategy } = workflow.jobs.executable;
    expect(strategy.matrix.include.map((entry: { target: string }) => entry.target)).toEqual(PLATFORMS);
    // macos-14 was retired: 'The configuration 'macos-14-arm64-us-default' is not supported'.
    for (const { os: label } of strategy.matrix.include) expect(label).not.toMatch(/^macos-1[0-4]\b/);
    expect(strategy['fail-fast']).toBe(false);
  });

  it('publishes to npm without waiting for any executable', () => {
    expect(workflow.jobs.npm.needs).toBe('bundle');
  });

  it('makes the release whatever the executables did, then fails naming the missing ones', () => {
    const { release } = workflow.jobs;
    expect(release.if).toMatch(/^always\(\) && needs\.bundle\.result == 'success'/);
    const last = release.steps.at(-1);
    const run = (missing: string) => spawnSync('bash', ['-c', last.run], { encoding: 'utf8',
      env: { ...process.env, MISSING: missing, TAG: 'cli-v1.4.10' } });
    expect(run('').status).toBe(0);
    const failed = run('tavya-darwin-arm64');
    expect(failed.status).toBe(1);
    expect(failed.stdout).toMatch(/::error title=Release incomplete::cli-v1\.4\.10 has no tavya-darwin-arm64/);
  });

  it('fails loudly instead of reporting success when npm already has the version', () => {
    const publish = workflow.jobs.npm.steps.find((step: { name?: string }) => step.name === 'Publish');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-publish-'));
    try {
      fs.mkdirSync(path.join(dir, 'cli'));
      fs.writeFileSync(path.join(dir, 'cli/package.json'), JSON.stringify({ version: '1.4.9' }));
      fs.mkdirSync(path.join(dir, 'bin'));
      // npm view answers: this version exists.
      fs.writeFileSync(path.join(dir, 'bin/npm'), '#!/bin/sh\nif [ "$1" = view ]; then echo 1.4.9; exit 0; fi\necho "published" > published; exit 0\n', { mode: 0o755 });
      const result = spawnSync('bash', ['-e', '-c', publish.run], { cwd: dir, encoding: 'utf8',
        env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}` } });
      expect(result.status).toBe(1);
      expect(result.stdout).toMatch(/::error title=Already on npm::@tavya\/cli@1\.4\.9 is already published/);
      expect(fs.existsSync(path.join(dir, 'cli/published'))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is watched hourly from outside by a check whose failure opens a repair task', async () => {
    expect(check.name).toBe('CLI release check');
    expect(check.on.schedule[0].cron).toMatch(/^\d+ \* \* \* \*$/);
    expect(check.jobs.check.steps.at(-1).run).toBe('node scripts/cli-release-version.mjs --check');
    const { RELEASE_WORKFLOWS } = await import('../src/integrations/github-app.js');
    expect(RELEASE_WORKFLOWS.has(check.name)).toBe(true);
  });

  // `tavya relay`'s tunnel (src/relay) is bundled too; a change to it alone published nothing until #1500.
  it('runs on a change to any file the bundle is made of', () => {
    execFileSync(process.execPath, ['scripts/build-cli.mjs'], { stdio: ['ignore', 'ignore', 'inherit'] });
    const inputs = Object.keys(JSON.parse(fs.readFileSync('cli/dist/meta.json', 'utf8')).inputs);
    const paths: string[] = parse(fs.readFileSync('.github/workflows/cli-release.yml', 'utf8')).on.push.paths;
    const covered = (file: string) => paths.some((p) => p.endsWith('/**') ? file.startsWith(p.slice(0, -2)) : file === p);
    expect(inputs.length).toBeGreaterThan(10);
    expect(inputs.filter((file) => !covered(file))).toEqual([]);
  }, 60_000);
});

describe('release notes', () => {
  it('a release’s notes are its section of cli/CHANGELOG.md; a release without one has none', () => {
    const changelog = '# Notes\n\n## 1.5.1\n\nFixes.\n\n## 1.5.0\n\nSeveral accounts.\n\n- one\n\n## 1.4.0\n\nOld.\n';
    expect(releaseNotes(changelog, '1.5.0')).toBe('Several accounts.\n\n- one');
    expect(releaseNotes(changelog, '1.5.1')).toBe('Fixes.');
    expect(releaseNotes(changelog, '1.5.2')).toBe('');
  });

  it('a raised floor (a minor or major release) says what changed, and the release workflow publishes it', () => {
    const floor = JSON.parse(fs.readFileSync('cli/package.json', 'utf8')).version as string;
    if (floor.endsWith('.0')) expect(releaseNotes(fs.readFileSync('cli/CHANGELOG.md', 'utf8'), floor)).not.toBe('');
    expect(fs.readFileSync('.github/workflows/cli-release.yml', 'utf8')).toContain("releaseNotes(fs.readFileSync('cli/CHANGELOG.md', 'utf8')");
  });
});
