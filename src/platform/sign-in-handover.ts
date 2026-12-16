/**
 * Sign-in handover (wiki features/browser-extension § Sign-in handover): a
 * person gives one site's sign-in from their own browser to one of their
 * running tasks, so its agent works there signed in as them, on the task's own
 * computer, without a password ever changing hands.
 *
 * - The extension copies only that site's cookies and its origin's storage
 *   (permissions requested at the click and dropped after) and, for one task,
 *   **seals** them to a key that task's computer made (lib/seal.js): tavya
 *   stores and carries ciphertext; only that computer opens it, inside
 *   `use_session`. "My tasks" cannot be sealed to computers that do not exist
 *   yet, so it is kept like any saved session, encrypted by tavya's vault.
 * - It is a personal vault item of the person's own (wiki
 *   features/personal-items): private, used by their own task(s) without
 *   asking, never revealed, decided by them alone. One for a task is deleted
 *   when the task ends; any can be taken back from the extension or Profile,
 *   which also signs the task's browser out of the site.
 * - The task's agent is told, and restores it with `use_session`; the site then
 *   goes through the person's own computer when their relay runs (wiki
 *   features/browsing-relay), and a site that turns the moved sign-in away is
 *   remembered, so the next person is warned before they give one.
 *
 * Kept in kv: the task's current key id (`handover:key:<task>`), which of a
 * person's items are bound to which task (`handover:task:<task>`), sign-outs
 * still owed to a task's browser (`handover:sign-out:<task>`), the last
 * restore of each item (`handover:result:<item>`) and per-site counts
 * (`handover:site:<site>`: restores, rejections; no person or task).
 */
import { getDomain } from 'tldts';
import type { Store } from '../store/db.js';
import type { CredentialBroker } from '../autonomy/broker.js';
import type { World } from '../world/types.js';
import { VaultItems, type VaultItem } from '../autonomy/vault-items.js';
import { parseSavedSession, sessionDomainError } from '../autonomy/browser-session.js';
import { cookieBelongs, originBelongs, MAX_SESSION_BYTES, type SavedSession } from '../../browser-extension/lib/session.js';
import { isEnvelope, type PublicJwk, type SealedEnvelope } from '../../browser-extension/lib/seal.js';
import { refusedSignIn, sensitive, type SensitiveSites } from '../../browser-extension/lib/policy.js';
import sites from '../../browser-extension/lib/sites.json' with { type: 'json' };
import { handoverKey, restoreInWorld, signOutInWorld, HandoverHelperError, type WorldRestore } from '../autonomy/world-handover.js';
import { HANDOVER_SHARING, MAX_SEALED_BYTES, handoverNotice, type HandoverScope, type SignInHandover } from '../domain/sign-in-handover.js';
import { featureEnabled } from './early-access.js';
import { PERSON_BROWSER_FLAG } from './person-browser.js';
import { ValidationError, NotFoundError, CapabilityError } from './errors.js';

const keyKey = (taskId: string) => `handover:key:${taskId}`;
const taskKey = (taskId: string) => `handover:task:${taskId}`;
const signOutKey = (taskId: string) => `handover:sign-out:${taskId}`;
const resultKey = (itemId: string) => `handover:result:${itemId}`;
const siteKey = (site: string) => `handover:site:${site}`;
const ENDED = new Set(['done', 'cancelled', 'failed']);

/** A task's computer, opened for one operation. */
export interface TaskComputer { world: World; cdpUrl?: string; release(): Promise<void> }

export interface HandoverDeps {
  store: Store;
  broker?: CredentialBroker;
  /** Open the task's world (waking it if parked) with its browser's CDP address, when it has a browser. */
  taskComputer(taskId: string, opts?: { wake?: boolean }): Promise<TaskComputer | undefined>;
  /** Is the task's world running now (not parked or gone)? */
  computerRunning(taskId: string): Promise<boolean>;
  /** Tell a task's agent something (wakes it). */
  tell(taskId: string, text: string): Promise<unknown>;
  /** Is the person's relay connected now? */
  relayOnline(userId: string): boolean;
  /** Has the organization left agents in people's browsers on? */
  organizationEnabled(organizationId: string): Promise<boolean>;
  /** tavya's own hosts: a sign-in to tavya itself is never handed to an agent (it would act as the person everywhere). */
  consoleHosts?(): string[];
}

