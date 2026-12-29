/**
 * The `desktop` tool: an agent sees and controls its Desktop computer's screen
 * (wiki features/computer-use). Offered only on desktop worlds, to every agent
 * provider, through the platform tools; the provider's own controls do the
 * work (src/world/desktop-control.ts).
 *
 * It is the task's own disposable machine, so there is no check of its own
 * (owner, 2026-12-21). It must not be a back door around tavya's checks either:
 * it has no clipboard read and no path to a vault item, a card, a saved
 * session or a spend, and its screenshots show what the browser tools'
 * screenshots show (filled secrets masked). tests/desktop-tool.test.ts pins both.
 */
import type { World } from '../world/types.js';
import { fitScale, type DesktopControl, type MouseButton, type ScrollDirection } from '../world/desktop-control.js';
import type { ToolSchema } from './tools.js';
import type { ToolOutput } from './tool-output.js';

export const DESKTOP_TOOL_NAME = 'desktop';

export const DESKTOP_ACTIONS = ['screenshot', 'click', 'double_click', 'triple_click', 'right_click', 'middle_click',
  'move', 'drag', 'scroll', 'type', 'key', 'wait'] as const;
export type DesktopAction = (typeof DESKTOP_ACTIONS)[number];

/** How long a screen is given to react before the screenshot after an action. */
export const SETTLE_MS = 500;
const MAX_WAIT_SECONDS = 30;
const MAX_TEXT = 4000;

const ACTION_PROPERTIES = {
  x: { type: 'integer', description: 'Screenshot pixel, from the left.' },
  y: { type: 'integer', description: 'Screenshot pixel, from the top.' },
  to_x: { type: 'integer', description: 'drag: where to release.' },
  to_y: { type: 'integer', description: 'drag: where to release.' },
  direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'scroll: which way.' },
  amount: { type: 'integer', description: 'scroll: wheel clicks (default 3).' },
  text: { type: 'string', description: 'type: the text, typed as keystrokes (\\n presses Enter).' },
  key: { type: 'string', description: 'key: e.g. enter, ctrl+s, alt+tab, ctrl+shift+t, F5, escape.' },
  seconds: { type: 'number', description: `wait: how long (default 1, at most ${MAX_WAIT_SECONDS}).` },
  screenshot: { type: 'boolean', description: 'false: no screenshot after the action (saves cost when several actions follow).' },
} as const;
const ACTION_WORDS = 'screenshot; click / double_click / triple_click / right_click / middle_click at x,y; move to x,y; '
  + 'drag from x,y to to_x,to_y; scroll at x,y; type text; key (a key or chord); wait seconds.';
const PERSON_WORDS = 'screen "person": the screen of the person this task acts for, on their own computer, through the tavya app '
  + '(when they turned on “Let agents use this screen”). Its browser windows are hidden: use person_browser for sites. Apps holding their '
  + 'sign-ins (mail, banking, passwords) are lent once on request; tavya’s own windows and system password prompts are never yours to touch, '
  + 'and you never type into a password field: to sign in to an app with a saved login use fill_credential {screen: "person", item_id, field}. '
  + 'Touching their mouse or keyboard pauses you. ask_person (with why) asks them to turn it on when it is not connected.';

/** fill_credential's own words for the person's screen (added where the screen is offered: forWorld). */
export const FILL_ON_SCREEN_WORDS = ' screen: "person" (+ x, y) → the focused field of an app on the person’s own screen (desktop {screen: "person"}), '
  + 'typed by their tavya app: click the field first, or pass its x and y (screenshot pixels) to click it. Only into an app the login names '
  + '(its sites hold app:<name>, e.g. app:zoom, or the app’s own sign-in site, e.g. slack.com for Slack); never a browser (use uid), a terminal or tavya. '
  + 'A password, key or secret named field (a PIN, a memorable word, a card number) goes only into a field the system calls a password field; it then '
  + 'stays painted over in your screenshots, and copying out of that window is refused, for 10 minutes. With positions, those characters go '
  + 'together into the one focused field.';
