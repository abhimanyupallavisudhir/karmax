import { describe, expect, it } from 'vitest';
import { E2BWorldProvider } from '../src/world/e2b.js';
import { DaytonaWorldProvider } from '../src/world/daytona.js';
import { desktopHandler } from '../src/agent/desktop-tool.js';
import { imageSize } from '../src/world/desktop-control.js';
import type { World, WorldProvider } from '../src/world/types.js';
import { liveEnabled } from './helpers/live-gate.js';

// The desktop tool on real Desktop computers (wiki features/computer-use). Opt in with
// KARMAX_RUN_LIVE=1 and E2B_API_KEY and/or DAYTONA_API_KEY; each test deletes its sandbox.
const providers: Array<{ name: string; key: string; make: () => WorldProvider }> = [
  { name: 'E2B Desktop', key: 'E2B_API_KEY', make: () => new E2BWorldProvider() },
  { name: 'Daytona Computer Use', key: 'DAYTONA_API_KEY', make: () => new DaytonaWorldProvider() },
];

for (const { name, key, make } of providers) {
  describe.skipIf(!liveEnabled() || !process.env[key])(`desktop tool on ${name} (live)`, () => {
    it('sees the screen, clicks where it says, types into an app and reads its window title', async () => {
      const provider = make();
      const world: World = await provider.create({ taskId: `live-desktop-${Date.now()}`, base: 'main', network: { unrestricted: true },
        environment: { flavor: 'desktop' } });
      try {
        expect(world.desktop).toBeTypeOf('function');
        const screen = world.desktop!();
        const desktop = desktopHandler(() => screen);
        const size = await screen.screen();
        const first = await desktop({ action: 'screenshot' });
        if (typeof first === 'string') throw new Error('expected a screenshot');
        const shot = imageSize(Buffer.from(first.images[0]!.data, 'base64'));
        expect(shot.width).toBeLessThanOrEqual(1280);
        expect(shot.height).toBeLessThanOrEqual(800);
        expect(shot.width / size.width).toBeCloseTo(shot.height / size.height, 1);
        // A terminal to type into, started as an app on the screen.
        await world.exec('sh', ['-c', '(xfce4-terminal || xterm) >/dev/null 2>&1 &'], { env: { DISPLAY: ':0' } });
        await desktop({ action: 'wait', seconds: 3 });
        await desktop({ action: 'click', x: Math.floor(shot.width / 2), y: Math.floor(shot.height / 2) });
        await desktop({ action: 'type', text: 'echo tavya-desktop > /tmp/kx-desktop-live\n' });
        const after = await desktop({ action: 'key', key: 'ctrl+l' });
        if (typeof after === 'string') throw new Error('expected a screenshot');
        expect(JSON.parse(after.text).window).toBeTruthy();
        const typed = await world.exec('cat', ['/tmp/kx-desktop-live']);
        expect(typed.stdout.trim()).toBe('tavya-desktop');
      } finally {
        await world.destroy();
      }
    }, 600_000);
  });
}
