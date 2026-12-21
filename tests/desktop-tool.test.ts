import { describe, expect, it } from 'vitest';
import zlib from 'node:zlib';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import {
  chordKeys, daytonaDesktop, fitScale, imageSize, x11Desktop, SHOT_BOX,
  type DaytonaComputerUse, type DesktopControl,
} from '../src/world/desktop-control.js';
import {
  DESKTOP_ACTIONS, DESKTOP_TOOL_NAME, DESKTOP_TOOL_SCHEMA, desktopActionTitle, desktopHandler, forWorld, isDesktopTool, worldHasDesktop,
} from '../src/agent/desktop-tool.js';
import { PLATFORM_TOOL_SCHEMAS, TOOL_SCHEMAS, WORLD_TOOL_NAMES, COMPUTERLESS_TOOL_SCHEMAS, turnToolHandlers } from '../src/agent/tools.js';
import { codexContentItems, mcpContent, messagesToolResultContent, responsesToolOutput } from '../src/agent/tool-output.js';
import { activityDetail, claudeToolActivity, codexItemActivity } from '../src/agent/activity.js';
import { claudeToolSurface, controlMcpServer, MESSAGES_API_TOOLS } from '../src/agent/claude.js';
import { codexToolSurface } from '../src/agent/codex.js';
import { controlMcpServerSpec, startControlBridge } from '../src/agent/control-bridge.js';
import type { ExecOptions, World } from '../src/world/types.js';

