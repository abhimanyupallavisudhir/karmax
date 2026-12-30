# Testing

```bash
npm test            # full suite (sequential, resource-capped)
npm run typecheck
npm run lint        # oxlint + warning and `as any` budgets that fail when exceeded (scripts/lint.ts)
npm run test:coverage   # same suite, instrumented; coverage dependency is installed by npm ci
```

## Coverage

`npm run test:coverage` is opt-in — instrumenting a run that already boots real
Temporal servers roughly doubles it. The config's `coverage.include` lists every
source module deliberately: a module with no tests at all shows up at 0% rather
than vanishing from the report, which is the gap worth seeing. Report lands in
`coverage/index.html`.

## Why tests are heavy (and how it's kept safe)

Most of karmax's behavior is only meaningful against the **real** durable engine,
so the integration tests don't mock Temporal — each integration test file boots
an actual `temporal server start-dev` process **and** a Temporal Worker (which
bundles the workflow code and runs a reusable-VM pool). Many integration files do this.

If those run **in parallel**, you get multiple Temporal servers and workers with
their thread pools at once, which can peg every core and exhaust RAM — enough to
freeze a laptop. The config prevents that:

- **`vitest.config.ts`** runs files **sequentially in a single process**
  (`fileParallelism: false`, `maxWorkers: 1`, `isolate: false`, `maxConcurrency: 1`), so at most
  **one** Temporal server + worker is alive at a time.
- **The Worker is resource-capped** (`src/temporal/worker.ts`):
  `maxCachedWorkflows`, `maxConcurrentWorkflowTaskExecutions`, and
  `maxConcurrentActivityTaskExecutions` are kept small so a single worker stays
  light. Override with `KARMAX_MAX_CACHED_WORKFLOWS`, `KARMAX_MAX_WFT`,
  `KARMAX_MAX_ACT` if you want more throughput on a big machine.

One process means whatever a file leaves behind reaches every later file, in
whatever order the shards put them. The setup files clean or refuse the known
cases (`tests/helpers/file-isolation.ts`); `tests/helpers/held-files.ts` fails
a file that removes a temporary directory while still holding a file in it
open (a SQLite store and its WAL, typically). A test that reopens a database
file takes it from `tempDatabase()` (`tests/helpers/temp-database.ts`), which
closes every store opened on it before removing it, pass or fail.

**Do not** re-enable parallelism for the integration tests (don't pass
`--no-file-parallelism=false`, `--pool=threads`, or raise `maxConcurrency`) on a
memory-constrained machine — that is what makes the suite overwhelm a laptop.

## Running a subset (lightest option)

To iterate without booting many servers, run one file or one test:

```bash
npx vitest run tests/store.test.ts            # pure unit tests, no Temporal
npx vitest run tests/pipeline.test.ts         # one Temporal server for that file
npx vitest run tests/pipeline.test.ts -t "merge queue"
```

These files need **no** Temporal server (fast, cheap, run them freely):
`ports`, `store`, `world`, `worktree-lock`, `merge`, `merge-wait`,
`coordinator-health`, `stage-transitions`, `security`, `mcp`, `overlays`,
`repo-path`, `deploy-edge`, `inbox`, `collaboration`, `web-regressions`.

These boot a Temporal dev server (heavier, one at a time):
`temporal`, `pipeline`, `workflows`, `gateway`, `autonomy`, `live-agent`.

Hosted deployments run on PostgreSQL. Store-level suites that cover tenancy,
billing or core store state run on both databases through
`tests/helpers/store-backends.ts` (`describe.each(storeBackends)`): SQLite
always, and PostgreSQL too when `KARMAX_TEST_POSTGRES_URL` is set, as it is on
every CI shard. Each PostgreSQL store gets a schema of its own, dropped when
its test ends. Locally:

```bash
KARMAX_TEST_POSTGRES_URL=postgres://user:password@127.0.0.1:5432/db npx vitest run tests/store.test.ts
```

Console UI tests exercise the real console: `tests/helpers/console-page.ts`
loads `web/` into Chromium with a scripted `/api`, so a test renders a
component with the console's own functions and then clicks, types and reads
the DOM and the requests made. (Chromium comes from `npx playwright install
chromium`, as in CI.) Do not assert on the text of `web/` or `src/` files:
`tests/source-text-ratchet.test.ts` fails on any such assertion.

