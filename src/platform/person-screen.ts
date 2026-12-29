/**
 * Agents on a person's own screen (wiki features/person-computer-use): the `desktop` tool with `screen: "person"`,
 * carried to the tavya app on their computer over its screen socket (SCREEN_SOCKET_PATH, a BrowserHub of kind
 * `screen`), one high-level action at a time. No raw control crosses the network: the app does each action itself and
 * refuses what is never done (src/domain/person-screen.ts), seeing the window under it; tavya tells it, with every
 * action, which identity apps are lent to agents, and borrows one when the app says the action needs it.
 *
 * - Whose: only the person the task acts for. Their own tasks use their screen once they turned on "Let agents use
 *   this screen" (that switch is their yes for that computer); nobody else's tasks, in this version.
 * - One task at a time per screen: another waits up to BUSY_WAIT_MS, then hears who has it.
 * - Offline, stopped (Esc), locked: the task waits through the one mechanism of wiki features/person-devices (kind
 *   `screen`) or, while the app is connected but held, a waiter of its own that the app's `available` wakes.
 */
import type { Store } from '../store/db.js';
import type { BrowserConnection, BrowserHub } from '../gateway/browser-hub.js';
import type { PersonDevices } from './person-devices.js';
import { featureEnabled } from './early-access.js';
import { deviceAsideText, deviceMeanwhileText, deviceName } from '../domain/person-devices.js';
import { possessive } from '../domain/personal-items.js';
import { DESKTOP_ACTIONS } from '../agent/desktop-tool.js';
import {
  PERSON_SCREEN_FLAG, PERSON_SCREEN_MARK, SCREEN_FILL_APP_VERSION, TERMINAL_LEND_NOTE, appSite, loginFitsApp, personOnlyApp, refusalText, wrongAppText,
  type FillApp, type ScreenApp, type ScreenRefusal,
} from '../domain/person-screen.js';

/** How the tavya app's identity apps are borrowed: #1796's one identity request (wiki features/simple-permissions). */
export interface ScreenIdentity {
  /** The `app:<key>` subjects lent to agents by this person. */
  lent(owner: string): Promise<string[]>;
  /**
   * Ask to borrow one (Authorizer first, then the person); lent already → granted. `personOnly` (the Terminal): only
   * the person decides, never an Authorizer or an automatic approval; `note` is the ask's line saying why.
   */
  borrow(args: { token?: string; taskId: string; projectId: string; organizationId: string; owner: string; app: ScreenApp; why?: string; personOnly?: boolean; note?: string }):
    Promise<{ status: 'granted' } | { status: 'denied' } | { status: 'needs_approval'; requestId: string } | { status: 'unavailable'; reason: string }>;
}

export interface PersonScreenDeps {
  store: Store;
  hub: BrowserHub<'screen'>;
  devices: Pick<PersonDevices, 'wait' | 'ask' | 'online' | 'offline' | 'waitingFor'>;
  identity: ScreenIdentity;
  /** Tell a task's agent, waking it (KarmaxApi.deviceNotice: durable). */
  wake(taskId: string, text: string): Promise<void>;
  now?: () => number;
}

/** What the tool answers: done (with the screenshot), refused (with why), or waiting (a request was raised). */
export type ScreenAnswer =
  | { status: 'done'; result: Record<string, unknown>; image?: { data: string; mimeType: string } }
  | { status: 'refused'; code: string; reason: string; [key: string]: unknown }
  | { status: 'waiting'; requestId?: string; reason: string };

/**
 * A saved login to type on the person's screen (fill_credential {screen: "person"}): the gateway's vault side. The
 * value is resolved only once the app checked the field and the login fits the app.
 */
export interface ScreenFill {
  itemId?: string;
  /** The item's label, and its sites: `app:<key>` entries and domains (the app's own sign-in site fits). */
  label: string;
  domains: string[];
  /** A password, key or one-time code: typed only into a field accessibility calls a password field (not a username). */
  secret: boolean;
  /** What it is, in the pill's words ("password", "username", "one-time code"). */
  what: string;
  /** Whether the screen's person may see this item themselves; the refusal's words when not. */
  mayFillFor(owner: string, ownerName: string): Promise<string | undefined>;
  /** The vault's answer when the item may not be used now (needs_approval, denied…), else undefined. */
  access(): Promise<Record<string, unknown> | undefined>;
  /** The value (a once approval spent), only when it is about to be sent. */
  resolve(): Promise<string>;
}

