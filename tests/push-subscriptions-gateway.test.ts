import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { roleCeiling } from '../src/contrib/manifests.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Gateway, routeCapability } from '../src/gateway/server.js';
import { PLATFORM_API_CATALOG } from '../src/platform/catalog.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { Store } from '../src/store/db.js';
import { Overlays } from '../src/store/overlays.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { WorldRegistry } from '../src/world/registry.js';
import { generateVapidKeys } from '../src/collaboration/web-push.js';
import crypto from 'node:crypto';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { Vault } from '../src/autonomy/vault.js';
import { NativePush } from '../src/collaboration/native-push.js';

/**
 * A person's push subscriptions (wiki features/push-and-voice): one per device,
 * theirs alone — nobody else lists, removes or takes over their devices — and
 * the installation's VAPID public key for the browser to subscribe with.
 */
describe('push subscriptions through the gateway', () => {
  let home: string;
  let store: Store;
  let base: string;
  let close: () => Promise<void>;
  const tokens = new TokenAuthority();
  const vapid = generateVapidKeys();
  const tokenFor: Record<string, string> = {};
  const call = async (who: string, method: string, route: string, body?: unknown) => {
    const response = await fetch(`${base}${route}`, { method, headers: { authorization: `Bearer ${tokenFor[who]}`, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  // The installation's Firebase key, and Google's token endpoint accepting it (wiki features/phone-apps).
  const firebaseKey = JSON.stringify({ type: 'service_account', project_id: 'tavya-push', client_email: 'push@tavya-push.iam.gserviceaccount.com',
    private_key: crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() });
  const googleFetch = (async () => Response.json({ access_token: 'ya29.t', expires_in: 3600 })) as unknown as typeof fetch;
  let nativePush: NativePush;
  const keys = { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' };

  /** A token that speaks for `userId`: an agent acting under that person's delegation. */
  async function personToken(userId: string, organizationId: string): Promise<string> {
    const human = await tokens.mintPrincipal(`user:${userId}`, ['*'], undefined, undefined, organizationId);
    const delegation = (await tokens.delegateHuman(human.token, { taskId: `t-${userId}`, organizationId }))!;
    return (await tokens.mint({ taskId: `t-${userId}`, principal: `task:t-${userId}`, profileId: 'member', organizationId,
      delegationId: delegation.id, ceiling: roleCeiling('do'), grantorCaps: ['*'] })).token;
  }

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-push-'));
    fs.copyFileSync(new URL('../web/index.html', import.meta.url), path.join(home, 'index.html'));
    store = await Store.create(':memory:');
    nativePush = new NativePush({ broker: new CredentialBroker(new Vault(path.join(home, 'vault'))), fetcher: googleFetch });
    const gateway = await Gateway.create({
      store, bus: new KarmaxBus(), tokens, contributions: new ContributionRegistry(), overlays: new Overlays(),
      client: {} as any, api: {} as any, taskQueue: 'test', staticDir: home,
      agentInfo: { provider: 'mock', reason: 'push test' }, worlds: new WorldRegistry(),
      pushKeys: async () => vapid, nativePush, deliveryChannels: ['browser', 'push'],
      pushTest: async (userId: string) => (await store.listPushSubscriptions(userId)).map((device) =>
        ({ deviceId: device.id, kind: device.kind, label: device.label, service: 'fcm.googleapis.com', outcome: 'accepted', status: 201 })),
    } as any);
    const running = await gateway.listen(await findFreePortFrom(48_700));
    base = running.url;
    close = running.close;
    const org = await store.createOrganization({ name: 'Team', ownerUserId: 'alice' });
    await store.setOrganizationMembership(org.id, 'bob', 'member');
    tokenFor.alice = await personToken('alice', org.id);
    tokenFor.bob = await personToken('bob', org.id);
    tokenFor.robot = (await tokens.mintPrincipal('system:robot', ['*'])).token;
  }, 30_000);

  afterAll(async () => {
    await close?.();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('is self-service, listed for agents', () => {
    for (const [method, route] of [['GET', '/api/push/key'], ['GET', '/api/user/push-subscriptions'],
      ['POST', '/api/user/push-subscriptions'], ['DELETE', '/api/user/push-subscriptions/x']])
      expect(routeCapability(method!, route!), `${method} ${route}`).toBe('none');
    expect(PLATFORM_API_CATALOG.identityRequirements.humanSubject).toContain('GET|POST|DELETE /api/user/push-subscriptions');
    expect(PLATFORM_API_CATALOG.operations.some((entry: string) => entry.startsWith('GET /api/push/key'))).toBe(true);
  });

  it('serves the installation\'s VAPID public key, never the private one', async () => {
    const answer = await call('alice', 'GET', '/api/push/key');
    expect(answer).toEqual({ status: 200, body: { publicKey: vapid.publicKey } });
    expect(JSON.stringify(answer.body)).not.toContain(vapid.privateKey);
  });

  it('keeps each person\'s devices to themselves', async () => {
    const added = await call('alice', 'POST', '/api/user/push-subscriptions',
      { endpoint: 'https://fcm.googleapis.com/fcm/send/alice-phone', keys, label: 'Chrome on Android' });
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({ id: expect.any(String), endpoint: 'https://fcm.googleapis.com/fcm/send/alice-phone', label: 'Chrome on Android' });
    // The keys are the browser's secret with the server; they are not read back.
    expect(added.body.keys).toBeUndefined();
    expect((await call('bob', 'POST', '/api/user/push-subscriptions',
      { endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/bob', keys })).status).toBe(200);

    const alices = await call('alice', 'GET', '/api/user/push-subscriptions');
    expect(alices.body.map((entry: any) => entry.label)).toEqual(['Chrome on Android']);
    const bobs = await call('bob', 'GET', '/api/user/push-subscriptions');
    expect(bobs.body).toHaveLength(1);

    // Bob cannot remove Alice's device; Alice can.
    expect((await call('bob', 'DELETE', `/api/user/push-subscriptions/${added.body.id}`)).status).toBe(404);
    expect((await call('alice', 'GET', '/api/user/push-subscriptions')).body).toHaveLength(1);
    expect((await call('alice', 'DELETE', `/api/user/push-subscriptions/${added.body.id}`)).status).toBe(200);
    expect((await call('alice', 'GET', '/api/user/push-subscriptions')).body).toEqual([]);
    expect((await call('bob', 'GET', '/api/user/push-subscriptions')).body).toHaveLength(1);
  });

  // #1494: what each push service answered, and a test alert people send themselves.
  it('shows each person their own push log and sends their own test alert', async () => {
    for (const [method, route] of [['GET', '/api/user/push-sends'], ['POST', '/api/user/push-test']])
      expect(routeCapability(method!, route!), `${method} ${route}`).toBe('none');
    expect(PLATFORM_API_CATALOG.identityRequirements.humanSubject).toContain('POST /api/user/push-test');
    expect(await call('alice', 'POST', '/api/user/push-test')).toEqual({ status: 409, body: { error: expect.stringMatching(/No device of yours has notifications on/) } });
    const device = (await call('alice', 'POST', '/api/user/push-subscriptions',
      { endpoint: 'https://fcm.googleapis.com/fcm/send/alice-laptop', keys, label: 'Chrome on Linux' })).body;
    await store.recordPushSends('alice', [{ deviceId: device.id, kind: 'web', service: 'fcm.googleapis.com', outcome: 'accepted', status: 201 }],
      { at: Date.now(), inboxId: 'inbox_1', taskId: 'task_1' });
    expect((await call('alice', 'POST', '/api/user/push-test', { urgency: 'urgent' })).status).toBe(400);
    const tested = await call('alice', 'POST', '/api/user/push-test', { urgency: 'high' });
    expect(tested).toEqual({ status: 200, body: { sent: [expect.objectContaining({ deviceId: device.id, label: 'Chrome on Linux', outcome: 'accepted' })] } });
    const log = await call('alice', 'GET', `/api/user/push-sends?device=${device.id}`);
    expect(log.body).toEqual([expect.objectContaining({ deviceId: device.id, service: 'fcm.googleapis.com', outcome: 'accepted', status: 201, taskId: 'task_1' })]);
    expect((await call('alice', 'GET', '/api/user/push-subscriptions')).body.find((entry: any) => entry.id === device.id).lastSend)
      .toMatchObject({ outcome: 'accepted', status: 201 });
    expect((await call('bob', 'GET', '/api/user/push-sends')).body).toEqual([]);
    expect((await call('robot', 'GET', '/api/user/push-sends')).status).toBe(403);
    expect((await call('robot', 'POST', '/api/user/push-test')).status).toBe(403);
    expect((await call('alice', 'DELETE', `/api/user/push-subscriptions/${device.id}`)).status).toBe(200);
  });

  // #1546: what a device should still show, and the taps and swipes its service worker reports.
  it('tells a person\'s devices which notifications still stand, and keeps their taps and dismissals', async () => {
    for (const [method, route] of [['GET', '/api/push/open-tags'], ['POST', '/api/push/events']])
      expect(routeCapability(method!, route!), `${method} ${route}`).toBe('none');
    const org = (await store.listOrganizations('alice'))[0]!;
    const project = await store.createProject('Tags', {}, org.id);
    const task = await store.createTask({ projectId: project.id, title: 'Tagged', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'alice' } });
    await store.appendEvent({ taskId: task.id, type: 'credential.approval-requested', ts: Date.now(), payload: { urgency: 'high' } });
    expect((await call('alice', 'GET', '/api/push/open-tags')).body).toEqual({ tags: [`tavya:${task.id}`] });
    expect((await call('bob', 'GET', '/api/push/open-tags')).body.tags).not.toContain(`tavya:${task.id}`);
    expect((await call('robot', 'GET', '/api/push/open-tags')).status).toBe(403);
    // The console's popup says the same as the push, under the same tag.
    const listed = (await call('alice', 'GET', `/api/inbox?organizationId=${org.id}`)).body;
    const row = (listed.items ?? listed).find((item: any) => item.taskId === task.id);
    expect(row.alert).toMatchObject({ title: expect.stringMatching(/^Approve .+ for #\d+$/), body: 'Tagged', tag: `tavya:${task.id}` });

    const device = (await call('alice', 'POST', '/api/user/push-subscriptions',
      { endpoint: 'https://fcm.googleapis.com/fcm/send/alice-tags', keys, label: 'Chrome on Android' })).body;
    await store.recordPushSends('alice', [{ id: 'pushsend_tap', deviceId: device.id, kind: 'web', service: 'fcm.googleapis.com', outcome: 'accepted', status: 201 }],
      { at: Date.now(), taskId: task.id, tag: `tavya:${task.id}`, urgency: 'high', kind: 'ring' });
    expect((await call('alice', 'POST', '/api/push/events', { id: 'pushsend_tap', event: 'clicked' })).status).toBe(400);
    expect((await call('bob', 'POST', '/api/push/events', { id: 'pushsend_tap', event: 'opened' })).body).toEqual({ recorded: false });
    expect((await call('alice', 'POST', '/api/push/events', { id: 'pushsend_tap', event: 'opened' })).body).toEqual({ recorded: true });
    const log = (await call('alice', 'GET', `/api/user/push-sends?device=${device.id}`)).body;
    expect(log[0]).toMatchObject({ id: 'pushsend_tap', kind: 'ring', tag: `tavya:${task.id}`, openedAt: expect.any(Number) });
    expect((await call('alice', 'DELETE', `/api/user/push-subscriptions/${device.id}`)).status).toBe(200);
  });

  it('needs a person, and a real push service endpoint with well-formed keys', async () => {
    expect((await call('robot', 'GET', '/api/user/push-subscriptions')).status).toBe(403);
    expect((await call('robot', 'POST', '/api/user/push-subscriptions',
      { endpoint: 'https://fcm.googleapis.com/fcm/send/robot', keys })).status).toBe(403);
    for (const body of [{ endpoint: 'https://169.254.169.254/latest/meta-data', keys },
      { endpoint: 'http://fcm.googleapis.com/fcm/send/x', keys },
      { endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys: { p256dh: 'short', auth: keys.auth } },
      { endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys: { p256dh: keys.p256dh, auth: 'AAAA' } },
      { endpoint: 'https://fcm.googleapis.com/fcm/send/x' }])
      expect((await call('alice', 'POST', '/api/user/push-subscriptions', body)).status, JSON.stringify(body)).toBe(400);
  });

  it('stores push urgencies beside email urgencies', async () => {
    const org = (await store.listOrganizations('alice'))[0]!;
    const saved = await call('alice', 'PUT', `/api/inbox/preferences?organizationId=${org.id}`,
      { browser: true, email: false, slack: false, routine: true, pushUrgencies: { low: false, normal: true, high: true, critical: true } });
    expect(saved.status).toBe(200);
    expect(saved.body.pushUrgencies).toEqual({ low: false, normal: true, high: true, critical: true });
    expect((await call('alice', 'PUT', `/api/inbox/preferences?organizationId=${org.id}`, { pushUrgencies: { urgent: true } })).status).toBe(400);
    // Quiet hours: on unless turned off (#1546).
    expect(saved.body.quietHours).toBe(true);
    const quiet = await call('alice', 'PUT', `/api/inbox/preferences?organizationId=${org.id}`, { quietHours: false });
    expect(quiet.body).toMatchObject({ quietHours: false, pushUrgencies: { normal: true } });
    expect((await call('alice', 'PUT', `/api/inbox/preferences?organizationId=${org.id}`, { quietHours: 'yes' })).status).toBe(400);
    expect((await call('alice', 'PUT', `/api/inbox/preferences?organizationId=${org.id}`, { quietHours: true })).body.quietHours).toBe(true);
  });

  // #1673: an open page posts no notification of its own; in sight, it shows an in-app banner in place of
  // the ring the server holds, for the asks at the person's Notify levels, which the server marks.
  it('marks each unread inbox row at one of the person\'s Notify levels', async () => {
    const org = (await store.listOrganizations('alice'))[0]!;
    await store.setOrganizationMembership(org.id, 'erin', 'member');
    tokenFor.erin = await personToken('erin', org.id);
    const project = await store.createProject('Notify', {}, org.id);
    const asks: Record<string, string> = {};
    for (const urgency of ['low', 'normal', 'high', 'critical']) {
      const task = await store.createTask({ projectId: project.id, title: `A ${urgency} ask`, workflow: 'software-dev',
        workflowVersion: '1.0.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'erin' } });
      await store.appendEvent({ taskId: task.id, type: 'task.mentioned', ts: Date.now(),
        payload: { recipients: ['@creator'], by: 'do', text: `Answer this ${urgency} one`, urgency } });
      asks[task.id] = urgency;
    }
    const notified = async () => Object.fromEntries((await call('erin', 'GET', `/api/inbox?organizationId=${org.id}`)).body
      .filter((item: any) => asks[item.taskId]).map((item: any) => [asks[item.taskId], item.notify === true]));
    // The defaults: critical and high.
    expect(await notified()).toEqual({ low: false, normal: false, high: true, critical: true });
    await call('erin', 'PUT', `/api/inbox/preferences?organizationId=${org.id}`, { pushUrgencies: { normal: true, high: false } });
    expect(await notified()).toEqual({ low: false, normal: true, high: false, critical: true });
    // Read: nothing more to notify about.
    const rows = (await call('erin', 'GET', `/api/inbox?organizationId=${org.id}`)).body.filter((item: any) => asks[item.taskId]);
    await call('erin', 'PATCH', `/api/inbox?organizationId=${org.id}`, { ids: rows.map((item: any) => item.id) });
    expect(await notified()).toEqual({ low: false, normal: false, high: false, critical: false });
  });

  // #1456: a critical ask that could ring nothing is told to the person once,
  // until they dismiss it or a device of theirs gets push.
  it('tells a person once that an urgent ask could not alert them', async () => {
    const org = (await store.listOrganizations('alice'))[0]!;
    const route = `/api/inbox/unalerted?organizationId=${org.id}`;
    // Carol has no device (Bob has one from above).
    await store.setOrganizationMembership(org.id, 'carol', 'member');
    tokenFor.carol = await personToken('carol', org.id);
    // Self-service (#1596): it reads and dismisses only the caller's own note, so it needs no inbox grant.
    // As inbox:read it was refused to the console of everyone but an installation admin (asked without
    // an organization, the grant is checked installation-wide): 47 refusals in a week, 3 people.
    expect(routeCapability('GET', '/api/inbox/unalerted')).toBe('none');
    expect(routeCapability('DELETE', '/api/inbox/unalerted')).toBe('none');
    expect(await call('carol', 'GET', route)).toEqual({ status: 200, body: { missed: null } });
    expect((await call('bob', 'GET', route)).body).toEqual({ missed: null });
    const project = await store.createProject('Alerts', {}, org.id);
    const task = await store.createTask({ projectId: project.id, title: 'Verify the phone', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'carol' } });
    await store.appendEvent({ taskId: task.id, type: 'task.mentioned', ts: Date.now(),
      payload: { recipients: ['@creator'], by: 'do', text: 'Open the link now', urgency: 'critical' } });
    const shown = await call('carol', 'GET', route);
    expect(shown.body.missed).toMatchObject({ urgency: 'critical', taskId: task.id, organizationId: org.id,
      task: { id: task.id, title: 'Verify the phone' } });
    // Without an organization: whichever of theirs has one.
    expect((await call('carol', 'GET', '/api/inbox/unalerted')).body.missed).toMatchObject({ taskId: task.id, organizationId: org.id });
    // …also for a session that holds no inbox grant at all, as a member's console asks it at boot.
    const bare = await tokens.mintPrincipal('user:carol', ['task:read'] as any, undefined, undefined, org.id);
    const delegation = (await tokens.delegateHuman(bare.token, { taskId: 't-carol-bare', organizationId: org.id }))!;
    tokenFor.carolBare = (await tokens.mint({ taskId: 't-carol-bare', principal: 'task:t-carol-bare', profileId: 'member', organizationId: org.id,
      delegationId: delegation.id, ceiling: ['task:read'] as any, grantorCaps: ['task:read'] as any })).token;
    expect(await call('carolBare', 'GET', '/api/inbox/unalerted')).toMatchObject({ status: 200, body: { missed: { taskId: task.id } } });
    // An organization not hers is not found, read or dismissed.
    const elsewhere = await store.createOrganization({ name: 'Elsewhere', ownerUserId: 'dave' });
    expect((await call('carol', 'GET', `/api/inbox/unalerted?organizationId=${elsewhere.id}`)).status).toBe(404);
    expect((await call('carol', 'DELETE', `/api/inbox/unalerted?organizationId=${elsewhere.id}`)).status).toBe(404);
    expect((await call('carol', 'DELETE', '/api/inbox/unalerted')).status).toBe(400);
    // Only theirs, and only a person's.
    expect((await call('alice', 'GET', route)).body).toEqual({ missed: null });
    expect((await call('robot', 'GET', route)).status).toBe(403);
    expect(await call('carol', 'DELETE', route)).toEqual({ status: 200, body: { missed: null } });
    expect((await call('carol', 'GET', route)).body).toEqual({ missed: null });
    expect(PLATFORM_API_CATALOG.identityRequirements.humanSubject).toContain('GET|DELETE /api/inbox/unalerted');
  });

  it('registers a phone app only once the installation has a Firebase key, and never reads its token back', async () => {
    const meta = async () => ((await (await fetch(`${base}/api/meta`)).json()) as { nativePush?: boolean }).nativePush;
    const phone = { kind: 'fcm', token: 'f'.repeat(40) + ':APA91b-alice', platform: 'android', label: 'tavya on Android' };
    expect(await meta()).toBe(false);
    expect((await call('alice', 'POST', '/api/user/push-subscriptions', phone)).status).toBe(409);

    // An installation operator sets the key (this test's people hold every capability, so the binding is checked directly).
    expect(routeCapability('PUT', '/api/settings/native-push')).toBe('settings:write');
    expect(routeCapability('GET', '/api/settings/native-push')).toBe('settings:read');
    expect((await call('robot', 'PUT', '/api/settings/native-push', { serviceAccount: '{"type":"service_account"}' })).status).toBe(400);
    const saved = await call('robot', 'PUT', '/api/settings/native-push', { serviceAccount: firebaseKey });
    expect(saved).toEqual({ status: 200, body: { configured: true, projectId: 'tavya-push', clientEmail: 'push@tavya-push.iam.gserviceaccount.com' } });
    expect(JSON.stringify((await call('robot', 'GET', '/api/settings/native-push')).body)).not.toContain('PRIVATE KEY');
    expect(await meta()).toBe(true);

    const added = await call('alice', 'POST', '/api/user/push-subscriptions', phone);
    expect(added.status).toBe(200);
    expect(added.body).toEqual({ id: expect.any(String), kind: 'fcm', platform: 'android', label: 'tavya on Android', createdAt: expect.any(Number) });
    for (const body of [{ ...phone, token: 'short' }, { ...phone, platform: 'windows' }, { ...phone, kind: 'carrier-pigeon' }])
      expect((await call('alice', 'POST', '/api/user/push-subscriptions', body)).status, JSON.stringify(body)).toBe(400);

    // Its token rotated: the new one replaces the old row, still Alice's alone.
    const rotated = await call('alice', 'POST', '/api/user/push-subscriptions', { ...phone, token: 'g'.repeat(40), replaces: added.body.id });
    const alices = (await call('alice', 'GET', '/api/user/push-subscriptions')).body;
    expect(alices.filter((device: any) => device.kind === 'fcm').map((device: any) => device.id)).toEqual([rotated.body.id]);
    expect(JSON.stringify(alices)).not.toContain('g'.repeat(40));
    expect((await call('bob', 'GET', '/api/user/push-subscriptions')).body.some((device: any) => device.kind === 'fcm')).toBe(false);
    expect((await call('bob', 'DELETE', `/api/user/push-subscriptions/${rotated.body.id}`)).status).toBe(404);

    // An app that draws an ask's answers as buttons says so (#1852); said once, a later registration that does not say keeps it.
    expect((await call('alice', 'POST', '/api/user/push-subscriptions', { ...phone, token: 'g'.repeat(40), answers: 'yes' })).status).toBe(400);
    await call('alice', 'POST', '/api/user/push-subscriptions', { ...phone, token: 'g'.repeat(40), answers: true });
    const answering = async () => (await store.listPushSubscriptions('alice')).find((device) => device.kind === 'fcm' && device.token === 'g'.repeat(40));
    expect(await answering()).toMatchObject({ answers: true });
    await call('alice', 'POST', '/api/user/push-subscriptions', { ...phone, token: 'g'.repeat(40) });
    expect(await answering()).toMatchObject({ answers: true });
    expect((await call('alice', 'GET', '/api/user/push-subscriptions')).body.find((device: any) => device.kind === 'fcm')).toMatchObject({ answers: true });

    // A phone app holding several accounts registers its one token for each, alongside the others (wiki features/apps-multi-account).
    const shared = { ...phone, token: 'h'.repeat(40), alongside: true };
    expect((await call('alice', 'POST', '/api/user/push-subscriptions', { ...shared, alongside: 'yes' })).status).toBe(400);
    const aliceRow = await call('alice', 'POST', '/api/user/push-subscriptions', shared);
    const bobRow = await call('bob', 'POST', '/api/user/push-subscriptions', shared);
    expect([aliceRow.status, bobRow.status]).toEqual([200, 200]);
    expect(aliceRow.body.id).not.toBe(bobRow.body.id);
    expect(JSON.stringify([aliceRow.body, bobRow.body])).not.toMatch(/h{40}|signIn/);
    expect((await call('alice', 'GET', '/api/user/push-subscriptions')).body.map((device: any) => device.id)).toContain(aliceRow.body.id);
    expect((await call('bob', 'GET', '/api/user/push-subscriptions')).body.map((device: any) => device.id)).toContain(bobRow.body.id);
    expect((await call('bob', 'DELETE', `/api/user/push-subscriptions/${bobRow.body.id}`)).status).toBe(200);
    expect((await call('alice', 'GET', '/api/user/push-subscriptions')).body.map((device: any) => device.id)).toContain(aliceRow.body.id);

    // Removing the key: the app's switch goes away, registration is refused again.
    expect((await call('robot', 'DELETE', '/api/settings/native-push')).body).toEqual({ configured: false });
    expect(await meta()).toBe(false);
    expect((await call('alice', 'POST', '/api/user/push-subscriptions', phone)).status).toBe(409);
  });
});
