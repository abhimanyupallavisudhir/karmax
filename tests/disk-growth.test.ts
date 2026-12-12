import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { diskGrowthLine, outgrownDiskGb, planDiskGrowth } from '../src/domain/disk-growth.js';
import { vmBootScript } from '../src/world/vm/provision.js';

const GIB = 2 ** 30;

/** Out of disk without a person (domain/disk-growth.ts; wiki features/computers § Out of disk). */
describe('the disk a task needs after filling one', () => {
  it('counts the data once and doubles the work beside it, in one step', () => {
    // pramana#231: 206,841,074,498 bytes (192.6 GB) of data filled a 213 GB disk.
    expect(outgrownDiskGb(213, 206_841_074_498)).toBe(240);
    // No data: twice the disk, as Auto sizes the project's next task.
    expect(outgrownDiskGb(22)).toBe(50);
    expect(outgrownDiskGb(100)).toBe(200);
    // Never less than 10 GB more, nor less than 5 GB of room beside the data.
    expect(outgrownDiskGb(100, 99 * GIB)).toBe(110);
    expect(outgrownDiskGb(50, 80 * GIB)).toBe(60);
  });

  it('grows in place when the account allows it all, else moves where it fits, else asks', () => {
    // Hetzner (in place) up to 1024 GB: in place.
    expect(planDiskGrowth({ currentGb: 217, neededGb: 240, inPlace: true, accountMaxGb: 1024, any: true }))
      .toEqual({ kind: 'in-place', diskGb: 240, neededGb: 240 });
    // E2B on Any: no in-place growth and 29 GB at most; another account gives 1024: move.
    expect(planDiskGrowth({ currentGb: 22, neededGb: 50, inPlace: false, accountMaxGb: 29, any: true, anyMaxGb: 1024 }))
      .toEqual({ kind: 'move', diskGb: 50, neededGb: 50 });
    // A VM whose account allows less than needed, on Any: a move that fits beats growing short.
    expect(planDiskGrowth({ currentGb: 80, neededGb: 160, inPlace: true, accountMaxGb: 100, any: true, anyMaxGb: 500 }))
      .toEqual({ kind: 'move', diskGb: 160, neededGb: 160 });
    // A named provider: the most it gives, when that is more than the disk has.
    expect(planDiskGrowth({ currentGb: 22, neededGb: 50, inPlace: false, accountMaxGb: 29, any: false }))
      .toEqual({ kind: 'move', diskGb: 29, neededGb: 50 });
    expect(planDiskGrowth({ currentGb: 80, neededGb: 160, inPlace: true, accountMaxGb: 100, any: false }))
      .toEqual({ kind: 'in-place', diskGb: 100, neededGb: 160 });
    // Already at the most anything allowed gives: a person decides.
    expect(planDiskGrowth({ currentGb: 29, neededGb: 60, inPlace: false, accountMaxGb: 29, any: false }))
      .toEqual({ kind: 'ask', neededGb: 60, maxGb: 29 });
    expect(planDiskGrowth({ currentGb: 29, neededGb: 60, inPlace: false, accountMaxGb: 29, any: true, anyMaxGb: 29 }))
      .toEqual({ kind: 'ask', neededGb: 60, maxGb: 29 });
  });

  it('says what happened in one line', () => {
    expect(diskGrowthLine({ kind: 'in-place', diskGb: 240, neededGb: 240 }, 217))
      .toBe('Moved to a bigger disk: needed ~240 GB, up from 217 GB, grown in place');
    expect(diskGrowthLine({ kind: 'move', diskGb: 29, neededGb: 50 }, 22))
      .toBe('Moving to a bigger computer: needed ~50 GB (29 GB, the most there is), up from 22 GB');
  });
});

// pramana#231: Hetzner formats its volumes itself, with ext4's 5% kept for
// root; the agent is not root, so 11 GB of a 217 GB disk were never its own.
describe('a VM world\'s home volume', () => {
  it('keeps nothing back for root, at every start', () => {
    const script = vmBootScript({ foreground: false });
    expect(script).toMatch(/resize2fs "\$source" > \/dev\/null 2>&1; tune2fs -m 0 "\$source" > \/dev\/null 2>&1; \}/);
    expect(() => execFileSync('bash', ['-n'], { input: script })).not.toThrow();
  });
});