type Whose = { task: NonNullable<Awaited<ReturnType<Store['getTask']>>>; organizationId: string; owner: string; ownerName: string };
type Session = Whose & { connection: BrowserConnection<'screen'>; label: string };
const refused = (code: string, reason: string, extra: Record<string, unknown> = {}): Extract<ScreenAnswer, { status: 'refused' }> =>
  ({ status: 'refused', code, reason, ...extra });
/** Any answer with the value in it masked (none should hold it: the app never echoes it). */
function withoutValue<T>(answer: T, value: string): T {
  if (!value) return answer;
  const scrub = (item: unknown): unknown => typeof item === 'string' ? item.split(value).join('••••')
    : Array.isArray(item) ? item.map(scrub)
    : item && typeof item === 'object' ? Object.fromEntries(Object.entries(item).map(([key, inner]) => [key, scrub(inner)])) : item;
  return scrub(answer) as T;
}

/** A screen another task used this recently is its; a newcomer waits up to BUSY_WAIT_MS for it. */
export const BUSY_MS = 30_000;
export const BUSY_WAIT_MS = 30_000;
/** One action, from sending it to the app's answer (a drag, a long type, a wait of 30 s). */
const COMMAND_MS = 75_000;
const HELD = 'person-screen:held:';
const heldKey = (user: string, taskId: string) => `${HELD}${user}:${taskId}`;

