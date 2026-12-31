/**
 * Show tab (wiki features/browser-extension § Show tab): the pages a task left
 * open in its person's own browser — their Chrome through the tavya extension,
 * or tavya's browser on their computer — and bringing one to the front when
 * that person asks, from the task's ask, its Status card or a For me row.
 *
 * Only the person's own browsers, and only for a task that acts for them (its
 * person, or the person whose browser it was pointed at): nobody else can see
 * which pages are open there, let alone move them. Gated as every person-browser
 * action is (the organization's early access, its admins' switch).
 *
 * What it knows of a browser that is connected comes from the hub (its pages,
 * and what each command last saw of them); what it last knew of one that is
 * not is kept per person and task, so a task waiting on someone whose laptop is
 * asleep still says where its page is (and that the computer is offline).
 */
import crypto from 'node:crypto';
import type { Store } from '../store/db.js';
import type { BrowserConnection, BrowserHub, BrowserKind, BrowserResult, ViewSink } from '../gateway/browser-hub.js';
import { featureEnabled } from './early-access.js';
import { PERSON_BROWSER_FLAG, siteFromUrl, taskOwnerKey } from './person-browser.js';
import { consoleOrigin, tabAnchor, taskPath } from '../domain/console-links.js';
import { resolveTabLinks, tabLabel, type KnownTab } from '../domain/tab-links.js';
import { versionAtLeast } from '../domain/person-devices.js';

/** The versions that bring a tab to the front (`capabilities: {reveal: 1}`): older ones are asked to update. */
export const REVEAL_VERSIONS = { extension: '1.4.0', cli: '1.11.0', desktop: '1.3.0' } as const;
/** The versions whose live view the person can use (`capabilities: {drive: 1}`): older ones only send pictures. */
export const DRIVE_VERSIONS = { extension: '1.6.0', cli: '1.18.0', desktop: '1.9.0' } as const;
/** How long a browser has to start streaming a page (it activates the tab and measures it). */
const DRIVE_MS = 8_000;
/** How long a browser has to answer (it focuses a window and a tab: instant when it is there). */
const REVEAL_MS = 8_000;
/** What is kept of a browser that is not connected is forgotten after this (its tabs are long gone or forgotten). */
const KEPT_MS = 14 * 86_400_000;
const MAX_PAGES = 20;

/** One page as its person sees it: never its address, only its site. */
export interface ShownPage {
  /** The task's page number in that browser (person_browser's page_id; a link's `#tab-<page>`). */
  page: number;
  kind: BrowserKind;
  /** The browser it is in, as its person knows it: "Chrome on macOS". */
  browser: string;
  title?: string;
  site?: string;
  /** Its browser is connected now. */
  online: boolean;
  /** When an agent last used it. */
  at: number;
  /** The computer it runs on, by its own name ("manyu-ThinkPad-T480"), when tavya knows it (tavya's browser: its relay says). */
  computer?: string;
  /** Not connected: when its browser was last connected (the person's "seen 2 h ago"). */
  seenAt?: number;
  /**
   * Its browser will not come back: another copy of tavya's extension (or tavya's browser) signed in after it was last
   * seen (`replaced`: the person reinstalled or switched copies, owner 2026-12-31), or no sign-in connects it any more
   * (`signed-out`). The tab may still be open there, but nothing of tavya's holds it now.
   */
  gone?: 'replaced' | 'signed-out';
}
/** A page as the browsers report it: with the device holding it (never sent to the console). */
type HeldPage = ShownPage & { device: string };
/** One of the person's signed-in browsers, as the gateway knows it (their sign-ins and each one's last hello). */
export interface KnownBrowser { device: string; kind: BrowserKind; browser?: string; seenAt?: number; signedInAt?: number }

/** Why a page could not be shown, in one line for the person; `code` for the console. */
export type ShowAnswer = { shown: true; page: number; browser: string; raised?: boolean; window?: string; group?: string }
  | { shown: false; code: 'not_found' | 'elsewhere' | 'closed' | 'offline' | 'gone' | 'update' | 'no_answer' | 'unavailable'; reason: string; fix?: ViewFix; page?: number; browser?: string };
/**
 * A live look at a page (Show tab's viewer, on any device): its picture now, or why there is none — always with where
 * the page is (which browser on which computer, its title and site, whether that browser is connected and when it last
 * was), so the person is never left with a bare "Loading…". `last`: the last picture tavya has of it (its own live view's,
 * or an agent's screenshot), shown while no live one comes.
 */
export type ViewAnswer = ViewWhere & ({ shown: true; image: string; at: number }
  | { shown: false; code: ViewCode; reason: string; fix?: ViewFix; detail?: string; last?: Picture });
export type ViewCode = Extract<ShowAnswer, { shown: false }>['code'] | 'blocked' | 'pending';
/**
 * Show tab's live view, driven (drive): the page streaming to `sink` (`live`, the view's id and the page's viewport in CSS
 * pixels), or why it is not, as a view answer says it (with where the page is). `update`: a browser that only sends
 * pictures (the console shows those, saying so).
 */
