import fs from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const app = fs.readFileSync('web/app.js', 'utf8');
const context = vm.createContext({
  S: { user: { id: 'approver' }, projects: [] }, esc: String,
  credentialRequestTaskLink: () => 'Task', authorizationSummary: () => 'Developer',
  credentialRequestBindings: new Map(), globalRoute: () => '/settings', siteNameMarkup: () => 'tavya', policyTip: () => '',
  connectionAccountNames: () => [],
});
const slice = (from: string, to: string) => {
  const start = app.indexOf(from);
  vm.runInContext(app.slice(start, app.indexOf(to, start)), context);
};
// The approver's budget pill beside "Decided by" (approvalPrincipal, approvalPillSlot), as on the page.
slice('const APPROVAL_PRINCIPAL =', 'function approvalOrg(');
slice('function decidedByHtml(', 'function wireAuthorizationRequestActions(');
slice('const CONNECTION_DECIDER_WHY', '/** Distinct names for a person');
slice('function approvalHistoryLink(', '// The shell, last in the rail');
slice('function heldOnly(', 'const AUTHORIZER_DECIDING_TIP');
slice('function inboxEventChanges(', 'let inboxRefreshTimer');

const IGNORE = 'aria-label="Ignore request"';

describe('ignored approval rows', () => {
  it('refreshes notifications when another browser ignores a request', () => {
    for (const type of ['permission.approval-dismissed', 'authorization.approval-dismissed',
      'credential.approval-dismissed', 'connection.dismissed'])
      expect(context.inboxEventChanges({ type })).toBe(true);
  });

  it.each(['permission', 'authorization'])('keeps %s decisions available without an approval badge', (kind) => {
    const request = { id: 'request', role: 'do', status: 'pending', capabilities: ['task:read'], mayApprove: true, mayDeny: true,
      recipients: ['approver'], audience: ['@owners'], target: { kind: 'task' }, reason: 'Read task' };
    const render = context[`${kind}RequestRows`];
    // The engine's flags decide the buttons; a row without them offers none (fail-closed).
    const unflagged = render([{ ...request, mayApprove: undefined, mayDeny: undefined }]);
    expect(unflagged).not.toContain(IGNORE);
    expect(unflagged).not.toContain('act="approve"');
    expect(render([request])).toContain(IGNORE);
    // A pending request asks its question with Allow / Deny; no separate "approval needed" badge.
    expect(render([request])).toMatch(/approval-request-title">(<span[^>]*>)?[^<]*\?/);
    expect(render([request])).not.toContain('approval-needed');
    const ignored = render([{ ...request, dismissed: { by: 'approver', at: 1 } }]);
    expect(ignored).toContain('approval-request-dismissed');
    expect(ignored).toContain('>ignored</span>');
    expect(ignored).not.toContain('approval-needed');
    expect(ignored).not.toContain(IGNORE);
    expect(ignored).toContain('act="approve"');
    expect(ignored).toContain('act="deny"');
  });

  it('shows the one approver\u2019s budget pill on its Decided by line, and none for several', () => {
    const request = { id: 'r', role: 'do', status: 'pending', capabilities: ['task:read'], target: { kind: 'task' }, reason: 'Read task',
      decider: { who: 'Ben', why: 'Sent to Ben.' } };
    expect(context.permissionRequestRows([{ ...request, audience: ['user:ben'] }])).toMatch(/Decided by: Ben<span class="ab-slot" data-ab="user:ben">/);
    expect(context.permissionRequestRows([{ ...request, audience: ['user:ben', 'user:ann'] }])).not.toContain('ab-slot');
    expect(context.permissionRequestRows([{ ...request, audience: ['@owners'] }])).not.toContain('ab-slot');
  });

  it('lets a credential request be ignored and still decided', () => {
    const request = { id: 'vreq', taskId: 't', itemId: 'item', mode: 'use', status: 'pending', mayApprove: true, mayDeny: true };
    const items = [{ id: 'item', label: 'GitHub', type: 'login' }];
    expect(context.credentialRequestRows([request], items)).toContain(IGNORE);
    const ignored = context.credentialRequestRows([{ ...request, dismissed: { by: 'approver', at: 1 } }], items);
    expect(ignored).toContain('approval-request-dismissed');
    expect(ignored).toContain('>ignored</span>');
    expect(ignored).not.toContain(IGNORE);
    expect(ignored).toContain('data-vreq-act="task"');
    expect(ignored).toContain('data-vreq-act="deny"');
  });

  it('lets an app connection request be ignored and still connected', () => {
    const connection = { id: 'conn', organizationId: 'org', label: 'Gmail', status: 'requested', taskId: 't', projectIds: [] };
    expect(context.connectionRows([connection], true)).toContain(IGNORE);
    const ignored = context.connectionRows([{ ...connection, dismissed: { by: 'user:approver', at: 1 } }], true);
    expect(ignored).toContain('approval-request-dismissed');
    expect(ignored).toContain('>ignored</span>');
    expect(ignored).not.toContain(IGNORE);
    expect(ignored).toContain('data-connection-action="connect"');
    // Only an open request can be ignored; an account is managed, not ignored.
    expect(context.connectionRows([{ ...connection, status: 'active', ownerId: 'approver' }], true)).not.toContain(IGNORE);
  });

  it('counts every pending request, ignored ones too, on the rail link', () => {
    expect(context.approvalHistoryLink({ pendingDecisions: 3, approvalRequests: 1 })).toMatch(/Requests\s*<span class="rail-link-count"[^>]*>3<\/span>/);
    expect(context.approvalHistoryLink({})).not.toContain('rail-link-count');
  });
});
