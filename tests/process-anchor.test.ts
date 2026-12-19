/**
 * A process that cannot hold its liveness anchor (src/util/process-liveness.ts)
 * says so loudly and writes no record another container would judge by that
 * anchor: before, the failure was silent and sticky, and the process went on
 * writing `<pid>@<namespace>` records a draining neighbour read as orphans.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-anchor-'));
process.env.KARMAX_HOME = HOME;
const LIVE = path.join(HOME, 'state', 'instances', 'live');
const AGENTS = path.join(HOME, 'state', 'agents');

const liveness = await import('../src/util/process-liveness.js');
const custody = await import('../src/agent/custody.js');
const linux = process.platform === 'linux' && liveness.pidNamespace() ? it : it.skip;

afterEach(() => { liveness.resetProcessLivenessForTests(); fs.rmSync(path.join(HOME, 'state'), { recursive: true, force: true }); vi.restoreAllMocks(); });
afterAll(() => fs.rmSync(HOME, { recursive: true, force: true }));

linux('refuses to name this process as an owner while its anchor cannot be held, and says so', () => {
  liveness.resetProcessLivenessForTests();
  // The anchor directory cannot be made: a file stands where it goes.
  fs.mkdirSync(path.dirname(LIVE), { recursive: true });
  fs.writeFileSync(LIVE, '');
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(liveness.holdProcessAnchor(HOME)).toBe(false);
  expect(error).toHaveBeenCalledWith(expect.stringContaining('could not hold its liveness anchor'));
  expect(() => liveness.thisProcessOwner()).toThrow(liveness.ProcessAnchorUnavailable);
  // A turn's agent record is not written: another namespace would read it as an orphan's.
  custody.registerAgent({ pid: 4343, cmd: 'sleep', owner: process.pid, startedAt: Date.now() });
  expect(fs.existsSync(AGENTS) ? fs.readdirSync(AGENTS) : []).toEqual([]);
  // Once it can be held again (here: a fresh start of the retry window), it is.
  fs.rmSync(LIVE);
  liveness.resetProcessLivenessForTests();
  expect(liveness.thisProcessOwner()).toMatchObject({ owner: process.pid, ownerNs: liveness.pidNamespace() });
  expect(fs.readdirSync(LIVE).filter((name) => name.endsWith('.lock'))).toHaveLength(1);
  custody.registerAgent({ pid: 4343, cmd: 'sleep', owner: process.pid, startedAt: Date.now() });
  // Written whole under its name, with no temporary file left beside it.
  expect(fs.readdirSync(AGENTS)).toEqual([`4343@${liveness.pidNamespace()}.json`]);
  expect(JSON.parse(fs.readFileSync(path.join(AGENTS, `4343@${liveness.pidNamespace()}.json`), 'utf8')))
    .toMatchObject({ pid: 4343, ownerNs: liveness.pidNamespace() });
  custody.unregisterAgent(4343);
});

it('labels the image with the liveness rules it follows, which a drain compares', () => {
  const dockerfile = fs.readFileSync(new URL('../deploy/Dockerfile', import.meta.url), 'utf8');
  expect(/^LABEL io\.tavya\.liveness="(\d+)"$/m.exec(dockerfile)?.[1]).toBe(String(liveness.LIVENESS_PROTOCOL));
});
