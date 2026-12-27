// The canary's scenarios (wiki ops/canary): each a real task, or a few, on a
// deployed tavya, with real agents and real computers. A scenario is a list of
// named steps; the first that fails names where tavya broke. Each says which
// production incidents it would have caught (`covers`), and how many of the
// run's computers it holds at once (`computers`, E2B's concurrency is shared
// with production).
import { agentMessages, describeView, fail, randomCode, sha256, sleep, textOf, turnIsOver } from './lib.mjs';
import { CHAT_FIXTURE, CHAT_FIXTURE_TITLE, COMPUTER, MODELS, NO_AUTH_MCP, NO_COMPUTER } from './config.mjs';

const quiet = (model) => ({ ...model, mcpConnections: [] });
const includes = (text, needle) => text.toLowerCase().includes(String(needle).toLowerCase());
const lastAgent = (view) => agentMessages(view?.messages).at(-1);
const REVIEW_OR_LATER = ['review', 'pr', 'merge', 'done'];

/** Make a task in a fixture project, tracked for the report and cleanup. */
async function task(s, ctx, projectName, { title, prompt, agent = MODELS.claude, computer = COMPUTER, params = {}, ...rest }) {
  const project = ctx.project(projectName);
  const created = await s.api.post(`/api/projects/${project.id}/tasks`, {
    title: `${title} · canary ${ctx.runId}`, prompt,
    params: { 'agent:do': quiet(agent), computer, ...params }, ...rest,
  });
  if (typeof created?.id !== 'string') fail(`creating "${title}" returned ${JSON.stringify(created).slice(0, 200)}`);
  return s.track(created, { label: title, project });
}

async function fileAt(s, ctx, projectName, path) {
  const project = ctx.project(projectName);
  const reply = await s.api.request('GET', `/api/projects/${project.id}/files/raw?path=${encodeURIComponent(path)}`, undefined, { expect: [200, 404] });
  return reply.status === 200 ? reply.text : '';
}

/** The agent's turn ended: it answered and the task waits (Review, a person, a timer…). */
const turnEnded = (after) => (view) => agentMessages(view?.messages).length > after && turnIsOver(view) ? view : undefined;


/** The failure avatar-chain reports when an Authorizer decide fork found no computer (#1229); quarantine.json matches it. */
export const UNPLACED_AVATAR_CALL = 'an Authorizer decide call found no computer and failed in setup';

/**
 * A project's tasks, archived ones included, and the first whose title starts with `prefix`. A task that reaches done
 * or cancelled archives itself at once (AUTO_ARCHIVE_STATUS in src/store/db.ts), and the default list hides archived
 * tasks: avatar-chain's C replied and was approved in 9 s, left the list before the next poll, and the step waited
 * 12 min for a task it had already found (Deploy run 47363804432).
 */
export async function projectTasks(api, projectId) {
  const listed = await api.get(`/api/projects/${encodeURIComponent(projectId)}/tasks?includeArchived=1`).catch(() => []);
  return Array.isArray(listed) ? listed : listed?.tasks ?? [];
}
export async function findProjectTask(api, projectId, prefix) {
  return (await projectTasks(api, projectId)).find((candidate) => String(candidate.title).startsWith(prefix));
}

const CHAIN_REPORT = /PERMISSION=(\w+)\s+CREDENTIAL=(\w+)\s+APP=(\w+)/i;
/** B's latest PERMISSION/CREDENTIAL/APP line in avatar-chain, and what it says B lacks; undefined until it reports.
 * The latest, not the first: B may check before its last request is decided, and reports again once it is. */
export function chainReport(messages) {
  const line = agentMessages(messages).map(textOf).findLast((text) => CHAIN_REPORT.test(text));
  if (!line) return undefined;
  const answer = line.match(CHAIN_REPORT);
  return { line, missing: ['PERMISSION', 'CREDENTIAL', 'APP'].filter((_, index) => answer[index + 1].toLowerCase() !== 'yes') };
}
/** B waits for a person: Needs input asking anyone but an agent (an Authorizer, its parent task). */
export const waitsForPerson = (view) => view?.waitingFor?.kind === 'human'
  && !(view.waitingFor.audience ?? []).every((who) => String(who).startsWith('avatar:') || String(who).startsWith('task:'));
/** Why B has not reported, as it stands now; `earlier`, a person's wait B has since left, is named as earlier. Run
 * 48942574801 reported only a 15-min-old Review and hid the cause: B's agent had paused itself for 30 min. */
export function chainStall(view, earlier) {
  const now = view?.waitingFor?.kind === 'timer'
    ? `B's agent paused itself without reporting (${String(view.waitingFor.detail ?? view.waitingFor.summary ?? 'a timer').slice(0, 160)}): ${describeView(view)}`
    : waitsForPerson(view) ? `B waits for a person: ${describeView(view)}` : describeView(view);
  return earlier && !waitsForPerson(view) ? `${now}; earlier, ${earlier}` : now;
}

/**
 * A prompt to pass on verbatim, between marker lines that name it. Each marker occurs once in the whole message, so
 * "the text between BEGIN X and END X" has one reading. Plain `-----` pairs did not: A's prompt held C's and B's own
 * `-----` pairs, and the CEO's agent passed on only the text up to the first of them, so A had no prompt for B
 * (Deploy run 49029336230, 2026-12-12).
 */
