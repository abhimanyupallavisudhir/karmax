import { describe, expect, it } from 'vitest';
import { forkFilesAt } from '../src/world/fork.js';

/** Which files a fork at a message starts from (src/world/fork.ts forkFilesAt). */
const checkpoint = (id: string, createdAt: number) => ({ id, createdAt });
const commits = [{ source: 'git@x:a.git', name: 'a', sha: 'a'.repeat(40) }];

describe('forkFilesAt', () => {
  it('takes the checkpoint made between the turn and the next one', () => {
    expect(forkFilesAt({ endedAt: 100, nextStart: 200, commits, landed: false,
      checkpoints: [checkpoint('before', 90), checkpoint('then', 110), checkpoint('later', 210)] }))
      .toEqual({ kind: 'checkpoint', checkpointId: 'then', at: 110, exact: true });
  });

  it("takes the source's world as it is when nothing has run since", () => {
    expect(forkFilesAt({ endedAt: 100, commits, landed: false, checkpoints: [] })).toEqual({ kind: 'now', exact: true });
  });

  it("takes the turn's commits when it left nothing uncommitted and no checkpoint is kept", () => {
    expect(forkFilesAt({ endedAt: 100, nextStart: 200, commits, landed: false, checkpoints: [checkpoint('later', 210)] }))
      .toEqual({ kind: 'commits', commits, at: 100, exact: true });
    expect(forkFilesAt({ endedAt: 100, commits, landed: true, checkpoints: [] })).toMatchObject({ kind: 'commits' });
  });

  it('otherwise takes the first later state, and says it is not exact', () => {
    expect(forkFilesAt({ endedAt: 100, nextStart: 200, landed: false,
      checkpoints: [checkpoint('newest', 310), checkpoint('later', 210), checkpoint('before', 90)] }))
      .toEqual({ kind: 'checkpoint', checkpointId: 'later', at: 210, exact: false });
    expect(forkFilesAt({ endedAt: 100, nextStart: 200, landed: false, checkpoints: [checkpoint('before', 90)] }))
      .toEqual({ kind: 'now', exact: false });
    expect(forkFilesAt({ endedAt: 100, landed: true, checkpoints: [] })).toEqual({ kind: 'now', exact: false });
  });
});
