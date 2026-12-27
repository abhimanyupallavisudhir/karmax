/**
 * Every kind of decision a task can wait on from people: the catalogue task
 * #1093 sorted (SPEC §8, "Each kind of request, and who decides it"), plus
 * the questions agents ask. One list, so that each kind reaches a person's
 * to-do list (wiki features/task-status § Derived "You" items) and a kind added
 * later cannot be missed: tests/decision-kinds.test.ts walks it, and fails on
 * a kind without a to-do mapping or a request event no kind covers.
 */
export type DecisionKind =
  | 'question' | 'attention'
  | 'permission' | 'authorization' | 'credential'
  | 'connection' | 'account' | 'project-account'
  | 'spend' | 'repository-access' | 'elicitation' | 'relay' | 'environment'
  | 'review' | 'review-named';

export interface DecisionKindInfo {
  /** In a few words, for a tooltip: "Permission request". */
  label: string;
  /** `authority`: anyone who holds what it needs now decides (a Review: those
   *  it asks, or a maintainer of its project for them, #1704); `owner`: only
   *  the people it names (a person's own account, people an agent asked by name). */
  decidedBy: 'authority' | 'owner';
  /** What its ✕ does: `ignore` stops it notifying anyone, it stays
   *  answerable (as the request's Ignore); `not-now` hides a question
   *  without answering it, until it is asked again; none: a Review is not
   *  put aside, it is decided. */
  dismiss?: 'ignore' | 'not-now';
  /** The events that raise it (an inbox ask, src/store/db.ts materializeInbox). */
  events: readonly string[];
}

export const DECISION_KINDS: Readonly<Record<DecisionKind, DecisionKindInfo>> = {
  question: { label: 'Question', decidedBy: 'owner', dismiss: 'not-now',
    events: ['task.escalated', 'view.updated:human'] },
  attention: { label: 'Needs attention', decidedBy: 'authority', dismiss: 'not-now', events: ['view.updated:error'] },
  permission: { label: 'Permission request', decidedBy: 'authority', dismiss: 'ignore', events: ['permission.approval-requested'] },
  authorization: { label: 'Authorization request', decidedBy: 'authority', dismiss: 'ignore', events: ['authorization.approval-requested'] },
  credential: { label: 'Vault credential request', decidedBy: 'authority', dismiss: 'ignore', events: ['credential.approval-requested'] },
  connection: { label: 'App connection request', decidedBy: 'authority', dismiss: 'ignore', events: ['connection.requested'] },
  account: { label: 'Your app account', decidedBy: 'owner', dismiss: 'ignore', events: ['connection.requested'] },
  'project-account': { label: "Project's app account", decidedBy: 'authority', dismiss: 'ignore', events: ['connection.requested'] },
  // A person's card (wiki features/personal-items § Cards): asks its owner alone (`spend.approval-requested`).
  spend: { label: 'Spending request', decidedBy: 'authority', dismiss: 'ignore', events: ['spend.requested', 'spend.approval-requested'] },
  'repository-access': { label: 'GitHub repository access', decidedBy: 'authority', dismiss: 'ignore',
    events: ['repository-access.approval-requested'] },
  // An MCP server's question during a tool call (wiki features/mcp-elicitation): the
  // account's owner answers it (a project's or a Tools connection's: who keeps that connection).
  elicitation: { label: 'An app asks you', decidedBy: 'owner', dismiss: 'ignore', events: ['mcp.elicitation-requested'] },
  // Another person's task asks to browse through someone's computer (wiki
  // features/browsing-relay): its owner, or the Authorizer they chose, alone decides.
  relay: { label: 'Browsing through your computer', decidedBy: 'owner', dismiss: 'ignore', events: ['relay.approval-requested'] },
  // An environment change a task that will not reach Review soon asks for (wiki features/project-environment):
  // whoever may change the project's settings applies it; its Authorizer is asked first.
  environment: { label: 'Environment change', decidedBy: 'authority', dismiss: 'ignore', events: ['environment.approval-requested'] },
  // (Any `…review-requested` event too: src/store/db.ts isReviewRequestEvent.)
  review: { label: 'Review', decidedBy: 'authority', events: ['view.updated:review', 'review.requested', 'software-dev.review-requested'] },
  // Its named reviewers are asked; a maintainer of its project may confirm in their place, recorded as an override (#1704).
  'review-named': { label: 'Review by named reviewers', decidedBy: 'authority', events: ['view.updated:review', 'review.requested'] },
};

export const DECISION_KIND_NAMES = Object.keys(DECISION_KINDS) as DecisionKind[];

/** Request kinds: decided where they were asked, through their own routes. */
export type RequestKind = Exclude<DecisionKind, 'question' | 'attention' | 'review' | 'review-named'>;
