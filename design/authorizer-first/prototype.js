// Appended inside the app.js module, so it rebinds its functions in place.
// Design prototype for "Authorizer first" (task #1632), appended to the real
// web/app.js by design/authorizer-first/shoot.cjs only. It is not product code:
// it shows what the console would draw once a request's GET route says
// `hold: { until }` (people's notifications held while an Authorizer decides)
// and an Authorizer's call can end `escalated` (it left the request to people).
//
// While held, the card's Allow / Deny sit behind one quiet "Decide yourself";
// opened, they show as today. For you lists only what waits on you, so a held
// request is not there (no row, no count, no bell).
(() => {
  const opened = new Set();
  const held = (request) => !!request?.hold && request.status === 'pending' && !opened.has(request.id);
  const may = { approve: mayApproveRequest, deny: mayDenyRequest };
  mayApproveRequest = (request) => may.approve(request) && !held(request);
  mayDenyRequest = (request) => may.deny(request) && !held(request);
  const waiting = waitingUnlessDecider;
  waitingUnlessDecider = (request, why) => held(request) && may.approve(request)
    ? `<button type="button" class="btn sm ghost af-decide" data-af-open="${esc(request.id)}" title="Decide now, instead of the Authorizer">Decide yourself</button>`
    : waiting(request, why);
  // Held, the chip says who decides: no foot line under it.
  const decider = deciderLineHtml;
  deciderLineHtml = (request, why) => held(request) ? ' ' : decider(request, why);

  const chip = avatarDecisionHtml;
  avatarDecisionHtml = (decision, options) => {
    if (!decision?.state) return '';
    const where = decision.num != null ? `#${decision.num}` : 'its task';
    const who = decision.approver ? 'Approver' : 'Authorizer';
    const words = decision.state === 'deciding' && decision.hold ? `${where} is deciding. You’re told only if it needs you.`
      : decision.state === 'deciding' && decision.released ? `${where} is still deciding. Nobody heard in 5 minutes, so it’s yours too.`
      : decision.state === 'escalated' ? `${where} left it to you.` : '';
    if (decision.state === 'escalated') {
      const label = `${who} asked you`;
      if (options?.compact) return ` <span class="avatar-decision compact" data-state="escalated" title="${esc([decision.reason && `“${decision.reason}”`, words].filter(Boolean).join(' '))}"><span class="avatar-decision-mark" aria-hidden="true">✦</span>${esc(label)}</span>`;
      const href = decision.taskId ? taskUrl(decision.taskId, { id: decision.taskId, num: decision.num, projectId: decision.projectId }) : '';
      return ` <span class="avatar-decision" data-state="escalated"><a class="avatar-decision-link" data-spa href="${esc(href)}" title="${esc(words)}"><span class="avatar-decision-mark" aria-hidden="true">✦</span>${esc(label)}</a>${decision.reason ? policyTip(decision.reason) : ''}</span>`;
    }
    const html = chip(decision, options);
    return words ? html.replace(/title="[^"]*"/, `title="${esc(options?.compact && decision.reason ? `“${decision.reason}” ${words}` : words)}"`) : html;
  };

  // What the Authorizer decided stays where the card was, as one settled line,
  // until the conversation moves on: a card must not vanish under the reader.
  const conversation = conversationApprovalRequests;
  conversationApprovalRequests = (v) => {
    const settled = (S.permissionRequests || []).filter((request) => request.status !== 'pending' && request.settledHere
      && ['approved', 'denied'].includes(request.avatarDecision?.state));
    const rows = settled.map((request) => `<div class="approval-request af-settled" data-preq="${esc(request.id)}"><div class="approval-request-main">
      <div class="approval-request-title">${permissionAskHtml(request, 'approval-request-ask')}${avatarDecisionHtml(request.avatarDecision)}</div></div></div>`).join('');
    const live = conversation(v);
    if (!rows) return live;
    if (live) return live.replace('<div class="approval-list">', `<div class="approval-list">${rows}`);
    return `<div class="msg agent" id="task-approval-requests"><div class="role">Requests</div><div class="approval-list">${rows}</div></div>`;
  };

  // A task waiting only on a held request says who is on it, not "Needs you"
  // (the view's waitingFor carries `held`; task_needs counts it apart, so no "Needs you: approval").
  const text = waitingText, tone = statusTone;
  waitingText = (w) => w?.held ? 'Authorizer deciding' : text(w);
  statusTone = (v) => v?.waitingFor?.held ? 'waiting' : tone(v);
  const now = statusNow;
  statusNow = (v) => v?.waitingFor?.held ? { ...now(v), tone: 'idle' } : now(v);

  document.addEventListener('click', (event) => {
    const button = event.target?.closest?.('[data-af-open]');
    if (!button) return;
    opened.add(button.dataset.afOpen);
    scheduleTaskPageRender();
  });
  const style = document.createElement('style');
  style.textContent = `.af-decide { color: var(--ink-3); font-weight: 400; }
    .af-settled .approval-request-title { color: var(--ink-2); }`;
  document.head.appendChild(style);
})();