On a phone: `tests/mobile-layout.browser.test.ts` fails on page-level sideways
scroll and on cut-off model names at 360 px, on menus that slip under other
controls when the keyboard opens, on a task toolbar that is not one row of
40 px icons with Details shown and only what does not fit in ⋯ (390 and 320 px), on a model list that is not a bottom sheet above the form's
buttons and the keyboard, and on a tab, small button, drop-down or chip under
40 px on a touch screen. Two opt-in modes help with layout work:

```bash
KARMAX_MOBILE_AUDIT=/tmp/audit npx vitest run tests/mobile-layout.browser.test.ts -t audits      # ~30 views at 360/390 px, light and dark: screenshots + report.md
KARMAX_DESKTOP_COMPARE=/tmp/desk npx vitest run tests/mobile-layout.browser.test.ts -t computer  # each view at 1280 px, as HEAD (KARMAX_DESKTOP_BASE) and as now, to diff
```

`KARMAX_MOBILE_VIEWS=task-form,model-picker` limits either to some views, and
`KARMAX_COMPARE_PHONE=390` makes the comparison a phone's at that width. The
comparison draws `now`, `base`, then `now` again: a view whose two `now` shots
differ (relative times, a pill that loads late) is noise, not a change.

## CI

CI (`.github/workflows/ci.yml`) splits the suite across parallel runners with
Vitest's `--shard`; each runner still runs its files one at a time. The
required `typecheck + tests` check passes only when the typecheck, every
shard and `deploy artifacts` pass. To reproduce a failing shard, run the same
slice locally:

```bash
npx vitest run --shard=2/18
```

A few files take minutes while most take under a second, so shards are
balanced by each file's measured duration (`tests/durations.json`, via
`tests/helpers/duration-sequencer.ts`) rather than by file count. Files
without a measurement are placed after the measured ones are balanced, one to
a shard (since each might be long), so they move no measured file; up to one
per shard is fine, so a new test file needs no measurement in its own pull
request (`tests/duration-sequencer.test.ts` fails past that). Measure them all
at once when it does, or a file you made much slower, locally:

```bash
npx vitest run --reporter=default tests/new.test.ts | npm run test:durations
```

and after larger test changes refresh all of them from a green CI run:

```bash
gh run view <run-id> --log | npm run test:durations
```

