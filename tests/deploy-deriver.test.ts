import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, expect, it } from 'vitest';

// The deriver container (wiki ops/deriver): deploy/karmax turns its Compose
// profile on from KARMAX_DERIVER=on, builds its image on the host only when
// deploy/Deriver.Dockerfile or the converter host changed (an unchanged one is
// never rebuilt, so its container is never recreated), builds nothing for a
// checkout without it (a rollback to an older commit), and removes its image
// once no service uses it.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const operator = fs.readFileSync(new URL('../deploy/karmax', import.meta.url), 'utf8');

/** The real operator functions against a fake Docker: Compose lists `services`, the deriver image carries `label`. */
function host(options: { env?: string; services: string[]; label?: string; command: string; converterHost?: string }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-deriver-')); roots.push(root);
  fs.mkdirSync(path.join(root, 'deploy'));
  fs.mkdirSync(path.join(root, 'src/world/derive'), { recursive: true });
  fs.writeFileSync(path.join(root, 'deploy/Deriver.Dockerfile'), fs.readFileSync(new URL('../deploy/Deriver.Dockerfile', import.meta.url)));
  fs.writeFileSync(path.join(root, 'src/world/derive/converter-host.mjs'), options.converterHost ?? 'console.log("host")\n');
  fs.writeFileSync(path.join(root, 'deploy/.turnkey.env'), options.env ?? '');
  const log = path.join(root, 'docker.log');
  const docker = path.join(root, 'docker.cjs');
  fs.writeFileSync(docker, `
const fs = require('node:fs');
const [log, services, label, ...args] = process.argv.slice(2);
fs.appendFileSync(log, JSON.stringify({ args, profiles: process.env.COMPOSE_PROFILES ?? '', source: process.env.KARMAX_DERIVER_SOURCE ?? '' }) + '\\n');
if (args[0] === 'compose' && args.includes('config') && args.includes('--services')) process.stdout.write(services.split(',').filter(Boolean).join('\\n') + '\\n');
else if (args[0] === 'image' && args[1] === 'inspect') { if (!label) process.exit(1); process.stdout.write(label + '\\n'); }
else process.exit(0);
`);
  const script = `${operator.slice(0, operator.indexOf('\nusage() {'))}
docker() { node "${docker}" "${log}" "${options.services.join(',')}" "${options.label ?? ''}" "$@"; }
${options.command}
`;
  const file = path.join(root, 'deploy/fixture-operator'); fs.writeFileSync(file, script);
  const result = spawnSync('sh', [file], { cwd: root, encoding: 'utf8' });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean)
    .map((line) => JSON.parse(line) as { args: string[]; profiles: string; source: string }) : [];
  return { ...result, calls, builds: calls.filter((call) => call.args.includes('build')).map((call) => call.args.slice(call.args.indexOf('build') + 1).join(' ')) };
}

const sourceOf = (converterHost?: string) => {
  const probe = host({ services: [], command: 'deriver_source', ...(converterHost ? { converterHost } : {}) });
  return probe.stdout.trim();
};

it('turns the deriver on where .turnkey.env says KARMAX_DERIVER=on, and labels every build with its source', () => {
  const on = host({ env: 'KARMAX_DERIVER=on\n', services: ['app', 'deriver'], command: 'dc ps' });
  expect(on.status, on.stderr).toBe(0);
  expect(on.calls[0]).toMatchObject({ profiles: 'deriver', source: sourceOf() });
  const off = host({ env: 'KARMAX_DOMAIN=example.com\n', services: ['app'], command: 'dc ps' });
  expect(off.calls[0]?.profiles).toBe('');
  expect(sourceOf()).toMatch(/^[0-9a-f]{16}$/);
  expect(sourceOf('console.log("a changed host")\n')).not.toBe(sourceOf());
});

it('builds the deriver image only when its Dockerfile or converter host changed', () => {
  const fresh = host({ services: ['app', 'postgresql', 'caddy', 'deriver'], command: 'build_images' });
  expect(fresh.status, fresh.stderr).toBe(0);
  expect(fresh.builds).toEqual(['app postgresql caddy', 'deriver']);
  const unchanged = host({ services: ['app', 'postgresql', 'caddy', 'deriver'], label: sourceOf(), command: 'build_images' });
  expect(unchanged.builds).toEqual(['app postgresql caddy']);
  const changed = host({ services: ['app', 'postgresql', 'caddy', 'deriver'], label: sourceOf('console.log("old host")\n'), command: 'build_images' });
  expect(changed.builds).toEqual(['app postgresql caddy', 'deriver']);
  // A release image: PostgreSQL and Caddy are built here, and the deriver as above.
  const release = host({ services: ['app', 'postgresql', 'caddy', 'deriver'], command: 'use_release_image ghcr.io/example/karmax-app@sha256:1' });
  expect(release.builds).toEqual(['postgresql caddy', 'deriver']);
});

it('builds nothing for a checkout without a deriver (a rollback to an older commit, or not turned on), and then removes its image', () => {
  const rollback = host({ services: ['app', 'postgresql', 'caddy'], label: 'abc', command: 'use_release_image "$(app_image):previous"' });
  expect(rollback.status, rollback.stderr).toBe(0);
  expect(rollback.builds).toEqual(['postgresql caddy']);
  const pruned = host({ services: ['app', 'postgresql', 'caddy'], command: 'prune_build_cache' });
  expect(pruned.calls.map((call) => call.args.join(' '))).toContain('image rm karmax-deriver');
  const kept = host({ services: ['app', 'deriver'], command: 'prune_build_cache' });
  expect(kept.calls.map((call) => call.args.join(' '))).not.toContain('image rm karmax-deriver');
});

it('installs tesseract with every language OCR asks for, and pdftotext (text for search, C5b)', async () => {
  // @ts-expect-error -- plain JavaScript, no declarations (it runs alone in the deriver container)
  const { OCR_LANGUAGES } = await import('../src/world/derive/converter-host.mjs');
  const dockerfile = fs.readFileSync(new URL('../deploy/Deriver.Dockerfile', import.meta.url), 'utf8');
  const packages = new Set(dockerfile.split(/\s+/));
  expect(packages.has('poppler-utils')).toBe(true);
  expect(packages.has('tesseract-ocr')).toBe(true);
  expect(OCR_LANGUAGES.filter((language: string) => !packages.has(`tesseract-ocr-${language}`))).toEqual([]);
  // The image's last step converts a made-up file of each kind: the text extractors too.
  expect(dockerfile).toContain('converter-host.mjs --self-test');
});