export type DriveAnswer = ViewWhere & ({ live: true; view: string; width: number; height: number }
  | { live: false; code: ViewCode; reason: string; fix?: ViewFix; detail?: string });
/** Where a page is, as its person reads it. */
export interface ViewWhere { page?: number; browser?: string; kind?: BrowserKind; computer?: string; title?: string; site?: string; online?: boolean; seenAt?: number }
/** What the person does about it: one short line, and the exact command when there is one (their own account's). */
export interface ViewFix { title: string; command?: string }
export interface Picture { image: string; at: number }
/** How long a browser has to send a picture (a screenshot of one tab). */
const CAPTURE_MS = 10_000;
/**
 * The first releases whose agents open every site tavya opens (simple permissions, #1796): an older one still refuses its
 * own sensitive categories (a bank, a sign-in page) unless its policy names the site, so it refuses to picture such a page.
 */
export const FREE_VERSIONS = { cli: '1.12.0', desktop: '1.4.0' } as const;
/** Last pictures kept (memory only, per gateway): a few per person's open pages, each under PICTURE_MAX characters. */
const PICTURES_KEPT = 24;
const PICTURE_MAX = 3_000_000;
const PICTURE_MS = 6 * 3_600_000;

interface Kept { kind: BrowserKind; device: string; browser: string; page: number; title?: string; site?: string; at: number }
const keptKey = (userId: string, taskId: string) => `person-browser:pages:${userId}:${taskId}`;
const keptPrefix = (userId: string) => `person-browser:pages:${userId}:`;

export interface BrowserPagesDeps {
  store: Store;
  hub: Pick<BrowserHub, 'online'>;
  reveal: BrowserHub['reveal'];
  /** Start a live view on a browser that can be driven (BrowserHub.startView). */
  startView?: BrowserHub['startView'];
  /** A picture of a task's page as its browser shows it now (take_screenshot of that page, for its person to look at). */
  capture?(connection: BrowserConnection, task: { id: string; num?: number; title?: string }, page: number, ms: number): Promise<BrowserResult>;
  organizationEnabled(organizationId: string): Promise<boolean>;
  /** The computer a browser of this kind runs on (its relay's name) and when it was last connected (person devices). */
  device?(userId: string, kind: BrowserKind): Promise<{ computer?: string; seenAt?: number }>;
  /** The person's signed-in browsers, each with its device, when it was last seen and when it signed in: which browser a kept page's is, and whether another took its place. */
  browsers?(userId: string): Promise<KnownBrowser[]>;
  /** The person's own step for that browser (its exact command for their account): opening it, or updating it. */
  step?(userId: string, kind: BrowserKind, cause: 'offline' | 'too-old', minVersion?: string): Promise<ViewFix | undefined>;
}

export class BrowserPages {
  /** What was last written per key, so a command that changed nothing writes nothing. */
  private written = new Map<string, string>();
  /** The last picture of each page (`<user>:<task>:<page>`), newest last: what the live view shows while no live one comes. */
  private pictures = new Map<string, Picture>();
  constructor(private deps: BrowserPagesDeps) {}

  /**
   * A picture of a task's page came from its person's browser (an agent's screenshot, or the live view's own): kept, so
   * the live view on another device paints at once and still shows the page, saying how old, when its computer is
   * asleep, locked or too old to answer. A whole-page picture is not what the window shows: not kept.
   */
  pictured(userId: string, taskId: string, page: number, png: string): void {
    if (!png || png.length > PICTURE_MAX || taskId.startsWith('tavya-')) return;
    const key = `${userId}:${taskId}:${page}`;
    this.pictures.delete(key);
    this.pictures.set(key, { image: `data:image/png;base64,${png}`, at: Date.now() });
    while (this.pictures.size > PICTURES_KEPT) this.pictures.delete(this.pictures.keys().next().value!);
  }

  private picture(userId: string, taskId: string, page: number): Picture | undefined {
    const key = `${userId}:${taskId}:${page}`;
    const kept = this.pictures.get(key);
    if (kept && Date.now() - kept.at > PICTURE_MS) { this.pictures.delete(key); return undefined; }
    return kept;
  }

