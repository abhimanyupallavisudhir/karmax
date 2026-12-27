import { describe, expect, it } from 'vitest';
import { askTimeLimit, CODE_FIELD_MINUTES, looksLikeOneTimeCode, parseForm } from '../src/domain/message-forms.js';
import { louder, passedLoudness } from '../src/domain/ask-loudness.js';
import { platformToolHandlers, TOOL_SCHEMAS } from '../src/agent/tools.js';
import { approvedAccountFlow, FLOW_GAP_MS, FLOW_MAX_MS, intentKey, openAccountFlow } from '../src/platform/autonomy/intents.js';
import { Store } from '../src/store/db.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { DELEGATED_PROFILE } from '../src/platform/delegation.js';
import type { TaskView } from '../src/domain/types.js';

/**
 * Time-limited asks (wiki features/time-limited-asks; #1519, 2026-12-27): a
 * Google SMS code a sub-task asked for went to its parent agent, which passed
 * it on with no urgency; nothing rang, and each click in Google's
 * verification dialog then waited on its own approval card until the code
 * lapsed. Now a code (or any ask that lapses in minutes) goes straight to
 * the task's person at critical, an escalate passing one on keeps it loud, and
 * one Allow covers the rest of an account flow on that site.
 */

/** #1519's own form, word for word. */
const GOOGLE_CODE_ASK = 'You approved Submit, so Google has just texted a 6-digit code to **+44 7700 900000**. These codes expire after a few minutes.\n\n```form\n'
  + JSON.stringify({ title: 'Google verification code', fields: [
    { name: 'code', label: "6-digit code from Google's text to +44 7700 900000", type: 'text', placeholder: '123456' },
    { name: 'none', label: "No text arrived (I'll have Google resend it)", type: 'toggle', optional: true }] })
  + '\n```';

describe('one-time code fields', () => {
  it('reads a code field, by its type or by its words, and makes its form time-limited', () => {
    const typed = parseForm(JSON.stringify({ fields: [{ name: 'otp', type: 'code', label: 'Code' }] })).form!;
    expect(typed.fields[0]!.type).toBe('code');
    expect(typed.expiresInMinutes).toBe(CODE_FIELD_MINUTES);
    expect(parseForm(JSON.stringify({ fields: [{ name: 'x', type: 'one-time-code' }] })).form!.fields[0]!.type).toBe('code');
    // #1519 wrote type "text": its words make it a code.
    const google = parseForm(GOOGLE_CODE_ASK.split('```form\n')[1]!.split('\n```')[0]!).form!;
    expect(google.fields.map((field) => field.type)).toEqual(['code', 'toggle']);
    expect(google.expiresInMinutes).toBe(10);
    // The form's own limit wins, clipped to an hour.
    expect(parseForm(JSON.stringify({ expiresInMinutes: 5, fields: [{ name: 'code', type: 'code' }] })).form!.expiresInMinutes).toBe(5);
    expect(parseForm(JSON.stringify({ expiresInMinutes: 500, fields: [{ name: 'ok', options: ['Done'] }] })).form!.expiresInMinutes).toBe(60);
  });

  it('tells a one-time code from other codes', () => {
    for (const label of ['Verification code', 'SMS code', '6-digit code', 'Sign-in code from the e-mail', 'Authenticator code', 'OTP', 'Passcode', 'Security code we texted you', '2FA code'])
      expect(looksLikeOneTimeCode({ label }), label).toBe(true);
    for (const label of ['Zip code', 'Postal code', 'Promo code', 'Country code', 'Discount code', 'Code of conduct link', 'Company name'])
      expect(looksLikeOneTimeCode({ label }), label).toBe(false);
    expect(parseForm(JSON.stringify({ fields: [{ name: 'zip', label: 'Zip code' }] })).form!.expiresInMinutes).toBeUndefined();
  });

  it('a message is time-limited by its forms or an explicit limit', () => {
    expect(askTimeLimit(GOOGLE_CODE_ASK)).toBe(10);
    expect(askTimeLimit('Approve the phone prompt Google just showed you.', 3)).toBe(3);
    expect(askTimeLimit('Which database?\n\n```form\n{"options": ["Postgres", "SQLite"]}\n```')).toBeUndefined();
    expect(askTimeLimit('Plain question')).toBeUndefined();
  });
});

