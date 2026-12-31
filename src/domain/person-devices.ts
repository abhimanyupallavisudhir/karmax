/**
 * A person's own devices that agents wait on (wiki features/person-devices):
 * their browser (the tavya extension, `/ws/browser`) and their computer (the
 * browsing relay of `tavya relay` or the desktop app, `/ws/relay`). Pure: what a
 * waiter is, which device satisfies it, and what agents hear. The waiters
 * themselves are kept by src/platform/person-devices.ts.
 *
 * Owner, 2026-12-20: "every instance of relay, browser extension stuff that
 * breaks when the computer is offline or whatever, continues smoothly once the
 * computer is back online." One mechanism for every device: a refusal writes a
 * waiter, the device's hello wakes it.
 */
import { possessive } from './personal-items.js';
import { matchAccounts, type AccountUser } from './account-match.js';
import { STORE_EXTENSION_IDS } from './extension-ids.js';

/**
 * `browser`: their own Chrome, through the tavya extension; `computer`: the browsing relay (`tavya relay`
 * or the app's switch); `computer-browser`: tavya's browser on their computer, which `tavya relay`
 * opens (src/relay/local-browser.mjs); `screen`: their computer's screen, which the tavya app lends agents
 * when they turn on "Let agents use this screen" (wiki features/person-computer-use).
 */
export type DeviceKind = 'browser' | 'computer' | 'computer-browser' | 'screen';
export const DEVICE_KINDS: readonly DeviceKind[] = ['browser', 'computer', 'computer-browser', 'screen'];

/** What a refused (or paused) task waits for: this person's device of this kind, at least this version. */
export interface DeviceNeed {
  /** The account that must connect: the device's owner (never the caller, when they differ). */
  user: string;
  kind: DeviceKind;
  /** The feature needs at least this version of it (blind fill: an extension of 1.3.0). */
  minVersion?: string;
  /**
   * What the device must say it can in its hello (`capabilities: {transfers: 1}`): when given, this decides, and
   * `minVersion` is only said. tavya's browser on a computer comes from two programs whose versions do not compare
   * (CLI 1.13.0 and app 1.5.0 both take large files), so a version alone would keep an updated app waiting.
   */
  capabilities?: string[];
  /** What needed it, in a few words ("person_browser", "model-login renewal"): for the log and the wake text. */
  feature?: string;
}

/** A waiter as kept: `person-device:wait:<user>:<kind>:<task>`. */
export interface DeviceWaiter {
  at: number;
  minVersion?: string;
  capabilities?: string[];
  feature?: string;
  /** Why the device was not there when it was refused (absent on rows written before it was kept). */
  cause?: DeviceCause;
  /** The latest refusal (`at` is the first): a turn that carried on after it did not end blocked on it. */
  lastAt?: number;
}

/** A device that came online (or is online now). */
export interface DeviceSeen {
  user: string;
  kind: DeviceKind;
  /** The extension's or relay's version; '' when it did not say. */
  version: string;
  /** "Chrome on macOS", the computer's name. */
  label?: string;
  /** A computer's relay, or tavya's browser on it: the tavya CLI's or the desktop app's (their versions do not compare). */
  app?: RelayApp;
  /** What a browser said it can in its hello (`credentials`, `files`, `transfers`…); absent for devices that say none. */
  capabilities?: string[];
  /** A CLI relay running as a service (`tavya relay --install`; its hello says `cli 1.5.0 service`). */
  service?: boolean;
  /** The tavya extension's copy (its hello's ID; copies released before 2026-12-31 never said): `store`, the Chrome Web Store's listing,
   *  which Chrome keeps current; `other`, the first listing (unavailable, never updates) or the unpacked zip. */
  copy?: ExtensionCopy;
}

/** Which program a computer's relay is. */
export type RelayApp = 'cli' | 'desktop';

/**
 * A relay's hello version as the hub stores it: `cli 1.5.0`, `cli 1.5.0 service`
 * (an installed service), `desktop 1.0.2`. Also a version already stripped of
 * its word by an earlier release (`1.5.0 service`, `1.5.0`): no program then.
 */