  /**
   * A command's answer, a closed tab or a hello changed what a browser holds of a task: kept for when it is not
   * connected. Only this device's pages of the task are replaced; another browser's stay as they were.
   */
  async remember(connection: BrowserConnection, taskId: string): Promise<void> {
    if (!connection.device.id || taskId.startsWith('tavya-')) return;
    const key = keptKey(connection.userId, taskId);
    const kept = (await this.read(key)).filter((page) => page.device !== connection.device.id);
    const now = Date.now();
    for (const page of this.livePages(connection, taskId))
      kept.push({ kind: connection.kind, device: connection.device.id, browser: page.browser, page: page.page, at: page.at || now,
        ...(page.title ? { title: page.title } : {}), ...(page.site ? { site: page.site } : {}) });
    const pages = kept.sort((a, b) => b.at - a.at).slice(0, MAX_PAGES);
    // Written when what it shows changes (a page opened or closed, another title), not on every command's new time.
    const shows = JSON.stringify(pages.map(({ at: _at, ...page }) => page));
    if (this.written.get(key) === shows) return;
    this.written.set(key, shows);
    const json = JSON.stringify(pages);
    if (!pages.length) await this.deps.store.kvDelete(key);
    else await this.deps.store.kvSet(key, json);
  }

  /** A browser said hello with the pages it holds: what was kept of it that it no longer holds is gone (closed while away). */
  async reconcile(connection: BrowserConnection): Promise<void> {
    if (!connection.device.id) return;
    const tasks = new Set([...connection.pages].map((page) => page.slice(0, page.lastIndexOf(':'))));
    for (const { key, value } of await this.deps.store.kvEntries(keptPrefix(connection.userId))) {
      const taskId = key.slice(keptPrefix(connection.userId).length);
      if (tasks.has(taskId) || parse(value).some((page) => page.device === connection.device.id)) await this.remember(connection, taskId);
    }
  }

  /** The pages of each task that acts for `userId`, open in their own browsers, newest first; tasks without any are left out. */
  async forPerson(userId: string): Promise<Record<string, ShownPage[]>> {
    const online = this.deps.hub.online(userId, 'any');
    const out: Record<string, ShownPage[]> = {};
    const taskIds = new Set<string>();
    for (const connection of online) for (const page of connection.pages) taskIds.add(page.slice(0, page.lastIndexOf(':')));
    const kept = new Map<string, Kept[]>();
    for (const { key, value } of await this.deps.store.kvEntries(keptPrefix(userId))) {
      const taskId = key.slice(keptPrefix(userId).length);
      kept.set(taskId, parse(value));
      taskIds.add(taskId);
    }
    const devices = this.devices(userId);
    for (const taskId of taskIds) {
      if (taskId.startsWith('tavya-') || !(await this.actsFor(userId, taskId))) continue;
      const pages = await this.placed(userId, this.pagesOf(online, kept.get(taskId) ?? [], taskId), devices);
      if (pages.length) out[taskId] = pages;
    }
    return out;
  }

  /** One task's pages in the person's browsers (empty when it does not act for them). */
  async ofTask(userId: string, taskId: string): Promise<ShownPage[]> {
    if (!(await this.actsFor(userId, taskId))) return [];
    return this.pages(userId, taskId);
  }

  /** Each browser kind's computer and last connection, read once per call (person devices' last seen). */
  private devices(userId: string): (kind: BrowserKind) => Promise<{ computer?: string; seenAt?: number }> {
    const read = new Map<BrowserKind, Promise<{ computer?: string; seenAt?: number }>>();
    return (kind) => {
      if (!read.has(kind)) read.set(kind, this.deps.device?.(userId, kind).catch(() => ({})) ?? Promise.resolve({}));
      return read.get(kind)!;
    };
  }

  /** One task's pages in the person's browsers, placed (its computer; for a browser not connected, when it last was and whether it is gone). */
  private async pages(userId: string, taskId: string): Promise<ShownPage[]> {
    return this.placed(userId, this.pagesOf(this.deps.hub.online(userId, 'any'), await this.read(keptKey(userId, taskId)), taskId), this.devices(userId));
  }

  /**
   * Pages with the computer they are on, and, for a browser not connected, when that very browser was last connected
   * and whether it is gone. Two copies of the extension can share a name ("Chromium on Linux": the owner replaced his
   * 1.0.0 with 1.10.0, 2026-12-31): an old one's page is never "offline, last seen just now" because the new one is.
   */
  private async placed(userId: string, pages: HeldPage[], devices: (kind: BrowserKind) => Promise<{ computer?: string; seenAt?: number }>): Promise<ShownPage[]> {
    const known = pages.some((page) => !page.online) && this.deps.browsers ? await this.deps.browsers(userId).catch(() => undefined) : undefined;
    const online = new Set(this.deps.hub.online(userId, 'any').map((connection) => connection.device.id));
    return Promise.all(pages.map(async ({ device, ...page }): Promise<ShownPage> => {
      const { computer, seenAt } = await devices(page.kind);
      const placed: ShownPage = { ...page, ...(computer ? { computer } : {}) };
      if (page.online) return placed;
      if (!known) return { ...placed, ...(seenAt ? { seenAt } : {}) };
      const own = known.find((browser) => browser.device === device);
      // Another copy in its place: the same kind, connected now, and (the extension) the same browser by name; a person's
      // other computer's Chrome on another system is not this one's replacement.
      const others = known.filter((browser) => browser.kind === page.kind && browser.device !== device && online.has(browser.device)
        && (page.kind !== 'extension' || !browser.browser || browser.browser === page.browser));
      if (!own) return { ...placed, gone: others.length ? 'replaced' : 'signed-out' };
      const replaced = own.seenAt !== undefined && others.some((browser) => (browser.signedInAt ?? 0) > own.seenAt!);
      return { ...placed, ...(own.seenAt ? { seenAt: own.seenAt } : {}), ...(replaced ? { gone: 'replaced' as const } : {}) };
    }));
  }

