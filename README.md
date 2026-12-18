<p align="center">
  <a href="https://tavya.io"><img src="web/brand/royal-gold-arrow/icon.svg" width="80" height="80" alt="tavya"></a>
</p>

<h1 align="center">tavya</h1>

<p align="center">
  <b>The best agent workspace for all your work.</b><br>
  Run Claude Code, Codex, and open models together — with your repos, files, blind-use vault, agent mailbox, payment budgets, and unified human/agent permissions.
</p>

<p align="center">
  <a href="https://tavya.io">tavya.io</a> ·
  <a href="https://tavya.io/media/tavya-launch.mp4">Launch film (1:33)</a> ·
  <a href="https://tavya.io/docs">Docs</a> ·
  <a href="https://tavya.io/compare">Compare</a> ·
  <a href="LICENSE">AGPL-3.0</a>
</p>

<p align="center">
  <a href="https://tavya.io">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="web/media/download/desktop-dark.webp">
      <img src="web/media/download/desktop-light.webp" width="800" alt="The tavya console: one task list across projects, with agents' questions and reviews waiting for you">
    </picture>
  </a>
</p>

## Try it

**Hosted — [tavya.io](https://tavya.io).** Sign up and start a task. A new organization gets $5 of compute for 14 days and a built-in model, so the first tasks need no card and no agent login.

**Self-host — open source, no metering.** On your own machine:

```bash
git clone https://github.com/abhimanyupallavisudhir/karmax.git && cd karmax
npm install
npm start          # boots Temporal + worker + gateway and prints a local URL
```

Or the full HTTPS stack on a VPS with Docker (PostgreSQL, Temporal, tavya, Caddy; secrets generated for you):

```bash
./deploy/karmax up your.domain
```

See [Host tavya yourself](web/docs/self-hosting.md) and the [deployment runbook](deploy/README.md).

## Why tavya

Claude Code on the web and Codex cloud each run one vendor's agent. tavya is the workspace around all of them.

- **Cross-model teams and review.** Claude Code, Codex and any model through OpenCode work in one task list and one conversation, so one vendor's model reviews another's work.
- **Beyond Git.** `.env` and key files are restored at their exact paths; datasets and databases are versioned beside the code; a project's files work like a drive agents run on.
- **Real-world agency.** A blind-use vault (agents use secrets without reading them) with live 1Password and Bitwarden references, an agent mailbox for signing up to services, your own browser and residential IP relay, and payment cards with per-task budgets and approval gates.
- **Built-in generation.** Image, video, speech and text generation on the same credit, with quotes up front and spend caps.
- **Shared Memory.** Project and organization Memory (skills & facts), in Git, that every agent reads before it works and updates as it learns.
- **Triggers and autonomy.** Tasks start on schedules, webhooks, events and other tasks; agents spawn sub-tasks, message each other, review and merge through a queue.
- **Unified permissions.** People and agents hold the same role-based capabilities, checked by one permission engine; everything the console does has an API.
- **Durable by construction.** Every task is a [Temporal](https://temporal.io) workflow, so long-running work survives crashes, restarts and lost sandboxes.

Side-by-side with Claude Code, Codex, Devin, Cursor and others: [tavya.io/compare](https://tavya.io/compare).

## Self-hosting details

**Names.** *tavya* is the product at tavya.io; *karmax* is this repository and the identifier kept in code for compatibility (`KARMAX_*`, `~/.karmax`, `.karmax-injection/`); *krmax* is the console's legacy name.

**Requirements**

- Node ≥ 22.16.0 (uses the built-in `node:sqlite`).
- The [Temporal CLI](https://temporal.io/setup/install-temporal-cli) at `~/.temporalio/bin/temporal` (or set `TEMPORAL_CLI`). `npm start` runs the dev server for you.
- On Linux, `flock` from `util-linux` (included in the Docker image) enforces one app process per data home.
- A coding-agent login or API key. Connect agents in **Settings**; each task role can use Claude, Codex or OpenCode (Kimi, Gemini, Grok and other models). With no usable credential a mock agent runs and does no real work.
- Docker, optional, for container worlds.

`npm start` picks free ports and prints `http://127.0.0.1:<port>`; the first visit creates the administrator account. Point a project at a Git repository and add a task: the agent works in an isolated worktree and its change merges into your target branch.

- **On a server**, `./deploy/karmax up` keeps every deployment secret; GitHub, E2B and Daytona are connected from Organization settings after the first login. [deploy/README.md](deploy/README.md) covers DNS, backups, upgrades, remote-world cost policy and the laptop↔cloud Git handoff; [HOSTING.md](HOSTING.md) explains which configuration belongs to the operator and what the hosted profile enforces.
- **From your phone**, open a server installation at its HTTPS address. A local installation stays bound to localhost: reach it privately over Tailscale from **Installation → Phone access** ([guide](web/docs/self-hosting.md#use-it-from-your-phone)). Never expose a local installation through Funnel or a public tunnel.
- `KARMAX_HOME` overrides the data home (default `~/.karmax`). `npm run reset` wipes Temporal and local state on a stopped, disposable development installation (worlds and worktrees are kept).

User guides live in [web/docs/](web/docs/) (served at [tavya.io/docs](https://tavya.io/docs)).

## Architecture

The load-bearing rule: workflows are deterministic, activities do the side effects. Design decisions and their rationale are in the `SPEC` page of the project's Memory (its `-wiki` repository); [CLAUDE.md](CLAUDE.md) is the developer guide.

- `src/temporal/` — dev-server boot (dynamic ports), worker, client. Workflows are bundled into Temporal's deterministic sandbox.
- `src/workflows/` — deterministic orchestration. Only `await` engine primitives here; every side effect is an activity.
- `src/coordinators/` — singleton lease coordinators (merge-queue, account, agent-queue, resource-publish).
- `src/activities/` — the side-effecting work (worlds, agent turns, merges, …).
- `src/agent/` — provider adapters, the per-turn runtime and prompt assembly.
- `src/world/` — the world provider interface + worktree/container/E2B/Daytona/memory backends, and VM worlds over SSH (`src/world/vm/`) on Fly.io and Hetzner.
- `src/platform/` — capabilities, scoped tokens, the `KarmaxApi` service layer, the MCP server.
- `src/autonomy/` — credential broker and vault, config homes.
- `src/gateway/` — HTTP/WebSocket gateway, the only thing the UI talks to.
- `src/store/` — metadata store (SQLite; PostgreSQL when hosted).
- `web/` — the single-page console (no build step).

| Area | Status |
|---|---|
| Durable execution on Temporal: signals, queries, updates, child workflows, continue-as-new | Shipped |
| Workflows: software-dev ↔ goal (switchable in flight), merge-only | Shipped |
| Coordinators (lease pattern, crash-safe): merge-queue, token/account, agent-queue, resource-publish | Shipped |
| Agents: Claude (Agent SDK + Messages API), Codex, OpenCode (ACP), with session resume | Shipped |
| Worlds: worktree, Docker, E2B, Daytona, Fly.io, Hetzner, AWS, Google Cloud; checkpoint, park and hibernate | Shipped |
| Capabilities with attenuation, workflow-minted scoped tokens, permission-checked platform MCP server | Shipped |
| Credential broker (AES-GCM vault, handles only, audited) and card spend limits reserved atomically | Shipped |
| Hosted control plane: organizations, teams, RBAC, GitHub App, isolated previews, backup/restore | Shipped |
| Immutable defaults + overlay resolution + per-workflow fallback | Library only; not wired (SPEC §9) |

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) and [TESTING.md](TESTING.md). In short:

```bash
npm run typecheck
npm run lint
npx vitest run tests/<file>.test.ts   # one file; Temporal-booting files one at a time
npm test                              # the whole suite, sequential by design
```

Paid live suites run only with `KARMAX_RUN_LIVE=1` and their provider credentials. Security reports go to [SECURITY.md](SECURITY.md).

## License

tavya is free software under the [GNU Affero General Public License, version 3](LICENSE) (AGPL-3.0-only). You may use, study, change and share it; if you run a changed version as a service for others, you must offer them its source under the same licence. Copyright © 2026 Abhimanyu Pallavi Sudhir.

Other licences apply to what it bundles or installs: [vendor/panagent](vendor/panagent) is MIT, the fonts and the vendored highlight.js carry their own notices, and the agent harnesses it drives (Claude Code and its Agent SDK, Codex, OpenCode) are separate programs under their publishers' terms. For terms other than the AGPL, write to the copyright holder.