export function parseRelayVersion(raw: string | undefined): { app?: RelayApp; version: string; service?: true } {
  const text = (raw ?? '').trim();
  const word = /^([a-z]+)\s/i.exec(text)?.[1]?.toLowerCase();
  const version = /(\d+\.\d+\.\d+)/.exec(text)?.[1] ?? '';
  return { ...(word === 'cli' || word === 'desktop' ? { app: word } : {}), version, ...(word === 'cli' && /\sservice\b/.test(text) ? { service: true as const } : {}) };
}

/**
 * A waiter is kept this long, or until its task ends if that comes first
 * (CEO, 2026-12-20: a person away for a weekend still resumes Friday's work).
 * Past it the task is woken once to say it gave up waiting.
 */
export const DEVICE_WAIT_KEPT_MS = 7 * 86_400_000;

/** Versions compare by their numbers (1.10.0 > 1.9.2); a missing or unreadable one is older than any. */
export function versionAtLeast(version: string | undefined, min: string | undefined): boolean {
  if (!min) return true;
  const parse = (text: string) => text.trim().replace(/^v/, '').split(/[.+-]/).slice(0, 3).map((part) => Number.parseInt(part, 10));
  const have = parse(version ?? '');
  const need = parse(min);
  if (!version || have.some((n) => Number.isNaN(n))) return false;
  for (let i = 0; i < 3; i++) {
    const a = have[i] ?? 0, b = need[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

/**
 * Whether this device satisfies a waiter: same account and kind (the key says so), and what it needs — the
 * capabilities its hello says, when the waiter names any (they decide), else a version high enough.
 */
export const satisfies = (device: Pick<DeviceSeen, 'version' | 'capabilities'>, waiter: Pick<DeviceWaiter, 'minVersion' | 'capabilities'>): boolean =>
  waiter.capabilities?.length ? waiter.capabilities.every((capability) => device.capabilities?.includes(capability) === true)
    : versionAtLeast(device.version, waiter.minVersion);

/** Which program a browser capability is first in, per program (the extension, the tavya CLI, the desktop app). */
export type DeviceProgram = 'extension' | RelayApp;
/**
 * The first release of each program whose hello says it can: `credentials` (types vault values), `files` (#1786:
 * files through any door, dialogs, hover, drag), `transfers` (#1815: files over 10 MB to the computer; never the
 * extension), `selects` (fill_credential writes a dropdown: a card's Month and Year), `ordinary` (tavya's browser hides automation from sites, #1759; its hello says so from #1761, and every
 * release a person updates to now does). Said to the person and the agent; the hello's own word is what a step waits for.
 */
export const CAPABILITY_FROM: Readonly<Record<string, Partial<Record<DeviceProgram, string>>>> = {
  credentials: { extension: '1.3.0', cli: '1.9.0', desktop: '1.2.0' },
  ordinary: { cli: '1.10.2', desktop: '1.2.1' },
  files: { extension: '1.5.0', cli: '1.12.0', desktop: '1.4.0' },
  transfers: { cli: '1.13.0', desktop: '1.5.0' },
  selects: { extension: '1.5.0', cli: '1.15.0', desktop: '1.7.0' },
  focused: { extension: '1.7.1', cli: '1.19.0', desktop: '1.10.0' },
  // The screen's (wiki features/person-computer-use): a saved login typed into a desktop app.
  fills: { desktop: '1.11.0' },
  characters: { extension: '1.8.0', cli: '1.20.0', desktop: '1.11.0' },
};

/**
 * The one minimum for agent input (clicks, typing, fills…) in a person's browser, per program (owner, 2026-12-30:
 * indike #96's clicks on Google's Continue never registered in extension 1.0.0): `focused`, the first release whose
 * tabs act as in a focused window and whose click says what followed (#1839). A browser whose hello does not say it
 * is **outdated**: agents' input there is refused, and its person has one step to update it (wiki features/person-devices
 * § Outdated browsers). Its versions are `CAPABILITY_FROM.focused`: the single source.
 */
export const AGENT_INPUT_CAPABILITY = 'focused';
/** The first version of a program agents may give input to (`AGENT_INPUT_CAPABILITY`'s first release). */
export const agentInputMinimum = (program: DeviceProgram): string => CAPABILITY_FROM[AGENT_INPUT_CAPABILITY]![program]!;
/** Whether a browser is too old for agents' input: its hello does not say `focused` (capabilities decide; the version is only said).
 *  A device whose capabilities are not known (not a browser's hello) is not judged. */
export const outdatedBrowser = (device: Pick<DeviceSeen, 'capabilities'>): boolean =>
  Array.isArray(device.capabilities) && !device.capabilities.includes(AGENT_INPUT_CAPABILITY);

/**
 * Which copy of the tavya extension a browser runs (src/domain/extension-ids.ts): the Chrome Web Store's listing updates
 * itself; any other (the first listing, unavailable since 2026-12-21, or the unpacked zip) never does, so its person
 * moves to the store's. A copy that did not say (released before 2026-12-31) is `other`: the store's own published copies before then
 * (1.4.1, 1.7.1, 1.7.2) have long updated themselves, so one still that old is all but certainly another copy.
 */
export type ExtensionCopy = 'store' | 'other';
export const extensionCopyOf = (extensionId: string | undefined): ExtensionCopy => extensionId === STORE_EXTENSION_IDS.chrome ? 'store' : 'other';
/** The Chrome Web Store's listing of the tavya extension. */
export const EXTENSION_STORE_URL = `https://chromewebstore.google.com/detail/tavya/${STORE_EXTENSION_IDS.chrome}`;

/** The version of `program` that has every one of these capabilities (the highest of their firsts), if known. */
export function capabilityVersion(capabilities: readonly string[] | undefined, program: DeviceProgram | undefined): string | undefined {
  if (!program || !capabilities?.length) return undefined;
  const firsts = capabilities.map((capability) => CAPABILITY_FROM[capability]?.[program]).filter((v): v is string => !!v);
  return firsts.reduce<string | undefined>((max, v) => !max || versionAtLeast(v, max) ? v : max, undefined);
}

const NOUN: Record<DeviceKind, string> = { browser: 'browser', computer: 'computer', 'computer-browser': 'tavya browser', screen: 'screen' };
/** What an agent waiting on it carries on without. */
const THEIR: Record<DeviceKind, string> = { browser: 'their browser', computer: 'their computer', 'computer-browser': 'tavya’s browser on their computer',
  screen: 'their screen' };

/** "Ada's browser (Chrome on macOS)". */
export function deviceName(kind: DeviceKind, ownerName: string | undefined, label?: string): string {
  return `${ownerName ? possessive(ownerName) : 'The person’s'} ${NOUN[kind]}${label ? ` (${label})` : ''}`;
}

/**
 * How an agent waits for a person's device that is away, said at the end of
 * every refusal: it is woken by itself, so it never asks in a message.
 */
export function deviceMeanwhileText(kind: DeviceKind): string {
  const own = kind === 'computer' ? 'this task’s own connection' : kind === 'screen' ? 'other work' : 'your own browser (chrome-devtools)';
  return `tavya wakes this task the moment it is back: to wait for it, pause (e.g. pause {minutes: 240}); or carry on with ${own} meanwhile. `
    + `If the work needs it and it may not come back by itself, ask the person with ${deviceAskCall(kind)}: one step they see, which ticks itself. `
    + 'Don’t ask them in a message.';
}

/** The device is back: what a task waiting on it hears (it is woken with it). */
export function deviceBackText(args: { kind: DeviceKind; ownerName?: string; label?: string; since?: number; now: number }): string {
  const hhmm = (at: number) => new Date(at).toISOString().slice(11, 16);
  const away = args.since !== undefined && args.now - args.since >= 60_000 ? ` (you were refused at ${hhmm(args.since)} UTC)` : '';
  return `${deviceName(args.kind, args.ownerName, args.label)} is connected to tavya again${away}. Continue the work that needed it.`;
}

/** A device came back, but older than the feature needs: the task keeps waiting, and hears why once. */
export function deviceTooOldText(args: { kind: DeviceKind; ownerName?: string; version: string; minVersion: string; app?: RelayApp }): string {
  const what = args.kind === 'browser' ? 'tavya extension' : args.kind === 'computer' ? 'tavya relay' : args.kind === 'screen' || args.app === 'desktop' ? 'tavya app' : 'tavya CLI';
  return `${deviceName(args.kind, args.ownerName)} is back, but its ${what} is ${args.version || 'of an unknown version'}; this needs ${args.minVersion} or later. `
    + 'This task keeps waiting, and is woken when an updated one connects.';
}

/** A waiter kept DEVICE_WAIT_KEPT_MS without the device coming back: its task is told once, then it is dropped. */
export function deviceGaveUpText(args: { kind: DeviceKind; ownerName?: string; at: number }): string {
  return `${deviceName(args.kind, args.ownerName)} has not come back since ${new Date(args.at).toISOString().slice(0, 10)}; tavya stopped waiting for it. `
    + 'Carry on without it, or ask again if you still need it.';
}

// ── asking the person (wiki features/person-devices § The ask) ──

/**
 * Why a device a task needs is not there, judged when it is refused:
 * `never` (no device of this kind ever connected for them), `too-old` (one is
 * online but older than the feature needs), `dropped` (seen within
 * DEVICE_DROP_RECENT_MS: likely back by itself) or `away` (longer: asleep or closed).
 */
export type DeviceCause = 'never' | 'too-old' | 'dropped' | 'away';

/** Seen this recently, a device is taken to be coming back by itself (a VPN or Wi-Fi switch, a deploy). */
export const DEVICE_DROP_RECENT_MS = 10 * 60_000;

/**
 * A step about a device that may come back by itself is shown (and pushed) only
 * once it has been offline this long (CEO, 2026-12-20). The extension's worst
 * reconnect after the network returns is ~2 min, the relay's ~1 min: 5 min
 * covers a network switch or a deploy with margin, so a blip pings no one; the
 * cost is that a closed laptop's person hears 5 min later.
 */
export const DEVICE_STEP_AFTER_MS = 5 * 60_000;

/** Whether a cause can heal without the person (their device reconnects by itself). */
export const selfHealing = (cause: DeviceCause): boolean => cause === 'dropped' || cause === 'away';

/** The cause, from what tavya knows of the person's devices of this kind. */
export function deviceCause(args: { lastSeen?: { at: number }; online?: Pick<DeviceSeen, 'version' | 'capabilities'>; minVersion?: string; capabilities?: string[];
  now: number }): DeviceCause {
  if (args.online && !satisfies(args.online, args)) return 'too-old';
  if (!args.lastSeen) return 'never';
  return args.now - args.lastSeen.at <= DEVICE_DROP_RECENT_MS ? 'dropped' : 'away';
}

/** When a step opened now for this cause is shown: at once, unless the device may still come back by itself. */
export function deviceStepShowAt(cause: DeviceCause, args: { lastSeenAt?: number; explicit: boolean; now: number }): number {
  // The agent asked (ask_person, use_person_computer ask): it judged the work needs it now.
  if (args.explicit || !selfHealing(cause)) return args.now;
  return Math.max(args.now, (args.lastSeenAt ?? args.now) + DEVICE_STEP_AFTER_MS);
}

/** A selector the shell passes as it is: no quoting needed. */
const SHELL_SAFE = /^[A-Za-z0-9._@+-]+$/;

/**
 * The `--account` selector for a person's own account (CEO, 2026-12-20: stable,
 * certain to resolve to that account, and `tavya relay --account` refusing any
 * other): their email, else their id. Never a name: a name may match another
 * account signed in on the same computer, and the CLI's matcher
 * (src/domain/account-match.ts) resolves an email only to the account with that
 * very email. So the command either runs as this person or, when their account
 * is not signed in there, starts a sign-in that refuses every other account. It
 * only ever names the person's own account: the command is shown to them alone.
 */
export function accountSelector(self: AccountUser, linked: readonly AccountUser[] = []): string {
  const all = [self, ...linked.filter((account) => account.id !== self.id)];
  const resolves = (selector: string) => {
    const found = matchAccounts(all, selector);
    return found.length === 1 && found[0]!.id === self.id;
  };
  const email = self.email?.trim();
  if (email && SHELL_SAFE.test(email) && resolves(email)) return email;
  return self.id;
}

/** The first tavya CLI with `tavya relay --account` (older ones need the update first). */
export const RELAY_ACCOUNT_FROM = '1.5.0';
/** The first tavya CLI whose `tavya relay` opens tavya's browser on the computer (older ones need the update first). */
export const COMPUTER_BROWSER_FROM = '1.9.0';
/** The first desktop app that opens tavya's browser (its menu's "Open tavya's browser"; older ones update first). */
export const DESKTOP_BROWSER_FROM = '1.2.0';
/** The desktop app's menu item that opens tavya's browser (desktop/src/plugins/tavya-browser.cjs ITEM). */
export const DESKTOP_BROWSER_ITEM = 'Open tavya’s browser';
/** The first desktop app that lends its screen to agents (its menu's "Let agents use this screen"). */
export const DESKTOP_SCREEN_FROM = '1.4.0';
/** The desktop app's menu item that lends the screen (desktop/src/plugins/screen.cjs ITEM). */
export const DESKTOP_SCREEN_ITEM = 'Let agents use this screen';
/** How a person updates an npm install of the tavya CLI. */
export const CLI_UPDATE = 'npm install -g @tavya/cli@latest';

/**
 * The exact command that starts the relay for this account (owner, 2026-12-20:
 * "with the account name"), the update first when their last CLI was older than
 * RELAY_ACCOUNT_FROM or none has connected. Every relay instruction tavya
 * generates uses it: never a bare `tavya relay`.
 */
export function relayCommand(args: { selector: string; cliVersion?: string; install?: boolean; from?: string }): string {
  const relay = `tavya relay${args.install ? ' --install' : ''} --account ${args.selector}`;
  const current = args.cliVersion !== undefined && versionAtLeast(args.cliVersion, args.from ?? RELAY_ACCOUNT_FROM);
  return current ? relay : `${CLI_UPDATE} && ${relay}`;
}

/** The CLI version of a relay seen (`cli 1.5.0 service` → `1.5.0`); none for the desktop app's or an unknown program's. */
export function cliVersionOfRelay(seen: { app?: RelayApp; version?: string } | undefined): string | undefined {
  return seen?.app === 'cli' && seen.version ? parseRelayVersion(seen.version).version || undefined : undefined;
}

/** One shared step: what the person does, and how (markdown, with the exact command). */
export interface DeviceStepText {
  title: string;
  how: string;
  /** The command to copy, when there is one (the console shows it with a copy button). */
  command?: string;
  /** A page that does the step (the Chrome Web Store's listing): the console shows it as its button. */
  link?: { label: string; url: string };
}

/**
 * The person's step for a device kind and cause (wiki features/person-devices §
 * The ask). `name` is their own name; `email` shown beside it when they have
 * several accounts, so they sign in as the right one.
 */
export function deviceStepText(args: { kind: DeviceKind; cause: DeviceCause; name?: string; email?: string; selector: string;
  cliVersion?: string; version?: string; minVersion?: string; severalAccounts?: boolean;
  /** tavya's browser: the program the person opens it with (unknown: either is offered); the desktop app's version. */
  app?: RelayApp; appVersion?: string;
  /** Their CLI relay runs as a service (`tavya relay --install`): an update restarts the service, not a terminal's relay. */
  service?: boolean;
  /** The extension's copy, when a browser was seen: one not the store's never updates, so the step is the move to the store's. Unknown: Update. */
  copy?: ExtensionCopy }): DeviceStepText {
  const who = args.name ? `**${args.name}**${args.severalAccounts && args.email ? ` (${args.email})` : ''}` : 'your tavya account';
  if (args.kind === 'browser') {
    if (args.cause === 'never') return { title: 'Install the tavya extension',
      how: `Add it to Chrome from [tavya.io/download](/download#in-your-browser), then click its icon and sign in as ${who}.` };
    if (args.cause === 'too-old' && args.copy === 'other') return extensionMove(args, who);
    if (args.cause === 'too-old') return { title: 'Update the tavya extension',
      how: `It runs ${args.version || 'an older version'}; this needs ${args.minVersion ?? 'a newer one'}. Chrome updates it by itself within hours; `
        + 'to update now, open chrome://extensions, turn on Developer mode and click **Update**.' };
    return { title: 'Open Chrome', how: `Open Chrome (the browser with the tavya extension, signed in as ${who}) on a computer that is online. It reconnects by itself.` };
  }
  if (args.kind === 'screen') {
    // Only the desktop app lends a screen (wiki features/person-computer-use): no CLI route, since on a Mac the
    // permissions would go to the terminal (and everything run in it), and a terminal shows no indicator.
    const update = args.cause === 'too-old' || (args.appVersion !== undefined && !versionAtLeast(args.appVersion, DESKTOP_SCREEN_FROM))
      ? 'update it first (its menu → **Check for updates…**), then ' : '';
    const turnOn = `${update}tick **${DESKTOP_SCREEN_ITEM}** in its menu (the tavya icon in the menu bar or system tray)`;
    if (args.cause === 'never') return { title: 'Let agents use your screen',
      how: `Install the tavya app from [tavya.io/download](/download), sign in as ${who}, then ${turnOn}. Touching your mouse or keyboard pauses agents; Esc stops them.` };
    if (args.cause === 'too-old') return { title: 'Update the tavya app',
      how: `It runs ${args.version || 'an older version'}; this needs ${args.minVersion ?? DESKTOP_SCREEN_FROM} or later. In the tavya app, signed in as ${who}, ${turnOn}.` };
    return { title: 'Open the tavya app on your computer',
      how: `Open the tavya app, signed in as ${who}, with **${DESKTOP_SCREEN_ITEM}** ticked, on a computer that is awake and unlocked. It reconnects by itself.` };
  }
  if (args.kind === 'computer-browser') {
    // `tavya relay` or the desktop app opens it (a Chrome window of its own for agents): the step names the one the person
    // uses, either when that is not known yet. A CLI older than COMPUTER_BROWSER_FROM (an app older than
    // DESKTOP_BROWSER_FROM) is updated first.
    if (args.cause === 'too-old') return computerBrowserUpdate(args, who);
    const title = 'Open tavya’s browser on your computer';
    const what = 'It opens a Chrome window of its own for your agents (sign in to sites there as you would). Closing it stops it.';
    const update = args.appVersion !== undefined && !versionAtLeast(args.appVersion, DESKTOP_BROWSER_FROM)
      ? 'update it first (its menu → **Check for updates…**), then ' : '';
    const inApp = `In the tavya app, signed in as ${who}, ${update}tick **${DESKTOP_BROWSER_ITEM}** in its menu (the tavya icon in the menu bar or system tray).`;
    if (args.app === 'desktop') return { title, how: `${inApp}\n\n${what}` };
    const command = relayCommand({ selector: args.selector, from: COMPUTER_BROWSER_FROM, ...(args.cliVersion ? { cliVersion: args.cliVersion } : {}) });
    const terminal = `\`\`\`\n${command}\n\`\`\``;
    if (args.app === 'cli') return { title, command, how: `In a terminal on your computer, signed in as ${who}:\n\n${terminal}\n\n${what}` };
    return { title, command, how: `${inApp} Or in a terminal:\n\n${terminal}\n\n${what}` };
  }
  const command = relayCommand({ selector: args.selector, ...(args.cliVersion ? { cliVersion: args.cliVersion } : {}) });
  const install = relayCommand({ selector: args.selector, cliVersion: RELAY_ACCOUNT_FROM, install: true });
  if (args.cause === 'too-old') {
    const update = `${CLI_UPDATE} && tavya relay --account ${args.selector}`;
    return { title: 'Update the tavya CLI', command: update,
      how: `It runs ${args.version || 'an older version'}; this needs ${args.minVersion ?? 'a newer one'}. In a terminal:\n\n\`\`\`\n${update}\n\`\`\`\n\nOr update the tavya app.` };
  }
  const title = args.cause === 'never' ? 'Turn on browsing through your computer' : 'Turn on your computer’s browsing';
  return { title, command,
    how: `In the tavya app, switch to ${who} and turn on **Route agents’ browsing through this computer**. Or in a terminal:\n\n\`\`\`\n${command}\n\`\`\`\n\n`
      + `To keep it on while a laptop sleeps, run \`${install}\` on an always-on computer.` };
}

/**
 * An outdated extension that is not the Chrome Web Store's copy (the first listing, or the unpacked zip) never updates:
 * the step is the move to the store's (wiki ops/chrome-web-store § Moving from the zip to the store copy). Its old copy
 * is removed, else both would run as two browsers; it ticks itself when the store's copy signs in (PersonDevices.settle).
 */
function extensionMove(args: { version?: string; minVersion?: string }, who: string): DeviceStepText {
  return { title: 'Update the tavya extension from the Chrome Web Store', link: { label: 'Add to Chrome', url: EXTENSION_STORE_URL },
    how: `Your tavya extension (${args.version || 'an old copy'}) never updates, and agents’ clicks may not register in it `
      + `(they need ${args.minVersion ?? 'a newer one'} or later).\n\n`
      + `1. [Add tavya to Chrome](${EXTENSION_STORE_URL}) from the Chrome Web Store.\n`
      + '2. In `chrome://extensions`, remove the old tavya.\n'
      + `3. Click the new tavya’s toolbar icon and sign in as ${who}.` };
}

/**
 * tavya's browser on their computer is connected but too old for what an agent needs (an `update_browser` refusal):
 * the step is the update itself, with the exact command for their own account, and it ticks itself only once the
 * updated browser says it can (PersonDevices.settle). Opening it again would change nothing.
 */
function computerBrowserUpdate(args: { selector: string; version?: string; minVersion?: string; app?: RelayApp; service?: boolean }, who: string): DeviceStepText {
  const runs = `It runs ${args.version || 'an older version'}; this needs ${args.minVersion ? `${args.minVersion} or later` : 'a newer one'}.`;
  const kept = 'Your sign-ins in tavya’s browser stay.';
  const inApp = `In the tavya app, signed in as ${who}: its menu → **Check for updates…**; once it restarts, tick **${DESKTOP_BROWSER_ITEM}** if it is not open.`;
  if (args.app === 'desktop') return { title: 'Update the tavya app', how: `${runs} ${inApp} ${kept}` };
  // A relay in a terminal is stopped there first; a service is replaced by the updated CLI's (uninstall stops it).
  const relay = args.service ? `tavya relay --uninstall && tavya relay --install --account ${args.selector}` : `tavya relay --account ${args.selector}`;
  const command = `${CLI_UPDATE} && ${relay}`;
  const stop = args.service ? 'In a terminal on your computer' : 'Stop the relay running now (Ctrl+C in its terminal), then in a terminal';
  const terminal = `${stop}, signed in as ${who}:\n\n\`\`\`\n${command}\n\`\`\``;
  if (args.app === 'cli') return { title: 'Update the tavya CLI', command, how: `${runs} ${terminal}\n\n${kept}` };
  return { title: 'Update tavya on your computer', command, how: `${runs} ${inApp} Or, for the tavya CLI: ${terminal.charAt(0).toLowerCase()}${terminal.slice(1)}\n\n${kept}` };
}

/**
 * The one call that asks the person for this device kind, said at the end of
 * every refusal (CEO: agents ask proactively; never in a message).
 */
export const deviceAskCall = (kind: DeviceKind): string =>
  kind === 'browser' ? 'person_browser {action: "ask_person", why: "…"}'
    : kind === 'computer-browser' ? 'person_browser {action: "ask_person", browser: "computer", why: "…"}'
      : kind === 'screen' ? 'desktop {screen: "person", action: "ask_person", why: "…"}' : 'use_person_computer {ask: "person"}';

/** What an agent hears when it asks: the step is open (or will be shown), and it is resumed by itself. */
export function deviceAskedText(args: { kind: DeviceKind; ownerName?: string; title: string; showAt: number; now: number; joined: boolean;
  /** Why it is asked: a device that is connected but too old resumes the task once it is updated, not "back". */
  cause?: DeviceCause }): string {
  const whose = args.ownerName ?? 'The person';
  const when = args.showAt > args.now
    ? ` It may come back by itself first: ${whose} is shown it only if it is still offline at ${new Date(args.showAt).toISOString().slice(11, 16)} UTC.`
    : '';
  return `${args.joined ? `${whose} already has` : `Asked ${whose}:`} “${args.title}” — one step for every task waiting on ${THEIR[args.kind]}.${when} `
    + `It ticks itself, and this task resumes by itself ${args.cause === 'too-old' ? 'once the update connects' : 'the moment it is back'}. End your turn now (or pause with minutes to give up after a while); `
    + 'do not ask again, and do not tell them in a message: copy the exact command tavya gave if you must mention it. '
    + `No longer needed: withdraw_ask("device:${args.kind}").`;
}

/**
 * After "Not now", tavya asks that person nothing more about this device for
 * this long (no new step, no ring) however many tasks ask; their tasks still
 * wake if it comes back. Trade-off: work that needs it waits a day for the
 * person to look again by themselves, rather than ringing them again.
 */
export const DEVICE_ASIDE_MS = 24 * 3_600_000;

/** The person put the step aside: every task waiting on it hears so (and carries on without it). */
export function devicePutAsideText(args: { kind: DeviceKind; ownerName?: string; title: string }): string {
  return `${args.ownerName ?? 'The person'} said not now to “${args.title}”. Carry on without ${THEIR[args.kind]}; `
    + 'tavya will not ask them again about it for a day, so do not ask (nor in a message). This task is still woken if it comes back.';
}

/**
 * The words of a task's Do wait on a person's step (`waitingFor.detail`, and
 * the task's Needs-you item `question:wait`): one builder, so the wait the
 * person put aside (its signature, src/domain/task-asks.ts waitSignature) is
 * recognised as the same wait when it would hold the task again.
 */
export function deviceWaitDetail(args: { kind: DeviceKind; ownerName?: string; title: string }): string {
  const back = args.kind === 'browser' ? 'their browser' : args.kind === 'computer-browser' ? 'tavya’s browser on their computer'
    : args.kind === 'screen' ? 'their screen' : 'their computer';
  return `${args.ownerName ? `Waiting for ${args.ownerName}: ` : ''}${args.title}. This task resumes by itself once ${back} is back.`;
}

/** Said to a task that is refused (or asks) within DEVICE_ASIDE_MS of "Not now". */
export function deviceAsideText(args: { kind: DeviceKind; ownerName?: string; title: string; at: number }): string {
  const hhmm = (at: number) => new Date(at).toISOString().slice(11, 16);
  return `${args.ownerName ?? 'The person'} said not now to “${args.title}” at ${hhmm(args.at)} UTC; tavya does not ask them again before ${hhmm(args.at + DEVICE_ASIDE_MS)} UTC tomorrow. `
    + `Carry on without ${THEIR[args.kind]}, and do not ask them (nor in a message). This task is woken if it comes back.`;
}

/** An agent's step as recorded (`agent.activity`): what a turn did after a refusal. */
export interface TurnStep { at: number; kind?: string; phase?: string; title?: string }

/**
 * Tools that do not carry the work on (notes, status, pausing, saying it is
 * done), and the device tools whose refusal it was: after a refusal, only these
 * leave a turn blocked on it.
 */
const PROGRESS_KINDS = new Set(['command', 'file', 'tool', 'search', 'subagent']);
const NOT_PROGRESS = /(?:^|__|[^A-Za-z0-9_])(?:update_status|update_todo|update_working_memory|update_notes|pause|signal_completion|create_review_info|notify|TodoWrite|read_memory|search_memory|read_working_memory|person_browser|use_person_computer|use_session|ask_person|fill_credential|fill_payment_card)$/;
/** A refusal's own tool result lands just after its waiter is written: not a step after it. */
const REFUSAL_SETTLES_MS = 1_000;

/**
 * Whether a turn ended blocked on a device refusal (CEO, 2026-12-20: ask by
 * itself only then): nothing that carried the work on finished after its last
 * refusal. A turn that was refused and then finished another way (its own
 * browser, its own connection) is not asked for: the person is not rung for
 * work that no longer needs them.
 */
export function endedBlocked(refusedAt: number, steps: readonly TurnStep[]): boolean {
  return !steps.some((step) => step.at > refusedAt + REFUSAL_SETTLES_MS && step.phase === 'completed' && PROGRESS_KINDS.has(step.kind ?? '')
    && !NOT_PROGRESS.test(step.title ?? ''));
}