describe('passing an ask on keeps how loudly it was asked', () => {
  it('never quieter, and critical when time-limited', () => {
    expect(louder('normal', 'critical')).toBe('critical');
    expect(louder('critical', 'normal')).toBe('critical');
    expect(louder('high', undefined)).toBe('high');
    expect(passedLoudness({ urgency: 'high', headline: 'Send the code', detail: 'Which one?' })).toEqual({ urgency: 'high', headline: 'Send the code' });
    // An older wait recorded no urgency: its code form still makes it critical.
    expect(passedLoudness({ detail: GOOGLE_CODE_ASK })).toEqual({ urgency: 'critical' });
    expect(passedLoudness(undefined)).toEqual({});
  });
});

describe('pause: a time-limited ask goes to the person, critical, never through an agent', () => {
  const handlers = (special: string[] = ['@creator']) => {
    let waited: any;
    const h = platformToolHandlers({ handle: { kind: 'none' } } as any, { taskId: 'task_1', requestWait: async (wait: any) => { waited = wait; return {}; },
      platformRequest: async (method: string, url: string) => {
        if (method === 'GET' && url === '/api/agent/escalation-targets') return { users: [{ selector: 'user:ada' }], special: special.map((selector) => ({ selector })) };
        throw new Error(`unexpected ${method} ${url}`);
      } } as any);
    return { h, waited: () => waited };
  };

  it('#1519\'s pause: its code form names the person and rings critical', async () => {
    const { h, waited } = handlers();
    const said = await h.pause!({ needs_input: true, message: GOOGLE_CODE_ASK, headline: "Send Google's text code" });
    expect(waited().needsInput).toMatchObject({ audience: ['@creator'], urgency: 'critical', expiresInMinutes: 10, headline: "Send Google's text code" });
    expect(said).toMatch(/this task's person now, ringing critical \(time-limited: 10 min\)/);
  });

  it('expires_in_minutes without a form does the same; people it names are kept', async () => {
    const a = handlers();
    await a.h.pause!({ needs_input: true, message: 'Approve the prompt on your phone now.', expires_in_minutes: 3, urgency: 'normal' });
    expect(a.waited().needsInput).toMatchObject({ audience: ['@creator'], urgency: 'critical', expiresInMinutes: 3 });
    const b = handlers();
    await b.h.pause!({ needs_input: true, message: GOOGLE_CODE_ASK, audience: ['user:ada'] });
    expect(b.waited().needsInput).toMatchObject({ audience: ['user:ada'], urgency: 'critical' });
    expect(await b.h.pause!({ needs_input: true, message: 'x', expires_in_minutes: 0 })).toMatch(/expires_in_minutes must be/);
    expect(await b.h.pause!({ minutes: 5, expires_in_minutes: 5 })).toMatch(/apply only with needs_input/);
  });

  it('an ordinary ask keeps its ordinary route; a task acting for nobody keeps its route but rings critical', async () => {
    const a = handlers();
    await a.h.pause!({ needs_input: true, message: 'Which database?\n\n```form\n{"options": ["Postgres", "SQLite"]}\n```' });
    expect(a.waited().needsInput.audience).toBeUndefined();
    expect(a.waited().needsInput.urgency).toBeUndefined();
    const b = handlers([]);
    await b.h.pause!({ needs_input: true, message: GOOGLE_CODE_ASK });
    expect(b.waited().needsInput.audience).toBeUndefined();
    expect(b.waited().needsInput.urgency).toBe('critical');
  });

  it('pause and escalate_to_human say how to ask this way', () => {
    const expires = (tool: string) => (TOOL_SCHEMAS.find((candidate) => candidate.name === tool) as any).parameters.properties.expires_in_minutes;
    expect(expires('pause').description).toMatch(/one-time code.*critical.*"code"/si);
    // Described once (both count against Antigravity's tool budget, ANTIGRAVITY_TOOL_BYTES).
    expect(expires('escalate_to_human')).toEqual({ type: 'number', description: 'As on pause.' });
  });
});

describe('one Allow per account flow (person_browser)', () => {
  const kv = () => {
    const map = new Map<string, string>();
    return { map, kvGet: async (k: string) => map.get(k), kvSet: async (k: string, v: string) => { map.set(k, v); },
      kvDelete: async (k: string) => { map.delete(k); }, kvCompareAndSet: async (k: string, old: string | undefined, v: string) => {
        if (map.get(k) !== old) return false; map.set(k, v); return true; }, taskSpendRequests: async () => [] } as any;
  };

  it('covers the next steps on that site for that task while they follow within 15 minutes, an hour at most', async () => {
    const store = kv();
    const t0 = 1_000_000;
    expect(await approvedAccountFlow(store, 'ada', 'task_1', 'accounts.google.com', t0)).toBeUndefined();
    await openAccountFlow(store, 'ada', 'task_1', 'accounts.google.com', t0);
    expect(store.map.has(intentKey('ada', 'task_1', 'google.com', 'account'))).toBe(true);
    // #1519: the Confirm 11 minutes after the Allow, on the same registrable site.
    expect(await approvedAccountFlow(store, 'ada', 'task_1', 'google.com', t0 + 11 * 60_000)).toEqual({});
    // Not another task's, nor another site's.
    expect(await approvedAccountFlow(store, 'ada', 'task_2', 'google.com', t0 + 12 * 60_000)).toBeUndefined();
    expect(await approvedAccountFlow(store, 'ada', 'task_1', 'github.com', t0 + 12 * 60_000)).toBeUndefined();
    // Each step slides it, never past the hour.
    let at = t0 + 11 * 60_000;
    while (at + FLOW_GAP_MS - 1 < t0 + FLOW_MAX_MS) { at += FLOW_GAP_MS - 60_000; if (at - t0 < FLOW_MAX_MS) expect(await approvedAccountFlow(store, 'ada', 'task_1', 'google.com', at)).toEqual({}); }
    expect(await approvedAccountFlow(store, 'ada', 'task_1', 'google.com', t0 + FLOW_MAX_MS)).toBeUndefined();
    // A gap closes it: #1519's last click came 36 minutes later.
    await openAccountFlow(store, 'ada', 'task_1', 'google.com', t0);
    expect(await approvedAccountFlow(store, 'ada', 'task_1', 'google.com', t0 + 36 * 60_000)).toBeUndefined();
    expect(store.map.size).toBe(0);
  });
});

describe('escalate passes a sub-task\'s ask on as loud as it was asked (#1519)', () => {
  async function fixture() {
    const store = await Store.create(':memory:');
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    store.connectUserNames(() => [{ id: 'owner', name: 'Ada Owner' }]);
    const project = await store.createProject('Site', {}, organization.id);
    const authorization = await AuthorizationService.create(store);
    await authorization.bootstrapOrganizationOwner('system:test', 'owner', organization.id);
    await store.setOrganizationMembership(organization.id, 'dev', 'member');
    await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(project.id), profileId: 'developer' });
    await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope(organization.id), profileId: 'administrator' });
    const tokens = new TokenAuthority(store);
    const signals: Array<{ taskId: string; name: string; message: any }> = [];
    const client = { workflow: {
      getHandle: (id: string) => ({
        describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }),
        query: async (name: string) => { const view = name === 'view' ? (await store.getTask(id))?.lastView : undefined; if (!view) throw new Error('no live query'); return view; },
        signal: async (name: string, message: any) => { signals.push({ taskId: id, name, message }); },
        executeUpdate: async () => undefined, terminate: async () => undefined,
      }),
      start: async () => ({}),
    } } as any;
    const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization });
    const devCaps = await authorization.capabilities('user:dev', project.id, organization.id);
    const lead = await store.createTask({ projectId: project.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'dev' }, params: { prompt: 'lead', _authorization: { level: 'developer',
        scope: 'projects', projectIds: [project.id], organizationId: organization.id, capabilities: devCaps } } });
    const child = await store.createTask({ projectId: project.id, title: 'Web Store trader', workflow: 'software-dev', workflowVersion: '1.30.0',
      parentTaskId: lead.id, createdBy: { kind: 'task-agent', taskId: lead.id, role: 'do' }, params: { prompt: 'trader',
        _authorization: { profileId: DELEGATED_PROFILE, principal: `task:${lead.id}`, capabilities: devCaps } } });
    const save = (taskId: string, extra: Partial<TaskView> = {}) => store.saveView(taskId, { taskId, title: 'T', workflow: 'software-dev', stage: 'do',
      status: 'active', messages: [], actions: [], state: {}, updatedAt: 1, ...extra } as unknown as TaskView);
    await save(lead.id);
    const leadAgent = (await tokens.mint({ taskId: lead.id, profileId: 'do', role: 'do', principal: `task-agent:${lead.id}:do`,
      projectId: project.id, organizationId: organization.id, ceiling: [...devCaps, 'task:escalate'], grantorCaps: [...devCaps, 'task:escalate'] })).token;
    const escalated = async () => (await store.eventsOfType(child.id, 'task.escalated')).map((event) => event.payload);
    return { store, api, lead, child, save, leadAgent, escalated, signals };
  }

  it('a code the sub-task asked its parent for rings critical when the parent passes it on, whatever the parent said', async () => {
    const f = await fixture();
    await f.save(f.child.id, { status: 'waiting', waitingFor: { kind: 'parent', detail: GOOGLE_CODE_ASK, urgency: 'critical', headline: "Send Google's text code" } } as any);
    await f.api.escalateToHuman(f.leadAgent, { taskId: f.child.id, audience: ['user:dev'], message: 'Urgent, a few minutes: type the code into its form.' });
    expect(await f.escalated()).toEqual([expect.objectContaining({ urgency: 'critical', headline: "Send Google's text code", audience: ['user:dev'] })]);
    expect(f.signals.find((s) => s.taskId === f.child.id && s.name === 'reroute')?.message).toMatchObject({ audience: ['user:dev'] });
  });

  it('a high ask stays high; an older wait with no urgency recorded but a code form is critical', async () => {
    const f = await fixture();
    await f.save(f.child.id, { status: 'waiting', waitingFor: { kind: 'parent', detail: 'Which plan should I buy?', urgency: 'high' } } as any);
    await f.api.escalateToHuman(f.leadAgent, { taskId: f.child.id, audience: ['user:dev'], message: 'Your call.', urgency: 'low' });
    expect((await f.escalated()).at(-1)).toMatchObject({ urgency: 'high' });
    await f.save(f.child.id, { status: 'waiting', waitingFor: { kind: 'parent', detail: GOOGLE_CODE_ASK } } as any);
    await f.api.escalateToHuman(f.leadAgent, { taskId: f.child.id, audience: ['user:dev'], message: 'Please send it.' });
    expect((await f.escalated()).at(-1)).toMatchObject({ urgency: 'critical' });
  });

  it('escalate_to_human of the task\'s own time-limited question rings critical', async () => {
    const f = await fixture();
    const childAgent = (await new TokenAuthority(f.store).mint({ taskId: f.child.id, profileId: 'do', role: 'do', principal: `task-agent:${f.child.id}:do`,
      projectId: f.child.projectId, organizationId: (await f.store.getProject(f.child.projectId))!.organizationId!, ceiling: ['task:escalate', 'project:read'], grantorCaps: ['task:escalate', 'project:read'] })).token;
    await f.save(f.child.id, { status: 'waiting', waitingFor: { kind: 'human', audience: ['user:dev'], detail: 'earlier' } } as any);
    await f.api.escalateToHuman(childAgent, { audience: ['user:dev'], message: 'Approve the prompt on your phone.', expiresInMinutes: 3 });
    expect((await f.escalated()).at(-1)).toMatchObject({ urgency: 'critical' });
    await expect(f.api.escalateToHuman(childAgent, { audience: ['user:dev'], message: 'x', expiresInMinutes: 'soon' })).rejects.toThrow(/expires_in_minutes/);
  });
});