/** A real PNG of the given size (one grey row repeated), so imageSize reads a true header. */
function png(width: number, height: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf: Buffer) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(4); head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const tail = Buffer.alloc(4); tail.writeUInt32BE(crc(body));
    return Buffer.concat([head, body, tail]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 0;
  const raw = Buffer.alloc((width + 1) * height, 0x80);
  for (let y = 0; y < height; y++) raw[y * (width + 1)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** A DesktopControl that records what it was asked, on a screen of the given size. */
function fakeScreen(width = 1024, height = 768) {
  const calls: Array<[string, ...unknown[]]> = [];
  const scale = fitScale({ width, height });
  const screen: DesktopControl = {
    async screen() { return { width, height }; },
    async screenshot() { calls.push(['screenshot']); return { data: png(Math.round(width * scale), Math.round(height * scale)), mimeType: 'image/png', width: Math.round(width * scale), height: Math.round(height * scale) }; },
    async click(...args) { calls.push(['click', ...args]); },
    async move(...args) { calls.push(['move', ...args]); },
    async drag(...args) { calls.push(['drag', ...args]); },
    async scroll(...args) { calls.push(['scroll', ...args]); },
    async type(...args) { calls.push(['type', ...args]); },
    async key(...args) { calls.push(['key', ...args]); },
    async activeWindow() { return 'Untitled 1 - LibreOffice Calc'; },
  };
  return { screen, calls };
}

/** A world for the handler tests: any use of its shell, files or the gateway fails the test. */
function desktopWorld(screen: DesktopControl, flavor: 'desktop' | 'headless' = 'desktop'): World {
  const forbidden = () => { throw new Error('the desktop tool touched the world beyond its screen'); };
  return {
    handle: { version: 2, kind: 'e2b', provider: 'e2b', id: 'task_1', root: '/home/user/karmax', meta: { environmentFlavor: flavor } },
    exec: forbidden, readFile: forbidden, readFileBuffer: forbidden, writeFile: forbidden, writeFileBuffer: forbidden,
    ...(flavor === 'desktop' ? { desktop: () => screen } : {}),
  } as unknown as World;
}

describe('desktop control — provider layer', () => {
  it('fits a screen into WXGA in whole percent, and leaves the default 1024×768 alone', () => {
    expect(SHOT_BOX).toEqual({ width: 1280, height: 800 });
    expect(fitScale({ width: 1024, height: 768 })).toBe(1);
    expect(fitScale({ width: 1280, height: 800 })).toBe(1);
    expect(fitScale({ width: 1920, height: 1080 })).toBe(0.66);
    expect(fitScale({ width: 2560, height: 1600 })).toBe(0.5);
  });

  it('reads PNG and JPEG sizes from their headers', () => {
    expect(imageSize(png(640, 480))).toEqual({ width: 640, height: 480, mimeType: 'image/png' });
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03, 0, 0, 0, 0]);
    expect(imageSize(jpeg)).toEqual({ width: 640, height: 480, mimeType: 'image/jpeg' });
    expect(() => imageSize(Buffer.from('not an image'))).toThrow(/neither a PNG nor a JPEG/);
  });

  it('maps chords to X11 keysyms and refuses anything that is not a key name', () => {
    const x11 = (chord: string) => chordKeys(chord, { ctrl: 'ctrl', enter: 'Return', '+': 'plus' });
    expect(x11('ctrl+enter')).toEqual(['ctrl', 'Return']);
    expect(x11('ctrl++')).toEqual(['ctrl', 'plus']);
    expect(x11('f5')).toEqual(['F5']);
    expect(x11('a')).toEqual(['a']);
    expect(x11('XF86AudioMute')).toEqual(['XF86AudioMute']);
    for (const bad of ['', 'ctrl+$(reboot)', 'a b c', 'ctrl+;rm -rf']) expect(() => x11(bad)).toThrow(/key/);
  });

  it('E2B: one xdotool command per action on :0, scrot thumbnails above WXGA', async () => {
    const runs: Array<{ cmd: string; args: string[]; opts?: ExecOptions }> = [];
    const shot = png(1267, 712);
    const exec = async (cmd: string, args: string[], opts?: ExecOptions) => {
      runs.push({ cmd, args, opts });
      if (args[0] === 'getdisplaygeometry') return { stdout: '1920 1080\n', stderr: '', code: 0 };
      if (cmd === 'sh') return { stdout: shot.toString('base64'), stderr: '', code: 0 };
      if (args[0] === 'getactivewindow') return { stdout: 'Terminal\n', stderr: '', code: 0 };
      return { stdout: '', stderr: '', code: 0 };
    };
    const screen = x11Desktop(exec);
    await screen.click(10, 20, 'left', 2);
    await screen.key('ctrl+s');
    await screen.type('héllo -n world');
    await screen.scroll(5, 6, 'down', 3);
    await screen.drag([1, 2], [9, 10]);
    const image = await screen.screenshot();
    expect(image).toMatchObject({ width: 1267, height: 712, mimeType: 'image/png' });
    expect(await screen.activeWindow()).toBe('Terminal');
    expect(runs.every((run) => run.opts?.env?.DISPLAY === ':0')).toBe(true);
    const xdotool = runs.filter((run) => run.cmd === 'xdotool').map((run) => run.args.join(' '));
    expect(xdotool).toContain('mousemove --sync 10 20 click --repeat 2 --delay 80 1');
    expect(xdotool).toContain('key --clearmodifiers -- ctrl+s');
    expect(xdotool).toContain('type --delay 12 -- héllo -n world');
    expect(xdotool).toContain('mousemove --sync 5 6 click --repeat 3 --delay 40 5');
    expect(xdotool.filter((line) => line === 'getdisplaygeometry')).toHaveLength(1);
    const script = runs.find((run) => run.cmd === 'sh')!.args[1]!;
    expect(script).toMatch(/^scrot --pointer --overwrite --thumb 66 \/tmp\/kx-screen-/);
    expect(script).toMatch(/base64 -w0 \/tmp\/kx-screen-\S+-thumb\.png/);
  });

  it('E2B: a long text is typed in chunks, each newline an Enter; a failing screen says so', async () => {
    const typed: string[] = [];
    const screen = x11Desktop(async (_cmd, args) => { typed.push(args[0] === 'type' ? args[4]! : args.join(' ')); return { stdout: '', stderr: '', code: 0 }; });
    await screen.type('x'.repeat(100));
    expect(typed.map((chunk) => chunk.length)).toEqual([40, 40, 20]);
    typed.length = 0;
    await screen.type('Item\tCost\r\nTotal\t=SUM(B2:B4)\n');
    expect(typed).toEqual(['Item\tCost', 'key --clearmodifiers Return', 'Total\t=SUM(B2:B4)', 'key --clearmodifiers Return']);
    const broken = x11Desktop(async () => ({ stdout: '', stderr: "Can't open display", code: 1 }));
    await expect(broken.click(1, 1, 'left', 1)).rejects.toThrow(/the screen did not respond: Can't open display/);
  });

  it('Daytona: its toolbox API, a scaled compressed screenshot, robotgo key names', async () => {
    const calls: unknown[][] = [];
    const computer: DaytonaComputerUse = {
      start: async () => undefined,
      mouse: {
        click: async (...args) => { calls.push(['click', ...args]); },
        move: async (...args) => { calls.push(['move', ...args]); },
        drag: async (...args) => { calls.push(['drag', ...args]); },
        scroll: async (...args) => { calls.push(['scroll', ...args]); return true; },
      },
      keyboard: {
        type: async (...args) => { calls.push(['type', ...args]); },
        press: async (...args) => { calls.push(['press', ...args]); },
      },
      screenshot: { takeCompressed: async (options) => { calls.push(['shot', options]); return { screenshot: png(1280, 720).toString('base64') }; } },
      display: {
        getInfo: async () => ({ displays: [{ width: 2560, height: 1440, isActive: true }] }),
        getWindows: async () => ({ windows: [{ title: 'Desktop' }, { title: 'GIMP', isActive: true }] }),
      },
    };
    const screen = daytonaDesktop(computer);
    expect(await screen.screenshot()).toMatchObject({ width: 1280, height: 720 });
    await screen.click(4, 5, 'left', 2);
    await screen.click(4, 5, 'left', 3);
    await screen.key('ctrl+shift+T');
    await screen.key('enter');
    await screen.key('A');
    await screen.type('a\nb');
    expect(await screen.activeWindow()).toBe('GIMP');
    await expect(screen.scroll(1, 1, 'left', 1)).rejects.toThrow(/only up and down/);
    expect(calls).toContainEqual(['shot', { format: 'png', showCursor: true, scale: 0.5 }]);
    expect(calls).toContainEqual(['click', 4, 5, 'left', true]);
    expect(calls.filter((call) => call[0] === 'click' && call[4] === undefined)).toHaveLength(3);
    expect(calls).toContainEqual(['press', 't', ['ctrl', 'shift']]);
    expect(calls).toContainEqual(['press', 'enter', []]);
    expect(calls).toContainEqual(['press', 'a', ['shift']]);
    expect(calls.slice(-3)).toEqual([['type', 'a'], ['press', 'enter'], ['type', 'b']]);
    // As Daytona really answers: no window marked active; the window manager says which.
    computer.display.getWindows = async () => ({ windows: [{ id: 264, title: 'xfce4-panel', isActive: false }, { id: 465, title: 'Terminal', isActive: false }] });
    const withXprop = daytonaDesktop(computer, async (cmd, args) => ({ code: 0, stderr: '',
      stdout: cmd !== 'xprop' ? '' : args.join(' ') === '-root _NET_ACTIVE_WINDOW' ? '_NET_ACTIVE_WINDOW(WINDOW): window id # 0x1800003, 0x0\n'
        : args.join(' ') === '-id 0x1800003 _NET_WM_NAME WM_NAME' ? '_NET_WM_NAME(UTF8_STRING) = "Terminal"\nWM_NAME(STRING) = "Terminal"\n' : '' }));
    expect(await withXprop.activeWindow()).toBe('Terminal');
    expect(await daytonaDesktop(computer).activeWindow()).toBeUndefined();
  });
});

describe('the desktop tool', () => {
  it('maps screenshot pixels back to the screen and answers with the screenshot as an image', async () => {
    const { screen, calls } = fakeScreen(1920, 1080);
    const desktop = desktopHandler(() => screen, { settleMs: 0 });
    const answer = await desktop({ action: 'click', x: 660, y: 330 });
    expect(calls[0]).toEqual(['click', 1000, 500, 'left', 1]);
    if (typeof answer === 'string') throw new Error('expected an image');
    expect(answer.images).toHaveLength(1);
    expect(answer.images[0]!.mimeType).toBe('image/png');
    expect(JSON.parse(answer.text)).toMatchObject({ window: 'Untitled 1 - LibreOffice Calc', screenshot: { width: 1267, height: 713 }, screen: { width: 1920, height: 1080 } });
    await desktop({ action: 'drag', x: 0, y: 0, to_x: 66, to_y: 66 });
    expect(calls).toContainEqual(['drag', [0, 0], [100, 100]]);
  });

  it('every action works, refuses what is off the screenshot, and skips the screenshot when asked', async () => {
    const { screen, calls } = fakeScreen();
    const desktop = desktopHandler(() => screen, { settleMs: 0 });
    for (const action of ['double_click', 'triple_click', 'right_click', 'middle_click', 'move'])
      await desktop({ action, x: 1, y: 2, screenshot: false });
    await desktop({ action: 'scroll', x: 3, y: 4, direction: 'up', amount: 99 });
    await desktop({ action: 'type', text: '=SUM(A1:A3)\n' });
    await desktop({ action: 'key', key: 'ctrl+s' });
    await desktop({ action: 'wait', seconds: 0 });
    expect(calls.filter(([name]) => name !== 'screenshot')).toEqual([
      ['click', 1, 2, 'left', 2], ['click', 1, 2, 'left', 3], ['click', 1, 2, 'right', 1], ['click', 1, 2, 'middle', 1], ['move', 1, 2],
      ['scroll', 3, 4, 'up', 30], ['type', '=SUM(A1:A3)\n'], ['key', 'ctrl+s'],
    ]);
    expect(calls.filter(([name]) => name === 'screenshot')).toHaveLength(4);
    expect(typeof await desktop({ action: 'click', x: 1, y: 1, screenshot: false })).toBe('string');
    await expect(desktop({ action: 'click', x: 1024, y: 10 })).rejects.toThrow(/off the screenshot, which is 1024×768/);
    await expect(desktop({ action: 'click' })).rejects.toThrow(/needs x and y/);
    await expect(desktop({ action: 'type', text: '' })).rejects.toThrow(/needs text/);
    await expect(desktop({ action: 'read_clipboard' })).rejects.toThrow(/action must be one of/);
  });

  it('runs one action at a time on a screen, in the order they were called', async () => {
    const order: string[] = [];
    const { screen } = fakeScreen();
    screen.click = async (x) => { order.push(`start ${x}`); await new Promise((r) => setTimeout(r, x === 1 ? 30 : 0)); order.push(`end ${x}`); };
    const desktop = desktopHandler(() => screen, { settleMs: 0 });
    await Promise.all([desktop({ action: 'click', x: 1, y: 1, screenshot: false }), desktop({ action: 'click', x: 2, y: 2, screenshot: false })]);
    expect(order).toEqual(['start 1', 'end 1', 'start 2', 'end 2']);
  });

  it('is offered on Desktop computers only, on every rail', () => {
    const { screen } = fakeScreen();
    const desktop = desktopWorld(screen);
    const headless = desktopWorld(screen, 'headless');
    expect(worldHasDesktop(desktop)).toBe(true);
    expect(worldHasDesktop(headless)).toBe(false);
    expect(turnToolHandlers(desktop, {} as any)[DESKTOP_TOOL_NAME]).toBeTypeOf('function');
    expect(turnToolHandlers(headless, {} as any)[DESKTOP_TOOL_NAME]).toBeUndefined();
    const names = (schemas: Array<{ name: string }>) => schemas.map((schema) => schema.name);
    // Claude (Agent SDK and Messages API), Codex (app-server and Responses API), ACP and freehand all go through forWorld.
    for (const schemas of [claudeToolSurface({ platformOnly: false, remote: true }).controls, MESSAGES_API_TOOLS,
      codexToolSurface({ platformOnly: false, remote: true }).dynamicTools, PLATFORM_TOOL_SCHEMAS]) {
      expect(names(forWorld(desktop, schemas as Array<{ name: string }>))).toContain(DESKTOP_TOOL_NAME);
      expect(names(forWorld(headless, schemas as Array<{ name: string }>))).not.toContain(DESKTOP_TOOL_NAME);
    }
    // A task without a computer never gets it.
    expect(WORLD_TOOL_NAMES.has(DESKTOP_TOOL_NAME)).toBe(true);
    expect(names(COMPUTERLESS_TOOL_SCHEMAS)).not.toContain(DESKTOP_TOOL_NAME);
    expect(names(TOOL_SCHEMAS)).toContain(DESKTOP_TOOL_NAME);
  });
});

describe('not a back door around tavya\'s checks (owner, 2026-12-21)', () => {
  it('has no action that reads the clipboard, fills a secret or card, restores a session, or spends', () => {
    expect([...DESKTOP_ACTIONS].sort()).toEqual(['click', 'double_click', 'drag', 'key', 'middle_click', 'move', 'right_click',
      'screenshot', 'scroll', 'triple_click', 'type', 'wait']);
    const words = JSON.stringify(DESKTOP_TOOL_SCHEMA.parameters).toLowerCase();
    for (const word of ['clipboard', 'credential', 'vault', 'secret', 'card', 'session', 'spend', 'passkey', 'item_id', 'cdp'])
      expect(words).not.toContain(word);
  });

  it('touches nothing but the screen: no shell, no files, no gateway, no card or credential fill', async () => {
    const { screen } = fakeScreen();
    const world = desktopWorld(screen);
    const refuse = (what: string) => () => { throw new Error(`the desktop tool used ${what}`); };
    const ctx = { platformRequest: refuse('the gateway'), fillPaymentCard: refuse('a card fill'), fillCredential: refuse('a credential fill'),
      emit: () => {}, emitActivity: () => {} } as any;
    const desktop = turnToolHandlers(world, ctx)[DESKTOP_TOOL_NAME]!;
    for (const action of DESKTOP_ACTIONS) {
      const args = { action, x: 5, y: 5, to_x: 6, to_y: 6, text: 'hi', key: 'enter', seconds: 0 };
      await expect(desktop(args)).resolves.toBeDefined();
    }
  });

  it('the screen interface itself has no way to read anything but pixels and a window title', () => {
    const { screen } = fakeScreen();
    expect(Object.keys(screen).sort()).toEqual(['activeWindow', 'click', 'drag', 'key', 'move', 'screen', 'screenshot', 'scroll', 'type']);
  });
});

describe('screenshots reach the model as images on every rail', () => {
  const output = { text: '{"done":"screenshot"}', images: [{ data: 'aW1n', mimeType: 'image/png' }] };

  it('in each rail\'s own wire shape', () => {
    expect(mcpContent(output)).toEqual([{ type: 'text', text: output.text }, { type: 'image', data: 'aW1n', mimeType: 'image/png' }]);
    expect(codexContentItems(output)).toEqual([{ type: 'inputText', text: output.text }, { type: 'inputImage', imageUrl: 'data:image/png;base64,aW1n' }]);
    expect(messagesToolResultContent(output)).toEqual([{ type: 'text', text: output.text },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1n' } }]);
    expect(responsesToolOutput(output)).toEqual([{ type: 'input_text', text: output.text }, { type: 'input_image', image_url: 'data:image/png;base64,aW1n' }]);
    expect(messagesToolResultContent('plain')).toBe('plain');
    expect(codexContentItems('plain')).toEqual([{ type: 'inputText', text: 'plain' }]);
  });

  it('through Claude\'s in-process server', async () => {
    const server = controlMcpServer(z, { desktop: async () => output }, [DESKTOP_TOOL_SCHEMA]);
    const handler = (server.instance as any)._requestHandlers.get('tools/call');
    const result = await handler({ method: 'tools/call', params: { name: 'desktop', arguments: { action: 'screenshot' } } }, {});
    expect(result.content).toEqual(mcpContent(output));
  });

  it('through the control bridge and its stdio MCP child (OpenCode, Kimi, freehand)', async () => {
    const bridge = (await startControlBridge({ desktop: async () => output }, [DESKTOP_TOOL_SCHEMA]))!;
    const spec = controlMcpServerSpec(bridge);
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: spec.command, args: spec.args, env: { ...spec.env } }));
    try {
      const result = await client.callTool({ name: 'desktop', arguments: { action: 'screenshot' } });
      expect(result.content).toEqual(mcpContent(output));
    } finally {
      await client.close();
      bridge.close();
    }
  });
});

