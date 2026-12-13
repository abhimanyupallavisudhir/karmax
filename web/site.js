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
    page('/docs', 'docs/getting-started.md', 'Getting started', 'Docs', '2026-12-13'),
    page('/docs/how-it-works', 'docs/how-it-works.md', 'How it works', 'Docs', '2026-11-14'),
    page('/docs/computers', 'docs/computers.md', 'Cloud computers', 'Docs', '2026-12-13'),
    page('/docs/chat-bots', 'docs/chat-bots.md', 'Chat bots', 'Docs', '2026-10-27'),
    page('/docs/cli', 'docs/cli.md', 'tavya CLI', 'Docs', '2026-10-18'),
    page('/docs/glossary', 'docs/glossary.md', 'Glossary', 'Docs', '2026-12-13'),
    page('/docs/claude-code-in-the-cloud', 'docs/claude-code-in-the-cloud.md', 'Run Claude Code in the cloud', 'Guides', '2026-12-13', 'Claude Code in the cloud'),
    page('/docs/parallel-agents', 'docs/parallel-agents.md', 'Run many agents in parallel', 'Guides', '2026-11-14', 'Parallel agents'),
    page('/docs/scheduled-tasks', 'docs/scheduled-tasks.md', 'Schedule tasks and react to events', 'Guides', '2026-11-14', 'Schedules and events'),
    page('/docs/agent-review', 'docs/agent-review.md', 'Let one agent review another', 'Guides', '2026-11-14', 'Agent review'),
    page('/docs/agent-payments', 'docs/agent-payments.md', 'Give an agent a card with a budget', 'Guides', '2026-11-14', 'Agent payments'),
    page('/docs/ignored-files', 'docs/ignored-files.md', 'Files Git ignores', 'Guides', '2026-11-14'),
    page('/docs/self-hosting', 'docs/self-hosting.md', 'Host tavya yourself', 'Guides', '2026-12-13', 'Self-hosting'),
    page('/compare', 'compare/index.md', 'tavya compared', 'Compare', '2026-12-07'),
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
    page('/about', 'about.md', 'About tavya', 'Site', '2026-12-07', 'About'),
    page('/changelog', 'changelog.md', 'Changelog', 'Site', '2026-12-07'),
  ];

  // The landing. A part is [screenshot, title, line, the picture's description].
  const landing = {
    headline: 'Your AI agents, working together.',
    lede: 'Give Claude Code, Codex and open models a shared workspace. They can use your files, sign in to apps and review each other’s work.',
    // Illustrative projects, never connected to an account. Each task shows
    // the handoff in detail when opened.
    examples: [
      { name: 'Product launch', icon: 'rocket', prompt: 'Launch our new pricing page and make a demo video.', tasks: [
        ['Build the pricing page', 'Codex', 'Done', 'Used the plans in the project wiki to build the page and test each checkout link.'],
        ['Review the changes', 'Claude', 'Done', 'Found a rounding error on annual plans. Codex fixed it and I verified the totals.'],
        ['Record the product demo', 'Gemini', 'Working', 'Recording the new checkout flow in a browser and generating a voiceover with the project’s credits.'],
        ['Publish the site and video', 'Codex', 'Waiting', 'Waiting for the video and your approval before publishing with the hosting account in the vault.'],
      ] },
      { name: 'Research', icon: 'flask', prompt: 'Find out why more customers left in March.', tasks: [
        ['Prepare the dataset', 'Claude', 'Done', 'Joined billing records with the latest customer export and removed duplicate accounts.'],
        ['Compare customer groups', 'Codex', 'Done', 'Traced the increase to monthly subscribers who joined during the winter sale.'],
        ['Check the analysis', 'Gemini', 'Working', 'Rerunning the notebook on a separate computer to check the result against the original exports.'],
        ['Write the research brief', 'Claude', 'Waiting', 'Once the numbers are verified, I’ll add the charts and findings to the team wiki.'],
      ] },
      { name: 'Travel', icon: 'plane', prompt: 'Plan a team trip to Lisbon for under $900 per person.', tasks: [
        ['Find dates that work', 'Gemini', 'Done', 'Checked the shared calendar. Everyone is free from May 4 to 7.'],
        ['Compare flights and hotels', 'Claude', 'Done', 'Found direct flights and a hotel near the venue for $835 per person.'],
        ['Book the flights', 'Claude', 'Waiting', 'The fare is within budget. Your card settings require approval before I pay.'],
        ['Share the itinerary', 'Gemini', 'Waiting', 'I’ll add the booking references from the confirmation emails and send the itinerary to the team.'],
      ] },
    ],
    story: 'Our agents made this demo video in tavya, from the first script to the final edit.',
    steps: ['How a task works', [
      ['write', 'Describe the outcome', 'Tell the agent what the video should show and who will watch it.', 'The new-task form with a prompt written in plain words'],
      ['work', 'Follow the work', 'See the agent read your wiki, record the app and edit the footage.', 'The agent records the app in a browser'],
      ['review', 'Review and approve', 'Watch the video, request changes or approve it.', 'A task in review, with the video its agent attached'],
    ]],
    autonomy: ['Choose what runs on its own', 'Let agents start tasks, check each other’s work and merge changes. Keep the decisions you want for yourself.', [
      ['autonomous', 'Delegate the review', 'Pick another model to review a task, or let agents run the entire project.', 'The new-project form with “Fully autonomous project” switched on'],
      ['automations', 'Set work to repeat', 'Start tasks on a schedule, after an event or when another task finishes.', 'Examples of recurring tasks and when they run'],
    ]],
    automations: [
      ['Fix deployment errors', 'when the server reports an error'],
      ['Update dependencies', 'when a dependency releases'],
      ['Write release notes', 'after the release task lands'],
      ['Maintain the project wiki', 'every Monday'],
      ['Back up the database', 'every night at 3:00'],
    ],
    features: ['What your agents share', [
      ['fan-out', 'A team of agents', 'People and agents can split up work, ask each other for help and review results in the same project.', 'A task’s sub-tasks, each done by its own agent'],
      ['vault', 'Accounts and a budget', 'Agents can verify new accounts by email, use passwords without seeing them and pay within a limit you set.', 'The vault with logins and keys agents may use'],
      ['models', 'Your choice of models', 'Run Claude Code, Codex or OpenCode on your plan or API key. Use your credits to generate images, video and speech.', 'The model picker'],
      ['files', 'Files beyond Git', 'Keep versioned datasets and databases beside your repos. Each task gets its own .env file and can read the team’s shared wiki.', 'A project’s Files: two repositories beside folders of datasets, docs and photos'],
    ]],
    // Quotes (named customers only; initial-only quotes removed).
    quotes: [],
    // Questions a visitor asks before signing up: [question, answer in Markdown]. An
    // answer naming {{trialCredit}} or {{trialDays}} shows only where there is a free trial.
    answers: ['Questions', [
      ['How is this different from Claude Code on the web or Codex cloud?',
        ['Those run one vendor’s agent on that vendor’s computers. Here:', '',
          '- **Any model.** Claude Code, Codex and open models share one list, collaborate in one thread, and review each other’s work — plus built-in image, video and speech generation on one credit.',
          '- **More than code.** Papers, websites, media, files and errands: a project works like Drive with agents that run straight on it.',
          '- **Your whole project.** `.env` and key files are written back in place, large datasets and databases are versioned, and shared project wikis give agents durable memory.',
          '- **Real accounts.** Blind-use password vault, live 1Password/Bitwarden/pass, your own browser & residential IP relay, a dedicated mailbox to sign up for services, and payment cards with task budgets.',
          '- **Workflows you set.** Shared team workspaces with one permission engine for people and agents, dependencies, hooks, schedules, and cross-model review.',
          '- **The autonomous company.** Agents create, message, review, confirm and merge each other’s tasks, and Authorizers approve requests within a budget.',
          '- **Yours to run.** Open source (AGPL-3.0), durable on Temporal, and able to run on your own cloud accounts.', '',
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
        'They are encrypted in a vault. For each one you choose whether an agent may use it without asking, and whether it may ever see it. Payments have a budget per task; anything above it waits for your approval. [Security](/legal/security).'],
      ['Can agents act without asking me?',
        'Only as far as you allow. An agent never has more access than the person who started its task, and its result waits in Review for you, a teammate or another agent.'],
      ['Do I need GitHub?',
        'No. Without it your code lives in Git repositories we host, and you can move them to GitHub later.'],
      ['Is it open source?',
        'Yes, under the GNU AGPL-3.0. Read [the source](https://github.com/abhimanyupallavisudhir/karmax), or [run it on your own server](/docs/self-hosting).'],
    ]],
  };

  // How tavya compares, on the landing and on /compare: grouped rows where
  // almost every cell is 'yes' (green ✓), 'no' (red ✕), a crisp shortfall string
  // (red-tinted, e.g. 'Claude only', 'no versions', 'waitlist; local'), or
  // ['yes', 'text'] for a positive qualifier in green.
  const compareGroups = [
    ['Models & teams', [
      ['Shared team workspaces & roles', { tavya: 'yes', claude: 'private projects', codex: 'personal tasks', devin: 'yes', cursor: 'yes', paperclip: 'yes' }],
      ['Choose any model & harness', { tavya: 'yes', claude: 'Claude only', codex: 'OpenAI only', devin: 'fixed harness', cursor: 'fixed harness', paperclip: 'yes' }],
      ['Built-in image, video & speech generation', { tavya: 'yes', claude: 'no', codex: 'images only', devin: 'no', cursor: 'no', paperclip: 'no' }],
    ]],
    ['Beyond Git', [
      ['.env & key files put back in place', { tavya: 'yes', claude: 'env vars only', codex: 'env vars only', devin: 'env vars only', cursor: 'env vars only', paperclip: 'local only' }],
      ['Versioned large files, datasets & databases', { tavya: 'yes', claude: 'no versions', codex: 'no', devin: 'no', cursor: 'no', paperclip: 'no' }],
      ['Shared project & org wikis for agent memory', { tavya: 'yes', claude: 'private notes', codex: 'no', devin: 'personal only', cursor: 'no', paperclip: 'alpha plugin' }],
    ]],
    ['Real-world agency', [
      ['Blind-use vault + 1Password / Bitwarden / pass', { tavya: 'yes', claude: 'no', codex: 'browser only', devin: 'no blind-use', cursor: 'no', paperclip: 'BYO service' }],
      ['Agent mailbox (create & verify accounts)', { tavya: 'yes', claude: 'no', codex: 'no', devin: 'no', cursor: 'no', paperclip: 'BYO service' }],
      ['Payment cards with task budgets & approval', { tavya: 'yes', claude: 'no', codex: 'asks each time', devin: 'no', cursor: 'no', paperclip: 'no' }],
      ['Your own browser & residential IP relay', { tavya: 'yes', claude: 'extension only', codex: 'no', devin: 'no', cursor: 'no', paperclip: 'no' }],
    ]],
    ['Autonomy & infrastructure', [
      ['Cross-model review & inter-agent collaboration', { tavya: 'yes', claude: 'Claude only', codex: 'OpenAI only', devin: 'Devin only', cursor: 'Bugbot only', paperclip: 'yes' }],
      ['Full autonomy (deps, hooks, Authorizers, auto-merge)', { tavya: 'yes', claude: 'you merge', codex: 'you review', devin: 'no auto-merge', cursor: 'no task deps', paperclip: 'no PR landing' }],
      ['Hosted, durable cloud runs (Temporal)', { tavya: 'yes', claude: 'yes', codex: 'yes', devin: 'yes', cursor: 'yes', paperclip: 'waitlist; local' }],
      ['Bring your own cloud account', { tavya: 'yes', claude: 'Team+ only', codex: 'no', devin: 'yes', cursor: 'yes', paperclip: 'yes' }],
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

  // Normalize a comparison cell to { tone: 'yes' | 'no' | 'limit', text?: string }.
  const compareCell = (value) => {
    if (value === 'yes') return { tone: 'yes' };
    if (!value || value === 'no') return { tone: 'no' };
    if (Array.isArray(value)) return { tone: value[0] === 'yes' ? 'yes' : value[0] === 'no' ? 'no' : 'limit', text: value[1] };
    return { tone: 'limit', text: String(value) };
  };

  // The comparison as a Markdown table: what `{{comparison}}` in a page stands for.
  const comparisonTable = () => {
    const cell = (value) => {
      const parsed = compareCell(value);
      if (parsed.tone === 'yes') return parsed.text ? `✓ ${parsed.text}` : '✓';
      if (parsed.tone === 'no') return parsed.text ? `✕ ${parsed.text}` : '✕';
      return parsed.text || '✕';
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
      ['stage', 'Stages', 'A task moves through Setup, Working, PR, Review and Landing (merging), then Done. Its status says whose move it is.', 'setup, do, pr, review, merge (API)'],
      ['sub-task', 'Sub-task', 'A task another task started. Its parent waits for it and reviews its work.', 'is:subtask, create_sub_task'],
      ['draft', 'Draft', 'A task saved but not started. Edit it, then Run it when ready.', 'is:draft, queue (API)'],
      ['attempt', 'Attempt', 'Another try at the same task, side by side on its own computer. At Review you keep one, or several.', '?attempt=N'],
      ['fork', 'Fork', 'A new task whose agent starts out remembering another agent’s conversation: all of it, or up to one message (Fork from here).', 'fork_agent, resumeFrom, tavya fork'],
      ['long-running', 'Long-running', 'A task whose agent works for days from Notes it keeps (a wiki page), starting fresh from them. What isn’t in its Notes, it must look up again.', 'params.longRunning, long_running, Notes'],
      ['template', 'Template', 'A saved task form to start similar tasks from (n). Tasks made from it don’t change when it does.', 'templateId, tavya task new --template'],
      ['computer', 'Computer', 'The cloud computer a task works on, with the project’s repositories, wiki, data and secrets. Saved and stopped while idle.', 'world (API), computer provider'],
      ['wiki', 'Wiki', 'Skills and memories that agents read before working and update as they learn. Each project and organization has one.', '[[ in a prompt'],
      ['ask', 'Ask tavya', 'A question or errand for tavya. It goes to your organization’s CEO, or to a quick task with no computer, as Settings says.', 'Ask (A), /ask'],
    ]],
    ['Starting work later', [
      ['trigger', 'Trigger', 'What starts a task later: other tasks finishing, a schedule, or an event. Without one, a task starts now.', 'dependency, schedule, event'],
      ['armed', 'Waiting for trigger', 'A task that starts by itself when its trigger fires. Run now starts it at once.', 'armed, is:armed'],
      ['repeatable', 'Repeatable task', 'A task that starts a fresh run each time its trigger fires or you press Run again. Each run is a task of its own.', 'series, is:series, is:run, repeatable'],
      ['follow-up-trigger', 'Follow-up trigger', 'Tells a started task’s agent something later: an event, a time, another task finishing. If the task is done, a fork carries on.', 'add_follow_up_trigger'],
      ['event', 'Event', 'Something that happened outside a task: GitHub activity, a webhook, a chat message, or an event a task emitted.', 'emit_event, tavya emit'],
      ['task-store', 'Task store', 'Ready-made tasks and automations to run or install in a project.', 'task-store (API), automations'],
      ['coordinator', 'Co-ordinator (CEO)', 'A task that never finishes: it runs its project or organization like a CEO, starting and steering other tasks, and checks in on a schedule.', 'permanent co-ordinator, params.coordinator'],
    ]],
    ['Who decides', [
      ['responder', 'Responder', 'Answers when a task’s agent asks something. You by default, or an agent. A sub-task’s parent answers for it.'],
      ['review', 'Review', 'Checks a task’s work before it lands: people or agents (Reviewers), one step after another. Confirm lands it; a message sends it back.', 'Review route, confirm (API, CLI)'],
      ['request', 'Request', 'An agent asks to use something it wasn’t given: a password, an app, a permission or money. Whoever owns it decides.', 'approval'],
      ['escalation', 'Escalation', 'A task asks named people for something only a person can give: an approval, a secret, a real-world action.', 'escalate_to_human'],
      ['avatar', 'Authorizer', 'An agent that approves requests for you, where you switch it on. Its forks act with its authorization and spend from its budget, without asking again.', 'is:authorizer, authorizer:<task id>, Callable by, avatar (API)'],
      ['authorization', 'Authorization', 'What a task’s agents may do: a permission level in some projects, plus passwords, apps and cards granted to it.', '_authorization, grants'],
      ['level', 'Permission level', 'A named set of permissions, such as Developer or Maintainer, given to people and to tasks alike.', 'role'],
      ['capability', 'Capability', 'One permission inside a level, such as task:create. Requests name them when a level isn’t enough.', 'capability id'],
      ['team', 'Team', 'A named group of people that can be given access, asked or set to review as one, e.g. @team:leaders.'],
      ['autonomous', 'Autonomous project', 'Nobody is asked: a co-ordinator (CEO) plans the work, agents answer and review, and an Authorizer decides requests within a budget.'],
      ['early-access', 'Early access', 'New features reach organizations that turned this on first, then everyone. They may still change.', 'feature flags'],
    ]],
    ['What agents can use', [
      ['vault', 'Vault', 'Encrypted passwords, keys and notes. Agents use them without seeing them, unless you allow it.', 'vault item, credential, Passwords'],
      ['personal', 'Personal', 'Your own passwords, cards and app accounts. They go with you, and only you or your Authorizer decide who uses them.', 'personal item, Only my tasks'],
      ['password-manager', 'Password manager', '1Password or Bitwarden, read live when a task uses a secret. tavya keeps that value, encrypted, only until the task ends.'],
      ['app', 'Connected app', 'An account in another app, such as Gmail or GitHub, that agents use through its tools.', 'connection, app account, MCP, Composio'],
      ['secret', 'Project secret', 'A value every task of a project gets as an environment variable, a .env line or a file.', 'tavya secrets'],
      ['card', 'Payment card', 'A card agents may pay with, up to a budget.', 'request_spend'],
      ['agent-account', 'Agent account', 'A Claude, Codex or other model login (or API key) that agents run on.', 'model login'],
    ]],
    ['Files and results', [
      ['repository', 'Repository', 'A Git repository of the project. Each task works on its own branch and lands through a pull request.'],
      ['data', 'Data', 'A project’s files that don’t belong in Git: datasets, databases, models. Versioned; a task’s changes become the next version when it lands.', 'resource (API, CLI), tavya diff'],
      ['files', 'Files', 'The project’s repositories, wiki and data as one folder tree, as a task’s computer has them.'],
      ['artifact', 'Artifact', 'A file a task attached for review, such as a report, an image or a video. Files lists them under Artifacts.', 'review info, review files'],
      ['bookmark', 'Bookmark', 'A pin on a message, shared with everyone on the task and listed under Artifacts.'],
    ]],
    ['Plan and billing', [
      ['credits', 'tavya credits', 'What pays for tavya’s computers, the AI models agents use through it and what agents buy. Your plan gives some each month; packs add more.', 'compute credit, managed compute'],
      ['credit-pack', '$10 pack', 'Credits bought once: $10 of them for $10 + tax. Used after the month’s credits, oldest first; each lasts until used or 12 months.', 'credit pack, compute pack, prepaid credit, POST …/subscription/credit'],
      ['auto-top-up', 'Auto top-up', 'Buys a $10 pack on the saved card when credits run low, up to a monthly limit you set.', 'compute top-up'],
    ]],
    ['Where to look', [
      ['for-me', 'For me', 'Tasks in this organization waiting on you: questions, reviews, approvals, assignments, mentions, and your drafts.', 'for:me'],
      ['inbox', 'Inbox', 'What needs you in every organization, plus notices. The bell counts what you haven’t read.', 'bell, notifications, /api/inbox'],
      ['todo', 'Status card', 'A task’s summary of what you need to know now: what needs you, answers to your questions, notes, and the agent’s work.', 'to-do list, update_status, tavya task status'],
      ['parameters', 'Parameters', 'A task’s settings: its agents, computer, authorization, triggers and budget. Some stay editable while it runs.'],
      ['priority', 'Priority', 'Which task gets model quota first when logins are busy; quota is kept back for higher priorities.', 'priority:>=2'],
      ['urgency', 'Urgency', 'How loudly a notification alerts you. Agents set it when they need you.'],
    ]],
  ].flatMap(([group, entries]) => entries.map(([id, term, tip, also]) => ({ id, term, tip, group, ...(also ? { also } : {}) })));
  // The glossary as Markdown: what `{{glossary}}` in a page stands for.
  const glossaryList = () => [...new Set(glossary.map((entry) => entry.group))].map((group) => `## ${group}\n\n${glossary
    .filter((entry) => entry.group === group)
    .map((entry) => `- **${entry.term}**: ${entry.tip}${entry.also ? ` *Also: ${entry.also}.*` : ''}`).join('\n')}`).join('\n\n');

  const source = 'https://github.com/abhimanyupallavisudhir/karmax';
  // Where else this product lives (schema.org sameAs).
  const sameAs = [source, 'https://www.npmjs.com/package/@tavya/cli', 'https://registry.modelcontextprotocol.io/v0/servers?search=io.tavya/tavya'];
  root.KarmaxSite = { pages, landing, compare, compareCell, comparisonTable, answers, glossary, glossaryList, source, sameAs };
})(typeof globalThis === 'object' ? globalThis : this);