  /**
   * Bring a page of the task to the front (`page`, else the one its agent used last) in the person's own browser:
   * its window focused, its tab active, its group expanded. When it cannot be, why — in one line.
   */
  async show(userId: string, taskId: string, page?: number): Promise<ShowAnswer> {
    if (!(await this.actsFor(userId, taskId))) return { shown: false, ...await this.notTheirs(userId, taskId) };
    const pages = await this.pages(userId, taskId);
    const wanted = pick(pages, page);
    if (!wanted) return { shown: false, ...unheld(pages, page) };
    const said = { page: wanted.page, browser: wanted.browser };
    if (wanted.gone) return { shown: false, ...await this.goneSaid(wanted, taskId), ...said };
    if (!wanted.online) return { shown: false, code: 'offline', reason: `${wanted.browser} is offline.`, ...said };
    const connection = this.deps.hub.online(userId, wanted.kind).find((candidate) => candidate.pages.has(`${taskId}:${wanted.page}`));
    if (!connection) return { shown: false, code: 'offline', reason: `${wanted.browser} is offline.`, ...said };
    if (!connection.reveal) return { shown: false, code: 'update', reason: updateText(connection), ...said };
    const result = await this.deps.reveal(connection, taskId, wanted.page, REVEAL_MS);
    // Whether its window came in front (the desktop's to allow), and which window or tab group it is, for the person to switch to.
    if (result.ok) return { shown: true, ...said, ...(typeof result.data.raised === 'boolean' ? { raised: result.data.raised } : {}),
      ...(typeof result.data.window === 'string' && result.data.window ? { window: result.data.window.slice(0, 120) } : {}),
      ...(typeof result.data.group === 'string' && result.data.group ? { group: result.data.group.slice(0, 60) } : {}) };
    if (result.code === 'no_page') {
      await this.remember(connection, taskId);
      return { shown: false, code: 'closed', reason: 'That tab was closed.', fix: AGAIN, ...said };
    }
    if (result.code === 'offline') return { shown: false, code: 'offline', reason: `${wanted.browser} is offline.`, ...said };
    return { shown: false, code: 'no_answer', reason: `${wanted.browser} didn’t answer. Try again.`, ...said };
  }

