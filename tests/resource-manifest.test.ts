// A writable copy's manifest (src/world/resource-stamp.ts): the listing its
// stamp hashes, kept so that what changed since can be named in one walk.
// pramana #137's 1.6M-file raw_data took 26–29 min per sub-task delivery,
// whatever it brought, because the parent's whole copy was saved twice to
// learn what it had changed (wiki features/resource-storage § Fast sync).
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { changedSinceScript, parseChanges, stampScript } from '../src/world/resource-stamp.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 30)); // past the kernel's file clock
const bash = (script: string) => execFileSync('bash', ['-c', script], { encoding: 'utf8' });

function folder() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-manifest-'));
  const copy = path.join(dir, 'copy');
  const put = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(copy, file)), { recursive: true });
    fs.writeFileSync(path.join(copy, file), text);
  };
  put('ocr/a.jsonl', 'a'); put('ocr/b.jsonl', 'b'); put('old/x.txt', 'x'); put('keep/k.txt', 'k');
  put('with space/file name.txt', 's');
  fs.symlinkSync('ocr/a.jsonl', path.join(copy, 'link'));
  const manifest = path.join(dir, 'manifest.gz');
  return { dir, copy, put, manifest };
}

describe('a copy\'s manifest', () => {
  it('is the listing the stamp hashes, so a stamp vouches for its manifest', () => {
    const { copy, manifest } = folder();
    const stamp = bash(stampScript(copy, false)).split(' ')[0];
    expect(bash(stampScript(copy, false, manifest)).split(' ')[0]).toBe(stamp);
    expect(bash(`gzip -dc ${manifest} | sha256sum`).split(' ')[0]).toBe(stamp);
  });

  it('keeps the stamp when the manifest cannot be written', () => {
    const { copy, dir } = folder();
    const stamp = bash(stampScript(copy, false)).split(' ')[0];
    fs.writeFileSync(path.join(dir, 'blocker'), '');
    // Its folder is a file: nothing can be written there.
    expect(bash(stampScript(copy, false, path.join(dir, 'blocker/manifest.gz'))).split(' ')[0]).toBe(stamp);
  });

  it('names every file added, changed or removed since, and folders added or removed', async () => {
    const { copy, put, manifest, dir } = folder();
    const digest = bash(stampScript(copy, false, manifest)).split(' ')[0]!;
    await tick();
    put('ocr/a.jsonl', 'a2'); // changed
    put('ocr/c.jsonl', 'c'); // added
    put('new/deep/n.txt', 'n'); // added, in new folders
    fs.rmSync(path.join(copy, 'old'), { recursive: true }); // a folder removed
    put('with space/file name.txt', 's'); // rewritten with the same content: its times moved
    fs.chmodSync(path.join(copy, 'keep/k.txt'), 0o600); // only its mode
    const out = path.join(dir, 'changes');
    bash(changedSinceScript(copy, manifest, digest, out));
    const changes = parseChanges(fs.readFileSync(out, 'utf8'))!;
    expect(Object.fromEntries(changes.files)).toEqual({ 'ocr/a.jsonl': 'M', 'ocr/c.jsonl': '+', 'new/deep/n.txt': '+', 'old/x.txt': '-',
      'with space/file name.txt': 'M', 'keep/k.txt': 'M' });
    expect(changes.addedDirectories.sort()).toEqual(['new', 'new/deep']);
    expect(changes.removedDirectories).toEqual(['old']);
  });

  it('refuses a manifest that is not the kept stamp\'s listing', () => {
    const { copy, manifest, dir } = folder();
    bash(stampScript(copy, false, manifest));
    const script = changedSinceScript(copy, manifest, 'f'.repeat(64), path.join(dir, 'changes'));
    expect(() => bash(script)).toThrow();
    try { bash(script); } catch (error) { expect((error as { status: number }).status).toBe(3); }
  });

  it('sees a file that became a folder, and a link that was replaced', async () => {
    const { copy, put, manifest, dir } = folder();
    const digest = bash(stampScript(copy, false, manifest)).split(' ')[0]!;
    await tick();
    fs.rmSync(path.join(copy, 'ocr/b.jsonl'));
    put('ocr/b.jsonl/inner.txt', 'now a folder');
    fs.rmSync(path.join(copy, 'link'));
    fs.symlinkSync('ocr/c.jsonl', path.join(copy, 'link'));
    const out = path.join(dir, 'changes');
    bash(changedSinceScript(copy, manifest, digest, out));
    const changes = parseChanges(fs.readFileSync(out, 'utf8'))!;
    expect(Object.fromEntries(changes.files)).toEqual({ 'ocr/b.jsonl': '-', 'ocr/b.jsonl/inner.txt': '+', link: 'M' });
    expect(changes.addedDirectories).toEqual(['ocr/b.jsonl']);
  });

  it('cannot read a link whose target holds a space, so it vouches for nothing', () => {
    expect(parseChanges('l 777 0 0 9 1.0 1.0 a target b/path\0')).toBeUndefined();
    expect(parseChanges('l 777 0 0 9 1.0 1.0 target b path\0')).toBeUndefined();
    expect(parseChanges('l 777 0 0 9 1.0 1.0 target b/path\0')).toEqual({ files: new Map([['b/path', '-']]), addedDirectories: [], removedDirectories: [] });
  });
});
