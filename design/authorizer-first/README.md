# Authorizer first — design for approval (task #1632)

Built on task #1632 after the owner approved these screens (2026-12-20). The screens are rendered by the real console (`web/`, through `tests/helpers/fake-console.cjs`) with fixtures by [shoot.cjs](shoot.cjs); `before/` is the same fixture drawn by the console before the change (`CONSOLE_APP_JS`). Rebuild them with `node design/authorizer-first/shoot.cjs && node design/authorizer-first/sheet.cjs`, and the before shots with `git show <base>:web/app.js > /tmp/before.js && CONSOLE_APP_JS=/tmp/before.js ONLY=deciding node design/authorizer-first/shoot.cjs design/authorizer-first/before`. The shipped behaviour is described in the wiki's features/authorizer-first. The PNGs are Git-ignored, as every `design/**/*.png` is: render them with the commands above. The set the owner approved is in commit 34ee1b5e6.

## Evidence (read from #1563, #1566 and #1496's events)

| Task | Request | Asked | Authorizer called | Decided |
|---|---|---|---|---|
| #1563 | 2 vault items (Microsoft login, contact note) | the Authorizer only | +1.0 s | by the owner at +24.2 s and +23.9 s, on the task page (they had turned the relay on 6 s earlier) |
| #1566 | `payment:read` | `@creator` and the Authorizer, together, at high urgency | +8.5 s | by the owner at +27.9 s (they had answered a form there 69 s before) |
| #1496 | GitHub login | the Authorizer only | — | by the owner at +7.6 s |
| #1496 | X login | the Authorizer only | — | **by the Authorizer** at +31.7 s |