describe('the timeline', () => {
  it('says what was clicked and typed, on every rail', () => {
    expect(desktopActionTitle({ action: 'click', x: 512, y: 300 })).toBe('Desktop · Clicked (512, 300)');
    expect(desktopActionTitle({ action: 'type', text: 'Q4 revenue\n' })).toBe('Desktop · Typed “Q4 revenue ”');
    expect(desktopActionTitle({ action: 'key', key: 'ctrl+s' })).toBe('Desktop · Pressed ctrl+s');
    expect(desktopActionTitle({ action: 'drag', x: 1, y: 2, to_x: 3, to_y: 4 })).toBe('Desktop · Dragged (1, 2) → (3, 4)');
    for (const name of ['desktop', 'mcp__karmax_control__desktop', 'karmax_control_desktop', 'karmax_control · desktop']) expect(isDesktopTool(name)).toBe(true);
    expect(isDesktopTool('desktop_session')).toBe(false);
    expect(claudeToolActivity({ id: 't1', name: 'mcp__karmax_control__desktop', input: { action: 'click', x: 4, y: 5 } }, 'started').title)
      .toBe('Desktop · Clicked (4, 5)');
    expect(codexItemActivity({ id: 'c1', type: 'dynamicToolCall', tool: 'desktop', arguments: { action: 'key', key: 'enter' }, status: 'inProgress' }, 'started')?.title)
      .toBe('Desktop · Pressed enter');
  });

  it('never shows a screenshot\'s base64', () => {
    const long = 'A'.repeat(5000);
    expect(activityDetail({ text: '{"done":"screenshot"}', images: [{ data: long, mimeType: 'image/png' }] })).not.toContain('AAAA');
    expect(activityDetail([{ type: 'text', text: 'ok' }, { type: 'image', data: long, mimeType: 'image/png' }])).toContain('[screenshot]');
  });
});

