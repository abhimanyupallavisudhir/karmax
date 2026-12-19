import type { HostedGateway } from './browser.js';
import { CEO_KEY } from '../../src/domain/coordinator.js';

/**
 * An Inbox shaped like the owner's on tavya.io on 15 Dec 2026 (#1495, read on
 * production): a person with a global grant who reaches every organization,
 * where every organization's CEO is a draft the platform made and a few are
 * started. They hold three drafts of their own and a handful of real asks, and
 * the operator notices (sign-ins, service limits) carry the made-up task ids
 * production gives them. Before #1495 this Inbox listed 42 rows, 33 of them
 * drafts, and none of the notices. Since #1520 his own drafts are back, after
 * everything that asks him; the CEO drafts are still none of his.
 */
export interface OwnerInbox {
  owner: { id: string; email: string };
  password: string;
  organization: { id: string; slug: string };
  /** The rows the Inbox should list, most urgent first, then newest; then his drafts, newest first (#1520). */
  expected: Array<{ kind: 'task' | 'notice' | 'draft'; id: string; label: string; urgency: string }>;
  drafts: string[];
  ceos: string[];
}

export async function seedOwnerInbox(g: HostedGateway, options: { organizations?: number; started?: number } = {}): Promise<OwnerInbox> {
  const { organizations = 33, started = 5 } = options;
  const password = 'owner inbox password 1495';
  const { user: owner, organization } = await g.owner({ name: 'Abhi Owner', email: 'owner@example.test', password, organization: 'Abhi' });
  await g.authorization.grant('system:test', { principalId: `user:${owner.id}`, scopeKey: 'global', profileId: 'god' });
  const store = g.store;
  const now = Date.now();
  const minutes = (n: number) => now - n * 60_000;
  const task = (projectId: string, title: string, params: Record<string, unknown>, createdBy: unknown) =>
    store.createTask({ projectId, title, workflow: 'software-dev', workflowVersion: '1', params: { prompt: title, ...params }, createdBy } as any);
  // A task's status changed when it came to wait on the person (`at`), as on production.
  const view = async (id: string, title: string, stage: string, status: string, waitingFor?: object, at = now) => {
    await store.saveView(id, { taskId: id, title, workflow: 'software-dev', stage, status, waitingFor, messages: [], actions: [], state: {}, updatedAt: at,
    } as any, undefined, undefined, undefined, { lifecycleEvent: false });
    await (store as any).db.prepare('UPDATE tasks SET statusChangedAt=? WHERE id=?').run(at, id);
  };

  // Every organization's CEO: a draft the platform made in its CEO project; some started.
  const ceos: string[] = [];
  const ceoOf = async (organizationId: string, ownerId: string, startedCeo: boolean) => {
    const { project } = await store.ensureOrganizationCoordinatorProject(organizationId);
    const ceo = await task(project.id, 'CEO', { draft: !startedCeo, coordinator: { wakeHours: 24 },
      _authorization: { principal: 'system:ceo' } }, { kind: 'user', userId: ownerId });
    if (startedCeo) await view(ceo.id, ceo.title, 'do', 'waiting', { kind: 'timer' }, minutes(5 * 60));
    await store.kvSet(CEO_KEY(project.id), ceo.id);
    ceos.push(ceo.id);
  };
  await ceoOf(organization.id, owner.id, true);
  for (let i = 1; i <= organizations; i++) {
    const other = await store.createOrganization({ name: `Customer ${String(i).padStart(2, '0')}`, ownerUserId: `customer-${i}` });
    await g.authorization.bootstrapOrganizationOwner('system:test', `customer-${i}`, other.id);
    await ceoOf(other.id, `customer-${i}`, i < started);
  }

  const tavya = await store.createProject('tavya', {}, organization.id);
  const marketgrad = await store.createProject('marketgrad', {}, organization.id);
  const arena = await store.createProject('so-arena', {}, organization.id);
  const mine = { kind: 'user', userId: owner.id };
  const drafts = [
    await task(marketgrad.id, 'Weekly market summary', { draft: true }, mine),
    await task(arena.id, 'Leaderboard for season 2', { draft: true }, mine),
    await task(tavya.id, 'Try the new voice input', { draft: true }, mine),
  ].map((t) => t.id);

  // Real asks. A Review with Needs-you steps, two more Reviews and a question (normal)…
  const review = async (title: string, at: number) => {
    const t = await task(tavya.id, title, {}, mine);
    await view(t.id, title, 'review', 'waiting', { kind: 'human' }, at);
    await store.appendEvent({ taskId: t.id, type: 'task.review-requested', ts: at, payload: {} });
    return t;
  };
  const video = await review('Apart from the video, what else should we promote?', minutes(30));
  await store.changeTodo(video.id, 'you-1', () => ({ id: 'you-1', title: 'Record a 30-second walkthrough', section: 'you', owner: 'you',
    done: false, createdBy: 'agent', createdAt: minutes(30), updatedAt: minutes(30), changedAt: minutes(30) } as any));
  const views = await review('Public view-only organizations and projects', minutes(16 * 60));
  const promotion = await review('The promotion and business side', minutes(8 * 24 * 60));
  const question = await task(tavya.id, "Google's account verification is done. What next?", {}, mine);
  await view(question.id, question.title, 'do', 'waiting', { kind: 'human' }, minutes(12 * 24 * 60));
  await store.appendEvent({ taskId: question.id, type: 'task.escalated', ts: minutes(12 * 24 * 60),
    payload: { audience: ['@creator'], detail: 'Which store listing do you want first?' } });
  // …and, newest, a critical ask from a task another task's agent made, to its @creator (as #1456's were).
  const coordinator = ceos[0]!;
  const asking = await task(tavya.id, 'Publish the browser extension on the Chrome Web Store', {}, { kind: 'task-agent', taskId: coordinator, role: 'do' });
  // Its wait carries the ask's urgency, as escalate_to_human's does (agent-wait.ts).
  await view(asking.id, asking.title, 'do', 'waiting', { kind: 'human', urgency: 'critical' }, minutes(2));
  await store.appendEvent({ taskId: asking.id, type: 'task.escalated', ts: minutes(2),
    payload: { audience: ['@creator'], detail: 'Google texted a 6-digit code: reply with it now', urgency: 'critical' } });

  // Operator notices, as production stores them: made-up task ids, a subject, no task.
  await store.syncCredentialInbox(organization.id, [owner.id], [{ kind: 'credential', credentialKey: `login:${organization.id}:claude:manyu`,
    provider: 'claude', account: 'manyu', reason: 'signed-out', expiresAt: minutes(60) }], minutes(60));
  await store.syncServiceLimitInbox([
    { userId: owner.id, organizationId: organization.id, key: 'cloudflare-r2.storage:95:2026-12-15', urgency: 'critical', deliver: false,
      subject: { service: 'cloudflare-r2', serviceName: 'Cloudflare R2', meter: 'cloudflare-r2.storage', label: 'Storage', level: 95, used: 2.09e12, limit: 2.2e12, unit: 'bytes' } },
    { userId: owner.id, organizationId: organization.id, key: 'e2b.sandboxes:80:2026-12', urgency: 'high', deliver: false,
      subject: { service: 'e2b', serviceName: 'E2B', meter: 'e2b.sandboxes', label: 'Sandboxes', level: 80, used: 16, limit: 20, unit: 'count' } },
  ], minutes(3 * 60));
  const inbox = await store.listInbox(owner.id, organization.id);
  const noticeId = (taskId: string) => inbox.find((item) => item.taskId === taskId)!.id;

  return {
    owner, password, organization: { id: organization.id, slug: organization.slug }, drafts, ceos,
    expected: [
      { kind: 'task', id: asking.id, label: 'Needs you: an answer', urgency: 'critical' },
      { kind: 'notice', id: noticeId(`credential:login:${organization.id}:claude:manyu`), label: 'Signed out — sign in again', urgency: 'critical' },
      { kind: 'notice', id: noticeId('service-limit:cloudflare-r2.storage:95:2026-12-15'), label: 'Cloudflare R2 at 95% of its limit — upgrade now', urgency: 'critical' },
      { kind: 'notice', id: noticeId('service-limit:e2b.sandboxes:80:2026-12'), label: 'E2B at 80% of its limit', urgency: 'high' },
      { kind: 'task', id: video.id, label: 'Needs you: review', urgency: 'normal' },
      { kind: 'task', id: views.id, label: 'Needs you: review', urgency: 'normal' },
      { kind: 'task', id: promotion.id, label: 'Needs you: review', urgency: 'normal' },
      { kind: 'task', id: question.id, label: 'Needs you: an answer', urgency: 'normal' },
      ...[...drafts].reverse().map((id) => ({ kind: 'draft' as const, id, label: 'Draft', urgency: 'normal' })),
    ],
  };
}