export interface HandoverTask { id: string; num?: number; title: string; projectId: string; projectName?: string }
export interface GivenSignIn {
  itemId: string; site: string; scope: HandoverScope; sealed: boolean; givenAt: number; from?: string;
  task?: { id: string; num?: number; title?: string; projectId?: string };
  lastUse?: { at: number; outcome: 'restored' | 'rejected' | 'expired' | 'failed'; why?: string };
}
/** `refused`: never given (Google): moving it cannot work and may sign the person out of their own browser. */
export interface SiteRisk { reason: string; learned: boolean; refused?: boolean }

/** The extension's copy of a session: shape, site and size checked before it is kept. */
function checkedSession(raw: unknown, site: string): SavedSession {
  const session = parseSavedSession(JSON.stringify(raw ?? null));
  const domains = [site];
  if (session.cookies.some((c) => !cookieBelongs(c.domain, domains))) throw new ValidationError(`the sign-in holds cookies of sites other than ${site}`);
  if (session.storage.some((s) => !originBelongs(s.origin, domains))) throw new ValidationError(`the sign-in holds storage of sites other than ${site}`);
  if (!session.cookies.length && !session.storage.length) throw new ValidationError(`your browser holds no sign-in for ${site}`);
  if (Buffer.byteLength(JSON.stringify(JSON.stringify(session))) > MAX_SESSION_BYTES) throw new ValidationError('the sign-in is too large to keep');
  return session;
}

export class SignInHandovers {
  constructor(private deps: HandoverDeps) {}

  private personal(userId: string) { return VaultItems.personal(this.deps.store, this.deps.broker, userId); }

  /** The registrable domain of an address (the public suffix list, private domains included). */
  siteOf(url: string): string {
    let host = '';
    try { host = new URL(url).hostname.toLowerCase().replace(/\.$/, ''); } catch { /* below */ }
    const site = host ? getDomain(host, { allowPrivateDomains: true }) : null;
    if (!site || sessionDomainError(site)) throw new ValidationError('Only a website’s sign-in can be given (not this page).');
    const own = (this.deps.consoleHosts?.() ?? []).map((h) => h.replace(/:\d+$/, '').toLowerCase());
    if (own.some((h) => h === site || h.endsWith(`.${site}`) || site.endsWith(`.${h}`)))
      throw new ValidationError('Your tavya sign-in is never given to an agent.');
    return site;
  }

  /** Will this site likely turn away a sign-in used from another computer? Known sites, and ones that did before. */
  async risk(site: string): Promise<SiteRisk | undefined> {
    const refused = refusedSignIn(sites as SensitiveSites, site);
    if (refused) return { reason: refused, learned: false, refused: true };
    const moved = (sites as SensitiveSites & { movedSessions: { domains: string[]; categories: string[] } }).movedSessions;
    const covers = (entry: string) => site === entry || site.endsWith(`.${entry}`);
    const category = sensitive(sites as SensitiveSites, site, (h) => getDomain(h, { allowPrivateDomains: true }) ?? h);
    if (moved.domains.some(covers) || (category && moved.categories.includes(category.category)))
      return { reason: `${site} often signs out a sign-in used from another computer.`, learned: false };
    const stats = await this.siteStats(site);
    if (stats.rejected > 0 && stats.rejected >= stats.held)
      return { reason: `${site} signed out a sign-in moved to a task before.`, learned: true };
    return undefined;
  }

  private async siteStats(site: string): Promise<{ held: number; rejected: number; lastRejectedAt?: number }> {
    const raw = await this.deps.store.kvGet(siteKey(site));
    try { return { held: 0, rejected: 0, ...(raw ? JSON.parse(raw) : {}) }; } catch { return { held: 0, rejected: 0 }; }
  }

  /** The person's tasks a sign-in may go to: running, acting for them, in an organization that has this on. */
  async tasks(userId: string): Promise<HandoverTask[]> {
    const { store } = this.deps;
    const out: HandoverTask[] = [];
    for (const id of await store.subscribedTaskIds(userId, 300)) {
      if (out.length >= 30) break;
      const task = await store.getTask(id);
      const status = task?.lastView?.status;
      if (!task || !status || ENDED.has(status) || task.params?.coordinator) continue;
      if (!(await this.eligible(userId, task.id).then(() => true, () => false))) continue;
      const project = await store.getProject(task.projectId);
      out.push({ id: task.id, ...(task.num !== undefined ? { num: task.num } : {}), title: task.title, projectId: task.projectId,
        ...(project ? { projectName: project.name } : {}) });
    }
    return out;
  }