/** The arguments an action has (the desktop tool's), and nothing else. */
const ACTION_ARGS = ['x', 'y', 'to_x', 'to_y', 'direction', 'amount', 'text', 'key', 'seconds', 'screenshot'] as const;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class PersonScreen {
  /** Which task each screen is busy with, and since when (in memory: a lease of seconds). */
  private busy = new Map<string, { taskId: string; at: number }>();
  constructor(private deps: PersonScreenDeps) {}
  private now() { return this.deps.now?.() ?? Date.now(); }

  /** One `desktop {screen: "person"}` call of a task's agent. */
  async run(input: { taskId: string; token?: string; args: Record<string, unknown>; signal?: AbortSignal }): Promise<ScreenAnswer> {
    const whose = await this.whose(input.taskId);
    if ('status' in whose) return whose;
    const { task, owner } = whose;
    const { action, why } = input.args;
    // Only an action's own arguments reach the app: what it is told beside them (the lent apps, the task) is tavya's.
    const rest = Object.fromEntries(ACTION_ARGS.filter((name) => input.args[name] !== undefined).map((name) => [name, input.args[name]]));
    if (action === 'ask_person') {
      const answer = await this.deps.devices.ask({ user: owner, kind: 'screen', feature: 'desktop',
        ...(typeof why === 'string' && why.trim() ? { why: why.trim().slice(0, 500) } : {}) }, task.id, { explicit: true });
      return { status: 'done', result: { online: answer.status === 'online', asked: answer.status === 'asked', note: answer.text } };
    }
    if (action === 'fill_credential')
      return refused('bad_request', 'A saved login is typed with the fill_credential tool: fill_credential {screen: "person", item_id, field, x?, y?}. Never type it yourself.');
    if (!DESKTOP_ACTIONS.includes(action as (typeof DESKTOP_ACTIONS)[number]))
      return refused('bad_request', `action must be one of ${[...DESKTOP_ACTIONS, 'ask_person'].join(', ')}`);
    const session = await this.attach(whose, input.signal);
    if ('status' in session) return session;
    const sent = await this.send(session, { args: { action, ...rest } }, { ...input, why });
    return 'status' in sent ? sent : this.done(sent.data, session.ownerName, session.label);
  }

  /**
   * fill_credential {screen: "person"} (the gateway's /api/vault/fill): a saved login typed into the focused field of
   * an app on the person's screen, the value going from the vault to their tavya app only. In order: the person may
   * see the item themselves (`mayFillFor`); their app can type logins; its check (no value; a click on x, y first when
   * given) says which app and field have the focus, refusing browsers, terminals, tavya's and the system's windows, an
   * identity app not lent (borrowed as for any action) and, for a secret, a field accessibility does not call a
   * password field; the login must be that app's (its sites name `app:<key>`, or the app's own sign-in site); the
   * vault's own policy (`access`: the one identity request when it is not granted); then the value, typed only into
   * the field just checked. The value is in no answer, log or error.
   */
  async fillCredential(input: { taskId: string; token?: string; args: Record<string, unknown>; signal?: AbortSignal }, fill: ScreenFill): Promise<Record<string, unknown>> {
    const whose = await this.whose(input.taskId);
    if ('status' in whose) return whose;
    const { task, owner, ownerName } = whose;
    const not = await fill.mayFillFor(owner, ownerName);
    if (not) return refused('not_theirs', not);
    const session = await this.attach(whose, input.signal);
    if ('status' in session) return session;
    if (!session.connection.fills) {
      // The one mechanism (wiki features/person-devices): this task waits for an app new enough, and its hello wakes it.
      await this.deps.devices.wait({ user: owner, kind: 'screen', capabilities: ['fills'], feature: 'fill_credential' }, task.id);
      return refused('update_app', `${possessive(ownerName)} tavya app${session.connection.device.version ? ` (${session.connection.device.version.replace(/^desktop /, '')})` : ''} `
        + `is too old to type a saved login: it needs version ${SCREEN_FILL_APP_VERSION} or later. Call desktop {screen: "person", action: "ask_person", why: "Update the tavya app to type a saved login"}: `
        + `${ownerName} gets one step to update it, and this task resumes by itself once it is updated. Do not ask them in a message.`);
    }
    const at = Object.fromEntries((['x', 'y'] as const).filter((name) => input.args[name] !== undefined).map((name) => [name, input.args[name]]));
    const checked = await this.send(session, { args: { action: 'fill_credential', ...at }, fill: { phase: 'check', secret: fill.secret, what: fill.what } }, input);
    if ('status' in checked) return checked;
    const app = checked.data.app as FillApp | undefined;
    if (checked.data.checked !== true || !app?.key || typeof checked.data.nonce !== 'string') return refused('failed', 'The tavya app did not say which field has the focus: take a screenshot and try once more.');
    const named: FillApp = { key: String(app.key).slice(0, 200), name: String(app.name || app.key).slice(0, 80),
      ids: (Array.isArray(app.ids) ? app.ids : []).map((id) => String(id).slice(0, 200)).slice(0, 12) };
    const fits = loginFitsApp(fill.domains, named);
    if (!fits.ok) return refused('wrong_app', wrongAppText({ label: fill.label, domains: fill.domains, app: named, site: fits.site, signIn: fits.signIn, ownerName }),
      { app: named.name, site: fits.site });
    // The vault's own policy, as for every fill: its answer (a request raised, denied…) when not granted now.
    const vault = await fill.access();
    if (vault) return vault;
    const value = await fill.resolve();
    const written = await this.send(session, { args: { action: 'fill_credential' },
      fill: { phase: 'write', nonce: checked.data.nonce, secret: fill.secret, what: fill.what, value } }, input);
    if ('status' in written) return withoutValue(written, value);
    await this.deps.store.appendAudit({ principalId: `task:${task.id}`, action: 'person-screen.filled',
      detail: { owner, ...(fill.itemId ? { itemId: fill.itemId } : {}), field: fill.what, app: named.key, by: fits.by } });
    const { done: _done, ...data } = withoutValue(written.data, value);
    return { status: 'done', filled: true, app: named.name, by: fits.by, ...data, screen: `${possessive(ownerName)} screen (${session.label})` };
  }

  /** The task's person, where their screen may be used at all. */
  private async whose(taskId: string): Promise<Whose | Extract<ScreenAnswer, { status: 'refused' }>> {
    const { store } = this.deps;
    const task = await store.getTask(taskId);
    if (!task) return refused('bad_request', 'No such task');
    const project = await store.getProject(task.projectId);
    const organizationId = project?.organizationId ?? 'org_personal';
    if (!(await featureEnabled(store, organizationId, PERSON_SCREEN_FLAG)))
      return refused('unavailable', 'Agents on people’s own screens are not available in this organization yet.');
    const owner = await store.taskPersonUserId(task.id);
    if (!owner) return refused('no_person', 'This task acts for nobody, so no person’s screen is its to use.');
    return { task, organizationId, owner, ownerName: (await store.userDisplayName(owner)) ?? 'The person' };
  }

  /** Their screen, made this task's (one task at a time). */
  private async attach(whose: Whose, signal?: AbortSignal): Promise<Session | Extract<ScreenAnswer, { status: 'refused' }>> {
    const { task, owner, ownerName, organizationId } = whose;
    const connection = this.screenFor(owner, task.id);
    if (!connection) return refused('offline', await this.offlineText(owner, ownerName, task.id));
    const label = connection.device.browser || 'their computer';
    const taken = await this.take(connection, task.id, signal);
    if (taken) {
      const holder = await this.deps.store.getTask(taken);
      return refused('busy', `${possessive(ownerName)} screen (${label}) is in use by ${holder?.num ? `task #${holder.num}` : 'another task'}. `
        + 'One task uses it at a time: pause a few minutes (pause {minutes: 5}) and try again.');
    }
    connection.attached.set(task.id, { organizationId, projectId: task.projectId, person: owner, at: this.now() });
    return { ...whose, connection, label };
  }

  /**
   * One command on the person's screen, answered: the app's data, or what the agent hears. An identity app it names
   * is borrowed (#1796's one request) and the command sent again, once, on a yes.
   */
  private async send(session: Session, command: { args: Record<string, unknown>; fill?: Record<string, unknown> },
    input: { token?: string; why?: unknown }): Promise<{ data: Record<string, unknown> } | ScreenAnswer> {
    const { task, owner, ownerName, organizationId, connection } = session;
    const why = typeof input.why === 'string' && input.why.trim() ? input.why.trim().slice(0, 500) : undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const lent = await this.deps.identity.lent(owner);
      // The app's pill names the task ("#1712 · Clicking “Export”"); it never learns more of it.
      const result = await this.deps.hub.commandOn(connection, { taskId: task.id, name: 'desktop', ...command, lent,
        task: { id: task.id, ...(task.num != null ? { num: task.num } : {}) } }, COMMAND_MS);
      this.busy.set(connection.id, { taskId: task.id, at: this.now() });
      if (result.ok) return { data: result.data };
      const code = String(result.code ?? '') as ScreenRefusal | 'offline' | 'timeout';
      if (code === 'offline') return refused('offline', await this.offlineText(owner, ownerName, task.id));
      if (code === 'stopped' || code === 'locked') {
        await this.deps.store.kvSet(heldKey(owner, task.id), JSON.stringify({ at: this.now(), code }));
        return refused(code, refusalText(code, { ownerName }));
      }
      if (code === 'needs_app') {
        const app = result.app as ScreenApp | undefined;
        if (!app?.key) return refused('bad_request', 'The tavya app named no app.');
        const name = String(app.name || app.key).slice(0, 80);
        const key = String(app.key);
        const onlyThem = personOnlyApp(key);
        const asked = await this.deps.identity.borrow({ ...(input.token ? { token: input.token } : {}), taskId: task.id, projectId: task.projectId,
          organizationId, owner, app: { key, name }, ...(why ? { why } : {}),
          ...(onlyThem ? { personOnly: true, note: TERMINAL_LEND_NOTE } : {}) });
        if (asked.status === 'granted') continue;
        if (asked.status === 'unavailable') return refused('unavailable', asked.reason, { app: name });
        if (asked.status === 'denied') return refused('declined', `${ownerName} did not lend ${name} to agents. Continue without it, and don’t ask again unless they tell you to.`, { app: name });
        return { status: 'waiting', requestId: asked.requestId,
          reason: `${name} holds ${possessive(ownerName)} signed-in identity: asked ${onlyThem ? `${ownerName} (only they can lend it)` : 'them (or their Authorizer)'} to lend it to agents. `
            + 'Pause; you are woken when they answer.' };
      }
      const resumeIn = Number(result.resume_in);
      return refused(code || 'failed', refusalText(code, { ownerName, ...(result.error ? { error: String(result.error) } : {}),
        ...(Number.isFinite(resumeIn) ? { resumeIn } : {}) }), Number.isFinite(resumeIn) ? { resume_in: resumeIn } : {});
    }
    return refused('failed', 'The tavya app still asks for an app that was lent: take a screenshot and try once more.');
  }

  /** The app's answer as the agent sees it: the screenshot apart, the marker in its words. */
  private done(data: Record<string, unknown>, ownerName: string, label: string): ScreenAnswer {
    const { image, mimeType, ...result } = data;
    const shown = typeof image === 'string' && image ? { data: image, mimeType: typeof mimeType === 'string' ? mimeType : 'image/png' } : undefined;
    return { status: 'done', result: { ...result, screen: `${possessive(ownerName)} screen (${label})`, of: PERSON_SCREEN_MARK }, ...(shown ? { image: shown } : {}) };
  }

  /** The screen this task's call goes to: the one it used, else the one connected last. */
  private screenFor(owner: string, taskId: string): BrowserConnection<'screen'> | undefined {
    const online = this.deps.hub.online(owner, 'screen').filter((c) => c.helloAt !== undefined);
    return online.find((c) => c.attached.has(taskId)) ?? online[0];
  }

  /** Make this screen the task's: undefined once it is, else the task holding it (after waiting up to BUSY_WAIT_MS). */
  private async take(connection: BrowserConnection<'screen'>, taskId: string, signal?: AbortSignal): Promise<string | undefined> {
    const until = this.now() + BUSY_WAIT_MS;
    for (;;) {
      const holder = this.busy.get(connection.id);
      if (!holder || holder.taskId === taskId || this.now() - holder.at >= BUSY_MS) {
        this.busy.set(connection.id, { taskId, at: this.now() });
        return undefined;
      }
      if (this.now() >= until || signal?.aborted) return holder.taskId;
      await sleep(Math.min(1000, Math.max(50, holder.at + BUSY_MS - this.now())));
    }
  }

  /** Why the screen cannot be reached now; the task is woken when it connects. */
  private async offlineText(owner: string, ownerName: string, taskId: string): Promise<string> {
    const { online, aside } = await this.deps.devices.wait({ user: owner, kind: 'screen', feature: 'desktop' }, taskId);
    if (online) return `${possessive(ownerName)} screen${online.label ? ` (${online.label})` : ''} just connected to tavya: repeat your call.`;
    if (aside) return `${deviceAsideText({ kind: 'screen', ownerName, title: aside.title, at: aside.at })}`;
    return `${deviceName('screen', ownerName)} is not connected: the tavya app is closed, its “Let agents use this screen” is off, or the computer is asleep. `
      + deviceMeanwhileText('screen');
  }

  // ── The app's socket ─────────────────────────────────────────────────────

  /** The app said hello: kept, and the tasks waiting on this person's screen woken (the one mechanism). */
  async connected(connection: BrowserConnection<'screen'>): Promise<void> {
    await this.deps.store.appendAudit({ principalId: `user:${connection.userId}`, action: 'person-screen.connected',
      detail: { grantId: connection.grantId, device: connection.device.id, label: connection.device.browser, version: connection.device.version } });
    await this.deps.devices.online({ user: connection.userId, kind: 'screen', version: connection.device.version, app: 'desktop',
      ...(connection.device.browser ? { label: connection.device.browser } : {}), ...(connection.fills ? { capabilities: ['fills'] } : {}) });
  }

  async disconnected(connection: BrowserConnection<'screen'>, close: { code: number; reason: string; endedBy?: string }): Promise<void> {
    this.busy.delete(connection.id);
    if (close.endedBy === 'replaced' || this.deps.hub.online(connection.userId, 'screen').length) return;
    await this.deps.devices.offline({ user: connection.userId, kind: 'screen', version: connection.device.version, app: 'desktop',
      ...(connection.device.browser ? { label: connection.device.browser } : {}) }, connection.lastHeard);
  }

  /**
   * What the app tells: `available` (the person resumed after Esc, or unlocked the screen): the tasks it held are
   * woken; `busy-with` nothing else. Its other words are refusals to commands, answered on the command itself.
   */
  async message(connection: BrowserConnection<'screen'>, message: Record<string, unknown>): Promise<void> {
    if (message.type !== 'available') return;
    const owner = connection.userId;
    const ownerName = (await this.deps.store.userDisplayName(owner)) ?? 'The person';
    await this.deps.store.appendAudit({ principalId: `user:${owner}`, action: 'person-screen.available', detail: { device: connection.device.id } });
    for (const { key, value } of await this.deps.store.kvEntries(`${HELD}${owner}:`)) {
      if (!(await this.deps.store.kvCompareAndSet(key, value, undefined))) continue;
      const taskId = key.slice(`${HELD}${owner}:`.length);
      await this.deps.wake(taskId, `${possessive(ownerName)} screen${connection.device.browser ? ` (${connection.device.browser})` : ''} is available to agents again. `
        + 'Take a screenshot, then continue the work that needed it.').catch((error) => console.warn('[screen] could not wake', taskId, error?.message ?? error));
    }
  }
}

/** The marker the scrubber finds (re-exported for the rails). */
export { PERSON_SCREEN_MARK, appSite };