const FILL_TOOL_NAME = 'fill_credential';
const FILL_ON_SCREEN_PROPERTIES = {
  screen: { type: 'string', enum: ['person'], description: 'person: the focused field of the person’s own screen (instead of selector or uid).' },
  x: { type: 'integer', description: 'screen person: click the field at this screenshot pixel first.' },
  y: { type: 'integer', description: 'screen person: click the field at this screenshot pixel first.' },
} as const;

/** The tool's schema: this computer's own screen, the person's (wiki features/person-computer-use), or both. */
export function desktopToolSchema(screens: { own: boolean; person: boolean }): ToolSchema {
  const own = 'See and control this computer\'s screen: any app on it (LibreOffice, GIMP, a terminal, an emulator, a game…). ';
  const person = 'See and control the screen of the person this task acts for, on their own computer: any app on it. ';
  return {
    name: DESKTOP_TOOL_NAME,
    description: (screens.own ? own : person)
      + 'Each call does one action and returns a fresh screenshot of the whole screen. x and y are pixels of the latest '
      + 'screenshot (it may be smaller than the screen). Start with screenshot. For web pages prefer your browser tools '
      + `(chrome-devtools, person_browser): they read the page instead of guessing from pixels.${screens.own ? ' People can watch this screen live.' : ''}`
      + (screens.own && screens.person ? ` ${PERSON_WORDS}` : screens.person ? ` ${PERSON_WORDS.replace(/^screen "person": [^.]*\. /, '')}` : ''),
    parameters: {
      type: 'object',
      properties: {
        ...(screens.person ? { screen: screens.own
          ? { type: 'string', enum: ['own', 'person'], description: 'own (default): this computer; person: the person’s own screen.' }
          : { type: 'string', enum: ['person'], description: 'person: the person’s own screen.' } } : {}),
        action: { type: 'string', enum: [...DESKTOP_ACTIONS, ...(screens.person ? ['ask_person'] : [])],
          description: ACTION_WORDS + (screens.person ? ' ask_person (screen person): ask them to lend their screen.' : '') },
        ...ACTION_PROPERTIES,
        ...(screens.person ? { why: { type: 'string', description: 'screen person: why you need it (shown to them when they are asked).' } } : {}),
      },
      required: screens.person && !screens.own ? ['screen', 'action'] : ['action'],
    },
  };
}

/** This computer's screen only (a Desktop computer, its person's screen not offered). */
export const DESKTOP_TOOL_SCHEMA: ToolSchema = desktopToolSchema({ own: true, person: false });

const quoted = (text: string, max = 60) => {
  const one = text.replace(/\s+/g, ' ');
  return `“${one.length > max ? `${one.slice(0, max)}…` : one}”`;
};

/** The timeline's words for one call (src/agent/activity.ts uses it on every rail). */
export function desktopActionTitle(input: any): string {
  const title = desktopWords(input);
  return input?.screen === 'person' ? title.replace(/^Desktop/, 'Person’s screen') : title;
}

function desktopWords(input: any): string {
  const at = Number.isFinite(Number(input?.x)) && Number.isFinite(Number(input?.y)) ? ` (${Number(input.x)}, ${Number(input.y)})` : '';
  switch (input?.action) {
    case 'ask_person': return 'Desktop · Asked to use the screen';
    case 'screenshot': return 'Desktop · Looked at the screen';
    case 'click': return `Desktop · Clicked${at}`;
    case 'double_click': return `Desktop · Double-clicked${at}`;
    case 'triple_click': return `Desktop · Triple-clicked${at}`;
    case 'right_click': return `Desktop · Right-clicked${at}`;
    case 'middle_click': return `Desktop · Middle-clicked${at}`;
    case 'move': return `Desktop · Moved the mouse${at}`;
    case 'drag': return `Desktop · Dragged${at} → (${Number(input?.to_x)}, ${Number(input?.to_y)})`;
    case 'scroll': return `Desktop · Scrolled ${String(input?.direction ?? 'down')}${at}`;
    case 'type': return `Desktop · Typed ${quoted(String(input?.text ?? ''))}`;
    case 'key': return `Desktop · Pressed ${String(input?.key ?? '')}`;
    case 'wait': return `Desktop · Waited ${Number(input?.seconds ?? 1)}s`;
    default: return 'Desktop';
  }
}

