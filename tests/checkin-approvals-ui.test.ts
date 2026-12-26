import fs from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const app = fs.readFileSync('web/app.js', 'utf8');
function fn(name: string) {
  const start = app.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`Missing ${name}`);
  return app.slice(start, app.indexOf('\n}', start) + 2);
}
function constant(name: string) {
  const start = app.indexOf(`const ${name} = `);
  if (start < 0) throw new Error(`Missing ${name}`);
  return app.slice(start, app.indexOf(';\n', start) + 1).replace(/^const /, 'var ');
}
function setup() {
  const S = { approvalRequests: [], permissionRequests: [], authorizationRequests: [], repositoryAccessRequests: [], connections: [], approvalItems: [], elicitations: [], user: { id: 'user' }, projects: [] };
  const KarmaxMarkdown = { renderMarkdown: String, parseForm: (source: string) => ({ form: JSON.parse(source) }), renderForm: () => '<form class="ask-form"></form>' };
  const context = vm.createContext({ S, KarmaxMarkdown, siteName: () => 'tavya', esc: String, credentialRequestTaskLink: () => '',
    authorizationSummary: () => 'Developer', policyTip: () => '', sortVaultItems: (v: any) => v });
  for (const name of ['holdUntil', 'requestHeld', 'mayApproveRequest', 'mayDenyRequest', 'waitingOnHtml', 'deciderLineHtml', 'waitingUnlessDecider', 'requestedFromHtml', 'decidedByHtml', 'avatarDecisionHtml', 'decisionHtml', 'turnDelivered', 'blindUseNote', 'credentialChoices', 'credentialRequestRows', 'requestReasonLine', 'permissionAskHtml', 'permissionRequestRows', 'requestedFromWords', 'authorizerRouteHtml', 'requestedCredentialIds', 'authorizationAskHtml', 'authorizationApproveLabel', 'authorizationApproveTip', 'authorizationRequestRows', 'repositoryAccessRequestRows', 'connectionAccountNames', 'connectionRows', 'subTaskAskLine', 'ignoredChip', 'ignoreRequestButton', 'elicitationPolicyTip', 'elicitationRouteChip', 'elicitationRows', 'authorizerDecidedRows', 'conversationApprovalRequests', 'resourceReviewNeedsAction']) {
    vm.runInContext(fn(name), context);
  }
  // The approver's budget pill beside "Decided by" (approvalPrincipal, approvalPillSlot), as on the page.
  vm.runInContext(app.slice(app.indexOf('const APPROVAL_PRINCIPAL ='), app.indexOf('function approvalOrg(', app.indexOf('const APPROVAL_PRINCIPAL ='))), context);
  for (const name of ['ELICITATION_POLICY_CHOICES', 'ELICITATION_PERSON_ONLY', 'CONNECTION_DECIDER_WHY', 'SPEND_DECIDER_WHY']) vm.runInContext(constant(name), context);
  return context;
}
describe('check-in pending decisions', () => {
  it('shows all approval kinds and removes the section after resolution', () => {
    const c = setup();
    c.S.approvalRequests = [{ id: 'vault', itemId: 'item', status: 'pending' }];
    c.S.permissionRequests = [{ id: 'permission', status: 'pending', capabilities: [], audience: [] }];
    c.S.authorizationRequests = [{ id: 'authorization', status: 'pending', recipients: ['user'], target: { kind: 'task' }, audience: [] }];
    c.S.connections = [{ id: 'connection', status: 'requested' }];
    c.S.repositoryAccessRequests = [{ id: 'access', status: 'pending', recipients: ['user'], approvers: [], login: 'member', slug: 'owner/repo' }];
    c.S.elicitations = [{ id: 'el_1', status: 'open', mode: 'form', message: 'Create it?', mayDecide: true, source: { label: 'Gmail', server: 'gmailmcp.googleapis.com' }, form: '{"fields":[]}' }];
    const html = c.conversationApprovalRequests();
    for (const attr of ['data-vreq', 'data-preq', 'data-areq', 'data-connection', 'data-raccess', 'data-elicitation']) expect(html).toContain(attr);
    expect(html).not.toContain('Recent decisions');
    c.S.approvalRequests[0].status = 'approved';
    c.S.permissionRequests[0].status = 'denied';
    c.S.authorizationRequests[0].status = 'approved';
    c.S.connections[0].status = 'active';
    c.S.repositoryAccessRequests[0].status = 'granted';
    c.S.elicitations[0].status = 'accepted';
    expect(c.conversationApprovalRequests()).toBe('');
  });
  it('leaves ignored requests to Requests and keeps reconnects visible', () => {
    const c = setup();
    // Ignoring one takes it out of the conversation; it is still decided from the rail's Requests.
    const dismissed = { by: 'user', at: 1 };
    c.S.approvalRequests = [{ id: 'vault', itemId: 'item', status: 'pending', dismissed }];
    c.S.permissionRequests = [{ id: 'permission', status: 'pending', dismissed, capabilities: [], audience: [] }];
    c.S.authorizationRequests = [{ id: 'authorization', status: 'pending', dismissed, recipients: ['user'], target: { kind: 'task' }, audience: [] }];
    c.S.connections = [{ id: 'connection', status: 'requested', dismissed }];
    expect(c.conversationApprovalRequests()).toBe('');
    c.S.permissionRequests = [{ id: 'live', status: 'pending', capabilities: [], audience: [] }];
    expect(c.conversationApprovalRequests()).toContain('data-preq="live"');
    expect(c.conversationApprovalRequests()).not.toMatch(/data-(?:vreq|areq|connection)="/);
    c.S.approvalRequests = []; c.S.authorizationRequests = [];
    c.S.permissionRequests = [];
    for (const status of ['requested', 'connecting', 'expired']) {
      c.S.connections = [{ id: 'connection', status }];
      expect(c.conversationApprovalRequests()).toContain('data-connection');
    }
    for (const status of ['active', 'denied', 'disconnected']) {
      c.S.connections = [{ id: 'connection', status }];
      expect(c.conversationApprovalRequests()).toBe('');
    }
  });
  it('offers an existing account before a new sign-in', () => {
    const c = setup();
    const request = { id: 'connection', label: 'gmail', status: 'requested', projectIds: [], taskId: 'task' };
    expect(c.connectionRows([request], true)).toContain('Connect for this task');
    const one = c.connectionRows([{ ...request, reusable: [{ id: 'mine', label: 'gmail' }] }], true);
    expect(one).toContain('data-connection-action="allow" data-use-connection="mine"');
    expect(one).toContain('>Allow<');
    expect(one).toContain('>Other account<');
    // Several accounts of one app share its name, so one Allow uses the account picked by
    // date (newest first) instead of repeating identical "Use gmail" buttons.
    const two = c.connectionRows([{ ...request, reusable: [
      { id: 'new', label: 'gmail', createdAt: Date.UTC(2026, 8, 30, 12) }, { id: 'old', label: 'gmail', createdAt: Date.UTC(2026, 8, 12, 12) }] }], true);
    expect(two.match(/data-connection-action="allow"/g)).toHaveLength(1);
    expect(two).not.toContain('Use gmail');
    const options = [...two.matchAll(/<option value="([^"]+)"[^>]*>([^<]+)</g)].map(m => [m[1], m[2]]);
    expect(options.map(o => o[0])).toEqual(['new', 'old']);
    expect(new Set(options.map(o => o[1])).size).toBe(2);
    expect(options[0]![1]).toContain('30'); expect(options[1]![1]).toContain('12');
    const sameDay = c.connectionRows([{ ...request, reusable: [
      { id: 'a', label: 'gmail', createdAt: Date.UTC(2026, 8, 30, 9) }, { id: 'b', label: 'gmail', createdAt: Date.UTC(2026, 8, 30, 15) }] }], true);
    expect(new Set([...sameDay.matchAll(/<option value="[^"]+"[^>]*>([^<]+)</g)].map(m => m[1])).size).toBe(2);
    expect(c.connectionRows([{ ...request, status: 'active', ownerId: 'user', grantedConnectionId: 'mine' }], true)).toContain('>Revoke<');
  });
  it('removes settled resource cards but keeps pending decisions and failures', () => {
    const c = setup();
    for (const state of ['pending', 'discarding']) expect(c.resourceReviewNeedsAction({ candidate: { state } })).toBe(true);
    for (const state of ['adopted', 'discarded']) expect(c.resourceReviewNeedsAction({ candidate: { state } })).toBe(false);
    expect(c.resourceReviewNeedsAction({ discarded: true })).toBe(false);
    expect(c.resourceReviewNeedsAction({ error: 'retry needed' })).toBe(true);
    const item = { resource: { publish: 'review' }, summary: { added: 1, modified: 0, deleted: 0 } };
    expect(c.resourceReviewNeedsAction(item)).toBe(true);
    expect(c.resourceReviewNeedsAction({ ...item, summary: { ...item.summary, promoted: true } })).toBe(false);
    expect(c.resourceReviewNeedsAction({ ...item, summary: { added: 0, modified: 0, deleted: 0 } })).toBe(false);
    expect(c.resourceReviewNeedsAction({ ...item, resource: { publish: 'discard' } })).toBe(false);
  });
  it('keeps a candidate whose snapshot failed until the same path is staged again', () => {
    const c = setup();
    const failed = { candidate: { id: 'c1', state: 'discarded', sourcePath: 'data', error: 'disk full', createdAt: 1 } };
    expect(c.resourceReviewNeedsAction(failed, [failed])).toBe(true);
    const reviewerDiscarded = { candidate: { id: 'c0', state: 'discarded', sourcePath: 'old', createdAt: 0 } };
    expect(c.resourceReviewNeedsAction(reviewerDiscarded, [reviewerDiscarded])).toBe(false);
    const retried = { candidate: { id: 'c2', state: 'pending', sourcePath: 'data', createdAt: 2 } };
    expect(c.resourceReviewNeedsAction(failed, [failed, retried])).toBe(false);
  });
});