The evidence shows two leaks:
1. The card offers Allow and Deny to anyone who may decide, even when only the Authorizer was asked (#1563, #1496). Nobody was notified there: the buttons were enough.
2. People asked beside an Authorizer are notified at once (#1566).

The one Authorizer decision we can see took 32 s, so a 5-minute hold leaves ample room. One thing could not be checked: when the Authorizers' decision tasks ended. They are in another project, which this task's token can't read.

## The screens

Overview: [sheet-desktop.png](sheet-desktop.png) (1280 px) and [sheet-phone.png](sheet-phone.png) (390 px).

| State | Task page, 1280 | For you, 1280 | Task page, 390 | Status tab, 390 (the rail on a phone) | For you, 390 |
|---|---|---|---|---|---|
| Authorizer deciding (held) | [desktop-deciding-task](desktop-deciding-task.png) | [desktop-deciding-for-you](desktop-deciding-for-you.png) | [phone-deciding-task](phone-deciding-task.png) | [phone-deciding-status](phone-deciding-status.png) | [phone-deciding-for-you](phone-deciding-for-you.png) |
| "Decide yourself" opened | [desktop-open-task](desktop-open-task.png) | as deciding | [phone-open-task](phone-open-task.png) | [phone-open-status](phone-open-status.png) | as deciding |
| Authorizer decided | [desktop-decided-task](desktop-decided-task.png) | as deciding | [phone-decided-task](phone-decided-task.png) | [phone-decided-status](phone-decided-status.png) | as deciding |
| Authorizer escalated | [desktop-escalated-task](desktop-escalated-task.png) | [desktop-escalated-for-you](desktop-escalated-for-you.png) | [phone-escalated-task](phone-escalated-task.png) | [phone-escalated-status](phone-escalated-status.png) | [phone-escalated-for-you](phone-escalated-for-you.png) |
| 5 minutes passed | [desktop-timeout-task](desktop-timeout-task.png) | [desktop-timeout-for-you](desktop-timeout-for-you.png) | [phone-timeout-task](phone-timeout-task.png) | [phone-timeout-status](phone-timeout-status.png) | [phone-timeout-for-you](phone-timeout-for-you.png) |

### What each state shows

- **Deciding.**
  - The card shows the existing chip "✦ Authorizer deciding…", which links to the task the Authorizer decides in. Under it there is one quiet grey "Decide yourself"; Allow, Deny and Ignore are not shown, and neither is the "Decided by" line.
  - The task's single label (in the header, the tab pill, the Now line and the phone bar) reads "Authorizer deciding", in the neutral tone, not "Needs you".
  - The rail's Needs-you item keeps its chip.
  - **For you does not list it.** Nothing waits on you, so it gets no row, no count and no bell. In the shot, Home shows 1, and that is #1570's review.
- **Decide yourself opened.** The card shows today's Allow, Deny and Ignore, plus "Decided by: you". The chip stays, and the Authorizer is still at work.
- **Decided.**
  - In the conversation, the card becomes one settled line where it was asked: "✦ Approved by the Authorizer · for this task", with the reason behind an ⓘ. It stays there until the agent's next message, so it never vanishes under the reader.
  - In the rail, the item folds into "1 done" with "✦ Authorizer approved".
  - Nobody was ever notified.
- **Escalated.** The card becomes today's ask. The chip reads "✦ Authorizer asked you", with its reason behind an ⓘ. The task reads "Needs you: approval · high", and For you lists it with Allow and Deny. People are notified as today.
- **5 minutes passed.** The card is exactly today's: the chip "✦ Authorizer deciding…" plus Allow and Deny. The Authorizer is still at work, and its chip's tooltip says it's yours too now. People are notified as today.

Tooltips, the only explanations:

| Element | Tooltip |
|---|---|
| "Decide yourself" | "Decide now, instead of the Authorizer" |
| Deciding chip | "#1567 is deciding. You're told only if it needs you." |
| Escalated chip | "#1567 left it to you." (its reason is the ⓘ) |
| Timed-out chip | "#1567 is still deciding. Nobody heard in 5 minutes, so it's yours too." |
| Task label | "Its Authorizer is deciding a request. You're told only if it needs you." |

## The notification hold

- **Which requests.** A request is held when an Authorizer, or the Approver, is among those it asks and the call to it succeeded (`avatar.decision-called` without an error).
  - This covers every kind an Authorizer can decide: permission, authorization, vault item, spend (an Authorizer is asked only within its approval budget), app connection, app question and browsing relay.
  - It never covers repository access, which only GitHub admins can decide, or a request that asks only people.
- **Starts** at the request's raise: the `*.approval-requested` event's time, not the call's. In #1566 the call came 8.5 s later.
- **Ends** at the first of these:

  | # | When | What notifies |
  |---|---|---|
  | 1 | The Authorizer approves or denies | Nothing, ever. The held row and its queued deliveries are deleted. |
  | 2 | A person decides ("Decide yourself") | Nothing. The Authorizer's decision task is stopped, so it doesn't spend more. |
  | 3 | The Authorizer escalates (a new `defer` with a reason) | The normal ask, at once. |
  | 4 | The call fails, or its decision task ends undecided | The normal ask, at once. |
  | 5 | 5 minutes after the raise | The normal ask, at once. |
  | 6 | The request is withdrawn, or its task ends | Nothing. |

  "The normal ask" is exactly what today's notification would have been:
  - the inbox row appears in For you, the bell and the counts;
  - each person's channels go at the request's urgency (approvals default to high, which pushes);
  - `ringTime` still spaces rings;
  - there is one notification, never a second ring for the hold.
- **During the hold.**
  - People asked beside the Authorizer get nothing: no row, no count, no push, email, Slack or browser alert.
  - The task's label says "Authorizer deciding".
  - Anyone who may decide still can, through "Decide yourself". Routing decides who is told, never who may decide (#1093).
- **Urgency.**
  - Low, normal and high are held.
  - **Critical is never held.** It notifies at once, as today, and the card shows today's look (chip plus Allow and Deny), because critical means "goes wrong if it waits".
  - A request restated louder during the hold, up to critical, ends the hold at once.
- **Several Authorizers.** The first decision wins. The hold ends when every Authorizer has escalated or failed, or at 5 minutes.
- **Touches.**
  - A person who decides during the hold still counts a touch. It is judged "An Authorizer could have decided" (avoidable), as today, and its detail gains `held: true`, so Insights can tell whether "Decide yourself" is still overused.
  - After an escalation, the person's decision is a necessary touch: a new judgment, "The Authorizer asked".
  - After the timeout it stays avoidable: the Authorizer was too slow.
  - An Authorizer's own decision is never a touch.

## How it fits

- **[#1598](https://tavya.io/personal/tavya/tasks/1598)'s Autonomy table.**
  - Its "Authorizer" cell is exactly this feature's trigger. A row set to Authorizer means the Authorizer decides first, held; after an escalation or 5 minutes, the request falls back to "Ask me", which notifies.
  - "Do" never asks, and "Ask me" is unaffected.
  - #1598's `askCard` (Allow once · Deny · Always ▾) gets the same held state: "Decide yourself" reveals Allow once and Deny. #1598 already offers no Always on an Authorizer's card, and no push is sent during the hold.
  - `askCard` is on #1598's branch, not yet on master (PR karmax#1417 is open), so these screens use master's cards. **Build after #1598 lands**, so the held state goes into `askCard` once rather than into two card systems.
- **[#1629](https://tavya.io/personal/tavya/tasks/1629)'s evidence on asks.**
  - #1629 attaches evidence (screenshots, reports) to the ask itself, under Needs you. Request cards are out of that round (CEO, 20 Dec), so nothing conflicts.
  - The Authorizer's reason, the ⓘ on its chip, is the request card's evidence today.
  - When #1629 later reaches request cards, a held card carries its attachments unchanged, and the release notification links to the task as today.
  - #1629 counts nothing about asks. The numbers here come from the attention ledger (features/attention) and the events above.

## Code it would touch

1. **Routing** (`src/platform/task-authorizer.ts`: `routeByAuthorizer`, `credentialAuthorizerRoute`, `routeSpendByAuthorizer`).
   - When an able Authorizer is among `asked` and the urgency is below critical, the route returns `hold`. The request records `authorizerRoute.hold {until}`.
   - In `KarmaxApi.callAvatar` / `noteAvatarCall` (src/platform/api.ts), a failed call ends the hold.
   - `settleAvatarCalls` → `leaveAvatarRequestToPeople` ends it when the decision task ends undecided.
2. **Escalating.**
   - Every kind's resolve route gets `{"action":"defer","reason":…}`, as app questions already have. Today a decision prompt says "if only a person should decide, do nothing and say so", so the request waits until its decision task ends and the reconcile sweep sees it.
   - The defer is recorded on the call (`src/platform/avatar-decisions.ts`) as a new `AvatarDecision.state: 'escalated'` (`src/domain/avatar-decision.ts`, `avatarDecisionWords`).
3. **Notifications** (`src/store/db.ts`).
   - The approval-requested classification and `queueDeliveries` gain an add-only `inbox.heldUntil` column.
   - The row is written at the raise, as today, and its deliveries are queued with `delayMs` up to `heldUntil`. This is the mechanism login waits already use: a held ring waits in the outbox and is dropped if its row is deleted first.
   - So decision, withdrawal and task end need no timer of their own, and the timeout is the outbox's `nextAt`. Escalation or failure sets `heldUntil = now` and pulls the pending `nextAt` forward.
   - For me, the bell, the counts and `attentionAsks` skip rows with `heldUntil > now`. `recordAsked` moves to the release.
   - **`approvalStandsForHold` must count a held row as standing.** Otherwise the task's `view.updated` (waiting on a human) raises an "escalated" row and notifies: the leak to close.
4. **Needs and the label.**
   - `computeTaskNeeds` (src/platform/task-needs.ts) counts held requests apart (`held`), so they never say "Needs you: approval".
   - The view's `waitingFor` carries `held`.
5. **Console** (web/app.js).
   - `avatarDecisionHtml`: the escalated state and the tooltips.
   - The held card in `permissionRequestRows`, `credentialRequestRows`, `authorizationRequestRows`, `connectionRows` and `elicitationRows`, through `mayApproveRequest`, `deciderLineHtml` and `waitingUnlessDecider`.
   - The settled line in `conversationApprovalRequests`.
   - `waitingText`, `statusTone` and `statusNow` for the label.
   - For me rows need no change: held rows are not listed.
   - No new glossary word.
6. **Attention** (src/platform/attention.ts, src/domain/attention.ts): `held` in the touch's detail, and the new "The Authorizer asked" judgment.

## Trade-offs

- **For you hides a held request** instead of showing a quiet row. For you is "what waits on you", and a quiet row with a button invites exactly the 20-second touch this removes. The cost: to decide during the hold, you open the task, whose label says "Authorizer deciding".
- **Up to 5 minutes' latency** when an Authorizer can't decide and doesn't say so. This is bounded by the explicit `defer` and by releasing on any failure. The one observed decision took 32 s.
- **"Decide yourself" is one extra click**, not a lock. Authority is unchanged.
- **The hold counts from the raise**, so a slow start of the Authorizer's computer uses part of the 5 minutes. That is deliberate: people shouldn't wait longer because of the Authorizer's machine.
- **Critical is never held.** An agent could mark asks critical to skip the hold. The attention ledger already shows who over-uses critical.
- **Schema:** one add-only column, which is safe during a deploy drain.

## Tests (written first, failing on today's code)

- `tests/authorizer-first-hold.test.ts`, on both store backends, with a fake clock:
  - A request asking a person and an Authorizer is held: the row is hidden from for:me, the counts and the bell, and nothing is delivered before 5:00.
  - At 5:00 it is delivered exactly once.
  - The Authorizer approving within the hold → nothing ever delivered, and the outbox is empty.
  - `defer` → delivered at once.
  - A failed call, or a decision task ending undecided → delivered at once.
  - Critical, or a restatement raised to critical → at once.
  - A person-only request → unchanged.
  - `view.updated` waiting on a human during the hold → no escalated row.
  - Attention: a person deciding during the hold → `avatar-could` with `held`; the Authorizer deciding → no touch; after an escalation → necessary.
- `tests/task-authorizer.test.ts`: `hold` for each kind, and none for repository access.
- Each kind's `defer` route (permission, authorization, vault, spend, connection, relay): it records `escalated` with its reason.
- `web/avatar-decision.test.cjs`: the escalated chip and the tooltips.
- `web/authorizer-first.browser.test.cjs`, from this fixture:
  - a held card shows only "Decide yourself", and clicking it reveals Allow and Deny;
  - For you does not list the request;
  - the label reads "Authorizer deciding", on desktop and phone;
  - the settled line stays until the next message.