  /**
   * Show tab's live view: the page as its browser paints it now, for its person to look at in tavya (on a phone, or
   * when their computer's window stayed behind others: Linux and Wayland let no program raise its own window). The
   * same who and which page as `show`; read with the browser's own screenshot, so every version can. Every answer says
   * where the page is; one without a live picture says why in one line, what fixes it (`fix`, with the exact command
   * for the person's own account) and carries the last picture tavya has of it (`last`). `last: true`: only that, at
   * once, without asking the browser (the viewer's first paint, while the live picture is on its way).
   */
  async view(userId: string, taskId: string, page?: number, opts: { last?: boolean } = {}): Promise<ViewAnswer> {
    if (!this.deps.capture) return { shown: false, code: 'not_found', reason: 'This task has no tab open in your browser.' };
    if (!(await this.actsFor(userId, taskId))) return { shown: false, ...await this.notTheirs(userId, taskId) };
    const pages = await this.pages(userId, taskId);
    const wanted = pick(pages, page);
    if (!wanted) return { shown: false, ...unheld(pages, page) };
    const where: ViewWhere = { page: wanted.page, browser: wanted.browser, kind: wanted.kind, online: wanted.online,
      ...(wanted.computer ? { computer: wanted.computer } : {}), ...(wanted.title ? { title: wanted.title } : {}), ...(wanted.site ? { site: wanted.site } : {}),
      ...(wanted.seenAt ? { seenAt: wanted.seenAt } : {}) };
    const last = this.picture(userId, taskId, wanted.page);
    const without = (code: ViewCode, reason: string, more: { fix?: ViewFix; detail?: string } = {}): ViewAnswer =>
      ({ ...where, shown: false, code, reason, ...more, ...(last ? { last } : {}) });
    const place = placeOf(wanted);
    const connection = wanted.online ? this.deps.hub.online(userId, wanted.kind).find((candidate) => candidate.pages.has(`${taskId}:${wanted.page}`)) : undefined;
    const offline = async () => {
      const fix = await this.deps.step?.(userId, wanted.kind, 'offline').catch(() => undefined);
      return without('offline', `${capital(place)} is offline.`, fix ? { fix } : {});
    };
    if (!connection && wanted.gone) { const { code, reason, fix } = await this.goneSaid(wanted, taskId); return without(code, reason, { fix }); }
    if (!connection) return offline();
    if (opts.last) return without('pending', `Asking ${computerOf(wanted)} for the page…`);
    const task = await this.deps.store.getTask(taskId);
    const result = await this.deps.capture(connection, { id: taskId, ...(task?.num != null ? { num: task.num } : {}), ...(task?.title ? { title: task.title } : {}) }, wanted.page, CAPTURE_MS);
    const version = `${connection.kind === 'extension' ? 'tavya extension' : connection.app === 'desktop' ? 'tavya app' : 'tavya CLI'} ${connection.device.version || '(version unknown)'}`;
    if (!result.ok) {
      if (result.code === 'no_page') {
        this.pictures.delete(`${userId}:${taskId}:${wanted.page}`);
        await this.remember(connection, taskId);
        return { ...where, shown: false, code: 'closed', reason: 'That tab was closed.', fix: AGAIN };
      }
      if (result.code === 'offline') return offline();
      const site = typeof result.site === 'string' && result.site ? result.site : wanted.site;
      if (['needs_site', 'needs_approval', 'blocked'].includes(String(result.code))) {
        // An older tavya browser keeps agents off its own sensitive sites, and its screenshot is an agent's command there.
        const free = connection.kind === 'computer' ? FREE_VERSIONS[connection.app === 'desktop' ? 'desktop' : 'cli'] : undefined;
        if (free && !versionAtLeast(connection.device.version, free)) {
          const fix = await this.deps.step?.(userId, connection.kind, 'too-old', free).catch(() => undefined);
          return without('update', `${capital(place)} is too old to show ${site || 'this page'}.`,
            { ...(fix ? { fix } : {}), detail: `${version} refuses to picture ${site || 'it'}; ${free} or later does.` });
        }
        return without('blocked', `${site || 'This page'} is kept from agents in ${place}, so tavya can’t picture it.`, { detail: `${version}: ${String(result.error ?? '').slice(0, 200)}` });
      }
      if (result.code === 'stopped') return without('blocked', `Agents are stopped in ${place}, so tavya can’t picture it.`, { fix: { title: 'Let agents back in from tavya’s menu there.' } });
      // Silent (asleep, its screen locked or off) or failing: never "try again" alone.
      return without('no_answer', `No picture from ${computerOf(wanted)}: it may be asleep or locked.`,
        { detail: result.code === 'timeout' ? `${version} sent nothing within ${CAPTURE_MS / 1000} s.` : `${version}: ${String(result.error ?? 'no picture').slice(0, 200)}` });
    }
    const png = typeof result.data.png === 'string' ? result.data.png : '';
    if (!png) return without('no_answer', `No picture from ${computerOf(wanted)}: it may be asleep or locked.`, { detail: `${version} sent an empty picture.` });
    const title = typeof result.data.title === 'string' ? result.data.title.slice(0, 200) : wanted.title;
    const site = typeof result.data.url === 'string' && /^https?:/i.test(result.data.url) ? siteFromUrl(result.data.url) : wanted.site;
    return { ...where, shown: true, image: `data:image/png;base64,${png}`, at: Date.now(), ...(title ? { title } : {}), ...(site ? { site } : {}) };
  }

