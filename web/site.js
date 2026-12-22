// The public site in one place: which pages sit beside the console, the
// landing's words and the glossary. The console (web/app.js) draws them; the gateway
// (src/gateway/public-pages.ts) renders the same for search engines, link
// previews and agents that run no script — so the two cannot disagree.
(function (root) {
  // A Markdown page: [path, file under web/, title (the file's `# heading`), sidebar group, last changed,
  // its name in the sidebar where the title is too long for it].
  // `updated` is the sitemap's <lastmod>: change it when the page's content changes.
  const page = (path, file, title, group, updated, label = title) => ({ path, file, title, group, updated, label });
  const pages = [
    page('/docs', 'docs/getting-started.md', 'Getting started', 'Docs', '2026-12-16'),
    page('/docs/how-it-works', 'docs/how-it-works.md', 'How it works', 'Docs', '2026-11-14'),
    page('/docs/computers', 'docs/computers.md', 'Cloud computers', 'Docs', '2026-12-13'),
    page('/docs/chat-bots', 'docs/chat-bots.md', 'Chat bots', 'Docs', '2026-10-27'),
    page('/docs/cli', 'docs/cli.md', 'tavya CLI', 'Docs', '2026-10-18'),
    page('/docs/browser-extension', 'docs/browser-extension.md', 'Agents in your own browser', 'Docs', '2026-12-15', 'Browser extension'),
    page('/docs/security-architecture', 'docs/security-architecture.md', 'Security architecture', 'Docs', '2026-12-16'),
    page('/docs/glossary', 'docs/glossary.md', 'Glossary', 'Docs', '2026-12-13'),
    page('/docs/claude-code-in-the-cloud', 'docs/claude-code-in-the-cloud.md', 'Run Claude Code in the cloud', 'Guides', '2026-12-16', 'Claude Code in the cloud'),
    page('/docs/parallel-agents', 'docs/parallel-agents.md', 'Run many agents in parallel', 'Guides', '2026-12-16', 'Parallel agents'),
    page('/docs/scheduled-tasks', 'docs/scheduled-tasks.md', 'Schedule tasks and react to events', 'Guides', '2026-12-16', 'Schedules and events'),
    page('/docs/agent-review', 'docs/agent-review.md', 'Let one agent review another', 'Guides', '2026-12-16', 'Agent review'),
    page('/docs/agent-payments', 'docs/agent-payments.md', 'Give an agent a card with a budget', 'Guides', '2026-12-16', 'Agent payments'),
    page('/docs/ignored-files', 'docs/ignored-files.md', 'Files Git ignores', 'Guides', '2026-12-16'),
    page('/docs/self-hosting', 'docs/self-hosting.md', 'Host tavya yourself', 'Guides', '2026-12-16', 'Self-hosting'),
    page('/use-cases', 'use-cases/index.md', 'Built with tavya', 'Use cases', '2026-12-16'),
    page('/use-cases/pramana', 'use-cases/pramana.md', 'Pramāṇa: a 600-million-word corpus on a 200 GB disk', 'Use cases', '2026-12-16', 'Pramāṇa'),
    page('/use-cases/oversight-arena', 'use-cases/oversight-arena.md', 'OversightArena: an ML research paper, end to end', 'Use cases', '2026-12-16', 'OversightArena'),
    page('/use-cases/launch-film', 'use-cases/launch-film.md', 'The launch film, made by agents', 'Use cases', '2026-12-16', 'The launch film'),
    page('/compare', 'compare/index.md', 'tavya compared', 'Compare', '2026-12-15'),
    page('/compare/claude-code', 'compare/claude-code.md', 'tavya vs Claude Code on the web', 'Compare', '2026-12-07', 'Claude Code on the web'),
    page('/compare/codex', 'compare/codex.md', 'tavya vs Codex cloud', 'Compare', '2026-12-07', 'Codex cloud'),
    page('/compare/devin', 'compare/devin.md', 'tavya vs Devin', 'Compare', '2026-12-07', 'Devin'),
    page('/compare/cursor', 'compare/cursor.md', 'tavya vs Cursor cloud agents', 'Compare', '2026-12-07', 'Cursor'),
    page('/compare/paperclip', 'compare/paperclip.md', 'tavya vs Paperclip', 'Compare', '2026-12-07', 'Paperclip'),
    page('/compare/warp', 'compare/warp.md', 'tavya vs Warp Factories', 'Compare', '2026-12-07', 'Warp Factories'),
    page('/compare/manus', 'compare/manus.md', 'tavya vs Manus', 'Compare', '2026-12-07', 'Manus'),
    page('/compare/openclaw', 'compare/openclaw.md', 'tavya vs OpenClaw', 'Compare', '2026-12-07', 'OpenClaw'),
    page('/compare/vibe-kanban', 'compare/vibe-kanban.md', 'tavya as a Vibe Kanban alternative', 'Compare', '2026-11-14', 'Vibe Kanban'),
    page('/compare/terragon', 'compare/terragon.md', 'tavya as a Terragon alternative', 'Compare', '2026-11-14', 'Terragon'),
    page('/download', 'download.md', 'Download tavya', 'Site', '2026-11-28', 'Download'),
    page('/about', 'about.md', 'About tavya', 'Site', '2026-12-15', 'About'),
    page('/changelog', 'changelog.md', 'Changelog', 'Site', '2026-12-16'),
  ];

  // The landing (web/app.js renderLanding; src/gateway/public-pages.ts says the same for readers that run no script).
  const landing = {
    lede: 'Run Claude Code, Codex, and open models together. Give them your files, logins, and a budget — not your keys.',
    // The hero's second button: [label, where]. When the live showcase opens, this one line becomes
    // ['Explore a live project', '/tavya-demo/showcase'].
    explore: ['See what’s built with it', '#built-with-tavya'],
    // What has been built with tavya (the launch film's closing gallery):
    // [picture (web/media/landing/built-<name>.webp), title, line, link or '', the picture's description].
    built: ['Built with tavya.io', [
      ['tavya', 'tavya.io itself', '6,000 commits and 1,400+ tasks, shipped by its founder inside tavya.',
        'https://github.com/abhimanyupallavisudhir/karmax', 'tavya’s own task list: finished tasks such as “Upgrade Codex to 0.177.3”'],
      ['pramana', 'Pramāṇa', 'A 600-million-word corpus of Indian literature, with a Lab for exploring it. By @real_mahalingam.',
        'https://indike.org/pramana', 'Pramāṇa’s home page: Indian literature and primary sources, 602M words in 95 languages'],
      ['video', 'This video', 'The launch film above: scripted, voiced, rendered and checked by tavya agents.',
        '/use-cases/launch-film', 'The launch film’s first step, “Don’t babysit it all day.”, in a Review player for tavya-launch.mp4'],
      ['photos', 'Drive & Photos', 'Personal albums sorted by an agent, straight in Files.',
        '', 'An agent’s message under three photos: sorted 35 photos into 6 albums, removed 2 exact duplicates'],
    ]],
    // Where other agents stop: [name, label, title, line, points, picture's description].
    capabilities: ['Where other agents stop', [
      ['vault', 'Real-world agency', 'Real logins, a mailbox, your browser, and a budgeted card.',
        'Agents sign up, sign in and pay — only with what you allow.',
        ['Logins they use without seeing, or read live from 1Password and Bitwarden', 'Their own mailbox for confirmation emails', 'Your browser and home connection for sites that block the cloud', 'A card with a budget per task; anything over it waits for you'],
        'The vault: each login set to “Blind use: auto” and “Agent sees: ask”'],
      ['files', 'Beyond Git', 'Like Google Drive — except agents run straight on it.',
        'Repositories sit beside everything Git can’t hold.',
        ['.env and key files put back in place for every task', 'Versioned datasets, databases and large files', 'Papers, docs and photos in one Files tree', 'Image, video and speech generation built in, on one credit'],
        'A project’s Files: repositories beside versioned folders of datasets, docs and photos'],
      ['fan-out', 'Shared memory & autonomy', 'Agents that coordinate, remember, and run on autopilot.',
        'Big jobs fan out to sub-tasks, each with its own agent. Work starts itself.',
        ['An Authorizer approves requests within your policy and budget', 'Project and organization Memory: skills & facts in Git', 'Tasks that start on a schedule, an event or another task finishing'],
        'A task’s five sub-tasks, each done by its own agent'],
      ['models', 'Cross-model teams', 'Every model in one thread — checking each other’s work.',
        'Claude Code, Codex and open models through OpenCode work side by side, on your plan or an API key.',
        ['@-call another agent into any task', 'A second model catches the edge cases — and the eager agreement — the first one missed', 'Gemini, DeepSeek, Kimi and more, with effort per task'],
        'The model picker: Claude, Codex and OpenCode models in one list'],
      ['team', 'Teams', 'Built for teams. One permission model for people and agents.',
        'Share projects, tasks and reviews with your team.',
        ['An agent never has more access than the person who started it', 'Take access away and running agents lose it at once', 'Personal logins and cards stay yours to approve', 'Open source (AGPL-3.0): self-host it, or use ours'],
        'People and agents in one list, each with a role'],
    ]],
    // The autopilot picture's list, drawn with the console's parts: [title, when it runs].
    automations: [
      ['Fix errors in deployment', 'when the server reports an error'],
      ['Update dependencies', 'when a dependency releases'],
      ['Write the release notes', 'after the release task lands'],
      ['Maintain the project’s Memory', 'every Monday'],
    ],
    // Two other agents checking each other in one thread: [harness, model, what it said].
    thread: [
      ['claude', 'Claude Code', 'Added the CSV importer. All 48 tests pass.'],
      ['codex', 'Codex', 'Reviewed it: an empty file crashes the importer, and no test covers it. Fixed both.'],
    ],
    // The agency picture's two moments: [kind, title, detail, outcome].
    agency: [
      ['mail', 'Confirm your United account', 'Arrived in the agent’s mailbox', 'Confirmed'],
      ['card', 'United Airlines · $412.60', 'Card ···4242 · task budget $500', 'Within budget'],
    ],
    // The team picture: [initials, who, permission level, note].
    team: [
      ['A', 'Ann', 'Owner', ''],
      ['R', 'Ravi', 'Developer', ''],
      ['#', 'Agent of #412', 'Developer', 'started by Ravi'],
      ['$', 'Ann’s card ···1009', 'Personal', 'only Ann approves'],
    ],
    // Why it is safe to hand over: [title, line].
    trust: ['Safe to hand over', [
      ['Zero-exposure fill', 'Passwords and card numbers are typed into the page for the agent, never shown to the model.'],
      ['Live-bound permissions', 'An agent never exceeds the person who started it; revoke access and running turns narrow at once.'],
      ['Open source & auditable', 'AGPL-3.0, a full audit trail, and yours to self-host.'],
    ]],
    // The last word, under the brand mark.
    close: 'Hand off the whole project.',
    // Questions a visitor asks before signing up: [question, answer in Markdown]. An
    // answer naming {{trialCredit}} or {{trialDays}} shows only where there is a free trial.
    answers: ['Questions', [
      ['How is this different from Claude Code on the web or Codex cloud?',
        ['Those run one vendor’s agent on that vendor’s computers. Here:', '',
          '- **Any model.** Claude Code, Codex and open models share one list, work in one thread, and review each other’s work — plus built-in image, video and speech generation on one credit.',
          '- **More than code.** Papers, websites, media, files and errands: a project works like Drive with agents that run straight on it.',
          '- **Your whole project.** `.env` and key files are put back in place, large datasets and databases are versioned, and a shared project Memory gives agents what earlier ones learnt.',
          '- **Real accounts.** A blind-use password vault, live 1Password/Bitwarden/pass, your own browser and home connection, a mailbox to sign up for services, and payment cards with task budgets.',
          '- **Teams.** Shared workspaces, with one permission model for people and agents.',
          '- **End-to-end autonomy.** Agents create, message, review and merge each other’s tasks; dependencies, schedules and events start work; Authorizers approve requests within a budget.',
          '- **Yours to run.** Open source (AGPL-3.0), crash-proof hosted runs, or your own server and cloud account.', '',
          '[Compare](/compare).'].join('\n')],
      ['What does it cost to try?',
        'Nothing. A new account gets {{trialCredit}} of compute for {{trialDays}} days and a built-in model, so your first tasks need no card and no agent login. [Pricing](/pricing).'],
      ['Do I need a Claude or ChatGPT plan?',
        'No. A task can run on an API key, on the Claude or ChatGPT plan you already pay for, or on any model through OpenCode. You choose per task.'],
      ['Where does the work happen?',
        'Each task gets its own cloud computer with your repositories, a terminal and a browser. Use ours, or connect your own E2B, Daytona, Fly.io, Hetzner, AWS or Google Cloud account. [Cloud computers](/docs/computers).'],
      ['What about files Git ignores?',
        'They come along. `.env` values are kept as project secrets and written back for every task, credential files become secret files, datasets and databases become versioned project data, and dependencies are rebuilt by your install commands. [Files Git ignores](/docs/ignored-files).'],
      ['How are my logins, keys and card protected?',
        'They are encrypted in a vault. For each one you choose whether an agent may use it without asking, and whether it may ever see it. Payments have a budget per task; anything above it waits for your approval. [Security architecture](/docs/security-architecture).'],
      ['Can agents act without asking me?',
        'Only as far as you allow. An agent never has more access than the person who started its task, and its result waits in Review for you, a teammate or another agent.'],
      ['Do I need GitHub?',
        'No. Without it your code lives in Git repositories we host, and you can move them to GitHub later.'],
      ['Is it open source?',
        'Yes, under the GNU AGPL-3.0. Read [the source](https://github.com/abhimanyupallavisudhir/karmax), or [run it on your own server](/docs/self-hosting).'],
    ]],
  };

  // How tavya compares, on the landing and on /compare: grouped rows in three tones.
  // 'yes' is green ✓; ['partial', 'text'] is amber: most of it, in a weaker form (owner's
  // list, 2026-12-15: 'fixed harness', 'env vars only', 'no versions', 'no blind-use',
  // 'extension only'; 2026-12-20, the Memory row only: 'personal only', 'alpha plugin';
  // and Devin's vault, close to blind use but with no password-manager link: 'no 1Password');
  // 'no' is red ✕, and a bare string is a red shortfall: what it offers falls short of
  // the row (e.g. 'personal only' for team workspaces). ['yes', 'text'] is a green ✓ with a qualifier.
  const partial = (text) => ['partial', text];
  const compareGroups = [
    ['Models & teams', [
      ['Shared team workspaces & roles', { tavya: 'yes', claude: 'personal only', codex: 'personal only', devin: 'yes', cursor: 'yes', paperclip: 'yes' }],
      ['Choose any model & harness', { tavya: 'yes', claude: 'Claude only', codex: 'OpenAI only', devin: partial('fixed harness'), cursor: partial('fixed harness'), paperclip: 'yes' }],
      ['Built-in image, video & speech generation', { tavya: 'yes', claude: 'no', codex: 'images only', devin: 'no', cursor: 'no', paperclip: 'no' }],
    ]],
    ['Beyond Git', [
      ['.env & key files put back in place', { tavya: 'yes', claude: partial('env vars only'), codex: partial('env vars only'), devin: partial('env vars only'), cursor: partial('env vars only'), paperclip: 'local only' }],
      ['Versioned large files, datasets & databases', { tavya: 'yes', claude: partial('no versions'), codex: 'no', devin: 'no', cursor: 'no', paperclip: 'no' }],
      ['Shared project & org Memory for agents', { tavya: 'yes', claude: partial('personal only'), codex: 'no', devin: partial('personal only'), cursor: 'no', paperclip: partial('alpha plugin') }],
    ]],
    ['Real-world agency', [
      ['Blind-use vault + 1Password / Bitwarden / pass', { tavya: 'yes', claude: 'no', codex: partial('no blind-use'), devin: partial('no 1Password'), cursor: 'no', paperclip: 'BYO service' }],
      ['Agent mailbox (create & verify accounts)', { tavya: 'yes', claude: 'no', codex: 'no', devin: 'no', cursor: 'no', paperclip: 'BYO service' }],
      ['Payment cards with task budgets & approval', { tavya: 'yes', claude: 'no', codex: 'asks each time', devin: 'no', cursor: 'no', paperclip: 'no' }],
      ['Your own browser & residential IP relay', { tavya: 'yes', claude: partial('extension only'), codex: 'no', devin: 'no', cursor: 'no', paperclip: 'no' }],
    ]],
    ['Autonomy & infrastructure', [
      ['Cross-model review & inter-agent collaboration', { tavya: 'yes', claude: 'Claude only', codex: 'OpenAI only', devin: 'Devin only', cursor: 'Bugbot only', paperclip: 'yes' }],
      ['End-to-end autonomy (deps, approvals & merge)', { tavya: 'yes', claude: 'you merge', codex: 'you review', devin: 'no auto-merge', cursor: 'no task deps', paperclip: 'no PR landing' }],
      ['Hosted, crash-proof cloud runs', { tavya: 'yes', claude: 'yes', codex: 'yes', devin: 'yes', cursor: 'yes', paperclip: 'waitlist; local' }],
      ['Open source', { tavya: 'yes', claude: 'no', codex: 'CLI only', devin: 'no', cursor: 'no', paperclip: 'yes' }],
    ]],
  ];
  const compare = { title: 'How it compares', asOf: 'December 2026',
    // Checked against each vendor's own documentation in December 2026 (sources: web/compare/*.md).
    // 'no' also stands for "its documentation does not describe it".
    products: [
      { id: 'tavya', name: 'tavya' },
      { id: 'claude', name: 'Claude Code', path: '/compare/claude-code' },
      { id: 'codex', name: 'Codex', path: '/compare/codex' },
      { id: 'devin', name: 'Devin', path: '/compare/devin' },
      { id: 'cursor', name: 'Cursor', path: '/compare/cursor' },
      { id: 'paperclip', name: 'Paperclip', path: '/compare/paperclip' },
    ],
    groups: compareGroups,
    // Flat view of the landing rows for callers that iterate over rows directly.
    rows: compareGroups.flatMap(([, rows]) => rows),
    // What /compare adds, including where others are ahead.
    more: [
      ['Git hosts', { tavya: 'GitHub, tavya', claude: 'GitHub only', codex: ['yes', 'GitHub, GitLab'], devin: ['yes', 'GitHub, GitLab, Bitbucket, Azure'], cursor: ['yes', 'GitHub, GitLab, Bitbucket, Azure'], paperclip: ['yes', 'any'] }],
      ['Included in a plan you may already have', { tavya: 'no', claude: ['yes', 'Claude plans'], codex: ['yes', 'ChatGPT plans'], devin: 'no', cursor: ['yes', 'Cursor plans'], paperclip: ['yes', 'free self-host'] }],
      ['Desktop & phone apps', { tavya: 'desktop; phone web', claude: 'yes', codex: 'yes', devin: 'yes', cursor: 'yes', paperclip: 'web only' }],
    ] };

  // Normalize a comparison cell to { tone: 'yes' | 'partial' | 'no' | 'limit', text?: string }.
  const TONES = ['yes', 'partial', 'no'];
  const compareCell = (value) => {
    if (value === 'yes') return { tone: 'yes' };
    if (!value || value === 'no') return { tone: 'no' };
    if (Array.isArray(value)) return { tone: TONES.includes(value[0]) ? value[0] : 'limit', text: value[1] };
    return { tone: 'limit', text: String(value) };
  };
  // Each tone's mark, in the table and in its Markdown: ✓ has it, ◐ partly, ✕ not.
  const compareMark = { yes: '✓', partial: '◐', no: '✕', limit: '✕' };

  // The comparison as a Markdown table: what `{{comparison}}` in a page stands for.
  const comparisonTable = () => {
    const cell = (value) => {
      const { tone, text } = compareCell(value);
      return text ? `${compareMark[tone]} ${text}` : compareMark[tone];
    };
    const sections = [...compare.groups, ['Where others differ', compare.more]];
    return [`| | ${compare.products.map((product) => (product.path ? `[${product.name}](${product.path})` : `**${product.name}**`)).join(' | ')} |`,
      `|---|${compare.products.map(() => ':-:').join('|')}|`,
      ...sections.flatMap(([group, rows]) => [
        `| **${group}** | ${compare.products.map(() => '').join(' | ')} |`,
        ...rows.map(([label, values]) => `| ${label} | ${compare.products.map((product) => cell(values[product.id])).join(' | ')} |`),
      ])].join('\n');
  };
  // The landing's questions with an installation's numbers ({ trialCredit, trialDays });
  // an answer that needs a number the installation lacks is left out.
  const answers = (values = {}) => landing.answers[1].flatMap(([question, answer]) => {
    let complete = true;
    const filled = answer.replace(/\{\{(\w+)\}\}/g, (_, name) => values[name] ?? ((complete = false), ''));
    return complete ? [[question, filled]] : [];
  });

  // The glossary (/docs/glossary): tavya's ideas in plain words, one or two short
  // sentences each. The console's ⓘ beside an idea (conceptTip in web/app.js), this
  // page, `tavya glossary` and the agents all say these same words, so a change here
  // changes them everywhere. `also` lists the other names a person meets for it (in the
  // API, the CLI, search or the code); `see` points at where to read more.
  // Keep a tip under 160 characters: it is a tooltip, not documentation.
  const glossary = [
    ['Work', [
      ['task', 'Task', 'One piece of work for an agent or a person, from its prompt until it is done.'],
      ['stage', 'Stages', 'A task moves through Working, Review and Landing (merging), then Done. Its status says whose move it is: “Needs you: …” when it is yours.', 'setup, do, pr, review, merge, resolve, escalated (API)'],
      ['sub-task', 'Sub-task', 'A task another task started. Its parent waits for it and reviews its work.', 'is:subtask, create_sub_task'],
      ['draft', 'Draft', 'A task saved but not started. Edit it, then Run it when ready.', 'is:draft, queue (API)'],
      ['attempt', 'Attempt', 'Another try at the same task, side by side on its own computer. At Review you keep one, or several.', '?attempt=N'],
      ['fork', 'Fork', 'A new task, or another attempt of one, whose agent starts out remembering another agent’s conversation: all of it, or up to one message (Fork from here).', 'fork_agent, resumeFrom, tavya fork'],
      ['long-running', 'Long-running', 'A task whose agent works for days from its working memory, starting fresh sessions from it: what isn’t there, it must look up again.', 'params.longRunning, long_running'],
      ['template', 'Template', 'A saved task form to start similar tasks from (n). Tasks made from it don’t change when it does.', 'templateId, tavya task new --template'],
      ['computer', 'Computer', 'The cloud computer a task works on, with the project’s repositories, Memory, data and secrets. Saved and stopped while idle.', 'world (API), computer provider'],
      ['wiki', 'Memory', 'Skills and facts that agents read before working and update as they learn. Each project and organization has one.', 'wiki (its former name), read_memory, [[ in a prompt'],
      ['working-memory', 'Working memory', 'One agent’s own plan, open threads and decisions, kept as a page of Memory. A long-running agent starts each fresh session from it.', 'Notes (its former name), read_working_memory, update_working_memory'],
      ['ask', 'Ask tavya', 'A question or errand for tavya. It goes to your organization’s CEO, or to a quick task with no computer, as Settings says.', 'Ask (A), /ask'],
    ]],
    ['Starting work later', [
      ['trigger', 'Trigger', 'What starts a task later: other tasks finishing, a schedule, or an event. Without one, a task starts now.', 'dependency, schedule, event'],
      ['armed', 'Waiting for trigger', 'A task that starts by itself when its trigger fires. Run now starts it at once.', 'armed, is:armed'],
      ['repeatable', 'Repeatable task', 'A task that starts a fresh run each time its trigger fires or you press Run again. Each run is a task of its own.', 'series, is:series, is:run, repeatable'],
      ['follow-up-trigger', 'Follow-up trigger', 'Tells a started task’s agent something later: an event, a time, another task finishing. If the task is done, a fork carries on.', 'add_follow_up_trigger'],
      ['event', 'Event', 'Something that happened outside a task: GitHub activity, a webhook, a chat message, or an event a task emitted.', 'emit_event, tavya emit'],
      ['task-store', 'Task store', 'Ready-made tasks and automations to run or install in a project.', 'task-store (API), automations'],
      ['coordinator', 'CEO', 'A task that never finishes: it runs its project or organization, starting and steering other tasks, and checks in on a schedule.', 'co-ordinator, permanent co-ordinator, params.coordinator'],
    ]],
    ['Who decides', [
      ['responder', 'Responder', 'Answers when a task’s agent asks something. You by default, or an agent. A sub-task’s parent answers for it.'],
      ['autonomy', 'Autonomy', 'How much agents do without asking, per kind of action: Do, an Authorizer decides, or Ask. Yours; a task’s, only stricter; an organization’s for its things.', 'params.autonomy, /api/user/autonomy, /api/organizations/:id/autonomy, preset, Preset for new members, exception, Always ▾'],
      ['task-authorizer', 'A task’s Authorizer', 'Who approves a task’s requests for access, vault items or money: its creator, or people, teams or agents you name. If they can’t, everyone who can is asked.', 'params.authorizer, Lending: Do (Approve all I hold before)'],
      ['review', 'Review', 'Checks a task’s work before it lands: people or agents (Reviewers), one step after another. Confirm lands it; a message sends it back.', 'Review route, confirm (API, CLI)'],
      ['request', 'Request', 'An agent asks for something it wasn’t given: access, a vault item, an app or money. Each says who decides it, and why.', 'approval, Access request, permission request, authorization request'],
      ['escalation', 'Escalation', 'A task asks named people for something only a person can give: an approval, a secret, a real-world action.', 'escalate_to_human'],
      ['avatar', 'Authorizer', 'A task others can call in to decide or work for them. Its forks act with its authorization and spend from its budget, without asking again.', 'is:authorizer, authorizer:<task id>, Callable by, avatar (API)'],
      ['approver', 'Approver', 'The Authorizer that decides agents’ requests for a whole project or organization, as far as its own authority goes.', 'judge (API), Approver decides'],
      ['authorization', 'Authorization', 'What a task’s agents may do: a role in some projects, plus vault items, apps and cards granted to it.', '_authorization, grants'],
      ['role', 'Role', 'A named set of permissions, such as Developer or Project maintainer, given to people and to tasks alike. You can make your own.', 'level, profileId (API), --level (CLI), permission level'],
      ['capability', 'Capability', 'One permission inside a role, such as task:create. Requests name them when a role isn’t enough.', 'capability id'],
      ['team', 'Team', 'A named group of people that can be given access, asked or set to review as one, e.g. @team:leaders.'],
      ['autonomous', 'Autonomous project', 'Nobody is asked: a CEO plans the work, agents answer and review, and an Approver decides requests within a budget.'],
      ['early-access', 'Early access', 'New features reach organizations that turned this on first, then everyone. They may still change.', 'feature flags'],
      ['public-project', 'Public project', 'Anyone, signed in or not, can read its tasks, files and Memory, and change nothing. People, settings and secrets stay private.', 'publicReadOnly, publicProjects, /api/public'],
    ]],
    ['What agents can use', [
      ['vault', 'Vault', 'Encrypted passwords, keys, sessions and notes. Agents use them without seeing them, unless you allow it.', 'vault item, credential (API, tools), Passwords (its former name)'],
      ['personal', 'Personal', 'Your own vault, cards and app accounts. They go with you, and only you or your Authorizer decide who uses them.', 'personal item, Only my tasks'],
      ['password-manager', 'Password manager', '1Password or Bitwarden, read live when a task uses a secret. tavya keeps that value, encrypted, only until the task ends.'],
      ['app', 'Connected app', 'An account in another app, such as Gmail or GitHub, that agents use through its tools: its official MCP server if it has one, else Composio.', 'connection, app account, MCP, Composio'],
      ['secret', 'Project secret', 'A value every task of a project gets as an environment variable, a .env line or a file.', 'tavya secrets'],
      ['card', 'Payment card', 'A card agents may pay with, up to a budget.', 'request_spend'],
      ['agent-account', 'Agent account', 'A Claude, Codex or other model login (or API key) that agents run on.', 'model login'],
    ]],
    ['Files and results', [
      ['repository', 'Repository', 'A Git repository of the project. Each task works on its own branch and lands through a pull request.'],
      ['data', 'Data', 'A project’s datasets, databases and models: files kept outside Git. Versioned; a task takes all, some folders or none, and its changes land as the next version.', 'resource (API, CLI), tavya diff, tavya-data'],
      ['files', 'Files', 'The project’s repositories, Memory and data as one folder tree, as a task’s computer has them.'],
      ['artifact', 'Artifact', 'What a task shows you to check its work: a report, image, video, live preview or command to run. It tops the task’s Status; Files lists them under Artifacts.', 'review info, review files, preview, run action, create_review_info'],
      ['bookmark', 'Bookmark', 'A pin on a message, shared with everyone on the task and listed under Artifacts.'],
      ['app-password', 'App password', 'Lets one app or computer open your Files as you, and nothing else: a drive in Finder or Windows, rclone. Revoke it in Profile.', 'files-only personal token, files: true, WebDAV'],
    ]],
    ['Plan and billing', [
      ['credits', 'tavya credits', 'What pays for tavya’s computers, the AI models agents use through it and what agents buy. Your plan gives some each month; packs add more.', 'compute credit, managed compute'],
      ['credit-pack', '$10 pack', 'Credits bought once: $10 of them for $10 + tax. Used after the month’s credits, oldest first; each lasts until used or 12 months.', 'credit pack, compute pack, prepaid credit, POST …/subscription/credit'],
      ['auto-top-up', 'Auto top-up', 'Buys a $10 pack on the saved card when credits run low, up to a monthly limit you set.', 'compute top-up'],
    ]],
    ['Where to look', [
      ['for-me', 'For me', 'What waits on you: questions, reviews, approvals, assignments, mentions and steps, then your drafts. The bell shows every organization; counts skip drafts.', 'for:me, drafts, is:my-draft, bell, Inbox (its former name), /api/inbox'],
      ['todo', 'Status card', 'A task’s summary of what you need to know now: what needs you, answers to your questions, notes, and the agent’s work.', 'to-do list, update_status, tavya task status'],
      ['parameters', 'Parameters', 'A task’s settings: its agents, computer, authorization, triggers and budget. Some stay editable while it runs.'],
      ['priority', 'Priority', 'Which task gets model quota first when logins are busy; quota is kept back for higher priorities. Skip the queue runs a held task now.', 'priority:>=2, run-now (API)'],
      ['urgency', 'Urgency', 'How loudly a notification alerts you. Agents set it when they need you.'],
    ]],
  ].flatMap(([group, entries]) => entries.map(([id, term, tip, also]) => ({ id, term, tip, group, ...(also ? { also } : {}) })));
  // The glossary as Markdown: what `{{glossary}}` in a page stands for.
  const glossaryList = () => [...new Set(glossary.map((entry) => entry.group))].map((group) => `## ${group}\n\n${glossary
    .filter((entry) => entry.group === group)
    .map((entry) => `- **${entry.term}**: ${entry.tip}${entry.also ? ` *Also: ${entry.also}.*` : ''}`).join('\n')}`).join('\n\n');

  // A policy's page also links to these (the policy's own text is versioned; these are not): slug → [[label, path]].
  const policyLinks = { security: [['Security architecture', '/docs/security-architecture']] };

  const source = 'https://github.com/abhimanyupallavisudhir/karmax';
  // Where else this product lives (schema.org sameAs).
  const sameAs = [source, 'https://www.npmjs.com/package/@tavya/cli', 'https://registry.modelcontextprotocol.io/v0/servers?search=io.tavya/tavya'];
  // Who makes it (schema.org founder, and /about's "Who makes it"): their own profiles, not the product's.
  const founder = { name: 'Abhimanyu Pallavi Sudhir', image: '/media/founder.jpg',
    sameAs: ['https://x.com/abhimanyupasu/', 'https://github.com/abhimanyupallavisudhir', 'https://www.lesswrong.com/users/abhimanyu-pallavi-sudhir'] };
  root.KarmaxSite = { pages, policyLinks, landing, compare, compareCell, compareMark, comparisonTable, answers, glossary, glossaryList, source, sameAs, founder };
})(typeof globalThis === 'object' ? globalThis : this);