Durations drift: CI took a third longer than recorded by 2026-12-06 (CI #3874
timed out shard 5 with every test passing), so refresh them whenever a shard
runs well past its planned share, not only when files are added. A file
measured where a leg of it skips can be recorded far below its CI time:
`authz-properties.test.ts` was recorded at 58 s and took 260–370 s in CI
(its PostgreSQL leg runs only with `KARMAX_TEST_POSTGRES_URL`). With the
unmeasured `participant-waits-e2e.test.ts` (170 s) beside it, shard 8 timed
out on master twice (CI #4133, 2026-12-11). Refresh from every shard's log of
one CI run so all files are measured together; without `gh`, an agent can read
the logs through `GET /api/agent/github/actions/runs/<run>?view=log&jobId=<job>`
(paged with `offsetLines`).

No shard can finish faster than the slowest single file
(`github-pr-pipeline.test.ts`, about 7.4 minutes in CI). Each shard must also fit in half
the `test` job's timeout, so a runner twice as slow still finishes
(`tests/duration-sequencer.test.ts` checks this against the committed
durations). When it does not, add a number to the `shard` list; that helps
only while the shards are well above the slowest file; past it, split that
file.

Jobs install through `.github/actions/install`, which restores `node_modules`
from the Actions cache when the lockfile, platform and Node release match an
earlier run, and runs `npm ci` only on a miss; the shards also cache the
locked Playwright release's Chromium.

`deploy artifacts` installs the turnkey stack exactly as an operator does
(`./deploy/karmax up karmax.localhost`), then checks the booted hosted cell:
the edge routes to it, and the app reaches PostgreSQL only as its own role.
Pull requests that change only tests, docs or other workflows skip it.
`tests/hosted-main.test.ts` boots `src/main.ts` as a hosted cell on the
shards' PostgreSQL and a Temporal dev server; it needs
`KARMAX_TEST_POSTGRES_URL`, like every PostgreSQL test.

### Container images: no single registry

GitHub's hosted runners share IP addresses, so a registry's per-IP limit can
refuse every runner at once: Docker Hub on 2026-12-16 (245 jobs) and ECR
Public on 2026-12-30 (53 jobs, "Data limit exceeded") failed test shards in
`Initialize containers`, where a `services:` container is pulled from its one
registry before any step can help. So no job depends on one registry:

- **The shards' PostgreSQL** is started in steps, not as a service.
  `.github/actions/pull-image` pulls the digest pinned in `.github/ci-images`
  from the first registry that serves it: `ghcr.io/<owner>/mirror` (with the
  job's own read-only token), ECR Public, Docker Hub (logged in), then
  `mirror.gcr.io`, going through the list again after 10 s and 30 s. It boots
  while the job installs; `Wait for PostgreSQL` joins it before the tests.
  The step summary names the registry that served it and any that refused.
- **Every other Docker Hub pull** (the Docker suites' `node:22`, the deploy
  artifacts' bases and stack, the VM image's base) goes through
  `.github/actions/docker-hub-mirror`: the daemon tries `mirror.gcr.io`
  first and Docker Hub after it.

`.github/workflows/mirror-images.yml` copies each image of `.github/ci-images`
to GHCR by digest when that file changes on master, weekly and on demand
(Actions → Mirror CI images → Run workflow). To move PostgreSQL to a newer
image, put its index digest in `.github/ci-images`
(`docker buildx imagetools inspect postgres:16 --format '{{json .Manifest}}' | jq -r .digest`);
until the copy lands on master, CI pulls it from ECR Public, so nothing waits
on the mirror.

## The live-agent test

Every suite that imports `tests/helpers/live-gate.js` (`live-agent`, `cloud-live`,
`e2b-workflow-live`, `github-live`, the Daytona suites, …) requires `KARMAX_RUN_LIVE=1`
in addition to its credentials. They spend model or
provider credit or write to a GitHub fixture, so ordinary `npm test` never runs them:

```bash
KARMAX_RUN_LIVE=1 OPENAI_API_KEY=… npx vitest run tests/live-agent.test.ts
```

### Live tests in GitHub Actions

`.github/workflows/live.yml` runs every suite behind the live gate on demand
(Actions → Live → Run workflow, optionally one suite), and every Monday once
the repository variable `KARMAX_LIVE_SCHEDULE` is `true`; until then the
schedule does nothing. A suite whose secret is missing is skipped, and the
`choose suites` log says why.

The `LIVE_*` secrets must be secrets of the `live` environment, restricted to
the `master` branch and with a required reviewer, never repository secrets.
A dispatch runs the chosen branch's workflow file and test code, so a
repository secret would reach any branch someone can push. Every job also
refuses to run off master, but a branch can edit that guard away; the
environment's branch rule is the control.



| Suite | Secret | Runs |
| --- | --- | --- |
| `models` | `LIVE_ANTHROPIC_API_KEY`, `LIVE_OPENAI_API_KEY` (either) | `live-providers`, `effort-live` (its Claude Code and Codex cases, about $0.03), `long-running-api-key-live` (long-running mode on an API key: five turns resumed vs briefed, real Messages API and Temporal; about $3 on Opus, `KARMAX_LIVE_LR_MODEL` picks another; reads three of `docs/` when the wiki is not beside the checkout; wiki features/long-running) |
| `agent` | `LIVE_OPENAI_API_KEY` | `live-agent` |
| `claude` | `LIVE_CLAUDE_CODE_OAUTH_TOKEN` (+ repository variables `LIVE_<PROVIDER>_SHARE`, one public share link each for CLAUDE, CHATGPT, GEMINI, DEEPSEEK, GROK, PERPLEXITY, POE, MISTRAL, KIMI, QWEN, for the share imports) | `claude-permission`, `conversation-shares-live` (reads each link the way the task form does; Cloudflare and Gemini's RPC decide what a server may read) |
| `gateways` | `LIVE_OPENROUTER_API_KEY` | `model-gateways-live` (Claude Code via OpenRouter, and Claude Code and Codex through tavya's model-gateway proxy; wiki features/model-gateways; about $0.01 a run, capped by `KARMAX_LIVE_GATEWAY_BUDGET_USD`), `effort-live` (its OpenCode cases on Gemini 4 Neon, about $1.10 and 9 minutes a run, outside that cap), `long-running-live` (long-running mode on Claude Code: a rule told only in conversation survives a mid-session switch and a lost session; wiki features/long-running; about $0.20 of Sonnet, `KARMAX_LIVE_LR_HARNESS=codex` for Codex) |
| `e2b` | `LIVE_E2B_API_KEY` | `cloud-live`, `e2b-workflow-live` (a task that pauses at Review, resumes and tears down), `e2b-computer-live` (a sized template really has its CPU, memory and disk), `generate-e2b-live` (generate saves a 6 MiB and a 40 MiB clip byte-exact into a sandbox and sends a 5 MB PNG reference from it; no model is called) |
| `daytona` | `LIVE_DAYTONA_API_KEY` (+ `LIVE_OPENCODE_ANTHROPIC_API_KEY` for OpenCode) | `daytona-live`, `daytona-environment-live`, `daytona-workflow-live`, `remote-acp-live`, `remote-acp-workflow-live` (OpenCode in a sandbox; skip without their model key) |
| `vm` | `LIVE_FLY_API_TOKEN`, `LIVE_HETZNER_API_TOKEN` (either; + `LIVE_VM_OPENAI_API_KEY` for the agent turn) | `vm-world-live` (per provider: a 100 GB world, a real OpenCode turn, park and wake, growth to 150 GB; deletes everything. A Fly organization needs a payment method: its free trial stops machines at 5 minutes) |
| `move` | `LIVE_E2B_API_KEY` and `LIVE_HETZNER_API_TOKEN` (both: the e2b and vm suites' own keys) | `computer-move-live` (an E2B world checkpointed and restored on a 100 GB Hetzner volume through `restoreWhereTaskRuns`, and the fallback to E2B when Hetzner refuses; ~4 min, deletes everything) |
| `github` | `LIVE_GITHUB_TOKEN`: a fine-grained token for the private `karmax-e2e-tests` repository only (Contents, Issues and Pull requests read and write; Commit statuses read). Clones and pushes go over HTTPS with it. | `github-live` |

In `tests/effort-live.test.ts` OpenCode, Claude Code and Codex each answer one
hard question at low and at high effort, through a recording proxy, and the
vendor's thinking tokens must grow with the effort that was sent. A case
without its key is skipped, so it runs in two suites, each with its own keys.
Run it too after bumping a harness or when an effort looks ignored, by hand
with `OPENROUTER_KEY`, `ANTHROPIC_API_KEY` and/or `OPENAI_API_KEY`: about $1.20
and 10 minutes for everything, nearly all of it Gemini 4 Neon.

The Daytona snapshot build keeps its own switch (`KARMAX_DAYTONA_LIVE_BUILD`)
and does not run there. The `e2b` and `daytona` suites together use about ten
minutes of sandbox time (2026-09-29); the model suites send a few small requests,
except `effort-live`.

## Docker test

`tests/container.test.ts` and `tests/services-docker.test.ts` use Docker. An
enabled suite fails if Docker is unavailable; explicitly skip them with
`KARMAX_SKIP_DOCKER=1` on a machine without a Docker daemon.

## Cleaning up stray processes

If a run is interrupted (or you `kill` the app by port instead of Ctrl-C), a
Temporal dev server child can be orphaned and keep using RAM. Find and clear them:

```bash
pgrep -af 'temporal server start-dev'    # list any orphans
ps -fp <pid>                             # identify the owning test before stopping it
```

Do not blanket-kill Temporal processes or run `npm run reset` on an active app:
the shared dev server survives normal Ctrl-C shutdown and is reused by the next boot.

## Agent MCP connections

Run these sequentially, including separately from typechecking. The ordinary
suite covers scoped CRUD and authorization, selection inheritance, registry
validation, OAuth state/refresh races, SSRF/DNS pinning, HTTP and SSE protocol
exchanges, hostile subprocesses, cancellation, lease revocation, cleanup, and
Claude/Codex API tool loops. The API-loop tests use local model-protocol fixtures;
they do not spend model tokens. `mcp-workflow.test.ts` additionally runs a real
Temporal task through Review and checks secret exclusion from workflow history.

```bash
TEMPORAL_CLI=/path/to/temporal npx vitest run tests/mcp*.test.ts
npm run typecheck
```

Additional checks deliberately require explicit infrastructure:

```bash
# New isolated tab in a test Chrome exposing CDP; real settings UI and gateway.
KARMAX_MCP_BROWSER_CDP=http://127.0.0.1:9222 npx vitest run tests/mcp-browser.test.ts
# Installed native Codex; isolated configuration, no login or model calls.
KARMAX_MCP_CODEX_BINARY=/path/to/codex npx vitest run tests/mcp-native-codex.test.ts
# Live Official Registry import followed by Microsoft Learn tool invocation.
KARMAX_MCP_LIVE_NETWORK=1 npx vitest run tests/mcp-deployment.test.ts
# Creates and destroys a real task environment (cloud providers incur charges).
KARMAX_MCP_LIVE_WORLD=container npx vitest run tests/mcp-deployment.test.ts
KARMAX_MCP_LIVE_WORLD=e2b npx vitest run tests/mcp-deployment.test.ts
KARMAX_MCP_LIVE_WORLD=daytona npx vitest run tests/mcp-deployment.test.ts
```

Cloud checks require their respective `E2B_API_KEY` or `DAYTONA_API_KEY`.
An explicitly requested deployment fails if its infrastructure is missing;
unrequested deployments are skipped. A skipped check is not verification.
OAuth fixtures do not establish compatibility with every real identity provider,
and native tool discovery does not establish successful live model tool use.
These checks reduce risk; they do not certify arbitrary third-party servers or
prove the absence of vulnerabilities.

## Daytona

Unit and SDK-contract regressions (no account or cloud credit required):

```bash
npx vitest run tests/daytona-world.test.ts tests/daytona-sdk.test.ts tests/provision-git.test.ts
```

With `DAYTONA_API_KEY` supplied securely in the environment, run these sequentially:

```bash
npx vitest run tests/daytona-live.test.ts tests/daytona-environment-live.test.ts
KARMAX_DAYTONA_LIVE_BUILD=1 npx vitest run tests/daytona-environment-live.test.ts
KARMAX_RUN_LIVE=1 npx vitest run tests/daytona-workflow-live.test.ts
KARMAX_MCP_LIVE_WORLD=daytona npx vitest run tests/mcp-deployment.test.ts
```

These create billable sandboxes and delete their own resources in `finally`.
Use a dedicated `KARMAX_HOME` to isolate their sandbox ownership labels. The
workflow test boots its own real Temporal server and uses a deterministic mock
model; it does not connect to a running Karmax service. The lifecycle suite also
initializes the actual native Codex app-server over a remote PTY, without a model
call. Coverage includes the API-key-only default, repository provisioning and
credential cleanup, files/stdin, background processes, terminals, signed HTTP
previews, desktop viewers, archive/cold restore, MCP credential scope and cleanup,
image sizing, and building/using a setup snapshot.

Daytona snapshots carry their own CPU/memory allocation; overrides apply to OCI
image creation. The adapter reports differing snapshot allocation in world
warnings instead of sending an invalid resource override. Custom network rules
require an eligible Daytona account tier. On lower tiers, the network test checks
an actionable rejection and absence of leaked sandboxes; it does not claim to
have verified allowlist enforcement. The other live tests use unrestricted
sandbox networking, still subject to Daytona account-level restrictions.

The setup-snapshot build test needs `write:snapshots` and `delete:snapshots` on
the Daytona API key and an explicit `KARMAX_DAYTONA_LIVE_BUILD=1`. Sandbox-only
keys can exercise every other live test. Missing snapshot permission is tested
as an actionable error at the SDK boundary.

None of those tests run a real model. To prove a subscription Claude or Codex
turn end to end in a remote sandbox — startup, Karmax platform tools, the
browser MCP and a resumed session — run the smoke script against an existing,
configured installation (it resolves the provider key and subscription login from
that installation's database and vault, and deletes its sandbox afterwards):

```bash
KARMAX_LIVE_TASK_ID=<existing task id> KARMAX_LIVE_WORLD_PROVIDER=daytona \
  KARMAX_LIVE_AGENT_PROVIDER=claude KARMAX_LIVE_BROWSER_URL=https://github.com \
  npx tsx scripts/live-cloud-subscription.ts
```

`KARMAX_LIVE_WORLD_PROVIDER` is `e2b` (default) or `daytona`. Lower Daytona
tiers only reach allowlisted hosts, so point `KARMAX_LIVE_BROWSER_URL` at one
(the default, example.com, is blocked there). Mock-model tests could not catch
tasks 361/362: Daytona typed the ~9 KiB Claude launcher into a terminal whose
kernel line buffer keeps only 4 KiB, and the agent never started.