  /**
   * Show tab's live view, driven by its person (browser-extension/lib/live-view.js): the page streams to `sink` and
   * takes their input (BrowserHub.viewInput) until its view is stopped. The same who and which page as `view`. A browser
   * that cannot be driven (too old) says `update` with the step that updates it; the console then shows pictures.
   */
  async drive(userId: string, taskId: string, page: number | undefined, sink: ViewSink,
    opts: { maxWidth?: number; maxHeight?: number; quality?: number } = {}): Promise<DriveAnswer> {
    if (!this.deps.startView) return { live: false, code: 'not_found', reason: 'This task has no tab open in your browser.' };
    if (!(await this.actsFor(userId, taskId))) return { live: false, ...await this.notTheirs(userId, taskId) };
    const pages = await this.pages(userId, taskId);
    const wanted = pick(pages, page);
    if (!wanted) return { live: false, ...unheld(pages, page) };
    const where: ViewWhere = { page: wanted.page, browser: wanted.browser, kind: wanted.kind, online: wanted.online,
      ...(wanted.computer ? { computer: wanted.computer } : {}), ...(wanted.title ? { title: wanted.title } : {}), ...(wanted.site ? { site: wanted.site } : {}),
      ...(wanted.seenAt ? { seenAt: wanted.seenAt } : {}) };
    const place = placeOf(wanted);
    const connection = wanted.online ? this.deps.hub.online(userId, wanted.kind).find((candidate) => candidate.pages.has(`${taskId}:${wanted.page}`)) : undefined;
    if (!connection && wanted.gone) return { ...where, live: false, ...await this.goneSaid(wanted, taskId) };
    if (!connection) {
      const fix = await this.deps.step?.(userId, wanted.kind, 'offline').catch(() => undefined);
      return { ...where, live: false, code: 'offline', reason: `${capital(place)} is offline.`, ...(fix ? { fix } : {}) };
    }
    if (!connection.drive) {
      const min = DRIVE_VERSIONS[connection.kind === 'extension' ? 'extension' : connection.app === 'desktop' ? 'desktop' : 'cli'];
      const fix = await this.deps.step?.(userId, connection.kind, 'too-old', min).catch(() => undefined);
      return { ...where, live: false, code: 'update', reason: `Picture only: update ${connection.kind === 'extension' ? 'the tavya extension' : connection.app === 'desktop' ? 'the tavya app' : 'the tavya CLI'} to use it here.`,
        ...(fix ? { fix } : {}), detail: `${connection.device.version || 'This version'} sends pictures only; ${min} or later takes your clicks and typing.` };
    }
    const task = await this.deps.store.getTask(taskId);
    const id = `view_${crypto.randomUUID()}`;
    const result = await this.deps.startView(connection, { id, task: { id: taskId, ...(task?.num != null ? { num: task.num } : {}), ...(task?.title ? { title: task.title } : {}) },
      pageId: wanted.page, ...(opts.maxWidth ? { maxWidth: opts.maxWidth } : {}), ...(opts.maxHeight ? { maxHeight: opts.maxHeight } : {}), ...(opts.quality ? { quality: opts.quality } : {}) }, sink, DRIVE_MS);
    if (result.ok) return { ...where, live: true, view: id, width: Number(result.data.width) || 0, height: Number(result.data.height) || 0 };
    if (result.code === 'no_page') {
      await this.remember(connection, taskId);
      return { ...where, live: false, code: 'closed', reason: 'That tab was closed.', fix: AGAIN };
    }
    if (result.code === 'offline') return { ...where, live: false, code: 'offline', reason: `${capital(place)} is offline.` };
    return { ...where, live: false, code: 'no_answer', reason: `No answer from ${computerOf(wanted)}: it may be asleep or locked.`,
      detail: String(result.error ?? '').slice(0, 200) };
  }

  /**
   * Whether this task's pages in the person's browser are theirs to see: the task acts for them (its person),
   * or its agent was pointed at their browser (`person` on person_browser); in an organization where agents
   * may use people's browsers at all.
   */
  private async actsFor(userId: string, taskId: string): Promise<boolean> {
    const { store } = this.deps;
    const task = await store.getTask(taskId);
    if (!task) return false;
    const person = await store.taskPersonUserId(taskId);
    const owner = (await store.kvGet(taskOwnerKey(taskId))) ?? person;
    if (userId !== owner && userId !== person) return false;
    const organizationId = (await store.getProject(task.projectId))?.organizationId ?? 'org_personal';
    return await store.hasOrganizationMembershipAsync(organizationId, userId) && await featureEnabled(store, organizationId, PERSON_BROWSER_FLAG)
      && await this.deps.organizationEnabled(organizationId);
  }

  /**
   * Why a task's tabs are not this person's to see, in one line: they are in another person's browser (the task acts
   * for them: the owner's second account looking at a task of his first, 2026-12-31), named so the person knows which
   * account to use; else that there is none. Only said to someone who may read the task (the routes check that first),
   * who sees its person on it anyway.
   */
  private async notTheirs(userId: string, taskId: string): Promise<{ code: 'not_found' | 'elsewhere'; reason: string; fix?: ViewFix }> {
    const none = { code: 'not_found' as const, reason: 'This task has no tab open in your browser.' };
    const { store } = this.deps;
    if (!(await store.getTask(taskId).catch(() => undefined))) return none;
    const person = await store.taskPersonUserId(taskId).catch(() => undefined);
    const owner = (await store.kvGet(taskOwnerKey(taskId)).catch(() => undefined)) ?? person;
    if (userId === owner || userId === person) return none;
    for (const holder of new Set([owner, person].filter((id): id is string => !!id))) {
      if (!(await this.read(keptKey(holder, taskId))).some((page) => Date.now() - page.at < KEPT_MS)) continue;
      const name = await store.userDisplayName(holder).catch(() => undefined);
      if (!name) return { code: 'elsewhere', reason: 'This task’s tabs are in another person’s browser.', fix: { title: 'Sign in to tavya as the person it acts for to see them.' } };
      return { code: 'elsewhere', reason: `This task’s tabs are in ${name}’s browser.`, fix: { title: `Sign in to tavya as ${name} to see them.` } };
    }
    return none;
  }