/** Whether a (possibly namespaced: mcp__karmax_control__desktop) tool name is this tool. */
export function isDesktopTool(name: string | undefined): boolean {
  if (!name) return false;
  return String(name).split(/__|[.·\s/]+/).filter(Boolean).pop() === DESKTOP_TOOL_NAME
    || /(^|[_-])karmax_control[_-]desktop$/.test(String(name));
}

/** Whether this world offers the tool: a desktop world whose provider can drive its screen. */
export function worldHasDesktop(world: World | undefined): boolean {
  return world?.handle?.meta?.environmentFlavor === 'desktop' && typeof world.desktop === 'function';
}

/**
 * The schemas a turn offers: the desktop tool on a desktop world (its own screen), and wherever the person's screen
 * is offered (`personScreen`: the organization has computer use on people's screens), with `screen: "person"`.
 * Each schema list's own shape is kept (Messages API `input_schema`, Responses `parameters`).
 */
export function forWorld<T extends { name: string }>(world: World | undefined, schemas: T[], opts: { personScreen?: boolean } = {}): T[] {
  const own = worldHasDesktop(world);
  if (!own && !opts.personScreen) return schemas.filter((schema) => schema.name !== DESKTOP_TOOL_NAME);
  if (!opts.personScreen) return schemas;
  const wanted = desktopToolSchema({ own, person: true });
  return schemas.map((schema) => {
    if (schema.name !== DESKTOP_TOOL_NAME && schema.name !== FILL_TOOL_NAME) return schema;
    const o = schema as Record<string, unknown>;
    // Each rail's shape: `parameters` (ToolSchema, Responses), `input_schema` (Messages API), `inputSchema` (Codex's dynamic tools).
    const key = 'input_schema' in o ? 'input_schema' : 'inputSchema' in o ? 'inputSchema' : 'parameters';
    if (schema.name === DESKTOP_TOOL_NAME) return { ...schema, description: wanted.description, [key]: wanted.parameters };
    // fill_credential also types into the person's screen.
    const parameters = (o[key] ?? {}) as { properties?: Record<string, unknown> };
    return { ...schema, description: `${String(o.description ?? '')}${FILL_ON_SCREEN_WORDS}`,
      [key]: { ...parameters, properties: { ...parameters.properties, ...FILL_ON_SCREEN_PROPERTIES } } };
  });
}

/**
 * The handler of `screen: "person"`: tavya carries the call to the person's tavya app (src/platform/person-screen.ts),
 * and its screenshot comes back as an image beside words carrying PERSON_SCREEN_MARK (removed from the session when
 * the turn ends).
 */