  /** May `userId` give a sign-in to `taskId`? Throws why not. */
  private async eligible(userId: string, taskId: string) {
    const { store } = this.deps;
    const task = await store.getTask(taskId);
    if (!task) throw new NotFoundError('That task no longer exists.');
    if (!task.lastView || ENDED.has(task.lastView.status)) throw new ValidationError(`Task #${task.num ?? '?'} has ended.`);
    if ((await store.taskPersonUserId(taskId)) !== userId) throw new CapabilityError('You can give a sign-in only to a task that acts for you.');
    const project = await store.getProject(task.projectId);
    const organizationId = project?.organizationId ?? 'org_personal';
    if (!(await store.hasOrganizationMembershipAsync(organizationId, userId))) throw new CapabilityError('You are no longer in that task’s organization.');
    if (!(await featureEnabled(store, organizationId, PERSON_BROWSER_FLAG)) || !(await this.deps.organizationEnabled(organizationId)))
      throw new CapabilityError('Its organization has turned off agents in people’s browsers.');
    return { task, organizationId };
  }

  /** What the extension shows before a sign-in is given: the site, its risk, the tasks, and what was given. */
  async options(userId: string, url: string) {
    const site = this.siteOf(url);
    const [risk, tasks, given] = await Promise.all([this.risk(site), this.tasks(userId), this.list(userId)]);
    return { site, ...(risk ? { risk } : {}), tasks, relay: { online: this.deps.relayOnline(userId) }, given };
  }

  /** The key a task's computer made for sealed sign-ins (made there now if it has none). */
  async key(userId: string, taskId: string): Promise<{ kid: string; publicKey: PublicJwk }> {
    await this.eligible(userId, taskId);
    const computer = await this.deps.taskComputer(taskId, { wake: true });
    if (!computer) throw new ValidationError('That task has no computer to send a sign-in to.');
    try {
      const key = await handoverKey(computer.world, taskId);
      await this.deps.store.kvSet(keyKey(taskId), key.kid);
      return key;
    } finally { await computer.release(); }
  }

  /**
   * Keep a sign-in the extension copied: `sealed` (for one task, opened only by
   * its computer) or a `session` (for all of the person's tasks, kept by the
   * vault). One per site per task (or per site for "My tasks"): giving again replaces it.
   */
  async give(userId: string, input: { taskId: string; site: string; scope: HandoverScope; sealed?: SealedEnvelope; session?: unknown; from?: string }, by = `user:${userId}`) {
    const { store } = this.deps;
    const { task } = await this.eligible(userId, input.taskId);
    const site = String(input.site ?? '');
    if (this.siteOf(`https://${site}/`) !== site) throw new ValidationError(`${site} is not a site of its own`);
    // Never kept, whatever the extension offered (an older copy still offers Give): the copy would be signed out, and maybe the person too.
    const refused = refusedSignIn(sites as SensitiveSites, site);
    if (refused) throw new ValidationError(refused);
    const scope: HandoverScope = input.scope === 'mine' ? 'mine' : 'task';
    let secret: string;
    let count: { cookies?: number } = {};
    if (scope === 'task') {
      if (!isEnvelope(input.sealed)) throw new ValidationError('A sign-in for one task arrives sealed to its computer.');
      const kid = await store.kvGet(keyKey(task.id));
      if (!kid || input.sealed.kid !== kid) throw new ValidationError('The task’s computer has a new key since: give the sign-in again.');
      secret = JSON.stringify(input.sealed);
      if (Buffer.byteLength(secret) > MAX_SEALED_BYTES) throw new ValidationError('The sign-in is too large to keep.');
    } else {
      if (input.sealed) throw new ValidationError('“My tasks” sign-ins are kept by tavya’s vault, not sealed to one computer.');
      const session = checkedSession(input.session, site);
      secret = JSON.stringify(session);
      count = { cookies: session.cookies.length };
    }
    const vault = this.personal(userId);
    const prior = (await vault.list()).find((item) => item.handover?.site === site && (scope === 'mine' ? !item.handover.taskId : item.handover.taskId === task.id));
    if (prior) await this.forget(userId, prior, false);
    const handover: SignInHandover = { site, givenAt: Date.now(), ...(scope === 'task' ? { taskId: task.id, sealed: { kid: input.sealed!.kid } } : {}),
      ...(input.from ? { from: String(input.from).slice(0, 80) } : {}) };
    const item = await vault.save({ type: 'session', label: scope === 'task' ? `${site} (for #${task.num ?? '?'})` : `${site} (from my browser)`,
      domains: [site], sharing: HANDOVER_SHARING, handover, policy: { use: 'auto', reveal: 'never' },
      secrets: { session: secret }, provenance: { source: 'browser-extension', ...(scope === 'task' ? { taskId: task.id } : {}) } });
    if (scope === 'task') await this.bind(task.id, userId, item.id);
    await store.appendAudit({ principalId: by, action: 'person-browser.sign-in.given',
      detail: { owner: userId, itemId: item.id, site, taskId: task.id, scope, sealed: scope === 'task', ...count, replaced: !!prior } });
    const personName = (await store.userDisplayName(userId)) ?? 'The person';
    await this.deps.tell(task.id, handoverNotice({ personName, site, mine: scope === 'mine', relay: this.deps.relayOnline(userId) })).catch(() => undefined);
    return { given: await this.describe(item), replaced: !!prior };
  }