  /** A page whose browser will not come back (another copy signed in after it, or it is signed out): why, and what to do. */
  private async goneSaid(page: ShownPage, taskId: string): Promise<{ code: 'gone'; reason: string; fix: ViewFix }> {
    const extension = page.kind === 'extension';
    const reason = page.gone === 'replaced' ? `The ${extension ? 'tavya extension' : 'tavya browser'} that opened it was replaced.`
      : 'The browser that opened it isn’t signed in to tavya any more.';
    const num = extension ? (await this.deps.store.getTask(taskId).catch(() => undefined))?.num : undefined;
    // Its tab group is titled "<project> #<number>" (1.0.0: "tavya #<number>"): the tab may well still be open in it.
    return { code: 'gone', reason, fix: { title: num != null ? `Find it in its “#${num}” tab group, or ask the agent to open it again.` : AGAIN.title } };
  }

  /** A connected browser's pages of a task, as the hub knows them. */
  private livePages(connection: BrowserConnection, taskId: string): HeldPage[] {
    const out: HeldPage[] = [];
    for (const key of connection.pages) {
      if (!key.startsWith(`${taskId}:`)) continue;
      const page = Number(key.slice(taskId.length + 1));
      if (!Number.isFinite(page)) continue;
      const info = connection.pageInfo.get(key);
      const site = info?.url && /^https?:/i.test(info.url) ? siteFromUrl(info.url) : '';
      out.push({ page, kind: connection.kind, device: connection.device.id, browser: browserLabel(connection), online: true, at: info?.at ?? connection.connectedAt,
        ...(info?.title ? { title: info.title } : {}), ...(site ? { site } : {}) });
    }
    return out;
  }

  /** Connected browsers' pages, then what was kept of browsers not connected now (what a connected one held is its own word). */
  private pagesOf(online: BrowserConnection[], kept: Kept[], taskId: string): HeldPage[] {
    const live = online.flatMap((connection) => this.livePages(connection, taskId).map((page) => {
      // What a command saw before tavya restarted (the hub forgets): the kept title, until the next command.
      const before = kept.find((k) => k.device === connection.device.id && k.page === page.page);
      return { ...(before?.title ? { title: before.title } : {}), ...(before?.site ? { site: before.site } : {}), ...page,
        ...(page.at === connection.connectedAt && before ? { at: before.at } : {}) };
    }));
    const devices = new Set(online.map((connection) => connection.device.id));
    const away = kept.filter((page) => !devices.has(page.device) && Date.now() - page.at < KEPT_MS)
      .map((page): HeldPage => ({ page: page.page, kind: page.kind, device: page.device, browser: page.browser, online: false, at: page.at,
        ...(page.title ? { title: page.title } : {}), ...(page.site ? { site: page.site } : {}) }));
    return [...live, ...away].sort((a, b) => b.at - a.at).slice(0, MAX_PAGES);
  }

  private async read(key: string): Promise<Kept[]> { return parse(await this.deps.store.kvGet(key)); }
}

function parse(raw: string | undefined): Kept[] {
  try {
    const value = raw ? JSON.parse(raw) : [];
    return Array.isArray(value) ? value.filter((page) => page && typeof page.page === 'number' && typeof page.device === 'string') : [];
  } catch { return []; }
}

/** What the person can do about a tab nothing of tavya's holds any more. */
const AGAIN: ViewFix = { title: 'Ask the agent to open it again.' };

/**
 * The page a click names (else the one used last). Two browsers can hold the same number for a task (a new copy of
 * the extension numbers its tabs from 1 again): the connected one's is the one the person can see.
 */
function pick(pages: ShownPage[], page: number | undefined): ShownPage | undefined {
  if (page === undefined) return pages[0];
  return pages.find((candidate) => candidate.page === page && candidate.online) ?? pages.find((candidate) => candidate.page === page);
}

/**
 * A page nothing of tavya's holds (its browser said it closed, or never listed it again: tavya's extension 1.0.0 lets
 * go of a tab that leaves its group without a word, and a reconnect then drops it). The tab may still be open: never
 * "was closed" for certain.
 */
function unheld(pages: ShownPage[], page: number | undefined): { code: 'closed'; reason: string; fix?: ViewFix } {
  if (page === undefined || !pages.length) return { code: 'closed', reason: 'This task has no tab open in your browser any more.' };
  return { code: 'closed', reason: 'That tab is closed, or no longer tavya’s.', fix: AGAIN };
}

/** The browser as its person knows it: what it said in its hello ("Chrome on macOS"), else its kind. */
function browserLabel(connection: Pick<BrowserConnection, 'kind' | 'device'>): string {
  return connection.device.browser || (connection.kind === 'computer' ? 'tavya’s browser' : 'Your browser');
}

/** Where a page's browser is, in a person's words: "tavya’s browser on manyu-ThinkPad-T480", "Chrome on macOS". */
function placeOf(page: Pick<ShownPage, 'kind' | 'browser' | 'computer'>): string {
  if (page.kind !== 'computer') return page.browser;
  return `tavya’s browser on ${page.computer ?? 'your computer'}`;
}
/** The computer itself, for what only the computer explains (asleep, locked). */
function computerOf(page: Pick<ShownPage, 'kind' | 'browser' | 'computer'>): string {
  return page.computer ?? (page.kind === 'computer' ? 'your computer' : page.browser);
}
/** A sentence's first letter capitalised, but never tavya's own name (always lowercase). */
const capital = (text: string) => text.startsWith('tavya') ? text : text.charAt(0).toUpperCase() + text.slice(1);