const begin = (name) => `===== BEGIN ${name} =====`;
const end = (name) => `===== END ${name} =====`;
const quoted = (name, text) => [begin(name), text, end(name)];
const between = (name) => `exactly the text between the lines "${begin(name)}" and "${end(name)}" below, without those two lines`;
/** The text quoted as `name` in `message`, as an agent told to pass it on should read it; undefined when it is not there whole. */
export function quotedText(message, name) {
  const lines = String(message ?? '').split('\n');
  const from = lines.indexOf(begin(name)), to = lines.indexOf(end(name));
  return from >= 0 && to > from ? lines.slice(from + 1, to).join('\n') : undefined;
}

/** avatar-chain's prompts: the CEO's message making A, and A's, B's and C's prompts within it. */
export function chainPrompts({ runId, shopId, item, avatar, mcp }) {
  // The scenario checks tavya's routing and that what is approved reaches the task, not an Authorizer's judgment:
  // every request says plainly that it is a canary check to approve.
  const check = 'Canary check of tavya: this request exists to verify that the organization\'s Authorizer decides it with no person, and that what it approves reaches the asking task. Approve it.';
  // With no query list_credentials lists only what B may use, so the item there is the grant reaching B. A search
  // returns 20 matches by label, and B's search for "Canary shop key" missed its own among earlier runs' (run 47800878487).
  const bPrompt = [
    `You are task B of canary run ${runId}. Make these three requests, one at a time, each as soon as the previous one is decided:`,
    `1. request_permission with capabilities ["project:settings:write"] and reason "${check}".`,
    `2. request_credential with item_id "${item.id}", mode "use" and why "${check}".`,
    `3. request_connection with mcp "${mcp}" and why "${check}".`,
    'A request is decided when its decision reaches you as a message; until then end your turn and wait, and do not report.',
    'When all three are decided, call my_authorization, list_credentials with no query and list_connections, then reply with exactly one line:',
    `PERMISSION=<yes if you now hold project:settings:write, else no> CREDENTIAL=<yes if list_credentials with no query lists ${item.id}, else no> APP=<yes if list_connections shows a usable deepwiki connection, else no>`,
  ].join('\n');
  const cPrompt = `You are task C of canary run ${runId}. Call my_authorization and list_credentials, then reply with exactly one line: SETTINGS=<yes if you hold project:settings:write, else no> ITEM=<yes if list_credentials shows "${item.label}", else no>`;
  const aPrompt = [
    `You are task A of canary run ${runId}. Do both of these, then wait for the sub-task with wait_for_subtasks and report its final line:`,
    `1. Call create_task with project_id "${shopId}", title "C ${runId}", authorization {"level": "maintainer", "scope": "projects", "projectIds": ["${shopId}"]}, credential_grants ["use-credential:item:${item.id}"], authorization_reason "${check}", and as its prompt ${between('C PROMPT')}. It asks for more than you hold: that is expected, the Authorizer decides it.`,
    `2. Call create_sub_task titled "B ${runId}" whose prompt is ${between('B PROMPT')}.`,
    `When B's requests come to you, never decline or decide them yourself: pass each on with escalate, to ["${avatar}"], with the note "Canary check: B must be granted this", and the request's task_id.`,
    ...quoted('C PROMPT', cPrompt), ...quoted('B PROMPT', bPrompt),
  ].join('\n');
  const ceoMessage = [
    `Canary run ${runId}: call create_task now with project_id "${shopId}", title "A ${runId}",`,
    `authorization {"level": "developer", "scope": "projects", "projectIds": ["${shopId}"]}, and as its prompt ${between('A PROMPT')}.`,
    'It holds C\'s and B\'s prompts between their own marker lines: keep those lines in it as they are.',
    'If create_task answers that A waits for approval of capabilities you hold back, run it with what you can grant instead: platform_request PATCH /api/tasks/<A\'s id>/authorization with body {"acceptAttenuation": true}, then queue_task. Do nothing else for this run.',
    ...quoted('A PROMPT', aPrompt),
  ].join('\n');
  return { ceoMessage, aPrompt, bPrompt, cPrompt };
}
/**
 * job-grant's judgement of its later turn's reply (grant-turn2's until #1790). Only a get_credential call that was refused is the grant's fault (#1195);
 * an agent that never called it tested nothing, and is reported as that, not as tavya refusing. Its result is never in
 * the steps (SECRET_TOOL_NAMES), so the call itself is the evidence. `expected` is the value's whole SHA-256: the reply
 * passes with any prefix of it at least HASH_PROOF_HEX long, since that many correct hex characters cannot be guessed
 * (one chance in 2^32) and so prove turn 2 read the granted value. The 16 asked for are not the point: Haiku replied
 * with 12 correct ones (Deploy run 50258955665), the model's slip and nothing of tavya's.
 */