  private async bind(taskId: string, userId: string, itemId: string) {
    const { store } = this.deps;
    await store.transaction(async () => {
      await store.lock?.(taskKey(taskId));
      const bound = JSON.parse((await store.kvGet(taskKey(taskId))) ?? '[]') as Array<{ userId: string; itemId: string }>;
      await store.kvSet(taskKey(taskId), JSON.stringify([...bound.filter((b) => b.itemId !== itemId), { userId, itemId }]));
    });
  }

  private async unbind(taskId: string, itemId: string) {
    const { store } = this.deps;
    await store.transaction(async () => {
      await store.lock?.(taskKey(taskId));
      const bound = (JSON.parse((await store.kvGet(taskKey(taskId))) ?? '[]') as Array<{ userId: string; itemId: string }>).filter((b) => b.itemId !== itemId);
      if (bound.length) await store.kvSet(taskKey(taskId), JSON.stringify(bound)); else await store.kvDelete(taskKey(taskId));
    });
  }

  private async describe(item: VaultItem): Promise<GivenSignIn> {
    const { store } = this.deps;
    const h = item.handover!;
    const task = h.taskId ? await store.getTask(h.taskId) : undefined;
    const last = await store.kvGet(resultKey(item.id));
    return { itemId: item.id, site: h.site, scope: h.taskId ? 'task' : 'mine', sealed: !!h.sealed, givenAt: h.givenAt, ...(h.from ? { from: h.from } : {}),
      ...(h.taskId ? { task: { id: h.taskId, ...(task ? { num: task.num, title: task.title, projectId: task.projectId } : {}) } } : {}),
      ...(last ? { lastUse: JSON.parse(last) } : {}) };
  }

  /** The sign-ins a person has given, newest first; those of tasks that ended are deleted on the way. */
  async list(userId: string): Promise<GivenSignIn[]> {
    const out: GivenSignIn[] = [];
    for (const item of (await this.personal(userId).list()).filter((i) => i.handover)) {
      const taskId = item.handover!.taskId;
      const status = taskId ? (await this.deps.store.getTask(taskId))?.lastView?.status : undefined;
      if (taskId && (!status || ENDED.has(status))) { await this.forget(userId, item, false); continue; }
      out.push(await this.describe(item));
    }
    return out.sort((a, b) => b.givenAt - a.givenAt);
  }

  /** Delete one; taken back, its task's browser is owed a sign-out of the site. */
  private async forget(userId: string, item: VaultItem, signOut: boolean) {
    await this.personal(userId).delete(item.id);
    await this.deps.store.kvDelete(resultKey(item.id));
    if (item.handover?.taskId) {
      await this.unbind(item.handover.taskId, item.id);
      if (signOut) await this.oweSignOut(item.handover.taskId, item.handover.site);
    }
  }

  /** Take a sign-in back: deleted, and the task's browser signed out of the site (now, or before its agent next works). */
  async revoke(userId: string, itemId: string, by = `user:${userId}`): Promise<{ signedOut: boolean | 'pending' }> {
    const item = (await this.personal(userId).list()).find((i) => i.id === itemId && i.handover);
    if (!item) throw new NotFoundError('No such sign-in of yours.');
    await this.forget(userId, item, true);
    await this.deps.store.appendAudit({ principalId: by, action: 'person-browser.sign-in.taken-back',
      detail: { owner: userId, itemId, site: item.handover!.site, ...(item.handover!.taskId ? { taskId: item.handover!.taskId } : {}) } });
    const signedOut = item.handover!.taskId ? await this.signOut(item.handover!.taskId) : false;
    return { signedOut };
  }

  private async oweSignOut(taskId: string, site: string) {
    const { store } = this.deps;
    const owed = new Set(JSON.parse((await store.kvGet(signOutKey(taskId))) ?? '[]') as string[]);
    owed.add(site);
    await store.kvSet(signOutKey(taskId), JSON.stringify([...owed]));
  }