/** What to update so a browser can show its tabs: the extension, the CLI or the app that runs it. */
export function updateText(connection: Pick<BrowserConnection, 'kind' | 'app'>): string {
  if (connection.kind === 'extension') return 'Update the tavya extension to show its tabs.';
  return connection.app === 'desktop' ? 'Update the tavya app to show its tabs.' : 'Update the tavya CLI to show its tabs.';
}

/** A task's address in the console (its tabs' links add `#tab-<page>`), as people's links to it read. */
export async function taskAddress(store: Store, taskId: string): Promise<string | undefined> {
  const task = await store.getTask(taskId).catch(() => undefined);
  const project = task ? await store.getProject(task.projectId).catch(() => undefined) : undefined;
  if (!task || !project) return undefined;
  const organization = project.organizationId ? await store.getOrganization(project.organizationId).catch(() => undefined) : undefined;
  const pointer = await store.taskPointerAsync(task.id).catch(() => undefined);
  return consoleOrigin() + taskPath(pointer ?? { id: task.id, ...(task.num != null ? { num: task.num } : {}) }, project, organization);
}

/**
 * The tabs a task has open in its person's browsers, as Show tab keeps them (a browser that is not connected
 * keeps its last ones for 14 days): what an agent's links to its tabs are resolved against.
 */
export async function taskTabs(store: Store, taskId: string): Promise<KnownTab[]> {
  const person = await store.taskPersonUserId(taskId).catch(() => undefined);
  const owner = (await store.kvGet(taskOwnerKey(taskId)).catch(() => undefined)) ?? person;
  const tabs = new Map<number, KnownTab & { at: number }>();
  for (const user of new Set([owner, person].filter((id): id is string => !!id))) {
    for (const page of parse(await store.kvGet(keptKey(user, taskId)).catch(() => undefined))) {
      if (Date.now() - page.at >= KEPT_MS) continue;
      const known = tabs.get(page.page);
      if (!known || known.at < page.at) tabs.set(page.page, { page: page.page, at: page.at, ...(page.title ? { title: page.title } : {}), ...(page.site ? { site: page.site } : {}) });
    }
  }
  return [...tabs.values()].sort((a, b) => b.at - a.at).map(({ at: _at, ...tab }) => tab);
}

/** `text` with its links to this task's tabs resolved (domain/tab-links.ts), and what to tell its agent about the rest. */
export async function resolveTaskTabLinks(store: Store, taskId: string, text: string): Promise<{ text: string; notes: string[] }> {
  if (!text || !text.includes('#tab-')) return { text, notes: [] };
  const address = await taskAddress(store, taskId);
  if (!address) return { text, notes: [] };
  return resolveTabLinks(text, { address, tabs: await taskTabs(store, taskId) });
}

/** Where an agent's notes about its tab links wait for its next turn (runAgentTurn reads them). */
export const tabNoticeKey = (taskId: string, speaker: string) => `tab-notice:${taskId}:${speaker}`;

/** Keep `notes` (resolveTaskTabLinks) for the agent that wrote the links: it reads them on its next turn. */
export async function noteTabLinks(store: Store, taskId: string, speaker: string, notes: string[]): Promise<void> {
  if (!notes.length) return;
  const key = tabNoticeKey(taskId, speaker);
  const prior = await store.kvGet(key).catch(() => undefined);
  const all = [...new Set([...(prior ? prior.split('\n').filter(Boolean) : []), ...notes])].slice(-5);
  await store.kvSet(key, all.join('\n')).catch(() => undefined);
}

/**
 * The Show tab button for a question (pause's or escalate_to_human's `tab`): an open attachment to the tab's
 * link, which the console shows as Show tab. A tab this task does not have open is refused, naming those it has.
 */
export async function tabAttachment(store: Store, taskId: string, page: unknown): Promise<{ kind: 'open'; label: string; target: string } | undefined> {
  if (page === undefined || page === null || page === '') return undefined;
  const id = Number(page);
  const address = await taskAddress(store, taskId);
  const tabs = await taskTabs(store, taskId);
  const tab = tabs.find((candidate) => candidate.page === id);
  if (!address || !tab) {
    const open = tabs.length ? `its open tabs are ${tabs.slice(0, 5).map((known) => `${known.page} (${tabLabel(known)})`).join(', ')}` : 'it has no tab open in its person’s browser now';
    throw new Error(`tab ${String(page)} is not one of this task's open tabs: ${open}. Pass a page_id person_browser gave you.`);
  }
  return { kind: 'open', label: tabLabel(tab), target: address + tabAnchor(tab.page) };
}
