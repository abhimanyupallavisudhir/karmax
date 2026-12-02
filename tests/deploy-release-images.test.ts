import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, expect, it } from 'vitest';

// Release images arrive by digest, untagged, so `docker image prune` never
// takes them: tavya.io kept every deploy's ~3.3 GB image, 54 of them and
// 158 GB of its 387 GB disk, until 2026-12-02 (task #1179).
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const operator = fs.readFileSync(new URL('../deploy/karmax', import.meta.url), 'utf8');
const REPO = 'ghcr.io/example/karmax-app';
const digest = (n: number) => `sha256:${String(n).padStart(64, '0')}`;

interface Image { id: string; refs: string[]; usedBy?: string }

/** The real operator functions against a Docker whose image store is a JSON
 *  file: `image inspect`, `image ls --digests` and `image rm` behave like the
 *  containerd store's (one id per release, named repo@digest and maybe tagged). */
function host(images: Image[], releaseImage?: string, command = 'prune_release_images') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-release-images-')); roots.push(root);
  fs.mkdirSync(path.join(root, 'deploy'));
  if (releaseImage) fs.writeFileSync(path.join(root, 'deploy/.release-image'), `${releaseImage}\n`);
  const store = path.join(root, 'images.json');
  fs.writeFileSync(store, JSON.stringify(images));
  const docker = path.join(root, 'docker.cjs');
  fs.writeFileSync(docker, `
const fs = require('node:fs');
const [store, ...args] = process.argv.slice(2);
const images = JSON.parse(fs.readFileSync(store, 'utf8'));
fs.appendFileSync(store + '.log', args.join(' ') + '\\n');
const named = (ref) => images.find((image) => image.refs.includes(ref.includes(':') || ref.includes('@') ? ref : ref + ':latest'));
if (args[0] === 'image' && args[1] === 'inspect') {
  const image = named(args.at(-1));
  if (!image) { process.stderr.write('No such image'); process.exit(1); }
  process.stdout.write(image.id + '\\n');
} else if (args[0] === 'image' && args[1] === 'ls') {
  const repository = args.at(-1);
  for (const image of images) for (const ref of image.refs)
    if (ref.startsWith(repository + '@')) process.stdout.write(image.id + ' ' + ref.slice(repository.length + 1) + '\\n');
} else if (args[0] === 'image' && args[1] === 'rm') {
  const image = named(args.at(-1));
  if (!image) process.exit(1);
  if (image.usedBy) { process.stderr.write('image is being used by ' + image.usedBy); process.exit(1); }
  image.refs = image.refs.filter((ref) => ref !== args.at(-1));
  fs.writeFileSync(store, JSON.stringify(images.filter((candidate) => candidate.refs.length)));
} else process.exit(0);
`);
  const script = operator.slice(0, operator.indexOf('\nusage() {')) + `
docker() { node "${docker}" "${store}" "$@"; }
prune_backups() { :; }
compact_backups() { :; }
${command}
`;
  const file = path.join(root, 'deploy/fixture-operator'); fs.writeFileSync(file, script);
  const result = spawnSync('sh', [file], { cwd: root, encoding: 'utf8' });
  const left = JSON.parse(fs.readFileSync(store, 'utf8')) as Image[];
  const calls = fs.existsSync(`${store}.log`) ? fs.readFileSync(`${store}.log`, 'utf8') : '';
  return { ...result, left: left.map((image) => image.id).sort(), calls };
}

const releases = (count: number): Image[] => Array.from({ length: count }, (_, i) => ({ id: digest(i + 1), refs: [`${REPO}@${digest(i + 1)}`] }));

it('keeps only the running and the rollback release images', () => {
  const images = releases(6);
  images[5]!.refs.push('karmax-app:latest');
  images[4]!.refs.push('karmax-app:previous');
  const others: Image[] = [{ id: 'sha256:caddy', refs: ['karmax-caddy:latest'] }, { id: 'sha256:pg', refs: ['postgres:16'] }];
  const result = host([...images, ...others], `${REPO}@${digest(6)}`);
  expect(result.status, result.stderr).toBe(0);
  expect(result.left).toEqual([digest(5), digest(6), 'sha256:caddy', 'sha256:pg'].sort());
  // Removed by their digest name, never forced, and nothing outside the release repository is touched.
  expect(result.calls.match(/^image rm .*$/gm)).toEqual([1, 2, 3, 4].map((n) => `image rm ${REPO}@${digest(n)}`));
});

it('runs after every successful update, as part of reclaiming space', () => {
  const images = releases(3);
  images[2]!.refs.push('karmax-app:latest');
  const result = host(images, `${REPO}@${digest(3)}`, 'reclaim_space');
  expect(result.status, result.stderr).toBe(0);
  // No rollback image yet (a first release deploy): only the running one stays.
  expect(result.left).toEqual([digest(3)]);
});

it('removes nothing when it cannot tell what runs', () => {
  const result = host(releases(3), `${REPO}@${digest(3)}`);
  expect(result.status, result.stderr).toBe(0);
  expect(result.left).toHaveLength(3);
  expect(result.calls).not.toContain('image rm');
});

it('leaves hosts that build their own image alone', () => {
  const images = releases(2);
  images[1]!.refs.push('karmax-app:latest');
  const result = host(images);
  expect(result.status, result.stderr).toBe(0);
  expect(result.left).toHaveLength(2);
  expect(result.calls).toBe('');
});

it('keeps going past an image a container still uses', () => {
  const images = releases(4);
  images[3]!.refs.push('karmax-app:latest');
  images[0]!.usedBy = 'karmax-app-run-1';
  const result = host(images, `${REPO}@${digest(4)}`);
  expect(result.status, result.stderr).toBe(0);
  expect(result.left).toEqual([digest(1), digest(4)]);
});

it('is an operator command too', () => {
  expect(operator).toMatch(/^ {2}prune-images\) need_docker; prune_release_images ;;$/m);
  expect(operator).toMatch(/^ {2}prune-images +Remove release images/m);
});