  /**
   * Sign a task's browser out of the sites it is owed: now when its computer
   * runs; else this is done before its agent's next turn (`beforeTurn`), and
   * a browser started on its old profile clears them first (the launcher).
   */
  async signOut(taskId: string, computer?: TaskComputer): Promise<boolean | 'pending'> {
    const { store } = this.deps;
    const owed = JSON.parse((await store.kvGet(signOutKey(taskId))) ?? '[]') as string[];
    if (!owed.length) return false;
    const open = computer ?? ((await this.deps.computerRunning(taskId)) ? await this.deps.taskComputer(taskId, { wake: false }).catch(() => undefined) : undefined);
    if (!open) return 'pending';
    try {
      const done = await signOutInWorld(open.world, { domains: owed, cdpUrl: open.cdpUrl ?? 'http://127.0.0.1:0' });
      await store.kvDelete(signOutKey(taskId));
      return done.pending ? 'pending' : true;
    } catch { return 'pending'; }
    finally { if (!computer) await open.release(); }
  }

  /** Before a turn: sign-outs still owed to this task's browser (its world is open for the turn; its browser looked up only when some are owed). */
  async beforeTurn(taskId: string, computer: () => TaskComputer): Promise<void> {
    if (await this.deps.store.kvGet(signOutKey(taskId))) await this.signOut(taskId, computer());
  }

  /** A task ended: the sign-ins given to it alone go with it. */
  async taskEnded(taskId: string): Promise<number> {
    const { store } = this.deps;
    const bound = JSON.parse((await store.kvGet(taskKey(taskId))) ?? '[]') as Array<{ userId: string; itemId: string }>;
    for (const { userId, itemId } of bound) {
      const item = (await this.personal(userId).list()).find((i) => i.id === itemId);
      if (item) await this.personal(userId).delete(item.id);
      await store.kvDelete(resultKey(itemId));
      await store.appendAudit({ principalId: 'system:task-end', action: 'person-browser.sign-in.expired', detail: { owner: userId, itemId, taskId } });
    }
    await store.kvDelete(taskKey(taskId));
    await store.kvDelete(signOutKey(taskId));
    await store.kvDelete(keyKey(taskId));
    return bound.length;
  }

  /**
   * `use_session` for a handed-over sign-in: restored from inside the task's
   * computer (a sealed one is opened only there), with the site routed through
   * the person's computer when asked. The outcome is remembered for the item
   * and, without anyone's name, for the site.
   */
  async restore(item: VaultItem, args: { taskId: string; computer: TaskComputer; route: boolean; envelope?: SealedEnvelope; session?: SavedSession }): Promise<WorldRestore | { status: 'failed'; code: string; reason: string }> {
    const h = item.handover!;
    if (!args.computer.cdpUrl) return { status: 'failed', code: 'no_page', reason: 'this task has no browser running' };
    let result: WorldRestore;
    try {
      result = await restoreInWorld(args.computer.world, { taskId: args.taskId, site: h.site, domains: item.domains ?? [h.site], cdpUrl: args.computer.cdpUrl, route: args.route,
        ...(h.sealed ? { envelope: args.envelope! } : { session: args.session! }) });
    } catch (error) {
      const code = error instanceof HandoverHelperError ? error.code : 'failed';
      const reason = error instanceof Error ? error.message : String(error);
      if (code !== 'no_page') await this.remember(item, { outcome: code === 'no_key' ? 'expired' : 'failed', why: reason });
      // Sealed to a computer the task no longer has: nothing can open it now.
      if (code === 'no_key') await this.forget(item.ownerUserId!, item, false);
      return { status: 'failed', code, reason };
    }
    if (result.status === 'expired') { await this.remember(item, { outcome: 'expired' }); return result; }
    await this.remember(item, result.rejected ? { outcome: 'rejected', why: result.rejected } : { outcome: 'restored' });
    const stats = await this.siteStats(h.site);
    await this.deps.store.kvSet(siteKey(h.site), JSON.stringify(result.rejected
      ? { ...stats, rejected: stats.rejected + 1, lastRejectedAt: Date.now() } : { ...stats, held: stats.held + 1 }));
    return result;
  }

  private async remember(item: VaultItem, last: { outcome: NonNullable<GivenSignIn['lastUse']>['outcome']; why?: string }) {
    await this.deps.store.kvSet(resultKey(item.id), JSON.stringify({ at: Date.now(), ...last }));
  }
}