// The E2B path against a real X server: the same xdotool and scrot E2B's desktop template ships.
// A window manager too: a bare Xvfb does not move its pointer until one has run (every Desktop computer runs xfce).
const hasX = ['Xvfb', 'xdotool', 'scrot', 'xfwm4'].every((tool) => {
  try { execFileSync('sh', ['-c', `command -v ${tool}`], { stdio: 'ignore' }); return true; } catch { return false; }
});

describe.skipIf(!hasX)('desktop control on a real X screen (Xvfb, xfwm4, xdotool, scrot)', () => {
  it('shrinks a 1920×1080 screen to 1267×712 and lands clicks where the screenshot said', async () => {
    const display = `:${90 + Math.floor(Math.random() * 9)}`;
    const xvfb = spawn('Xvfb', [display, '-screen', '0', '1920x1080x24', '-ac', '-nolisten', 'tcp'], { stdio: 'ignore' });
    const stops: Array<() => void> = [];
    try {
      const exec = (cmd: string, args: string[], opts?: ExecOptions) => new Promise<{ stdout: string; stderr: string; code: number }>((resolve) => {
        execFile(cmd, args, { env: { ...process.env, ...opts?.env }, maxBuffer: 64 << 20 }, (error, stdout, stderr) =>
          resolve({ stdout: String(stdout), stderr: String(stderr), code: error ? Number((error as any).code ?? 1) || 1 : 0 }));
      });
      for (let i = 0; i < 50 && (await exec('xdotool', ['getdisplaygeometry'], { env: { DISPLAY: display } })).code; i++)
        await new Promise((r) => setTimeout(r, 100));
      const wm = spawn('xfwm4', [], { stdio: 'ignore', env: { ...process.env, DISPLAY: display } });
      stops.push(() => wm.kill());
      await new Promise((r) => setTimeout(r, 1000));
      const screen = x11Desktop(exec, display);
      const desktop = desktopHandler(() => screen, { settleMs: 0 });
      const answer = await desktop({ action: 'click', x: 660, y: 330 });
      if (typeof answer === 'string') throw new Error('expected a screenshot');
      expect(imageSize(Buffer.from(answer.images[0]!.data, 'base64'))).toEqual({ width: 1267, height: 712, mimeType: 'image/png' });
      const where = (await exec('xdotool', ['getmouselocation'], { env: { DISPLAY: display } })).stdout;
      expect(where).toMatch(/x:1000 y:500/);
      await desktop({ action: 'key', key: 'ctrl+shift+t', screenshot: false });
      await desktop({ action: 'type', text: 'hello -world', screenshot: false });
      await desktop({ action: 'scroll', x: 10, y: 10, direction: 'down', amount: 2, screenshot: false });
      await desktop({ action: 'drag', x: 10, y: 10, to_x: 100, to_y: 100, screenshot: false });
      expect((await exec('xdotool', ['getmouselocation'], { env: { DISPLAY: display } })).stdout).toMatch(/x:152 y:152/);
    } finally {
      for (const stop of stops) stop();
      xvfb.kill();
    }
  }, 30_000);
});