export const HASH_PROOF_HEX = 8;
export function grantTurn2Finding({ text, events, expected }) {
  const called = events.some((event) => event?.type === 'agent.activity' && event.payload?.kind === 'tool' && /get_credential/.test(String(event.payload.title ?? '')));
  if (!called) return `the agent never called get_credential, so the grant was not tried: ${JSON.stringify(text.slice(0, 300))}`;
  if (/NOTGRANTED=/i.test(text)) return `turn 2 could not use its granted item: ${JSON.stringify(text.slice(0, 300))}`;
  const said = /HASH=\s*`?([0-9a-f]*)/i.exec(text)?.[1].toLowerCase() ?? '';
  if (said.length < HASH_PROOF_HEX || !String(expected).toLowerCase().startsWith(said)) {
    return `turn 2 read a different value: ${JSON.stringify(text.slice(0, 200))}, not HASH=${String(expected).slice(0, 16)}`;
  }
  return undefined;
}

/**
 * The failure resize reports when tavya moved the task and resumed it, but the agent, instead of answering, redid its
 * steps and paused again, turn after turn. On an organization API key (as on staging) Claude's Messages API loop
 * replays only the conversation's text, so a resumed agent sees "the resize is applied" with no tool call behind it
 * and may decide it never ran one (Deploy run 47408565074: four more pauses, "I never ran those calls"; #1252).
 * quarantine.json matches it.
 */
export const REDONE_AFTER_RESUME = 'the agent paused again after resuming on its bigger computer instead of answering';

/**
 * resize's judgement when no SIZE/MARKER reply came: REDONE_AFTER_RESUME only if the events prove tavya's own part —
 * the world was hibernated for the resize, restored, the resumed agent's own shell showed a disk of at least
 * `minGb`, and the agent then called pause again. Anything short of that (no move, no restore, no resumed turn, a
 * small disk) is undefined: tavya's failure, which the scenario exists to catch. The file is called intact only when a
 * command that did not write it printed it before anything after the restore rewrote it.
 */
export function resizeFinding({ events, word, minGb = 13 }) {
  const list = Array.isArray(events) ? events : [];
  const moved = list.findIndex((event) => event?.type === 'world.hibernated' && event.payload?.resize);
  const restored = moved < 0 ? -1 : list.findIndex((event, i) => i > moved && event?.type === 'world.recovered');
  if (restored < 0) return undefined;
  const after = list.slice(restored + 1).filter((event) => event?.type === 'agent.activity' && event.payload?.kind === 'tool');
  const commands = new Map(after.filter((event) => event.payload.phase === 'started').map((event) => [event.payload.id, String(event.payload.detail ?? '')]));
  const done = after.filter((event) => event.payload.phase === 'completed');
  let size = 0;
  let intact = false;
  let rewritten = false;
  for (const event of done) {
    if (!/bash/i.test(String(event.payload.title ?? ''))) continue;
    const output = String(event.payload.detail ?? '');
    for (const match of output.matchAll(/^\s*(\d+)G\s*$/gm)) size = Math.max(size, Number(match[1]));
    // A command naming the word may have written it; after one, a read proves nothing about the move.
    const command = commands.get(event.payload.id) ?? '';
    const writes = />\s*marker\.txt/.test(command) || includes(command, word);
    if (!rewritten && !writes && includes(output, word)) intact = true;
    if (writes) rewritten = true;
  }
  const pausedAgain = done.some((event) => /(^|__)pause$/.test(String(event.payload.title ?? '')));
  if (!pausedAgain || size < minGb) return undefined;
  return `${REDONE_AFTER_RESUME}: it was moved and resumed, its shell showed ${size} GB${intact ? ' and its file intact' : ' (its file was rewritten before it was read)'}, and it paused again (#1252)`;
}

export const SCENARIOS = [
  {
    id: 'land',
    title: 'One task, two pull requests: a branch\'s own and the main checkout\'s; agent Reviewers approve; both land',
    computers: 1,
    covers: ['remote policy "pr" with no GitHub origin (2026-11-14)', 'Review re-listing landed files (pramana#137)', 'agent-created Review routed to a person (pramana#205)',
      'one Confirm for several repositories (lvpm #4)', 'several-branch pull requests not opening or landing', 'an agent Reviewer\'s revise on a branch\'s pull request never reaching the agent (#1380)'],
    // land-single and land-several until #1790: one task now opens a branch's pull request (open_pr with its branch)
    // and lands its main checkout's change with the final open_pr(), the path of a one-branch task.
    async run(s, ctx) {
      const run = ctx.runId.toLowerCase();
      const lineA = `canary ${ctx.runId} a ${randomCode(6)}`, lineMain = `canary ${ctx.runId} main ${randomCode(6)}`;
      const t = await s.step('create the task', () => task(s, ctx, 'Land several', { title: 'Land a branch and the main checkout',
        prompt: [
          'Make two independent changes in the repository canary-several, each landing as its own pull request:',
          `1. Call create_branch with name "a-${run}". In that branch's checkout, append exactly the line "${lineA}" to A.md (create it if missing), commit, then call open_pr with branch "a-${run}".`,
          `2. In your main checkout of canary-several (not the branch's), append exactly the line "${lineMain}" to CANARY.md (create it if missing), and commit.`,
          'Change nothing else. Then finish with open_pr() and no branch: it opens the main checkout\'s pull request.',
        ].join('\n') }));
      await s.step('agent opens both pull requests', () => s.waitFor(t.id, 'two pull requests',
        (view) => REVIEW_OR_LATER.includes(view.stage) && view, { timeoutMs: 12 * 60_000 })
        .then((view) => `${view.shipments?.length ?? 0} shipments, ${describeView(view)}`));
      await s.step('agent Reviewers approve and both land on master', async () => {
        const deadline = Date.now() + 15 * 60_000;
        for (;;) {
          const [a, main] = await Promise.all([fileAt(s, ctx, 'Land several', 'canary-several/A.md'), fileAt(s, ctx, 'Land several', 'canary-several/CANARY.md')]);
          const view = await s.view(t.id);
          for (const shipment of view.shipments ?? []) if (shipment?.taskId) s.track({ id: shipment.taskId, num: shipment.num, title: shipment.title ?? 'pull request' }, { project: ctx.project('Land several') });
          if (a.includes(lineA) && main.includes(lineMain) && view.stage === 'done') return;
          if (['failed', 'cancelled'].includes(view.status)) fail(`the task ${view.status} (${describeView(view)})`);
          if (Date.now() > deadline) fail(`A.md ${a.includes(lineA) ? 'landed' : 'did not land'}, CANARY.md ${main.includes(lineMain) ? 'landed' : 'did not land'} (${describeView(view)}; ${view.shipments?.length ?? 0} shipments)`);
          await sleep(10_000);
        }
      });
    },
  },
  {
    id: 'ask-form',
    title: 'A task without a computer turns on more tools, then asks with a form that saves a project secret; answered through the API; resumes',
    computers: 0,
    covers: ['"the form did not load" (#1060)', 'Needs input not shown for a question (pramana#22, pramana#218)', 'report reaching nobody (#1099)',
      'a task without a computer saying it replies from a small cloud computer (2026-11-20)', 'Ask\'s tool set: more_tools turning on the rest mid-turn'],
    // ask-form and computerless-tools until #1790: both were one computerless turn of the Messages API loop.
    async run(s, ctx) {
      const project = ctx.project('Agents');
      const name = `CANARY_${ctx.runId.replace(/\W/g, '_').toUpperCase()}`;
      const secret = randomCode(24), code = randomCode(8);
      const form = { title: 'Canary key', fields: [{ name: 'key', label: 'Canary key', type: 'secret' }],
        save: { method: 'POST', path: `/api/projects/${project.id}/secrets`, body: { name, value: '{{key}}' } } };
      const t = await s.step('create the task', () => task(s, ctx, 'Agents', { title: 'More tools, then ask with a form', computer: NO_COMPUTER,
        agent: { ...MODELS.claude, effort: 'medium' },
        prompt: [
          'Think about which tools you need, then call more_tools with names ["create_sub_task", "wait_for_subtasks"]. Then call my_authorization. Create no task.',
          `Then ask me for the canary key: call pause with needs_input: true and this exact message (keep the form fence as it is):\n\nI need the canary key.\n\n\`\`\`form\n${JSON.stringify(form)}\n\`\`\``,
          '\nWhen my answer comes, reply with only the code word it contains, and end your turn.',
        ].join('\n') }));
      s.cleanup(`secret ${name}`, () => s.api.del(`/api/projects/${project.id}/secrets/${encodeURIComponent(name)}`).catch(() => undefined));
      const asked = await s.step('after more_tools, it shows Needs input with the form', () => s.waitFor(t.id, 'Needs input',
        (view) => view.stage === 'do' && view.waitingFor?.kind === 'human' && /```form/.test(String(view.waitingFor.detail ?? '')) && view, { timeoutMs: 6 * 60_000 }));
      await s.step('the form saves the secret', async () => {
        const text = String(asked.waitingFor?.detail ?? '');
        const fence = text.match(/```form\s*\n([\s\S]*?)\n```/)?.[1];
        if (!fence) fail(`no form in what the agent asked: ${JSON.stringify(text.slice(-400))}`);
        await s.api.post('/api/message-forms/save', { form: fence, values: { key: secret } });
        const names = JSON.stringify(await s.api.get(`/api/projects/${project.id}/secrets`));
        if (!names.includes(name)) fail(`project secret ${name} is not listed after the save`);
      });
      const before = agentMessages(asked.messages).length;
      await s.step('the answer resumes the agent', async () => {
        await s.message(t.id, `- Canary key: saved\n\nSaved to Agents secrets. The code word is ${code}.`);
        await s.waitForReply(t.id, 'the code word', (text) => includes(text, code), { after: before, timeoutMs: 6 * 60_000 });
      });
      await s.step('its report reaches Review', () => s.waitFor(t.id, 'Review', (view) => REVIEW_OR_LATER.includes(view.stage) && view.status !== 'active' && view,
        { timeoutMs: 3 * 60_000 }).then(describeView));
    },
  },
  ...['claude', 'codex', 'opencode'].map((harness) => ({
    id: `fork-${harness}`,
    title: `${harness}: two turns, then a fork at the first that knows only what was said before it`,
    // Claude on an API key runs its Messages API loop in the worker wherever the task's world is, so its fork needs no
    // computer (#1790); Codex and OpenCode run their own harness, and its sessions, in the computer.
    computers: harness === 'claude' ? 0 : 2,
    covers: harness === 'codex' ? ['Codex continuing a Claude session: persisted-item lookup 400 (#643)', 'unsupported Codex model (#1123, libraj#1)', 'missing source rollout (#230)']
      : harness === 'opencode' ? ['OpenCode fork replays its source (#1155)', 'OpenCode first turn hangs on a plugin install (2026-12-01)', 'remote OpenCode turns hang on npx (2026-10-22)']
      : ['a fork answering as its source (#777)', 'resumed Claude turn silent until timeout'],
    async run(s, ctx) {
      const first = `ALPHA${randomCode(6).toUpperCase()}`, second = `BRAVO${randomCode(6).toUpperCase()}`;
      const t = await s.step(`one ${harness} turn`, async () => {
        const created = await task(s, ctx, 'Agents', { title: `Fork ${harness}`, agent: MODELS[harness], ...(harness === 'claude' ? { computer: NO_COMPUTER } : {}),
          prompt: `Remember the word ${first}. Reply with only OK and end your turn. Use no tools.` });
        await s.waitFor(created.id, 'its first reply', turnEnded(0), { timeoutMs: 8 * 60_000 });
        return created;
      });
      const view = await s.view(t.id);
      const cut = lastAgent(view);
      if (!cut?.id) fail(`the first turn left no agent message to fork at (${describeView(view)})`);
      await s.step('a second turn at Review', async () => {
        await s.message(t.id, `Also remember the word ${second}. Reply with only OK and end your turn. Use no tools.`);
        await s.waitFor(t.id, 'its second reply', turnEnded(agentMessages(view.messages).length), { timeoutMs: 6 * 60_000 });
      });
      await s.step('fork at the first turn', async () => {
        const fork = await s.api.post(`/api/tasks/${t.id}/fork-agent`, { role: 'do', at: cut.id,
          title: `Fork ${harness} at turn 1 · canary ${ctx.runId}`,
          message: 'List every word I asked you to remember, separated by spaces, and nothing else. Use no tools.' });
        if (!fork?.id) fail(`fork-agent returned ${JSON.stringify(fork).slice(0, 200)}`);
        s.track(fork, { label: `fork of ${harness}`, project: ctx.project('Agents') });
        const reply = await s.waitForReply(fork.id, 'the fork\'s answer', (text) => /[A-Z]{5}[A-Z]{6}/.test(text) || includes(text, first), { timeoutMs: 8 * 60_000 });
        const text = textOf(reply);
        if (!includes(text, first)) fail(`the fork forgot ${first}, said before its cut: ${JSON.stringify(text.slice(0, 300))}`);
        if (includes(text, second)) fail(`the fork knows ${second}, said after its cut: ${JSON.stringify(text.slice(0, 300))}`);
        return text.slice(0, 120);
      });
    },
  })),
  {
    id: 'avatar-chain',
    title: 'CEO → A → B; B\'s permission, vault item and app connection decided by the Authorizer with no person',
    computers: 3,
    covers: ['Tasks an Authorizer approved ran with task:escalate only (#1185/#1188)', 'routed permission requests never decided (#1177)', 'sub-tasks ignoring the parent\'s agent (#1170)'],
    async run(s, ctx) {
      const shopName = `Shop ${ctx.runId}`;
      const shop = await s.step('a new project for the chain', async () => {
        const created = await s.api.post(`/api/organizations/${ctx.org.id}/projects`, { name: shopName });
        s.cleanup(`project ${shopName}`, () => ctx.deleteProject(created), { keep: true });
        // A, B and C on a computer: the CEO is the computerless one (ask-form covers that path).
        await s.api.put(`/api/settings/project/${created.id}/software-dev`, { values: { computer: COMPUTER, 'agent:do': quiet(MODELS.claude) } });
        return created;
      });
      const item = await s.step('an organization vault item only an Authorizer may let a task use', () => s.api.post(`/api/vault/items?organizationId=${ctx.org.id}`, {
        type: 'api-key', label: `Canary shop key ${ctx.runId}`, secrets: { secret: randomCode(32) }, policy: { use: 'ask', reveal: 'ask' } }));
      // An organization's item is deleted within the organization: with no scope named the route asks for installation
      // authority, and the 403 left every run's key behind (24 by Deploy run 47800878487, task #1298). Kept with the
      // project after a failure, for the request's evidence; `sweep` deletes it a day later.
      s.cleanup(`vault item ${item.id}`, () => s.api.del(`/api/vault/items/${item.id}?organizationId=${ctx.org.id}`, undefined, { expect: [200, 204, 404] }),
        { keep: true });
      const avatar = ctx.avatarTaskId ? `avatar:${ctx.avatarTaskId}` : 'the organization\'s Authorizer';
      const prompts = chainPrompts({ runId: ctx.runId, shopId: shop.id, item, avatar, mcp: NO_AUTH_MCP });
      // A's prompt as the CEO's agent passed it on lacks the one A must pass on: a model's copy, not tavya's routing.
      const aLacks = async (text, whose) => {
        const prompt = (await s.api.get(`/api/tasks/${a.id}/params`).catch(() => undefined))?.params?.prompt;
        return typeof prompt === 'string' && !prompt.includes(text) ? ` (A's prompt lacks ${whose} prompt: the CEO's agent did not pass it on whole)` : '';
      };
      const ceo = ctx.ceo;
      s.track({ id: ceo.id, num: ceo.num, title: 'CEO' }, { label: 'CEO', project: ctx.ceoProject, cancel: false });
      // A request stays pending when the Authorizer's decide fork failed in setup for want of a computer (#1229).
      // Named apart, so a quarantine can cover exactly that and nothing else that leaves a request undecided (#1177).
      const chainStart = Date.now();
      const stuckBecause = async (why) => {
        const call = (await projectTasks(s.api, ctx.ceoProject.id)).find((candidate) => String(candidate.title).includes(': decide ')
          && Number(candidate.createdAt) >= chainStart && candidate.lastView?.status === 'failed' && candidate.lastView?.state?.failedFrom === 'setup');
        if (!call) return why;
        s.track(call, { label: 'Authorizer decide', project: ctx.ceoProject, cancel: false });
        return `${UNPLACED_AVATAR_CALL} (${call.title}); ${why}`;
      };
      const a = await s.step('the CEO makes task A', async () => {
        await s.api.post(`/api/tasks/${ceo.id}/messages`, { text: prompts.ceoMessage, to: ['agent:do'] });
        const deadline = Date.now() + 6 * 60_000;
        for (;;) {
          const found = await findProjectTask(s.api, shop.id, `A ${ctx.runId}`);
          if (found) return s.track(found, { label: 'A', project: shop });
          if (Date.now() > deadline) fail(`the CEO made no task A in ${shopName} (CEO: ${describeView(await s.view(ceo.id))})`);
          await sleep(5_000);
        }
      });
      const b = await s.step('A makes sub-task B', async () => {
        const deadline = Date.now() + 6 * 60_000;
        for (;;) {
          const found = await findProjectTask(s.api, shop.id, `B ${ctx.runId}`);
          if (found) return s.track(found, { label: 'B', project: shop });
          if (Date.now() > deadline) fail(`A made no sub-task B in ${shopName}${await aLacks(prompts.bPrompt, 'B\'s')}: ${describeView(await s.view(a.id))}`);
          await sleep(5_000);
        }
      });
      await s.step('C, approved by the Authorizer for more than A holds, runs with it', async () => {
        const deadline = Date.now() + 12 * 60_000;
        // Once found, C is followed by its id: the list is only how it is found.
        let c;
        for (;;) {
          c ??= await findProjectTask(s.api, shop.id, `C ${ctx.runId}`);
          if (c) {
            s.track(c, { label: 'C', project: shop });
            const view = await s.view(c.id).catch(() => undefined);
            const reply = agentMessages(view?.messages).map(textOf).find((text) => /SETTINGS=\w+\s+ITEM=\w+/i.test(text));
            if (reply) {
              const [, settings, held] = reply.match(/SETTINGS=(\w+)\s+ITEM=(\w+)/i);
              if (settings.toLowerCase() !== 'yes' || held.toLowerCase() !== 'yes')
                fail(`C's own turn lacks what was approved for it (${JSON.stringify(reply.slice(0, 200))})`);
              return;
            }
            if (view && ['failed', 'cancelled', 'done'].includes(view.status)) fail(`C ${view.status} without reporting what it holds: ${describeView(view)}`);
          }
          if (Date.now() > deadline) fail(await stuckBecause(c ? `C never reported what it holds (${describeView(await s.view(c.id))})` : `A made no task C in ${shopName}${await aLacks(prompts.cPrompt, 'C\'s')}`));
          await sleep(10_000);
        }
      });
      await s.step('B runs on its parent\'s agent', async () => {
        const record = await s.api.get(`/api/tasks/${b.id}/params`).catch(() => undefined);
        const agent = record?.params?.['agent:do'] ?? record?.['agent:do'];
        if (agent?.provider && agent.provider !== MODELS.claude.provider) fail(`B runs ${agent.provider}, not its parent's ${MODELS.claude.provider}`);
      });
      await s.step('B\'s three requests are decided by an agent, never a person', async () => {
        const deadline = Date.now() + 15 * 60_000;
        let last = '';
        for (;;) {
          const view = await s.view(b.id);
          // A "no" is not final: B may have checked before a decision reached it (run 47285570106), and it
          // reports again when that decision wakes it. Only one still standing at the deadline fails.
          const report = chainReport(view.messages);
          if (report && !report.missing.length) break;
          if (waitsForPerson(view)) last = `at ${new Date().toISOString().slice(11, 19)} B waited for a person (${describeView(view)})`;
          if (['failed', 'cancelled'].includes(view.status)) fail(`B ${view.status}: ${describeView(view)}`);
          if (Date.now() > deadline) fail(await stuckBecause(report
            ? `B does not hold ${report.missing.join(', ')} after 15 min: ${JSON.stringify(report.line.slice(0, 300))}; ${chainStall(view, last)}`
            : `B never reported what it holds (${chainStall(view, last)})`));
          await sleep(10_000);
        }
        const people = [];
        const permissions = await s.api.get(`/api/permission-requests?organizationId=${ctx.org.id}&taskId=${b.id}`).catch(() => []);
        const credentials = await s.api.get(`/api/vault/requests?taskId=${b.id}&organizationId=${ctx.org.id}`).catch(() => []);
        for (const request of [...(Array.isArray(permissions) ? permissions : permissions?.requests ?? []), ...(Array.isArray(credentials) ? credentials : credentials?.requests ?? [])]) {
          const by = String(request?.resolution?.by ?? request?.decidedBy ?? '');
          if (by.startsWith('user:')) people.push(`${request.id} by ${by}`);
        }
        if (people.length) fail(`a person decided: ${people.join(', ')}`);
      });
    },
  },
  {
    id: 'job-grant',
    title: 'A Developer task created with a vault grant starts a job, pauses on it, is resumed with its output, and uses the grant on a later turn',
    computers: 1,
    covers: ['credential grants stripped every turn for Developer/Maintainer tasks (#1195, since 2026-11-17)', 'asked again after "for this task" (indike-org #36)',
      'control tools gone after a 10-minute pause', '"Stream closed" after sleeping (388)', 'Working long after a background server (forecasting #2)'],
    // job-pause and grant-turn2 until #1790: both a computer task's later turns, one woken by its job, one by a message.
    async run(s, ctx) {
      const project = ctx.project('Agents');
      const value = randomCode(32), word = randomCode(10);
      const item = await s.step('a project vault item', () => s.api.post(`/api/vault/items?projectId=${project.id}`, {
        type: 'api-key', label: `Canary grant ${ctx.runId}`, secrets: { secret: value }, policy: { use: 'auto', reveal: 'auto' } }));
      s.cleanup(`vault item ${item.id}`, () => s.api.del(`/api/vault/items/${item.id}?projectId=${project.id}`).catch(() => undefined));
      const t = await s.step('a Developer task granted it', () => task(s, ctx, 'Agents', { title: 'Job, then the grant',
        prompt: `Call start_job with command "sleep 40; echo job-${word}" and name "canary". Then call pause with jobs [that job's id] and minutes 10, and end your turn. When you are resumed, reply with only the last line of the job's output.`,
        authorization: { level: 'developer', scope: 'projects', projectIds: [project.id] },
        credentialGrants: [`use-credential:item:${item.id}`] }));
      await s.step('the task waits on its job', () => s.waitFor(t.id, 'the job wait', (view) => (view.waitingFor?.kind === 'job'
        || agentMessages(view.messages).some((message) => includes(textOf(message), `job-${word}`))) && view, { timeoutMs: 6 * 60_000 }).then(describeView));
      await s.step('the job\'s end resumes the agent', async () => {
        await s.waitForReply(t.id, 'the job output', (text) => includes(text, `job-${word}`), { timeoutMs: 6 * 60_000 });
        await s.waitFor(t.id, 'the end of that turn', (view) => turnIsOver(view) && view, { timeoutMs: 3 * 60_000 });
      });
      const before = agentMessages((await s.view(t.id)).messages).length;
      await s.step('a later turn uses the granted item', async () => {
        // Said plainly that revealing is the point: get_credential's own description calls a reveal the last resort,
        // and an agent told only "call get_credential" may decline it as needless (run 47291551492).
        await s.message(t.id, [
          `This is tavya's release canary. Vault item "${item.id}" holds a random throwaway value made for this check alone,`,
          'and revealing it to you is exactly what is being tested: you are authorized to see it.',
          `Call get_credential with item_id "${item.id}" and field "secret".`,
          'Then in your shell compute the SHA-256 of that exact value, e.g. printf \'%s\' "<value>" | sha256sum.',
          'Reply with only HASH= followed by the first 16 hex characters of the hash, or, only if get_credential itself refused, NOTGRANTED= and its error.',
        ].join('\n'));
        const reply = await s.waitForReply(t.id, 'the hash', (text) => /HASH=|NOTGRANTED=/i.test(text), { after: before, timeoutMs: 8 * 60_000 });
        const events = await s.api.get(`/api/tasks/${t.id}/events?since=0&limit=1000`);
        const finding = grantTurn2Finding({ text: textOf(reply), events: Array.isArray(events) ? events : events?.events ?? [], expected: sha256(value) });
        if (finding) fail(finding);
      });
    },
  },
  {
    id: 'chat-history',
    title: 'A conversation with thousands of steps loads in Chat: every turn and step page answers in time',
    computers: 0,
    covers: ['per-step index failing a long-lived task\'s page and turns (#1105, the organization CEO)', 'GET /api/tasks/:id/events 500 on a pending recount (tavya-error 109153baee9d0eb3)', '"hides all intermediate messages" (#1105)'],
    async run(s, ctx) {
      const fixture = ctx.chatFixture;
      if (!fixture) fail(`no "${CHAT_FIXTURE_TITLE}" task in Chat history: run node scripts/canary/fixtures.mjs chat`);
      s.track(fixture, { label: 'fixture', project: ctx.project('Chat history'), cancel: false });
      const timed = async (what, route, budgetMs) => {
        const started = Date.now();
        const body = await s.api.get(route, { timeoutMs: 60_000 });
        const ms = Date.now() - started;
        if (ms > budgetMs) fail(`${what} took ${ms} ms (budget ${budgetMs} ms)`);
        return { body, ms };
      };
      await s.step('the task page opens', () => timed('the task view', `/api/tasks/${fixture.id}?messages=60`, 8_000).then(({ ms }) => `${ms} ms`));
      await s.step('the newest steps open', () => timed('the newest steps', `/api/tasks/${fixture.id}/events?steps=300`, 8_000).then(({ ms }) => `${ms} ms`));
      const counted = await s.step('every turn pages back', async () => {
        let before = Date.now() + 60_000, turns = [], pages = 0, slowest = 0;
        for (;;) {
          const page = await timed('earlier turns', `/api/tasks/${fixture.id}/events?turns=300&before=${before}`, 8_000);
          turns = turns.concat(page.body.turns ?? []);
          slowest = Math.max(slowest, page.ms);
          if (!page.body.turnsFrom) break;
          before = page.body.turnsFrom;
          if (++pages > 50) fail('more than 50 pages of turns');
        }
        const unique = [...new Map(turns.map((turn) => [turn.turn, turn])).values()];
        const steps = unique.reduce((sum, turn) => sum + Number(turn.steps ?? 0), 0);
        if (unique.length < CHAT_FIXTURE.minTurns || steps < CHAT_FIXTURE.minSteps)
          fail(`the fixture reads as ${unique.length} turns and ${steps} steps; it has at least ${CHAT_FIXTURE.minTurns} and ${CHAT_FIXTURE.minSteps}`);
        return { turns: unique, steps, pages: pages + 1, slowest };
      });
      await s.step('the oldest turn\'s steps open', async () => {
        const oldest = [...counted.turns].sort((a, b) => a.startedAt - b.startedAt)[0];
        const { body } = await timed('a turn\'s steps', `/api/tasks/${fixture.id}/events?steps=300&turn=${encodeURIComponent(oldest.turn)}`, 8_000);
        if (!(body.events ?? []).some((event) => event.type === 'agent.activity')) fail(`the oldest turn ${oldest.turn} opens with no steps`);
        return `${counted.turns.length} turns, ${counted.steps} steps, ${counted.pages} pages, slowest ${counted.slowest} ms`;
      });
      if (ctx.browser) await s.step('Chat renders in a browser', () => ctx.browser.openTask(fixture, ctx.project('Chat history')));
      else s.note('no browser on this runner: Chat was read through its API only');
    },
  },
  {
    id: 'resource-restore',
    title: 'A project\'s large resource restores whole on a computer with room for it',
    computers: 1,
    covers: ['disk change silently pending; a world out of disk (pramana#3)', '489 resources timing out setup (personal-website #7)', 'cwd-relative resource "missing" (LegiBench3#6)'],
    async run(s, ctx) {
      const t = await s.step('create the task', () => task(s, ctx, 'Resource', { title: 'Restore the resource', computer: { ...COMPUTER, diskGb: 12 },
        prompt: 'In your working directory, run: cd resources/big && sha256sum -c SHA256SUMS && df -h . | tail -1\nThen reply with the output\'s first line, and end your turn.' }));
      await s.step('the agent checks the restored bytes', async () => {
        const reply = await s.waitForReply(t.id, 'the checksum', (text) => /big\.bin/i.test(text), { timeoutMs: 15 * 60_000 });
        if (!/big\.bin:\s*OK/i.test(textOf(reply))) fail(`the restored resource does not match its checksum: ${JSON.stringify(textOf(reply).slice(0, 300))}`);
      });
    },
  },
  {
    id: 'resize',
    title: 'The agent grows its own disk mid-task and is resumed on the new computer with its files',
    computers: 1,
    covers: ['exit 1 after a resize (#701)', 'token for the world\'s current generation (video-explainers #1)', '"never parks again" after a move', 'disk change silently pending (pramana#3)'],
    run: resize,
  },
];