export function personScreenHandler(platformRequest: (method: string, path: string, body?: unknown) => Promise<unknown>): (args: any) => Promise<ToolOutput> {
  return async (args: any) => {
    const { screen: _screen, ...rest } = (args ?? {}) as Record<string, unknown>;
    const answer = await platformRequest('POST', '/api/person-screen', rest) as Record<string, unknown>;
    const image = answer?.image as { data?: string; mimeType?: string } | undefined;
    if (answer?.status !== 'done' || !image?.data) {
      const { image: _image, ...words } = answer ?? {};
      return JSON.stringify(answer?.status === 'done' ? words.result ?? words : words);
    }
    return { text: JSON.stringify(answer.result ?? {}), images: [{ data: image.data, mimeType: image.mimeType ?? 'image/png' }] };
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** One action at a time per screen: two at once would interleave their mouse and keys. */
const queues = new WeakMap<DesktopControl, Promise<unknown>>();
function serially<T>(screen: DesktopControl, work: () => Promise<T>): Promise<T> {
  const before = queues.get(screen) ?? Promise.resolve();
  const next = before.catch(() => undefined).then(work);
  queues.set(screen, next.catch(() => undefined));
  return next;
}

/** The handler, bound to a world's screen. */
export function desktopHandler(screenOf: () => DesktopControl, options: { settleMs?: number } = {}): (args: any) => Promise<ToolOutput> {
  const settleMs = options.settleMs ?? SETTLE_MS;
  return async (args: any) => {
    const screen = screenOf();
    return serially(screen, async () => {
      const action = String(args?.action ?? '') as DesktopAction;
      if (!DESKTOP_ACTIONS.includes(action)) throw new Error(`desktop: action must be one of ${DESKTOP_ACTIONS.join(', ')}`);
      const size = await screen.screen();
      const scale = fitScale(size);
      const shown = { width: Math.floor(size.width * scale), height: Math.floor(size.height * scale) };
      // Screenshot pixels → screen pixels.
      const point = (xName: string, yName: string): [number, number] => {
        const x = Number(args?.[xName]), y = Number(args?.[yName]);
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`desktop: ${action} needs ${xName} and ${yName}`);
        if (x < 0 || y < 0 || x >= shown.width || y >= shown.height)
          throw new Error(`desktop: (${x}, ${y}) is off the screenshot, which is ${shown.width}×${shown.height}`);
        return [Math.min(size.width - 1, Math.round(x / scale)), Math.min(size.height - 1, Math.round(y / scale))];
      };
      const clicks: Partial<Record<DesktopAction, [MouseButton, number]>> = {
        click: ['left', 1], double_click: ['left', 2], triple_click: ['left', 3], right_click: ['right', 1], middle_click: ['middle', 1],
      };
      let done: string;
      if (clicks[action]) {
        const [x, y] = point('x', 'y');
        const [button, count] = clicks[action]!;
        await screen.click(x, y, button, count);
        done = `${action} at (${args.x}, ${args.y})`;
      } else if (action === 'move') {
        const [x, y] = point('x', 'y');
        await screen.move(x, y);
        done = `moved to (${args.x}, ${args.y})`;
      } else if (action === 'drag') {
        const from = point('x', 'y'), to = point('to_x', 'to_y');
        await screen.drag(from, to);
        done = `dragged (${args.x}, ${args.y}) → (${args.to_x}, ${args.to_y})`;
      } else if (action === 'scroll') {
        const [x, y] = point('x', 'y');
        const direction = String(args?.direction ?? 'down') as ScrollDirection;
        if (!['up', 'down', 'left', 'right'].includes(direction)) throw new Error('desktop: direction must be up, down, left or right');
        const amount = Math.max(1, Math.min(30, Math.round(Number(args?.amount ?? 3)) || 3));
        await screen.scroll(x, y, direction, amount);
        done = `scrolled ${direction} ${amount} at (${args.x}, ${args.y})`;
      } else if (action === 'type') {
        const text = String(args?.text ?? '');
        if (!text) throw new Error('desktop: type needs text');
        if (text.length > MAX_TEXT) throw new Error(`desktop: type at most ${MAX_TEXT} characters at once (write a file for more)`);
        await screen.type(text);
        done = `typed ${text.length} characters`;
      } else if (action === 'key') {
        await screen.key(String(args?.key ?? ''));
        done = `pressed ${String(args.key)}`;
      } else if (action === 'wait') {
        const seconds = Math.max(0, Math.min(MAX_WAIT_SECONDS, Number(args?.seconds ?? 1) || 0));
        await sleep(seconds * 1000);
        done = `waited ${seconds}s`;
      } else done = 'screenshot';
      const look = action === 'screenshot' || args?.screenshot !== false;
      if (look && action !== 'screenshot' && action !== 'wait') await sleep(settleMs);
      const [shot, window] = await Promise.all([look ? screen.screenshot() : undefined, screen.activeWindow().catch(() => undefined)]);
      const text = JSON.stringify({
        done,
        ...(window ? { window } : {}),
        ...(shot ? { screenshot: { width: shot.width, height: shot.height },
          ...(shot.width !== size.width ? { screen: size, note: 'x and y are pixels of this screenshot, not of the screen' } : {}) } : {}),
      });
      return shot ? { text, images: [{ data: shot.data.toString('base64'), mimeType: shot.mimeType }] } : text;
    });
  };
}
