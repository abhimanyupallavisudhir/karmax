#!/usr/bin/env node
// Build tavya's in-world tools (src/world/tools/*.c: share-guard, agent-ns)
// as static binaries named as src/world/world-tools.ts looks them up:
// `<name>-<first 12 hex of sha256(flags, NUL, source)>`. The release image
// runs this (deploy/Dockerfile) so worlds get them without a compiler; a host
// with `cc` builds them on first use instead.
//
//   node scripts/build-world-tools.mjs [out-dir]   (default: world-tools/)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Kept in step with WORLD_TOOL_CFLAGS in src/world/world-tools.ts.
const CFLAGS = ['-O2', '-static', '-pthread'];
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tools = path.join(root, 'src/world/tools');
const out = path.resolve(process.argv[2] ?? path.join(root, 'world-tools'));
fs.mkdirSync(out, { recursive: true });
for (const file of fs.readdirSync(tools).filter((name) => name.endsWith('.c')).sort()) {
  const name = file.slice(0, -2);
  const source = fs.readFileSync(path.join(tools, file), 'utf8');
  const hash = crypto.createHash('sha256').update(CFLAGS.join(' ')).update('\0').update(source).digest('hex').slice(0, 12);
  const target = path.join(out, `${name}-${hash}`);
  const built = spawnSync('cc', [...CFLAGS, '-o', target, path.join(tools, file)], { stdio: 'inherit' });
  if (built.status !== 0) { console.error(`could not build ${name}`); process.exit(1); }
  console.log(path.relative(root, target));
}