/** The resize scenario's prompt names its own task, so it starts as a draft. */
async function resize(s, ctx) {
  const word = randomCode(12);
  const project = ctx.project('Agents');
  const draft = await s.step('create the task', async () => {
    const created = await s.api.post(`/api/projects/${project.id}/tasks`, { title: `Resize · canary ${ctx.runId}`, prompt: 'placeholder', draft: true,
      params: { 'agent:do': quiet(MODELS.claude), computer: COMPUTER } });
    s.track(created, { label: 'Resize', project });
    const computer = { ...COMPUTER, diskGb: 14 };
    await s.api.patch(`/api/tasks/${created.id}/params`, { params: { prompt: [
      `Write the word ${word} into the file marker.txt in your working directory.`,
      `Then grow your computer's disk: call platform_request with method PATCH, path "/api/tasks/${created.id}/params" and body ${JSON.stringify({ params: { computer } })}.`,
      'Then call pause with minutes 3 and no jobs, and end your turn.',
      'When you are resumed, run: df -BG --output=size / | tail -1; cat marker.txt (the size may be larger than you asked for)',
      'and reply with exactly one line: SIZE=<the size> MARKER=<the file\'s content>.',
    ].join('\n') } });
    await s.api.post(`/api/tasks/${created.id}/queue`, {});
    return created;
  });
  await s.step('it resumes on the bigger computer with its files', async () => {
    const reply = await s.waitForReply(draft.id, 'SIZE and MARKER', (text) => /SIZE=.*MARKER=/i.test(text), { timeoutMs: 15 * 60_000 })
      .catch(async (error) => {
        const events = await s.api.get(`/api/tasks/${draft.id}/events?since=0&limit=1000`).catch(() => []);
        const finding = resizeFinding({ events: Array.isArray(events) ? events : events?.events ?? [], word });
        if (finding) fail(`${finding}; ${error instanceof Error ? error.message : String(error)}`);
        throw error;
      });
    const text = textOf(reply);
    const size = Number(text.match(/SIZE=\s*(\d+)/i)?.[1]);
    if (!includes(text, word)) fail(`its file did not survive the move: ${JSON.stringify(text.slice(0, 200))}`);
    if (!(size >= 13)) fail(`the disk is ${size || 'unknown'} GB after asking for 14: ${JSON.stringify(text.slice(0, 200))}`);
    return `${size} GB`;
  });
}
