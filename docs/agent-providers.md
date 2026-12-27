# Coding harness and model-provider support

Karmax deliberately distinguishes a **coding harness** from a **model
provider**. A harness owns the agent loop, tools, sessions, permissions, and
structured progress. A model provider owns the model endpoint, subscription, or
API key. Conflating the two made “OpenCode with Kimi” impossible to represent
cleanly.

## Admission bar

A first-class harness must expose a documented, versioned, machine protocol
that can provide all of the semantics Karmax depends on:

- verified terminal success (transport closure is not success);
- persistent session identity and documented resume;
- native session fork. Transcript replay is not equivalent and is not sufficient
  for admitting a new first-class harness;
- structured assistant, reasoning, tool, and plan updates;
- cancellation and permission handling;
- image prompts and per-session MCP;
- an official way to isolate subscription/config state.

Provider stdout intended for people is not an integration API. We do not scrape
a TUI, depend on undocumented local databases, or spoof a client identity.

## Evaluated harnesses (July 2026)

| Harness | Official automation surface | Decision |
| --- | --- | --- |
| Claude Code | Claude Agent SDK | Native adapter retained. |
| Codex | app-server | Native adapter retained. |
| OpenCode | ACP, and a documented OpenAPI server/SDK | First-class via ACP v1 plus its capability-negotiated native fork method. It is the preferred general-model harness. |
| Kimi Code | `kimi acp`; documented `KIMI_CODE_HOME`; device-code login | **Not enabled as a harness.** Its current ACP capability matrix omits `session/fork`, which is a required Karmax semantic. Kimi models remain available through OpenCode. |
| Grok Build | `grok agent stdio` ACP; documented `GROK_HOME` and device login | **Not enabled as a harness.** Its current ACP initialization advertises load but not stable fork; it also omits image and standard model/effort configuration capabilities. xAI models remain available through OpenCode. |
| Cursor | Headless CLI with `stream-json` and a terminal result record | Deferred. It is suitable for batch scripts, but does not document a bidirectional app-server/SDK/ACP control plane with capability negotiation, per-session MCP, permission RPC, and native fork. Parsing its CLI stream would be a lower-quality adapter. |
| ForgeCode | Piped CLI and broad/custom model-provider configuration | Deferred. It is an attractive general harness, but no documented ACP/app-server/SDK control plane was found. Add it when one exists rather than binding Karmax to human CLI output. |
| Google Antigravity | Official CLI plus a Python SDK currently at v0.1 preview | Deferred until the SDK contract is stable and exposes the session/control parity above. Google/Gemini models are available now through OpenCode, without coupling Karmax to a preview SDK. |

Primary references:

- ACP stable protocol: <https://agentclientprotocol.com/protocol/v1/overview>
- ACP official TypeScript SDK: <https://github.com/agentclientprotocol/typescript-sdk>
- OpenCode ACP/server/provider docs: <https://opencode.ai/docs/acp/>,
  <https://opencode.ai/docs/server/>, <https://opencode.ai/docs/providers/>
- Kimi Code ACP/data/model docs:
  <https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-acp>,
  <https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-command>,
  <https://www.kimi.com/code/docs/en/kimi-code-cli/configuration/data-locations.html>,
  <https://www.kimi.com/code/docs/en/>
- Grok Build docs: <https://docs.x.ai/build/overview>,
  <https://docs.x.ai/build/cli/headless-scripting>,
  <https://docs.x.ai/build/settings/reference>
- Cursor headless contract: <https://docs.cursor.com/en/cli/headless>,
  <https://docs.cursor.com/en/cli/reference/output-format>
- ForgeCode providers: <https://forgecode.dev/docs/custom-providers/>
- Antigravity surfaces/SDK: <https://www.antigravity.google/docs/home>

## Re-evaluation, November 30, 2026 (task #1096)

The July reasons were rechecked against primary sources read on 2026-11-30
(each harness installed and sent a live ACP `initialize`). Rules: never pool,
share or resell a plan, nor route one person's plan to another; a vendor's own
login in its own or its partner's unmodified CLI is clear; tavya keeping and
renewing a plan's tokens, or terms silent on hosted use, is the owner's call; a
harness that brings no subscription or model tavya cannot already reach is not
added.

| Candidate | Verdict | Why (source) |
| --- | --- | --- |
| **GitHub Copilot** (Pro/Pro+/Business/Enterprise) through OpenCode | **Added** | GitHub supports it "through a formal partnership" ([changelog 2026-01-16](https://github.blog/changelog/2026-01-16-github-copilot-now-supports-opencode/)). The sign-in is a non-expiring GitHub token (`refresh` = `access`, `expires: 0`) that OpenCode sends as the bearer: nothing to renew, and a sandbox gets it as is. |
| **SuperGrok / X Premium** through OpenCode | **Built, off** (Early-access flag `supergrok-login`) | xAI: "Use your SuperGrok or X Premium subscription inside OpenCode" ([x.ai 2026-05-21](https://x.ai/news/grok-opencode)). Its refresh tokens are single-use and access tokens last an hour, so tavya must keep and renew them on its host: the grey part. xAI's terms: "You may not share your account credentials or make your account available to anyone else" ([ToS 2026-10-27](https://x.ai/legal/terms-of-service)); the AUP bars "Accessing the Services through unauthorized automated or non-human means" ([AUP 2026-08-14](https://x.ai/legal/acceptable-use-policy)). Owner decision pending. |
| ChatGPT Plus/Pro through OpenCode | **Built, off** (`chatgpt-opencode-login`, task #1098) | OpenCode's own sign-in (device code; it names itself `originator: opencode`), its own token family, renewed on the host. Still the same plan and models as tavya's native Codex sign-in, and OpenAI asks hosted apps to join the Sign in with ChatGPT waitlist ([cookbook](https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt)). |
| Claude Pro/Max through OpenCode | **Not built** (task #1098) | Removed from OpenCode since 1.3.0: the pinned 1.18.35 has no Anthropic plan sign-in at all. The only way left is a plugin that presents Claude Code's client id and headers, which is impersonation; tavya already runs the real Claude Code on a Claude plan ([legal](https://code.claude.com/docs/en/legal-and-compliance)). |
| OpenCode Zen / Go | **Owner decision** | API keys, no renewal. Terms: "only … for your own internal use" and no making "any account, API key, credentials … available to any third party" without written approval ([ToS 2026-11-25](https://opencode.ai/legal/terms-of-service)); tavya's vault holding the key may be that. |
| GitLab Duo through OpenCode | Wait | "Experimental" in OpenCode; each refresh invalidates both tokens (2 h access). |
| Gemini CLI + Google AI Pro/Ultra or free | **No** | Google stopped serving them in Gemini CLI on 2026-06-18 ([transition](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/)). |
| Gemini CLI + Code Assist Standard/Enterprise | **Owner decision** | Works (Google's own client, `oauth_creds.json`, `GEMINI_CLI_HOME`), but "using third-party software … to harvest or piggyback on Gemini CLI's OAuth" is banned ([FAQ](https://github.com/google-gemini/gemini-cli/blob/main/docs/resources/faq.md)) and tavya would keep the token. |
| Gemini CLI + API key / Vertex | **No** | Same models as OpenCode on a Google key, and its README now says "Not optimized for Gemini 4+" (0.71.1); Gemini 4 is current. ACP has `session/load` but no resume or fork. |
| Antigravity CLI (`agy acp`) + Pro/Ultra or free | **Built, off** (`antigravity-login`, task #1098) | A Go CLI with ACP (load/resume/list/close, no fork). Its terms forbid "using the Service in connection with products not provided by us" ([terms §6](https://antigravity.google/terms)). The keyring is not the only store: `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` keeps the sign-in in a file, which is what a server and a sandbox use. Not on npm (Google's checksummed builds). |
| Antigravity + Gemini API key | **Built, off** (same switch) | Free once the harness existed; it is the same CLI under the same terms. |
| Grok Build (`@xai-official/grok`, `grok agent stdio`) | Wait | ACP with load/resume/list (fork not advertised), MCP, images. With a key it duplicates OpenCode on an xAI key; its plan sign-in is the same grey question as SuperGrok above, which OpenCode already covers. |
| Kimi Code (`@moonshot-ai/kimi-code` 2.8.1) | **Built, off** (`kimi-code-login`, task #1098) | Fork, resume, load and HTTP MCP over ACP. "Kimi Code subscriptions are for personal interactive use only" and "Don't use Kimi Code for non-interactive automation" ([guidelines](https://www.kimi.com/en/help/kimi-code/community-guidelines)). The Kimi Code plan *keys* tavya ran in OpenCode are the same plan, so they are behind the same switch now. |
| Qwen Code / Alibaba Coding Plan | **Built, off** (`qwen-coding-plan`, task #1098), through OpenCode | Qwen Code has no sign-in of its own any more (`qwen auth` is removed); the Coding Plan is an `sk-sp-` key, which Alibaba supports in OpenCode, and OpenCode ships its providers (`alibaba-coding-plan`, `-cn`). Alibaba rules out "automated scripts, custom application backends, or any non-interactive batch calling scenarios" ([Alibaba Cloud](https://www.alibabacloud.com/help/en/model-studio/coding-plan)). |
| GitHub Copilot CLI (`copilot --acp`, preview) | Wait | GitHub's own agent, but the same Copilot plan as OpenCode above; ACP is a public preview. |
| Cursor CLI (`agent acp`) | Wait | A new plan and models (Composer); ACP is undocumented in `--help`; MCP over ACP unverified. Next candidate, with `CURSOR_API_KEY`, once a key exists for a live check. |
| Kiro CLI, Factory Droid, Cline CLI | Wait / no | Kiro untested; Droid and Cline bring no new plan or model (ClinePass aside). |
| Goose, Amp | No | Goose only wraps the Claude, ChatGPT and Gemini sign-ins; Amp has no ACP and allows "at most one human" per account. |

What changed in the code: OpenCode's subscriptions sign in on the host with
the pinned binary (`opencode-<os>-<arch>` optional dependencies; a Copilot
sign-in's GitHub.com question is answered), are renewed there under the login's
refresh lease before each remote turn (`src/agent/opencode-logins.ts`), and
reach a sandbox as access tokens only, except Copilot's bearer token. A token
that lapses mid-turn retries the turn. Settings → Agents lists them as
subscriptions (GitHub Copilot, SuperGrok), named `copilot:<name>` /
`supergrok:<name>`; a task on `github-copilot/<model>` without one says "Add a
GitHub Copilot account".

ACP's core v1 surface is stable, while the `session/fork` RFD is still formally
marked Draft. OpenCode nevertheless ships official fork support (added in
v1.1.30), and the official ACP SDK exposes the negotiated method. Karmax treats
that capability as mandatory: every OpenCode initialization must advertise
native fork, resume/load, and image prompts or the adapter rejects the installed
version with an update error. It never silently degrades an admitted OpenCode
installation to transcript replay.

## Plan sign-ins behind switches (November 30, 2026, task #1098)

The owner judged five plans not allowed under their vendors' current terms and
is asking each vendor. Four are built complete and **off**, one Early-access
flag each (`src/config/feature-flags.ts`), so the operator can turn one on in
Installation → Early access when its vendor says yes. Each switch's tooltip
quotes the vendor's terms in one line and says the decision is the operator's.

| Plan | Switch | How it runs | Tested |
| --- | --- | --- | --- |
| Antigravity (Google AI Pro/Ultra; Gemini API key) | `antigravity-login` | New ACP harness `antigravity` (`agy acp`, 1.5.20, Google's sha512-checked builds, `acp-packages.ts`) | Real CLI, offline: sign-in, renewal, sandbox token (a local stand-in for Google's sign-in), turns on a key (a local Gemini API), MCP and control tools, session restore in a new sandbox, fork, quota |
| Kimi Code plan (sign-in; plan keys) | `kimi-code-login` | ACP harness `kimi` (`kimi acp`, 2.8.1, npm), admitted; plan keys also in OpenCode | Real CLI, offline: sign-in, renewal, sandbox token, MCP and control tools, restore, native fork, models, quota |
| Alibaba Coding Plan (Qwen) | `qwen-coding-plan` | An API key on OpenCode's own `alibaba-coding-plan` / `-cn` providers | Remote OpenCode turn (stub) |
| ChatGPT Plus/Pro through OpenCode | `chatgpt-opencode-login` | `opencode auth login --provider openai --method "ChatGPT Pro/Plus (headless)"` | Remote OpenCode turn (stub): host renewal, access-only sandbox token |
| Claude Pro/Max through OpenCode | — | Not built: impersonation is the only way (above) | — |

**Off means absent.** With a plan's flag off for an organization: no
subscription row, API-key vendor or harness in its console; the gateway
refuses the sign-in and the key; the model catalog lists none of its models; a
login or key that already exists is leased to no turn. A turn that only it
could run waits ("Antigravity is switched off on this installation — choose
another model, or stop this agent", marker `missing:<org>:<vendor>:operator`)
instead of failing, and the task form says "Antigravity is switched off". The
rule is one function of the registry (`planFlag`, `profilePlanFlag`,
`planAllowed` in `provider-registry.ts`), applied where credentials are
chosen (`resolveCredentialOrder`), read (`projectReadiness`) and offered
(the gateway). SuperGrok's existing switch now follows it too.

**Credentials never leave the host whole.** Every one of these sign-ins
reaches a sandbox as its access token only, and the host renews it before each
remote turn under the login's refresh lease (one refresh per token family,
across processes), as SuperGrok's is:
- *ChatGPT through OpenCode*: tavya calls OpenAI's token endpoint as OpenCode
  does (`opencode-logins.ts`), naming the client the token was issued to and
  no client headers of anyone's.
- *Kimi Code* and *Antigravity*: tavya does not call their token endpoints at
  all. The vendor's own CLI renews its own token on a private copy of the
  login: `kimi login` refreshes a token in its window and asks for nothing
  (`kimi-logins.ts`); Antigravity, given a copy marked expired, renews it when
  a session opens over ACP (`antigravity-logins.ts`). A sandbox's Kimi token
  has no refresh token and `expires_at: 0`, so Kimi Code there never tries to
  renew it; Antigravity's has no refresh token (its scopes include
  `cloud-platform`) and Antigravity uses the access token until it ends. A
  token that lapses during a long turn retries the turn, and the retry's
  renewal continues the same session.

**Sessions.** Kimi Code and Antigravity keep each session as files of their
own (`sessions/<workspace>/<id>/`; `conversations/<id>.db`,
`annotations/<id>.pbtxt`, `brain/<id>/`). After every turn the session is
closed over ACP (both write as they go; Kimi lost a turn's ending to a stop
before this) and its files travel to the host as one document
(`acp-session-files.mjs`), which a new sandbox imports only if it lacks the
session, checking every path against the session's own pattern. Kimi forks
natively; Antigravity has no `session/fork`, so its fork is a new session given
the whole conversation — the one place an admitted harness falls short of the
admission bar above, accepted because the owner asked for this harness.

**Failures the harnesses report as finished turns.** Antigravity ends a turn
whose model call failed with `end_turn` and a last message `⚠ agent executor
error: … Error 429 …`; Kimi Code ends it with `end_turn` and nothing at all,
recording `turn.ended { reason: "failed", error: { code, message } }` in its
session. tavya reads both as the provider's failure, so a plan's quota parks
the task on its reset like Claude's and Codex's.

**Antigravity's tool budget.** Antigravity 1.5.20 caps the tool declarations
it sends a model (about 118 KB as it writes them: ~26 KB of its own, each MCP
tool with a `toolSummary` argument added) and, past the cap, silently drops the
largest tools of any server. It gives a session's MCP servers about 5 s to
answer `initialize` and 10 s in all, then runs without them. All of tavya's 78
sandbox tools took 91 KB of that budget, so the model lost `create_review_info`
in CI, and a browser-sized task server (chrome-devtools-mcp: 29 tools, 20 KB)
cost it `open_pr`, `pause`, `create_sub_task` and more. So Antigravity gets
every turn-local control, then the essential platform tools, up to 37.5 KB of
tavya's own declarations (`harnessTools`, `ANTIGRAVITY_TOOL_BYTES`); every
other operation goes through `platform_request`. That leaves room for the
browser and a small server more; a task with several large servers can still
exceed it, and Antigravity then drops the largest.

**What going live needs, per plan.** Turn its switch on. Then:
- *Antigravity*: nothing. The host fetches the CLI (a ~100 MB download, 280
  MB unpacked) at the first sign-in or model listing, each new sandbox at its
  first turn, from `storage.googleapis.com`. Checked 2026-11-30 in a new E2B
  and a new Daytona sandbox (production's Daytona account, Tier 1–2): the
  harness installed agy 1.5.20 and started it to "Authentication required" in
  7–10 s. From Daytona, its model hosts `daily-cloudcode-pa.googleapis.com`,
  `oauth2.googleapis.com` and `generativelanguage.googleapis.com` (key) answer.
- *Kimi Code*: nothing (baked into `environments/browser`; until the next
  template build each sandbox fetches it through npx). Checked likewise:
  kimi 2.8.1 started to "Authentication required" in ~10 s on both, and
  `api.kimi.com` answers from Daytona. Its package asks for Node ≥ 22.19;
  sandboxes and the host run 22.16, on which every test passed.
- *Coding Plan*: on E2B nothing; a mainland China plan uses the `-cn`
  provider. **Daytona Tier 1–2 blocks it**: `coding-intl.dashscope.aliyuncs.com`
  and `coding.dashscope.aliyuncs.com` (the plan's API, models.dev) reset at the
  TLS handshake there (2026-11-30), so its turns run only on E2B (or another
  provider) until Daytona adds them to its allowlist (support@daytona.io).
- *ChatGPT through OpenCode*: nothing (`chatgpt.com`, `auth.openai.com`
  answer from Daytona).

**Live tests** (`tests/plan-logins-live.test.ts`, skipped without each
secret): `KARMAX_LIVE_ANTIGRAVITY_HOME` (a test sign-in made with file token
storage) and/or `GEMINI_API_KEY`; `KARMAX_LIVE_KIMI_HOME` (a test sign-in;
written back after its single-use refresh) and/or `KARMAX_LIVE_KIMI_KEY`;
`KARMAX_LIVE_CHATGPT_OPENCODE_AUTH` (a test login's auth.json, written back);
`KARMAX_LIVE_QWEN_CODING_PLAN_KEY`; each with `E2B_API_KEY` and/or
`DAYTONA_API_KEY`. The `live` workflow's Daytona job runs the key cases with
`LIVE_GEMINI_API_KEY`, `LIVE_KIMI_CODE_KEY` and `LIVE_QWEN_CODING_PLAN_KEY`.

## What the ACP adapter guarantees

Karmax uses the official `@agentclientprotocol/sdk` stable entry point (ACP v1),
not experimental v2. At process startup it negotiates capabilities. It then:

1. creates, resumes/loads, or forks the native session using only advertised
   methods;
2. passes the Karmax platform MCP and workflow MCP servers in the session
   request;
3. selects model and thought level through advertised session config options;
4. sends text and images using ACP content blocks;
5. translates structured message, reasoning, tool, and plan updates to Karmax's
   durable activity timeline;
6. resolves tool permissions automatically because the selected Karmax world is
   the execution boundary;
7. propagates Temporal cancellation through `session/cancel` and process
   custody; and
8. accepts success only after ACP returns `stopReason: end_turn`.

ACP v1 has no standard “inject another user message into a prompt already in
flight” method. Such a follow-up is therefore retained by Karmax's delivered
message boundary and handled in the next turn; it is never dropped. If ACP adds
a negotiated steering capability, the generic adapter can adopt it for every
ACP harness together.

## Credentials and Kimi

The Accounts UI supports isolated subscription homes for Claude, Codex, and
the subscriptions OpenCode signs in to (`OPENCODE_SUBSCRIPTIONS`: GitHub
Copilot, and SuperGrok behind its flag; see the re-evaluation above), each run
with the documented `auth login --provider … --method …`. ChatGPT subscriptions
continue through Karmax's native Codex login.
API-key namespaces include Kimi, xAI, Google, OpenAI,
Anthropic, Moonshot AI, OpenRouter, Groq, Mistral, and DeepSeek.

Project resources and granted vault environment secrets belong to **work
commands**, not to the coding harness's runtime. Adding `ANTHROPIC_API_KEY`,
`OPENAI_API_KEY`, `CODEX_API_KEY`, `NODE_OPTIONS`, or any other project variable
cannot change Tavya's model authentication or process startup. They remain
available under their original names to the agent's shell commands, including
application builds and tests.

The separation covers Claude SDK SessionStart shell hooks, Codex app-server
thread shell policy (start/resume/fork), the legacy Codex exec profile, OpenCode's
native `shell.env` plugin and ACP terminals, and the direct API adapters' Bash
tool. Remote harness bootstrap/spawn bypasses the project's environment wrapper;
work tools keep it. Private temporary export/plugin/profile files are removed
at turn end; project secret values are not put in process arguments.

Credentials/Logins order determines the first enabled, compatible, available
account. A login before an API credential prefers the subscription; reversing
the enabled order prefers metered API access. A task/project override can change
the effective order, and unavailable accounts may fall through to the next
eligible entry. Project secrets do not participate in this selection.

Standalone Claude Code does prefer `ANTHROPIC_API_KEY` from its environment over
a saved subscription. Tavya prevents that ambient override after selecting a
login. An explicitly selected API credential still uses the metered adapter.

References: [Claude SessionStart environment hooks](https://code.claude.com/docs/en/hooks#sessionstart),
[OpenCode shell environment hooks](https://opencode.ai/docs/plugins/).

For the requested Kimi design workflow, use:

- **OpenCode harness + Kimi Code API key:**
  choose `opencode`, model `kimi/k3` or `kimi/kimi-for-coding`, then register and
  enable a `kimi` API key. Karmax supplies OpenCode's documented provider config
  in-memory with `https://api.kimi.com/coding/v1`, retaining OpenCode's real
  client identity. The key is resolved from the encrypted vault just in time.

Kimi Code membership keys are the Kimi Code plan, so since task #1098 they run
only where the `kimi-code-login` switch is on, like the plan's sign-in in the
native Kimi Code harness (§ Plan sign-ins behind switches). In OpenCode, Google
models use an API key or Vertex credentials; a Google AI Pro/Ultra sign-in runs
only in the Antigravity harness, behind its own switch.

For Gemini or Grok models through OpenCode, use a `google/...` or `xai/...` model
id and the matching `google` or `xai` API-key credential. Model credentials are
enabled and ordered only in the general Credentials list at organization,
project, or task scope. A recognized model prefix narrows that ordered list to
matching keys (while OpenCode subscription homes remain eligible). For an
unprefixed or custom model id, Karmax leases the highest-priority compatible
credential and uses that credential's provider namespace when configuring
OpenCode. Profiles and task parameters do not have a second “Credential
provider” setting.


## December 27, 2026 Codex upgrade audit

Codex is now **0.180.0** (from 0.177.3). The stable releases in between are
0.177.4 (two commits: a TUI composer fix, #67501, and the version bump),
0.178.0 and 0.179.0. 0.178.1 and 0.179.1 were never released. The watcher
started this run as a routine catch-up (0.177.4 was 14 days old); 0.180.0 is
the newest stable (0.181.0 is still in alpha). Read every release's notes and
PR list. Diffed the generated app-server protocol (32 files added, 20 changed,
none removed), `codex features list` and the model catalog compiled into both
binaries. Ran every `-c` key tavya sends through both binaries.

- **No new model and no new effort level.** Both binaries hold the same 15
  slugs with the same priorities (GPT-6.3 Astra is still the default, 1) and
  `minimal_client_version`s, and the same `"effort"` counts (`ultra` and
  `persistent` are still left out).
- **A model gateway's spend limit has its own code (0.180.0, #66999):**
  `gatewaySpendLimitExceeded`. A gateway that answers HTTP 429 with
  `error.type: "usage_limit_reached"` and `error.code: "spend_limit_reached"`
  now fails the turn without retrying. The message is the gateway's own
  guidance, or Codex's default "You've reached your spend limit. Contact your
  administrator for more access." Before 0.180.0 the same answer was
  `usageLimitExceeded`, which tavya read as a limit that resets. On 0.180.0,
  with no change, its arbitrary wording would have matched none of
  `classifyLimitError`'s phrases, so the failure would have gone to a Resolve
  agent as an ordinary turn failure. tavya runs Codex through gateways (an
  operator's LiteLLM or company proxy, OpenRouter: wiki
  features/model-gateways), so it now reads the code as a **hard** quota, like
  the API spend limits of 0.172.0. That covers the `error` notification, the
  failed `turn/completed` and a rejected `turn/start`/`turn/steer`
  (`PROVIDER_ACCOUNT_CODES`). It goes by the code, which tavya's text always
  carries, and also by Codex's default message. New histories only.
- **app-server now refuses an unknown `-c` key (#67348).** On 0.177.3 it
  started anyway and sent a `configWarning` ("… `…` is ignored"). On 0.180.0
  it prints "unknown configuration field `…` for -c/--config" and exits before
  answering `initialize`, like every other command. So a key a later Codex
  drops now fails **every** turn at start, where before it only stopped
  working. Every key tavya sends is still accepted. `tests/codex-config-overrides.test.ts`
  now also starts `app-server` with each set and waits for its `initialize`
  answer: `features list` alone was not what tavya runs.
- **Protocol: additions only, apart from the code above.** `CodexErrorInfo`
  gained only `gatewaySpendLimitExceeded`. Added: the
  `account/organizationMessages/dismiss` request, `itemsRevision` on
  `thread/resume`'s response, `fileEnvironment` on agent messages, `kind` and
  `isSteer` on function-call outputs, an `approvalId` for a sandbox retry's
  command approval, turn-metadata records (file edits, MCP calls, tool cards,
  generated images, agent activity), workspace announcements and
  browser/site/automation types. No notification or server request was added
  or removed. `DynamicToolFunctionSpec` is unchanged, so stored tools still
  compare as before (`storedTools`). tavya reads none of the new fields.
- **Approvals:** 0.180.0 makes eligible `workspace-write` sessions default to
  automatic approval review (#68884). This does not affect tavya: its sandbox
  is `read-only` or `danger-full-access`, never `workspace-write`, app-server
  turns ask `approvalPolicy: 'never'`, and `codex exec` gets
  `--dangerously-bypass-approvals-and-sandbox`.
- **Feature defaults that changed:** now stable and on:
  `incremental_exec_tools` (tool declarations sent in windows),
  `external_agent_memory_import`, `statsig_gates`, and the TUI's
  `tui_extensions_statusline` and `tui_multi_backend`.
  `incremental_tools_legacy_gcp` is gone, and `analytics_plan_history` and
  `defer_environment_context` are "removed". tavya sets none of them. New
  under development (off): `rollout_image_blobs` (#68704: rollout images in a
  SQLite store), `chatgpt_account_switching`, `prefer_search_mcp` and others.
  Rollout compression (`local_thread_store_compression`) is still off.
- **MCP startup:** the readiness probe is unaffected. Over three app-server
  starts on one `CODEX_HOME`, `mcpServerStatus/list` started the pid-writing
  fixture server every time and listed its tool, on 0.177.3 and on 0.180.0.
  0.178.0 also stops a local stdio server's leftover child processes at
  shutdown (#66779).
- **Rollouts: the same record types as 0.177.3.** The comparison covered a
  real `codex exec` turn with a shell call on GPT-6.3 Astra on each version,
  and the live app-server turns (GPT-5.5, GPT-6.3 Astra, `turn/steer`) on
  0.180.0. All convert in panagent and in its vendored copy with only the two
  known warnings (`codex_world_state_not_represented`,
  `codex_turn_context_target_specific`), plus
  `codex_encrypted_reasoning_unavailable` on the one turn that wrote a
  `reasoning` item, which panagent has always reported. The sub-agent fixture,
  re-recorded on 0.180.0, has identical events.
- Unchanged for tavya: `codex exec` gained `--effort`, `--verbosity`,
  `--reasoning-summary`, `--service-tier`, `--approvals-reviewer`,
  `--web-search` and memory controls (tavya still passes these through `-c`,
  which works), and `exec resume`/`exec fork` keep the saved model and effort.
  Long-running MCP tasks (#68372) are followed to completion. 0.178.0 puts
  additional context before `AGENTS.md` instructions (#67353). The rest is
  TUI, Cloud, Guardian, plugins, skills, sandboxes, Daybreak and telemetry.
- Verified:
  - Typecheck (every chunk).
  - The agent suites, plus `harness-compatibility`, the real-binary Codex suites (lineage, lineage-e2e, imported ids, foreign provider, native MCP, models, usage), `limits`, `gateway` and the watcher's tests: 598 passed, 3 skipped.
  - The override test, failing as it should for a dead key (`include_apply_patch_tool`) on both `features list` and `app-server`.
  - `live-providers`, `live-agent` and `claude-permission` gave the same results on 0.180.0 as on master with 0.177.3: 9 passed, 2 skipped, and the native-fork test failing the way it does whenever `ANTHROPIC_API_KEY` is set. Without that key (the ambient login): 8 passed, 3 skipped, on both. The Codex tests among them were the Responses API turn, a whole `live-agent` task, the app-server turns on GPT-5.5 and GPT-6.3 Astra, and `turn/steer`.
  - panagent's tests, with its native Codex tests on 0.180.0 (pinned and current: each reads and resumes a generated rollout).
  - The watcher's `--dry-run`, which now says "Codex 0.180.0: current".
- Live check after landing (the merge 733fd920 deployed by Promote #1924,
  smoke check passed 06:20 UTC on December 27): nothing newly fails. The run
  promoted the merge itself, logged `Update complete at 733fd920…` and
  replayed all 599 running workflows. Its smoke check passed, including a
  real task. Live `claude` #53 (`claude-permission`, 2 passed) and `agent`
  #54 (1 passed) matched #49–#50. `e2b` #55 passed 10 with 1 skipped but
  failed `ready-image-live`, because cloudflared gave no quick-tunnel URL
  (the trycloudflare flake, not this upgrade). The next dispatch, #56, passed
  10 plus `ready-image-live` 1, as #52 did. A production Codex turn on
  `gpt-6.3-astra` (task #1785, E2B, stale template) ran app-server
  `codex-cli 0.180.0` from `~/.npm/_npx/…/codex-linux-x64/…/codex`, while the
  template's `/usr/local/bin/codex` stays at 0.153.4. Its argv carries
  tavya's `-c mcp_servers=…` and `-c features.apps=false` overrides. Since
  0.180.0 app-server exits on an unknown key, a turn that starts proves they
  are accepted on a real world. `karmax_control` (`my_authorization`) and the
  browser MCP (`new_page`, `evaluate_script` on example.com) worked.
  example.com no longer has an `h1`; its title is still `Example Domain`.
  The second turn ran in a new app-server process and resumed the same
  thread: the `do` session id stayed `01a2b62b-7ebb-…` and the agent recalled
  a word from turn 1. Turn 2's export holds turn 1's 46 records unchanged
  except its `session_meta` header (the export id), plus 26 new ones. Both
  exports convert in panagent and in the vendored copy (identical sources)
  with only `codex_world_state_not_represented` and
  `codex_turn_context_target_specific`. Their top-level record types
  (`session_meta`, `turn_context`, `world_state`, `token_usage_record`,
  `response_item`, `event_msg`) are 0.177.3's, and `configuration_update` is
  among the response items, as on 0.177.3's app-server turns.

## December 22, 2026 Claude Code upgrade audit

Claude Agent SDK is now **0.3.356** (Claude Code **2.1.356**, from 0.3.348 /
2.1.348): 2.1.349 through 2.1.356, eight releases (2.1.350, 2.1.351, 2.1.355 and
2.1.356 are "bug fixes" only). The watcher started this run for 2.1.354's two
new models, and 2.1.356 arrived on December 23 while its pull request was in
review. Both changelogs were read over the whole range. npm's `next` tag already
named 0.3.357 / 2.1.357, which has no GitHub release yet and was not taken.

- **2.1.355 and 2.1.356 change nothing tavya can see.** Their notes say only
  "bug fixes". Against 0.3.354, `sdk.d.ts` differs only in comments, and the
  `CLAUDE_SDK_*` warning codes, message types and model ids are the same. The
  account-switch check gave 2.1.354's result again: `-p` refuses, and the SDK
  resumes with or without the flag. The live turns, the two 5.6 models,
  `/usage` and the session record types (nine 2.1.356 sessions, none with a
  warning) all matched 2.1.354.

- **New models: Claude Opus 5.6 (`claude-opus-5-6`) and Sonnet 5.6
  (`claude-sonnet-5-6`)**, Claude Code's new default Opus and Sonnet. They are
  now in `CLAUDE_MODEL_PRESETS` and the console's offline list, and priced from
  the release's own `/claude-api` skill: Opus 5.6 at Opus 5.5's $4 / $20 (cache
  reads $0.20, 5-minute writes $5; before this change the older Opus row priced
  it at $5 / $25), Sonnet 5.6 at $2 / $10 with cache reads at $0.10. Sonnet 5.5
  also reads its cache at $0.10, and it had been priced at Sonnet 5's $0.20, so it
  now shares the 5.6 row. Those are the only two model ids that the 2.1.354
  binary has and 2.1.348 lacks. Effort levels follow
  `effort.ts`'s generation rule (all five on both). Both models start at effort
  `medium`. tavya sends an effort only when a profile sets one, and its forms
  already show `medium`.
  `CLAUDE_DEFAULT_MODEL` stays `claude-opus-5-5`: Opus 5.6 requires 30-day data
  retention, and on Enterprise plans both models are off until an admin allows
  them. An exact id stamped on every role would refuse those logins. A profile
  on `default`, `opus` or `sonnet` follows Claude Code's own choice per account.
  A real subscription turn ran on each model (effort `high`).
- **Adapter change: `--allow-account-switch` on every turn.** Today
  `claude -p --resume` refuses a session whose `session-owner` records name
  another account ("This session was started with another account…"), on
  2.1.348 as well as 2.1.354. On 2026-12-16 both resumed it, so the refusal was
  switched on from Anthropic's side. The SDK path tavya uses still resumed it,
  with the same id, and recalled turn 1. tavya carries sessions between logins
  (`carryClaudeSession`), so it now says so up front (`CLAUDE_EXTRA_ARGS`,
  `tests/claude-account-switch.test.ts`). Both paths accept the flag, and
  `harness-compatibility` runs every turn with it on the real binary.
- **Changes tavya does not hit, or that only help it.** On resume, headless and
  SDK sessions no longer lose their earlier conversation (2.1.352). A resumed
  session is told that a call interrupted by a crash may have run (2.1.349;
  2.1.354 adds the `call-started` record below). `claude -p` no longer exits 1
  with "No messages returned from query" when a usage-limit update arrives
  after the result. A stale `.oauth_refresh.lock` no longer fails every prompt
  with a 401 (2.1.354). With `ANTHROPIC_AUTH_TOKEN` and a custom
  `ANTHROPIC_BASE_URL`, Claude Code no longer sends `x-api-key` (2.1.353). The
  model gateway proxy reads the bearer first
  (`src/gateway/model-gateway-proxy.ts`). Sonnet 5.6 refuses
  `CLAUDE_CODE_EXTRA_BODY` thinking `disabled`/`between_tools`, and tavya
  sets neither. In 2.1.349, git reads "ask first" outside auto mode: a bypass
  `-p` turn ran `git -C child status` and `log` with no denial. Subscription
  requests behind a custom CA may go to paths under `/v1/messages/` (2.1.352).
  The gateway proxy accepts any `/v1/…` path.
- **SDK surface.** `sdk.d.ts` adds fork-copy helpers and remote-control types.
  `TerminalReason` gains `conversation_ended`, which tavya only displays. The
  `SDKMessage` `type`/`subtype` set, the `…Delivery` options, the
  `CLAUDE_SDK_*` warning codes and the peer `@modelcontextprotocol/sdk ^1.29.0`
  are unchanged. 0.3.349 copies the options a session is sent, and tavya does
  not change them after `query()`. The disk-full wording is unchanged (the one
  new "check disk space" string is advice on removing a worktree).
- **Session records.** 2.1.354 writes `call-started`
  (`{toolUseId, name, input, promptUuid, lastRowUuid}`) before each tool call
  runs, ahead of the assistant record that holds the call. panagent (and the
  vendored copy) is silent when the transcript holds that call. When it does
  not, the call was interrupted with its outcome unknown, and panagent warns
  `claude_interrupted_call_not_represented`. Every other record type in the 12
  real 2.1.354 sessions was already known.
- Verified on 2.1.354, and again on 2.1.356: typecheck (every chunk,
  `TYPECHECK_HEAP_MB=3000`) and the agent suites. On 2.1.354 that was 33
  files: 455 passed, 2 skipped (the live `claude-permission`). It includes
  `harness-compatibility` on the real binary with the new flag. On 2.1.356,
  with `model-field.browser` added, it was 35 files: 460 passed, 2 skipped. The
  live Claude turns matched master's 2.1.348 run exactly on both. With
  `ANTHROPIC_API_KEY`: 6 passed, with native fork failing only on the
  documented Messages-API fallback, and `live-agent` passed. On the
  subscription: 5 passed, native fork included. No SDK warning other than
  `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED`. `probeClaudeUsage` parses 2.1.354's
  `/usage` (week and per-model). panagent's tests passed, with its native
  Claude tests on 2.1.354. The watcher's `--dry-run` reports Claude Code
  current.
- Live check after landing (the merge fc3e8552 deployed 08:15 UTC on
  December 23 by Promote #1736): nothing the upgrade touched fails. Promote
  #1727 (03:48) took 5cf8f4b0, the commit before the merge, and the
  240-minute interval held the merge until #1736. That run promoted the merge
  itself (canary 14/14 on staging at 04:26) and logged `Update complete at
  fc3e8552…`. Its smoke check passed, including a real Claude task, and
  `/api/health/ready` reports revision fc3e8552. Live `claude` #49
  (`claude-permission`, 2 passed, no SDK warning other than
  `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED`) and `agent` #50 (1 passed) matched
  #45–#46. `e2b` #51 failed `resource-on-demand-live` with
  `SandboxNotFoundError: Paused sandbox … not found`, a race this upgrade
  cannot cause (the suite runs the mock agent). The test opens a task's second
  world right after destroying its first. E2B still listed the killed sandbox,
  and `findProvisioningSandbox` tried to adopt it. A candidate E2B reports
  missing is now nothing to adopt, so a new sandbox is allocated
  (`tests/e2b-lifecycle.test.ts`). The next dispatch, #52, passed 10 with 1
  skipped, plus `ready-image-live` 1. That is #47's 9 plus `desktop-live`,
  added since. This task paused through the deploy. Its first turn after it,
  on the stale E2B template, ran SDK 0.3.356 and Claude Code 2.1.356 from a new
  `~/.npm/_npx/…/claude-code` folder, while the template's Codex stayed at
  0.153.4. The argv has `--allow-account-switch` and
  `--await-initialize --initialize-fields=settings`, and has neither
  `--settings` nor `--mcp-config`. It resumed the same session with
  `--resume`. Bash saw project secrets that Claude Code's own environment
  lacks. `karmax_control` (`my_authorization`, `platform_request`,
  `update_status`, the Actions calls) and the browser MCP (`new_page`,
  `evaluate_script` on tavya.io) worked. `/api/models` lists
  `claude-opus-5-6` and `claude-sonnet-5-6`, and the `opus`, `sonnet` and
  `default` entries now describe Opus 5.6 and Sonnet 5.6. tavya.io's `app.js`
  equals master's except `CONSOLE_BUILD`, so its offline list offers both. The
  session converted without a warning in panagent and in the vendored copy
  (their `readers.py` are identical). It holds 705 records from 2.1.348 and 81
  from 2.1.356, and the only type 2.1.356 added is `call-started`: nine, each
  matched by the assistant record holding its call. Its `api-request-route`
  records read `{provider: "anthropic", credential: "login"}`. Converting the
  live file from inside a Bash call once warned
  `claude_interrupted_call_not_represented` for that very call. Its
  `call-started` is written before the call's assistant record, so a copy read
  a moment later converted silently. That is the warning doing its job on a
  call still in flight, not a new record.

## December 16, 2026 Claude Code upgrade audit

Claude Agent SDK is now **0.3.348** (Claude Code **2.1.348**, from 0.3.347 /
2.1.347): one release. The watcher started this run for a "new model
`claude-haiku-4-5-20251001`", which was a false positive. 2.1.348 only *fixes*
dated model ids such as that one on Microsoft Foundry. The watcher took any
quoted `claude-…` id in the notes as a model; it now reads ids only from a line
that begins `Added`. Replayed over the whole Claude Code changelog, that rule
still finds all six model additions (Opus 5, Fable 5.1, Opus 5.5, Sonnet 5.5,
Haiku 5.5, Fable 5.2) and nothing else (`tests/agent-cli-releases.test.ts`).

- **No new model and no new effort level.** The model ids in the `.bun`
  section of both binaries are the same 31 (Haiku 4.5 and its dated id
  included). The SDK's effort enum is unchanged. Haiku 4.5 is not added to
  `CLAUDE_MODEL_PRESETS`: it is a 2025 model, and accounts that have it see
  it through `/v1/models` discovery.
- **No adapter change.** `sdk.d.ts` adds only `attachments` on
  `UserPromptSubmitHookInput`, a `usage_limit` field on `SDKAPIRetryMessage`
  (sent only under `CLAUDE_CODE_RETRY_WATCHDOG`, which tavya does not set), the
  `rewind_replaces_restart_v2` capability, and doc comments (a warning that
  `settingSources` `'project'`/`'local'` load by default, and that a tool that
  `toolAliases` puts in place of Bash is checked as Bash in auto mode). The
  `SDKMessage` union, the `…Delivery` options (`mcpServersDelivery`,
  `settingsDelivery`, `pluginDelivery`), the `CLAUDE_SDK_*` warning codes and
  the peer `@modelcontextprotocol/sdk ^1.29.0` are unchanged.
- **Changes tavya does not hit.** `claude -p` now stops before a Claude plan's
  conversation continues on a Console API key (go on with `--fork-session` or
  `--allow-account-switch`). tavya's login rail always runs Claude Code with
  `ANTHROPIC_API_KEY` empty (an API key runs the Messages API loop, not Claude
  Code), and a gateway sends a bearer `ANTHROPIC_AUTH_TOKEN`. The refusal
  wordings ("Nothing was sent: the profile in use is now signed in to a
  different organization…") were already in 2.1.347. tavya does resume one
  session id under another login (`carryClaudeSession`), so this was tried on
  both binaries: a session whose `session-owner` record names another account
  and organization resumed and recalled turn 1, and so did a login's session
  resumed on `ANTHROPIC_API_KEY` alone. Under `-p`, `!` shell lines
  in skills and commands with piped arguments are left for Claude to run.
  `includePartialMessages` (tavya sets it) now sends an interrupted reply's
  `message_stop` before the interrupt notice, which tavya's stream reader does
  not depend on. 2.1.348 also fixes `pkill -f` ending the Bash command that
  ran it.
- Verified: typecheck (every chunk, `TYPECHECK_HEAP_MB=3000`) and the agent
  suites, 30 files: 398 passed, 2 skipped (the live `claude-permission`). That
  includes `harness-compatibility` on the real 2.1.348 binary: tools, effort,
  resume, fork, metering incl. sub-agents, mid-turn replay, MCP and settings
  from initialize. The live Claude turns matched master's 2.1.347 run exactly.
  With `ANTHROPIC_API_KEY`: 6 passed, with native fork failing only on the
  documented Messages-API fallback, and `live-agent` passed. On the
  subscription: 5 passed, native fork included. No SDK warning other than
  `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED`. `claude -p /usage` prints the same panel
  on both binaries, and `probeClaudeUsage` parses it. panagent's tests passed,
  with its native Claude test on 2.1.348. All five 2.1.348 sessions the live
  runs wrote convert without a warning. They hold only record types panagent
  already knows. The watcher's `--dry-run` reports Claude Code current.
- Live check after landing (1e1a696c deployed 09:42 UTC by Promote #1403):
  nothing newly fails. The merge 26f2877b passed staging at 04:29, but Promote
  #1394 (04:52) took the older 46fb190c, and the 240-minute interval held the
  next promotion until #1403. That run chose 1e1a696c, which contains the
  merge (canary 14/14 at 06:09). It replayed all 551 running workflows and
  logged `Update complete at 1e1a696c…`. Its smoke check passed, including a
  real Claude task, and `/api/health/ready` reports revision 1e1a696c. Live
  `claude` #45 (`claude-permission`, 2 passed, no SDK warning other than
  `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED`) and `agent` #46 (1 passed) ran on
  26f2877b and matched #39–#40. `e2b` #47 ran on 94551cdc, which contains the
  merge, and passed 9 plus `ready-image-live` 1, as #44 did. It passed on the
  first try, with no trycloudflare 429. This task paused through the deploy.
  Its first turn after it, on the stale E2B template, ran SDK 0.3.348 and
  Claude Code 2.1.348 from `~/.npm/_npx/…/claude-code` (`/proc/<pid>/exe
  --version`), while the template's Codex stayed at 0.153.4. The 0.3.347 turn
  before it ran from another `_npx` folder. The argv has
  `--await-initialize --initialize-fields=settings`, and has neither
  `--settings` nor `--mcp-config`. Bash saw the project secrets, and Claude
  Code's own environment has none of them. `karmax_control`
  (`my_authorization`, `update_status`, the Actions calls) and the browser MCP
  (`new_page`, `evaluate_script` on tavya.io) worked. The session converted
  without a warning in panagent and in the vendored copy. It has 240 records
  from 2.1.347 and 44 from 2.1.348, and the 2.1.348 records hold no type that
  2.1.347 did not write. Its `api-request-route` records read
  `{provider: "anthropic", credential: "login"}` on this subscription turn,
  where #1477's turn read `unrecorded` for both.

## December 15, 2026 Claude Code upgrade audit

Claude Agent SDK is now **0.3.347** (Claude Code **2.1.347**, from 0.3.332 /
2.1.332). The GitHub releases in between are 2.1.333–2.1.337, 2.1.339–2.1.341
and 2.1.345–2.1.346. The SDK changelog has "parity" entries for 0.3.338 and
0.3.342–0.3.344, but there is no Claude Code 2.1.338 or 2.1.342–2.1.344 on npm
or GitHub. The watcher started this run as a routine catch-up (2.1.333 was 14
days old). Both changelogs were read over the whole range, and `sdk.d.ts` was
diffed. **The binary no longer carries its JavaScript as text.** 2.1.347 ships
Bun bytecode with one merged string pool, so the `strings` diffs of earlier
audits find no `type:"…"`, `safetyCheck` reason or `last-wins` table. What
still works: search the `.bun` ELF section for a known string (`grep -c -aF`)
and the model-id regex. Record types now come from real sessions.

- **No new model and no new effort level.** The model ids in the binary are
  2.1.332's, and the SDK's effort enum (`low`…`max`) is unchanged. Haiku 5.5
  reaching `/model` on Bedrock, Vertex and Foundry does not apply to tavya.
  New since 2.1.345: a message that safeguards flag as cryptanalysis switches
  Fable 5.2 to Fable 5.1, and Opus 5.5 to Opus 5. tavya meters each request by
  the model its frame names (`ClaudeStreamUsage`), so such a turn is priced as
  the model that answered.
- **Settings now go in the initialize request** (`settingsDelivery:
  'initialize'`, `CLAUDE_SETTINGS_DELIVERY` in `src/agent/claude.ts`). tavya's
  inline `settings` are its work-environment `SessionStart` hook, which holds
  only a file path. SDK 0.3.345 deprecated leaving the delivery unset for a host
  that spawns Claude Code itself: that host gets one `DeprecationWarning` per
  process, and a later SDK will switch the default. The new delivery needs
  Claude Code 2.1.327 or newer, which remote worlds have (they run the SDK's
  own). `--settings` must never go in `CLAUDE_EXTRA_ARGS`, because Claude Code
  refuses it beside settings on stdin. `harness-compatibility` proves it on the
  real binary: the hook still runs before the first command, Bash sees the
  project secret, and argv has no `--settings`.
- **A new session record, `api-request-route`** (`{provider, credential}`,
  2.1.337), is written several times in every session. panagent warned
  `claude_unknown_record` on every real 2.1.347 session, so it is now in the
  silent set beside `api-request` (panagent and the vendored copy).
- **SDK changes tavya does not hit.** 0.3.347 ignores a last output line that
  has no newline. tavya's `spawnClaudeCodeProcess` passes Claude Code's bytes
  through unchanged, locally and over the PTY. 0.3.346 refuses control messages
  in the prompt stream, and 0.3.345 deprecates `assistant` /
  `compact_boundary` messages there. tavya's stream carries only user
  messages. Read-only Bash with shell syntax, `mv` under `acceptEdits`, and
  unchecked auto-mode actions ending `is_error` concern other permission modes:
  tavya runs `bypassPermissions`, and its `canUseTool` fallback allows all.
  0.3.340 deprecates the MCP SDK v1 peer dependency, and a release at least 7
  days later moves it to `@modelcontextprotocol/server` v2. tavya's
  `karmax_control` server is built on `@modelcontextprotocol/sdk`
  (`controlMcpServer`), so **a later upgrade must check whether the SDK's peer
  changed** and port that server if `instance` must be v2. 0.3.347 still
  declares `@modelcontextprotocol/sdk ^1.29.0`.
- **Behaviour changes worth knowing.** Since 2.1.334, auto-compact compacts 1M
  models near 400K, `-p` and SDK runs too (rolling out). tavya sets no
  `autoCompactWindow` and assumes no context size. Since 2.1.333, Claude Code
  stops background commands once the host has gone; tavya already reports them
  as `stoppedBackgroundShells`. 2.1.333 added `keep_alive` lines, which the
  startup diagnostics already counted. 2.1.347 stops `SessionStart` hooks from
  appending the same `CLAUDE_ENV_FILE` line at every resume. tavya's hook
  appends one, so resumed sessions now source the file once.
- Unchanged for tavya: the SDK message union and subtypes, the rate-limit
  windows (`utilization_precise` is only added), the disk-full wordings
  `isDiskFullMessage` matches, and `session_writes_lost`.
- Verified: typecheck, every chunk, run with `TYPECHECK_HEAP_MB=3000` (at the
  default 1400 MB, the `src` and a test chunk sometimes run out of heap; they
  peak near 1.64 GB on either SDK). The agent suites passed too: 35 files, 463
  passed, with the real-binary suites (`harness-compatibility`: tools, effort,
  resume, fork, metering incl. sub-agents, mid-turn replay, MCP and settings
  from initialize). The live
  Claude turns matched master's 2.1.332 run exactly. With
  `ANTHROPIC_API_KEY`: 6 passed, with native fork failing only on the
  documented Messages-API fallback, and `live-agent` passed. On the
  subscription: 5 passed, native fork included. No SDK warning other than
  `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED`. The real `/usage` panel still parses.
  panagent's tests passed, with its native Claude test on 2.1.347, and all six
  2.1.347 sessions the live runs wrote convert without a warning. The
  watcher's `--dry-run` reports Claude Code current.
- Live check after landing (6e985339 deployed 08:48 UTC by Promote #1353):
  nothing newly fails. Promote #1353 logged `Update complete at 6e985339…`
  and replayed all 549 running workflows. Its smoke check passed, including a
  real Claude task. Live `claude` #39 (`claude-permission`, 2 passed) and
  `agent` #40 (1 passed) matched #33–#34. `claude` #39 printed no SDK warning
  other than `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED`, so no settings-delivery
  `DeprecationWarning`. `e2b` #44 passed 9 plus `ready-image-live` 1, as #37
  did. #41–#43 had failed only because trycloudflare refused GitHub's runner
  a quick tunnel (429): `ready-image-live` each time, and
  `resource-on-demand-live` in #41. This task paused through the deploy, and
  its first production turn after it, on the stale E2B template, ran SDK
  0.3.347 and Claude Code 2.1.347 from `~/.npm/_npx/…/claude-code`, while the
  template's Codex stayed at 0.153.4. Its argv has `--await-initialize` and a new
  `--initialize-fields=settings`, and has neither `--settings` nor
  `--mcp-config`. The 0.3.332 turn before the deploy still had
  `--settings {"hooks":{"SessionStart":…}}`. Bash saw every project secret,
  and Claude Code's own environment has none of them, so the `SessionStart`
  hook from initialize ran on a remote world. `karmax_control`
  (`my_authorization` and the Actions calls) and the browser MCP (`new_page`,
  `evaluate_script` on tavya.io) worked. The session converted without a
  warning in panagent and in the vendored copy. It has 336 records from
  2.1.332 and 47 from 2.1.347, including 11 `api-request-route` records and the
  known `isolation-latch` from the resumes. Every `api-request-route` record
  reads `{provider: "unrecorded", credential: "unrecorded"}`, where panagent's
  test uses `anthropic` / `login`.

## December 12, 2026 Codex upgrade audit

Codex is now **0.177.3** (from 0.174.0). The stable releases in between are
0.175.0, 0.176.0, 0.176.1, 0.177.0 and 0.177.1. 0.175.1 and 0.177.2 were never
released, and 0.176.1 and 0.177.1 are "Full Changelog" only. The watcher started
this run for a new model, GPT-6.3 Astra (0.177.3). Read every release's notes
and PR list. Diffed the generated app-server protocol, `codex features list`
and the model catalog compiled into both binaries. Ran every `-c` key tavya
sends through both binaries.

- **New model: GPT-6.3 Astra (`gpt-6.3-astra`), now offered and the default.**
  It is the bundled catalog's new default (priority 1; the old default,
  GPT-6.2 Sol, is now 2), with `minimal_client_version` 0.177.0. Its context
  window is 272K, growing to 872K. tavya offers it from the offline catalog
  (`CODEX_FALLBACK_MODELS`, and the console's `MODELS.codex`), so a turn with no
  login to ask (the metered Responses API, a model gateway) now names it. No
  other slug was added or removed.
- **New effort level `persistent` (GPT-6.3 Astra only), not offered.** Its
  description is "Keep working on long-running tasks". It switches on Codex's
  persistent mode: the model is told to keep going past each deliverable, sleep
  while waiting, and treat a deadline refreshed every 12 hours as no reason to
  stop. That is Codex running its own long-running loop inside one tavya turn,
  while tavya keeps a long task going with its own turns, `pause` and
  long-running mode. So it is left out, like `ultra`. Both the server
  (`codexReasoningEffort`) and the console (`effortLevelsFor`) already drop
  levels outside low…max; `web/model-picker.test.cjs` now pins that for
  `persistent` too.
- **`-c` is deprecated, and unknown keys are now refused (0.175.0, #65357,
  #65578).** Its help now reads "Deprecated. Override a legacy configuration
  key". Every command except app-server now **fails** on a key its config
  schema lacks ("unknown configuration field `…` for -c/--config"). app-server
  starts anyway and sends a `configWarning` ("… `…` is ignored"). tavya's
  computerless turns passed `include_apply_patch_tool=false`, which Codex had
  already dropped (0.174.0 ignored it silently), so it never turned anything
  off. Removed. No setting turns off `apply_patch`: the model catalog declares
  it (`apply_patch_tool_type`). The computerless turn's read-only sandbox still
  keeps it from writing. Every other key tavya sends is still accepted:
  `features.*`, `web_search`, `mcp_servers.*` (command, args, env, env_vars,
  enabled, tool_timeout_sec, and `mcp_servers={}`), the gateway's
  `model_provider`/`model_providers.*` (now `codexGatewayFlags`) and
  `model_reasoning_effort`. `tests/codex-config-overrides.test.ts` runs each
  set on the pinned binary, so a key a later Codex drops fails there first. If
  Codex ever removes `-c`, these move to a per-turn `config.toml` (or
  `--profile`).
- **Every resume became a new thread. Fixed.** 0.177 writes
  `"outputSchema": null` into each dynamic tool it stores in a rollout's
  `session_meta.dynamic_tools` (the new optional `DynamicToolFunctionSpec`
  field). `prepareCodexHistory` compared the stored tools with the offered
  ones by deep equality. So every resumed thread read as "tools changed" and
  was forked into a snapshot under a new id, turn after turn. Nothing failed
  outright; three real-binary suites caught it (`codex-usage-e2e`,
  `codex-lineage`, `codex-lineage-e2e`: the resumed session id differed). Tools
  are now compared as Codex reads them, a null field being the same as an
  absent one (`storedTools`). A real change to the tools still forks a
  snapshot (`tests/codex-history.test.ts`). Threads written by 0.174.0 carry
  no such field and resume as before.
- **Protocol: additions only.** `CodexErrorInfo` is unchanged, so the limit
  and safety codes are as in 0.174.0. Added: `Turn.clientTurnId`, a `unit` on
  spend-limit snapshots, an optional `threadId` on `account/rateLimits/read`
  (tavya's call omits it, so it reads the default provider as before),
  `httpUrl` on MCP server status, `outputSchema` on dynamic tool specs, the
  `thread/sample/textDelta` notification, turn-metadata reads, and plan types
  `hc_consumption`, `law` and `finserv`. `thread/turns/list` now returns its
  own turn type. tavya reads none of the new fields.
- **Approvals:** 0.175.0 made eligible OpenAI sessions default to automatic
  approval review (#65236), and 0.176.0 made manual review the default again
  (#66480). This does not affect tavya: app-server turns ask
  `approvalPolicy: 'never'`, and `codex exec` gets
  `--dangerously-bypass-approvals-and-sandbox`.
- **Feature defaults that changed:** `command_sessions_world_state` is on
  (stable; before, it was "removed"). It controls command sessions'
  `world_state` updates, a record type panagent already notes. Also on:
  `defer_goal_tools`, `defer_async_user_messaging`,
  `model_catalog_in_context` + `hide_model_catalog_in_context`,
  `model_catalog_lookup`, `omit_skill_descriptions` and the TUI's `pets`.
  Rollout compression (`local_thread_store_compression`) is still off.
- **MCP startup:** the readiness probe is unaffected. Over three app-server
  starts on one `CODEX_HOME`, `mcpServerStatus/list` started the pid-writing
  fixture server every time and listed its tool, on 0.174.0 and on 0.177.3.
  The legacy-initialization fallbacks (#65734, #65753–#65755) only add
  servers that can connect.
- **Rollouts: the same record types as 0.174.0.** The comparison covered real
  `codex exec` turns with a shell call: GPT-6.2 Sol on both versions, and
  GPT-6.3 Astra on 0.177.3. All three convert in panagent and in its vendored
  copy with the same two known warnings (`codex_world_state_not_represented`,
  `codex_turn_context_target_specific`). panagent's pinned and current native
  Codex tests pass on 0.177.3. **Corrected after landing:** an app-server turn
  writes one more, `configuration_update` (`{reasoning: {effort}}`, metadata
  `harness_authored_configuration: true`): the effort tavya sets for the turn,
  recorded in history. `codex exec` turns do not write it, so the comparison
  above missed it. The live check's production GPT-6.3 Astra turn (#1404)
  wrote one, and it warned `codex_item_not_represented` in panagent. panagent
  now reads its effort into `environment.effort`, as it does `turn_context`'s,
  with no warning (panagent and `vendor/panagent`).
- Unchanged for tavya: `codex cloud` and `codex apply` were removed (tavya
  uses neither), and 0.176.0 added sub-agent and phase events to
  `codex exec --json`. The sub-agent fixture, re-recorded on 0.177.3, has
  identical events. The rest is TUI, Cloud, Guardian, plugins, Bedrock/Vertex
  and telemetry.
- Verified:
  - Typecheck (every chunk) and lint.
  - The agent suites, plus `harness-compatibility`, the real-binary Codex suites (lineage, imported ids, foreign provider, native MCP, models, usage), the fork suites and `gateway`: 615 passed, 6 skipped.
  - The new override test, and `web/model-picker.test.cjs`.
  - The watcher's `--dry-run`, which now says "Codex 0.177.3: current".
  - `live-providers`, `live-agent` and `claude-permission` gave the same results as master on 0.174.0: 9 passed, 2 skipped, and the native-fork test failing the way it does whenever `ANTHROPIC_API_KEY` is set. The Codex tests among them were the Responses API turn, a whole `live-agent` task, the app-server turns on GPT-5.5 and on the offline default (now GPT-6.3 Astra; master's was GPT-6.2 Sol), and `turn/steer`.
- A trap for whoever tests by hand: `codex exec "<prompt>"` with stdin left
  open (a backgrounded shell) waits on stdin and never starts its turn. Give
  it `</dev/null`. tavya passes `-` and closes stdin itself.

## December 8, 2026 Codex upgrade audit

Codex is now **0.174.0** (from 0.171.0). The stable releases in between are
0.172.0 and 0.173.0. The watcher started this run as a routine catch-up (0.172.0
was 14 days old); 0.174.0 is the newest stable (0.176.0 is still in alpha). Read
every release's notes and the PR lists, and the patches of the ones that touch
errors, MCP, rollouts or resume (#62329, #62366, #62552). Diffed the generated
app-server protocol (798 → 806 files), the feature defaults
(`codex-rs/features/src/lib.rs` at both tags) and the model slugs and effort
levels compiled into both binaries.

- **No new model and no new effort level.** Both binaries hold the same 14
  slugs (the hidden `gpt-daybreak-*` and `codex-auto-review` included) and the
  same `"effort"` counts.
- **API spend limits now have their own codes (0.172.0, #62329):**
  `apiKeySpendLimitExceeded`, `projectSpendLimitExceeded` and
  `organizationSpendLimitExceeded`, with the message "Your API key / project /
  organization has reached its spend limit." Until 0.171.0, Codex reported
  OpenAI's `*_spend_limit_exceeded` as `usageLimitExceeded` ("Quota exceeded.
  Check your plan and billing details."), and tavya read that as a limit that
  resets. The new wording matched none of `classifyLimitError`'s phrases, so on
  0.174.0 a spend limit would have been an ordinary turn failure, sent to a
  Resolve agent. It is now a **hard** quota (`kind: 'quota'`,
  `permanence: 'hard'`, "Codex billing/quota unavailable"), like
  `insufficient_quota`: only a person raising the limit ends it. This applies
  to the `error` notification, the failed `turn/completed`, and a rejected
  `turn/start`/`turn/steer` (`PROVIDER_ACCOUNT_CODES` in
  `codex-app-server-client.ts`). It covers new histories only (`legacy`
  replays keep their routing). Not changed: Codex still reports
  `insufficient_quota` and `credit_balance_exhausted` as `usageLimitExceeded`
  with "Quota exceeded…", which tavya reads as a limit that resets. That is
  true for a ChatGPT plan's limits and too hopeful for an API key out of
  credit; the code is the same for both, so only the message could tell them
  apart.
- **Protocol: additions only, apart from these codes.** One file was removed:
  `WebSearchProvider` (with `Config.client_search_provider`; #62808 removed
  model-selected Search MCP routing). tavya reads neither. Added:
  `promptWellbeingResults` on agent-message moderation, `durationMs` on MCP
  startup status, `connectorId` on `mcpServerStatus/list`, `daybreakAvailability`
  on model access programs, `supportedResultFormat` on dynamic tool calls (the
  result formats are opt-in, and tavya's text results are unchanged),
  `imageMetadata` on image generation items, gateway OAuth and voice types, and
  hook `onFailure`. tavya reads none of them.
- **Feature defaults that changed:** `mcp_lazy_stdio_startup` (#62366: an
  optional stdio MCP server with a warm tool catalog starts on its first tool
  call), `mcp_connection_sharing` (#62552: eligible stdio connections are shared
  across the chats of one app-server, i.e. a sub-agent shares the main agent's
  connection) and `mcp_shared_repl_cwd` are now on. tavya's readiness probe is
  unaffected: in every new app-server process `mcpServerStatus/list` still
  starts the server and lists its tools, on 0.174.0 as on 0.171.0 (checked
  with a fixture server that writes its pid, over four app-server starts on one
  `CODEX_HOME`). Also on now: `concurrent_reasoning_summaries`, the gateway and
  Vertex AI setup wizards (TUI) and `daemon_updates`; `skill_search` and Code
  Mode's `code_mode_host_grpc` switch were removed (gRPC is now always used).
  Rollout compression (`local_thread_store_compression`) is still off.
- **Rollouts: the same record types as 0.171.0,** compared over `codex exec`
  turns and over the live app-server turns of both versions. Two fields
  changed: `token_usage_record` gained `model` (#64804), and `turn_context`
  no longer carries `collaboration_mode` in the default mode. Neither tavya's
  decoder nor panagent reads either field. panagent's pinned and current
  native Codex tests (it writes `task_started` with `collaboration_mode_kind`)
  pass on 0.174.0.
- Unchanged for tavya: `codex exec` now honours configured approvals (0.174.0,
  #63515), but tavya's exec path passes
  `--dangerously-bypass-approvals-and-sandbox` and its app-server turns ask
  `approvalPolicy: 'never'`. Also unchanged: `codex exec resume` restoring
  saved sandbox permissions (#62194); the fork and resume history changes
  (#62206, #62609, #63382, #64704), which the real-binary lineage, import and
  foreign-provider suites cover; and statusless `bioPolicy`/`cyberPolicy`
  errors now being terminal (#62354), which tavya already classifies as safety
  rejections. The rest is TUI, Cloud, Guardian, plugins and telemetry.
- Verified: typecheck (every chunk); the agent suites, including the limits
  and watcher tests and the real-binary Codex suites (lineage, imported ids,
  foreign provider, native MCP, models: 497 passed, 2 skipped);
  `harness-compatibility`;
  the sub-agent fixture re-recorded on 0.174.0 (identical events); panagent's
  tests with its native and pinned Codex tests on 0.174.0. Real `codex exec`
  turns ran on GPT-6.2 Sol and Astra, GPT-6.1 Sol and GPT-5.5, plus a tool call
  and a resumed GPT-6.2 Sol turn at `max`. `live-providers`, `live-agent` and
  `claude-permission` gave the same results as master on 0.171.0: 9 passed,
  2 skipped, and the native-fork test failing the way it does whenever
  `ANTHROPIC_API_KEY` is set. That includes the four Codex tests (the
  Responses API turn, app-server turns on GPT-5.5 and on GPT-6.2 Sol, and
  `turn/steer`). All 16 new rollouts converted in panagent and in its vendored
  copy with only the usual target-specific warnings. The watcher's
  `--dry-run` reports Codex current.

## November 27, 2026 Claude Code upgrade audit

Claude Agent SDK is now **0.3.332** (Claude Code **2.1.332**; now 2.1.347, above; from 0.3.322 /
2.1.322). The GitHub releases in between are 2.1.323 and 2.1.325–2.1.331.
2.1.324 is on npm (SDK 0.3.324 says only "parity") but has no GitHub release
and no changelog entry. The watcher started this run as a routine catch-up
(2.1.323 was 14 days old). Read both changelogs over the whole range, diffed
`sdk.d.ts`, and compared the model ids, effort enums, message/record types,
rate-limit windows, safety-check reasons and disk-full wordings compiled into
both binaries.

- **No new model and no new effort level.** The `claude-*` ids in the binary
  are the same, and so are the effort enums. The model changes in the range are
  provider aliases and step-downs on Bedrock, Vertex and Foundry. tavya passes
  exact Anthropic ids, so none of them applies.
- **MCP servers now go in the initialize request** (`mcpServersDelivery:
  'initialize'`, `CLAUDE_MCP_DELIVERY` in `src/agent/claude.ts`). SDK 0.3.326
  deprecated the default, which puts them on Claude Code's command line when a
  host spawns Claude Code itself, as tavya does (`spawnClaudeCodeProcess`). That
  left every server's env and headers readable in `ps`, including an agent MCP
  connection's token. Since 0.3.332 the SDK also warns on every turn
  (`CLAUDE_SDK_MCP_SERVERS_ARGV_DEPRECATED`), and a later SDK will switch the
  default. The new delivery needs a Claude Code at least as new as the SDK.
  Remote worlds run exactly the SDK's `claudeCodeVersion`, so only a
  `KARMAX_REMOTE_CLAUDE_PACKAGE` override pinned to an older CLI would fail; it
  fails at start with "Claude Code too old to read MCP servers from initialize".
  `harness-compatibility` proves it on the real binary: a stdio server starts
  with its env, and the env is not in argv.
- **Claude Code's own files are now off limits to tools, even in bypass mode**
  (2.1.326, and more in 2.1.332). Writes to `$CLAUDE_CONFIG_DIR/.credentials.json`
  are refused (`safetyCheck`, "This would change Claude Code's sign-in tokens"),
  and so are its helper temp folder, rm-guard folder and cached organization
  settings. Six safety checks are new, and all of them deny rather than ask. A
  probe on both binaries (bypass plus `canUseTool`) showed only that change.
  Writes to `.claude/`, `.git/hooks`, `~/.bashrc` and `cp`/`mv`/`rm` ran as
  before, and reading the credentials file still works. No tavya flow writes
  that file through the agent's tools.
- **SDK API changes tavya does not hit.** 0.3.327 refuses options that cannot
  be serialized and hook values that are not arrays. tavya's one hook (the
  `SessionStart` work-environment source) already uses arrays. 0.3.332 makes
  `setPermissionMode()` resolve `{ mode }`; tavya never calls it. Mid-turn
  messages count as the user's in **auto** mode unless marked `isSynthetic`;
  tavya runs `bypassPermissions`.
- **Message and record types.** The SDK messages are unchanged for tavya:
  the new subtypes (`late_allow_not_run`, `shell_cwd`, `prompt_draft_activity`,
  …) are ignored like any unknown system subtype. `tool_progress` can now
  beat for a long-running hook, with a `hook-…` id. The session record table
  gains `derived-from` (last-wins) and `data-flow-records` /
  `data-flow-incomplete` (accumulate). Feature flags gate all three, and no
  tavya session has written them yet. panagent would warn on them, and they are
  not silenced on spec. The rate-limit windows (`five_hour`, `seven_day`,
  `seven_day_opus`, `seven_day_sonnet`, `seven_day_overage_included`,
  `overage`) are unchanged, and so is every wording `isDiskFullMessage`
  matches.
- Unchanged for tavya, though relevant: several resume fixes (lost recent turns
  after a crash or an empty reply, invalid timestamps, a retried short read);
  `CLAUDE_ENV_FILE` from a `SessionStart` hook now reaching Bash under
  `continue` (tavya uses `resume`, where it already worked); `claude -p`
  exiting 1 on a full disk in text output (tavya uses stream-json); the
  `max_tokens` retry removed in 2.1.329 and restored in 2.1.330.
- Verified: typecheck; the agent suites with the real-binary suites (30 files,
  360 passed, including `harness-compatibility`: tools, effort, resume, fork,
  metering incl. sub-agents, mid-turn replay, and the new MCP delivery). The
  live Claude turns matched master's 2.1.322 run exactly. With
  `ANTHROPIC_API_KEY`: 6 passed, with native fork failing only on the
  documented Messages-API fallback. On the subscription: 5 passed, native fork
  included. Also passed: the permission seam and a whole `live-agent` task. The
  real `/usage` panel still parses. panagent's tests passed, with its native
  Claude test on 2.1.332, and every 2.1.332 session the live runs wrote
  converted without a warning. The watcher's `--dry-run` reports Claude Code
  current.
- Live check after landing (98d5a269 deployed 11:36 UTC by Promote #502):
  nothing newly fails. Promote #502 logged `Update complete at 98d5a269…` and
  replayed all 490 running workflows. Its smoke check passed, including a real
  Claude task. Live `claude` #25 (`claude-permission`, 2 passed), `agent` #26
  (1 passed) and `e2b` #27 (7 passed) matched the earlier runs (#21–#23).
  `claude` #25 no longer printed `CLAUDE_SDK_MCP_SERVERS_ARGV_DEPRECATED`.
  This task's own production turn was resumed on the stale E2B template. It ran
  SDK 0.3.332 and Claude Code 2.1.332 from `~/.npm/_npx/…/claude-code`, while
  the template's Codex stayed at 0.153.4. Its argv has `--await-initialize` and
  `--strict-mcp-config`. It has no `--mcp-config` and no server env or token,
  where the 2.1.322 turn before the deploy still had
  `--mcp-config {"mcpServers":{"chrome-devtools":…}}`. Both MCP servers worked
  from initialize on this remote world. `karmax_control` handled `get_task`
  and the Actions calls, and Claude itself started the browser
  (`chrome-devtools-mcp`), which loaded and read a tavya.io page. The session,
  with 200 records from 2.1.322 and 64 from 2.1.332, converted without a
  warning in panagent and in karmax's vendored copy, which is byte-identical.
  It wrote none of the flag-gated `derived-from`, `data-flow-records` or
  `data-flow-incomplete` records.

## November 20, 2026 Codex upgrade audit

Codex is now **0.171.0** (from 0.167.1; now 0.174.0, above). The stable releases in between are
0.167.2, 0.168.0, 0.169.0, 0.169.1 and 0.170.0. The watcher started this run
because 0.171.0 added a model. Read every release's notes and the PR lists that
touch the app-server, rollouts, models, errors or MCP. Diffed the generated
app-server protocol (761 → 798 files), the feature defaults
(`codex-rs/features/src/lib.rs` at both tags) and the model slugs and effort
levels compiled into both binaries.

- **New models: GPT-6.2 Sol (`gpt-6.2-sol`, now Codex's default) and GPT-6.2
  Astra (`gpt-6.2-astra`).** Sol has a 500K context window and Astra 272K; both
  can grow to 872K. Both offer low…max effort plus `ultra`, and their
  `minimal_client_version` is 0.166.0. tavya now offers both in the offline
  catalog (`codexModelCatalog`, with Sol as the default) and in the console's
  offline `MODELS`. Their efforts fall under `codexReasoningEffort`'s GPT-6 rule
  unchanged. `costs.ts` prices every GPT model with one row, and only ratios
  within a login matter there, so it has no new row.
- **The watcher read only Sol.** The release note says "Added GPT-6.2 Sol and
  Astra to model catalogs", and `codexModels` took one name per GPT version. It
  now reads a list ("Sol and Astra", "Vela, Lyra, and Nova").
- **Safety blocks: `cyberPolicy`, and `bioPolicy` (new, #62176).** Both are
  `CodexErrorInfo` codes for a request-level safety decision. Their messages say
  "flagged for possible cybersecurity / biological risk", never "safety
  systems". So tavya treated them as an ordinary turn failure ("codex app-server
  turn failed: …") rather than an `agent-policy` failure. `cyberPolicy` was
  already in 0.167.1 and was missed then. `isProviderPolicyRejection` now knows
  both codes and both phrases (the phrases only at the provider boundary). The
  other new code, `inferenceHookDenied`, comes from inference hooks, which tavya
  does not configure.
- **Protocol: additions only.** No file and no method was removed. The
  additions: the `modelProvider/*` methods, `account/securitySetup/read`,
  `thread/search/partial`, an optional `modelProvider` on `model/list`,
  `moderation` on agent messages, `environmentId` on MCP tool items,
  `contentTokenCount` on `item/completed`, and an `input_audio` content item by
  `file_id`. tavya reads none of them.
- **Feature defaults that changed** do not touch what tavya uses:
  `incremental_tools_legacy` (now on, Amazon Bedrock only) and
  `incremental_tools_legacy_gcp` (Vertex AI); `untrusted_as_tool_output` (how
  client `additionalContext` renders; tavya sends none);
  `retain_client_tool_outputs`; Code Mode's gRPC host; the TUI workspace.
  `multi_agent` is deprecated in favour of `agents.enabled`, and tavya sets
  neither. Rollout compression (`local_thread_store_compression`) is still off.
- **Rollouts: the same record types as 0.167.1** (`session_meta`,
  `turn_context`, `world_state`, `token_usage_record`, `response_item`
  message/reasoning/`additional_tools`, `event_msg`). This was checked against a
  0.167.1 turn.
- Unchanged for tavya: `codex exec` keeps project config and MCP servers off in
  untrusted directories (0.169.0, #60041). tavya drives the app-server and puts
  its MCP servers in the `CODEX_HOME` config.toml it writes, so they are not
  project config. Its legacy `codex exec` path passes them with `-c`. Also
  unchanged: interrupt, steer and late-approval fixes (0.169–0.171); a resumed
  chat keeping its saved provider (0.168, as since 0.166); `codex exec --remote`.
- Verified: typecheck; the agent suites with the real-binary Codex suites
  (lineage, imported ids, foreign provider, native MCP, models: 419 passed); the
  edited gateway tests; the web regressions; panagent's tests with its native and
  pinned Codex tests on 0.171.0. Real `codex exec` turns ran on GPT-6.2 Sol and
  Astra, GPT-6.1 Sol and GPT-5.5, plus a resumed GPT-6.2 Sol turn at `max`. The
  `live-providers` Codex tests passed (4): the Responses API turn, app-server
  turns on GPT-5.5 and on the catalog default (now GPT-6.2 Sol; the test now
  covers whatever model is the default), and the mid-turn `turn/steer`. All 11
  new rollouts converted in panagent with only the usual target-specific
  warnings. The watcher's `--dry-run` reports Codex current.

## November 11, 2026 Codex upgrade audit

Codex is now **0.167.1** (from 0.167.0; the only stable release in between; now
0.171.0, above). Its
release notes are empty ("Full Changelog"). The compare holds two cherry-picks
(#59832, #60040) and the version bump. Read both, diffed the generated app-server
protocol, and compared the model slugs and effort levels compiled into both
binaries.

- **Nothing tavya uses changed.** The only change is `incremental_tools_legacy`,
  a new feature that is under development, off by default, and since #60040 only
  for the `amazon-bedrock` providers. With it, regular Responses requests declare
  tools in history the way Responses Lite already does. The app-server protocol
  generates identically (761 files). The models and effort levels are the same.
  So there is no adapter change.
- **The watcher had no reason to start this run.** Its payload has no `reasons`.
  The "When to upgrade" policy (task #868) reached only the wiki: master's
  `scripts/agent-cli-releases.mjs` still emits every release. Task #868's agent
  was asked to land it (task #915).
- **panagent: `additional_tools`.** Codex records the tool catalog it declared as
  an `additional_tools` response item, on models that send tools incrementally.
  0.167.0 already did this on GPT-6.1 Sol and Terra, though not on GPT-5.5. Every
  converted GPT-6.1 rollout warned `codex_item_not_represented`. panagent now skips
  the item silently, like `ghost_snapshot`: whichever harness continues the
  conversation declares its own tools.
- Verified: typecheck; the agent suites and the real-binary suites (Codex lineage,
  imported ids, foreign provider, native MCP, models, harness compatibility);
  panagent's pinned-Codex test on 0.167.1; real `codex exec` turns on GPT-5.5
  (also on 0.167.0, the same), GPT-6.1 Sol and Terra, and a resumed one; and the
  `live-providers` app-server tests (a turn and a mid-turn `turn/steer`, 2 passed)
  on the real 0.167.1 app-server. Every new rollout converts without a warning
  beyond the usual target-specific ones.

## November 10, 2026 Claude Code upgrade audit

Claude Agent SDK is now **0.3.322** (Claude Code **2.1.322**; now 2.1.332, above; from 0.3.319 /
2.1.319). 2.1.320 was never released (no tag and no npm package; the SDK changelog
names a 0.3.320 that npm also lacks), so the range is 2.1.321 and 2.1.322. The
watcher started this run because 2.1.321 added a model. Read both changelogs,
diffed `sdk.d.ts` (it changed only in comments), and compared the model ids,
effort strings and message/record types compiled into both binaries.

- **New model: Claude Fable 5.2** (`claude-fable-5-2`, 2.1.321): the new default
  Fable, 1M context natively, 128K output, $8/$40 per Mtok, cache writes $10 and
  reads $0.20 (`tier_8_40_cache_read_0_20` in the binary). tavya now offers it
  (`CLAUDE_MODEL_PRESETS`, the console's offline list) and prices it on its own
  (`src/scheduling/costs.ts`; Fable 5.1 keeps $10/$50). Its effort levels and
  output cap fall out of `effort.ts`'s family/generation rule unchanged. The
  binary also carries `claude-mythos-5-2` (same tier) without announcing it, as
  with Mythos 5.1: it is not offered.
- **Saved Fable 5.1 picks move to `fable`** (2.1.321): this affects only the CLI's
  own saved setting. tavya passes the exact model id, so `claude-fable-5-1` stays
  5.1.
- **No new effort level, and no new transcript record type**: the
  `"last-wins"` metadata table is unchanged. New message types are
  `system/ui_notify` and `ui_notify_cancel`, which mods (`$.ui.notify`) push to a
  headless host. tavya runs no mods and ignores unknown system subtypes.
  `progress` frames gain `connector_file_progress` data.
- **`claude -p` NFS fix** (2.1.321): losing transcript lines to a full NFS
  export or used-up quota now exits 1 with an error, in text and json output only.
  tavya drives stream-json through the SDK. Its own disk-full wordings
  (`isDiskFullMessage`) are byte-identical in both binaries.
- Unchanged for tavya: the SDK's `canUseTool` `decisionReason` and hook fixes;
  `resume` reading `initialize` during boot (resume and fork are re-proven by
  `harness-compatibility`); queued subagent reports sharing one model call in
  **auto** mode (tavya runs `bypassPermissions`); `AskUserQuestion` refusing an
  `afkTimeoutMs` input (tavya never sets it); headless sessions reloading mods in
  `.claude/skills` on change; MCP OAuth no longer sending secrets across hosts on
  a redirect (a security fix, though not one in a GitHub advisory); the TLS
  `EPROTO` mid-reply fix.
- Verified: typecheck; the agent suites (366 passed), `harness-compatibility` on
  the real 2.1.322 binary (tools, effort, resume, fork, metering incl.
  sub-agents, mid-turn replay); the live Claude turns: Messages API, Agent SDK on
  a subscription, native fork, the permission seam and a whole `live-agent` task.
  Results were the same as on 2.1.319: with `ANTHROPIC_API_KEY` set, native fork
  fails only on the documented Messages-API fallback. The real `/usage` panel
  still parses. panagent's tests passed with its native Claude tests on 2.1.322,
  and 11 real 2.1.322 sessions converted without a warning.
- Live check after landing (cefb4dce deployed 04:22 UTC, Deploy #688): nothing
  newly fails. Live `claude` #17 (`claude-permission`, 2 passed), `agent` #18
  (1 passed) and `e2b` #19 (7 passed) matched the 2.1.319 runs (#13–#15). This
  task's own production turn, resumed on the stale E2B template, ran SDK 0.3.322
  and 2.1.322 from `~/.npm/_npx/…/claude-code` beside the template's Codex
  0.153.4. `karmax_control` and the browser MCP both worked, and a capability
  granted while the task waited (`github:actions:write`) reached the turn's
  token. Its session (54 records from 2.1.319, 261 from 2.1.322) converted
  without a warning in panagent and in karmax's vendored copy (byte-identical).
  The task form on tavya.io lists Claude Fable 5.2 (`claude-fable-5-2`,
  auto…max) above Fable 5.1, and the `fable` alias now reads "Fable 5.2".
  Production's `app.js` is byte-identical to master's. Not new: of the 30
  metadata types in the binary's record table (the same in 2.1.319 and 2.1.322),
  panagent names 12 and would warn on the other 18 (`tag`, `pr-link`,
  `worktree-state`, `content-replacement`, `relocated`, `fork-context-ref`, …)
  if a session wrote them. None of tavya's sessions has written them so far.
  They are deliberately not silenced in bulk, because `content-replacement`,
  `relocated` and `fork-context-ref` may change what the conversation is.

## November 7, 2026 Claude Code upgrade audit

Claude Agent SDK is now **0.3.319** (Claude Code **2.1.319**, from 0.3.318 /
2.1.318; the only release in between). Read both changelogs, diffed `sdk.d.ts`,
and compared the model ids, effort levels and message/record types compiled into
both binaries.

- **No new model or effort level.** Both binaries carry the same `claude-*` ids
  and the same effort strings.
- **`session_writes_lost` only after a clean exit** (0.3.319). A run that ends on
  an error result now gets only the stderr line. tavya fails a turn on its error
  result before that message could arrive, so nothing changes; the SDK's own exit
  error now carries the run's error text instead of "exited with code 1".
- **MCP tasks** (2.1.319) run in the background only with
  `CLAUDE_AUTO_BACKGROUND_TASKS=1` in SDK sessions; tavya does not set it, so MCP
  tool calls (`karmax_control`, the browser) still answer inside the call.
- **`permissions.denyInsteadOfPrompting`** (new setting) also bypasses
  `canUseTool`. tavya never sets it, but a login whose managed policy sets it
  *and* disables bypass would deny tool calls instead of reaching tavya's
  approver — the same class of policy as `disableBypassPermissionsMode`, which a
  host cannot override.
- **Transcripts**: no new record types. `tools-used` (after a turn that called
  tools; already written by 2.1.318) was missing from panagent's silent set, so
  every converted session with a tool call warned; it is now skipped silently.
- Unchanged for tavya: the new optional `set_has_subscribers` control request;
  `mcp_call`'s `check_permissions`; a home holding both `.claude.json` and the
  legacy `.config.json` now prints a stderr notice (tavya's homes write only
  `.claude.json`); `/usage` gains spend lines only behind a Claude apps gateway
  (the real 2.1.319 panel still parses); auto-mode and Bash permission-rule
  changes (tavya runs `bypassPermissions` with a `canUseTool` approver).
- Verified: typecheck; the agent suites and `harness-compatibility` (real binary:
  tools, effort, resume, fork, metering, mid-turn replay); panagent's tests and a
  conversion of real 2.1.319 sessions without warnings; the live Claude turns
  (Messages API, Agent SDK on a subscription, native fork, the permission seam,
  a whole `live-agent` task) with the same results as on 2.1.318.
- Live check after landing (7b9bdb63 deployed 06:47 UTC): Live `claude` #13
  (`claude-permission`, 2 passed), `agent` #14 (1 passed) and `e2b` #15 (7 passed) matched
  the 2.1.318 runs. A resumed production turn on the stale E2B template ran
  2.1.319 from `~/.npm/_npx/…/claude-code` beside the template's Codex 0.153.4,
  with `karmax_control`, the browser MCP and a permission request working. Its
  session held `isolation-latch` records (`{side, sessionId}`, re-stamped on
  resume; in 2.1.318's record table too, first seen in a real session here),
  which panagent warned on; it is now skipped silently.

## November 6, 2026 Codex upgrade audit

Codex is now **0.167.0** (from 0.166.0; the only stable release in between; now
0.171.0, above).
Read the release notes and the linked PRs, diffed the generated app-server
protocol and `codex-rs/features/src/lib.rs` at both tags, and compared the model
slugs and effort levels compiled into both binaries.

- **No new model or effort level.** Both binaries carry the same slugs
  (`gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-astra`, …) and efforts; the server's
  catalog for 0.167.0 lists the same models tavya already offers. `ultra` (an
  automatic-delegation mode) is still outside tavya's effort schema, as before.
- **Protocol changes are additive.** `CommandExecutionApprovalKind` gains
  `humanCommand` (sent only to a client that declares `requiredHumanApproval`;
  tavya does not, and auto-approves every approval request anyway);
  `thread/section/changed` is a new notification (ignored); audio input may be a
  `fileId`; OTel requirements gain `log_sse_deltas`. `CodexErrorInfo` is
  unchanged, so the quota/login classification stands.
- **Resume across providers is a TUI change only** (#58202: the picker lists every
  provider's chats and opens a mismatched one read-only). The app-server still
  refuses a resume under another provider; tavya keeps forking imports
  (`tests/codex-foreign-provider.test.ts` passes on 0.167.0).
- **Rollouts are unchanged.** #58166 ("rollout recording … explicit") concerns the
  separate rollout-*trace* recorder, not session rollouts; user-message events
  gain optional `audio_references`/`audio_order` fields that older readers
  ignore. Rollout compression stays off by default.
- **Feature defaults:** `deferred_tool_world_state` is now on (deferred MCP tool
  namespaces are described in the developer `<tools>` context instead of the
  `tool_search` description) — a prompt-shape change only. Everything else new is
  off or TUI-only.
- Verified: typecheck; the agent suites and the real-binary suites (Codex
  lineage, imported ids, foreign provider, native MCP, models, harness
  compatibility); panagent's native Codex test on 0.167.0; real `codex exec` turns
  on GPT-6.1 Sol and Terra with an API key, plus a resumed one; and the
  `live-providers` app-server tests (a turn and a mid-turn `turn/steer`) on the
  real 0.167.0 app-server, run with an API-key `auth.json` in `CODEX_HOME`.

## November 5, 2026 harness upgrade audit

Claude Agent SDK is now **0.3.318** (Claude Code **2.1.318**, from 0.3.281 / 2.1.281)
and Codex **0.166.0** (from 0.162.1; now 0.171.0, above). Reviewed every release's notes in between and
the SDK changelog; diffed the generated Codex app-server protocol.

- **New models are selectable.** Claude Sonnet 5.5 (`claude-sonnet-5-5`, 2.1.284)
  and Haiku 5.5 (`claude-haiku-5-5`, 2.1.293) are the CLI's new `sonnet` and
  `haiku`; both take every effort level (the CLI's own picker lists
  low–max), and both exact ids are offline presets beside Opus 5.5 and Fable 5.1.
  Codex adds GPT-6.1 Terra (`gpt-6.1-terra`, 0.165) to its catalog and the
  offline list. No new effort level; Ultracode became a separate toggle
  (2.1.284) and tavya does not use it.
- **A full disk is said in words.** Since 2.1.301 a login refresh that cannot
  write fails with `invalid_request` and "the disk that holds the Claude Code
  config directory … is full" (it was `authentication_failed`, "Please run
  /login", which looked like a dead login), and since 2.1.309 a full temp volume
  prints "Disk full: …". `isDiskFullMessage` recognises both, so such a turn is
  "Out of disk". Since 2.1.317 a turn whose transcript could not be saved still
  succeeds and is followed by a `session_writes_lost` message; the adapter fails
  that turn as a full disk instead of reporting success over a truncated session.
- **Transcripts record each API request** (2.1.300: `api-request`,
  `api-request-shape`, `api-request-blob`, also `session-owner`, `atis-latch`,
  `cost-state`). panagent skips them silently; before, a converted session
  carried one "unrecognized record" warning per request.
- **Codex resumes a thread only under its saved provider** (0.166:
  `modelProviderMismatch`; 0.162 resumed anyway). tavya runs Codex on `openai`,
  writes imports as `openai`, and forks (never resumes) an imported or uploaded
  session; a fork takes tavya's provider, so an upload from someone's Ollama or
  Azure Codex still works (`tests/codex-foreign-provider.test.ts`). panagent's
  `--install` now saves under the destination home's provider.
- Unchanged for tavya: an omitted `permissionMode` now follows Claude Code's
  own default (0.3.286, 0.3.302) — tavya always sends `bypassPermissions` with
  a `canUseTool` approver; fork subagents are on by default in SDK sessions
  (2.1.302); `run_in_background` commands are bounded by their `timeout`
  (default 30 min, max 2 h) in unattended sessions (2.1.285, 2.1.288) — durable
  work belongs in `start_job` anyway; the `/usage` panel keeps its line format
  (verified against the real 2.1.318 output) and limit messages say "5-hour
  limit" (2.1.312), which `classifyLimitError` already reads as the 5h window;
  the cold-resume quota prompt (2.1.304) is a dialog kind an SDK host must opt
  into, and tavya declares none; options are passed as `--flag=value` (0.3.295),
  and `remoteAgentCommand` only looks for `--print`/`-p`. Sessions started on
  2.1.286 or earlier may lose earlier thinking when resumed (2.1.318 removed that
  fix): a one-time prompt-cache miss for tasks in flight at deploy.
- Codex protocol changes are additive: `CodexErrorInfo` gains `modelNotFound`
  and `policyCapacityUnavailable` (neither is a login or quota failure),
  `ThreadItem` gains lifecycle timestamps, `ThreadUsage.nativeUsageUsdMicros`.
  Rollout compression stays off by default (`local_thread_store_compression`),
  so rollouts are still plain `.jsonl`.
- Verified: the real-binary suites (Claude resume/fork/tools/metering/mid-turn
  replay, Codex lineage/import/native MCP) pass on the new binaries; real turns on
  Claude Code 2.1.318 (subscription, native fork, Sonnet 5.5, Haiku 5.5 at
  xhigh) and Codex 0.166.0 (GPT-6.1 Sol and Terra with an API key).

## October 12, 2026 Codex upgrade audit

Codex became **0.162.1** (from 0.156.1; now 0.166.0, above). With a ChatGPT login OpenAI refuses a
model that the Codex client does not offer: a task set to `gpt-6.1-sol` failed
with `400 … The 'gpt-6.1-sol' model is not supported when using Codex with a
ChatGPT account`. On 0.156.1 the account's `model/list` did not include it either.
GPT-6.1 Sol shipped on 2026-09-29, and Codex 0.161.0 added it (it is also the new
default); 0.162.1 discovers it without credentials (`tests/models.test.ts`).

- **The Compare models chart only offers models the Codex catalog lists.** It
  used to map every OpenAI benchmark row to Codex, so it offered a model that was
  newer than the pinned Codex. Now OpenAI rows need the organization's Codex
  catalog (the account's discovery, else the offline list), like every vendor
  except Anthropic.
- Reviewed 0.157.0–0.162.1 release notes and diffed the generated app-server
  protocol (`codex app-server generate-ts`). The changes Karmax touches are
  additive: new `CodexErrorInfo` values (`flexUnavailable`, `tooManyDenials`,
  open-ended strings; the limit/credential values Karmax classifies are
  unchanged), optional `parentTurnId`/`rootTurnId` on `turn/start` and
  `Turn.rootTurnId`, sub-agent `model`/`reasoningEffort` on thread items, and
  `Turn.error` also set for interrupted turns (the adapter already reads it for
  any non-completed status). Resume now includes the latest committed history,
  and SQLite corruption is detected at startup. The real-binary lineage, resume,
  fork, usage and history tests pass unchanged.
- Codex logs `Codex could not find bubblewrap on PATH` at ERROR level, in colour,
  even though Karmax runs it without Codex's sandbox (`dangerFullAccess`) and
  Codex falls back to its bundled `bwrap`. The browser image and VM provisioning
  now install `bubblewrap`, and failure messages strip terminal escape codes from
  the stderr tail.

## September 23, 2026 harness upgrade audit

The shipped versions were Codex **0.156.1** (now 0.166.0, above) and Claude Agent SDK **0.3.281** (now 0.3.318)
(paired with Claude Code **2.1.281**; see the September 24 note below). Both dependencies are exact pins: later
harness changes require another compatibility review. The browser image pins
match; existing images use the version-checked remote launcher fallback.

- Codex 0.156.1 introduces `gpt-6-sol` and `gpt-6-luna`. The native catalog also
  contains `gpt-6-astra`; it does not contain `gpt-6-terra`. GPT-5.6 Terra remains
  selectable. Account discovery stays authoritative, with current models added
  to the offline fallback. GPT-6 low/medium/high/xhigh/max effort now reaches
  all three execution paths instead of being silently discarded. Browser fallback
  models and effort controls agree with the server. Upstream `ultra` is excluded
  from the picker because it is outside Karmax's existing task effort schema;
  this upgrade does not introduce a new automatic-delegation mode.
- Claude Code 2.1.280 introduces `claude-opus-5-5`, now the upstream Opus alias
  target. The exact id is also a fallback preset so partial SDK discovery cannot
  hide it. Existing explicit profile model choices are preserved. Upstream
  `default`/`opus` aliases continue to follow the provider's choices.
- Reviewed Codex 0.154–0.156.1 release notes: the canonical JSON decoder fix is
  retained; `mcp-server` was removed (Karmax uses `app-server`); resume/fork
  permission preservation, worktree defaults, model-catalog refresh, asynchronous
  input and event changes are covered by adapter and real-binary lineage tests.
  No rollout migration or source-history rewrite is needed for this upgrade.
- Reviewed Claude SDK 0.3.260–0.3.280 and CLI 2.1.260–2.1.280: resumed cost and
  `modelUsage` totals are now cumulative (Karmax reads result `usage`, not those
  totals); background completions can have empty zero-turn results (the adapter
  keeps stdin alive while tracked work remains); SDK MCP servers remain awaited
  despite deferred startup for other servers. Per-model saved effort defaults
  changed, but Karmax passes effort explicitly. Plan-mode writes now use
  `canUseTool`; existing permission handling stays in force. In-process MCP
  entries must be supplied by the SDK host, as Karmax already does. The removed
  Monitor `persistent` input is not used. Task-list tools are no longer defaults
  on newer models; Karmax's own platform task tools remain supplied through MCP.
- September 24 (task #348): SDK 0.3.280 / CLI 2.1.280 dropped SDK MCP servers
  when resuming a session whose previous harness died with a `run_in_background`
  shell still running, so every `karmax_control` tool (`open_pr`,
  `create_review_info`, …) was unavailable for the whole resumed turn. 0.3.281
  keeps them. On that path the CLI also emits an empty `result` before it handles
  the resumed prompt, sometimes followed by an `idle`. The adapter therefore ends
  a turn on `session_state_changed: idle`
  (`CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1`) only after the CLI has echoed the
  uuid of every prompt it was sent (`user_message_uuids`); for a producer that
  never echoes, a result with `num_turns > 0` counts as the answer. Covered by `tests/harness-compatibility.test.ts` (local
  fixture) and `scripts/verify-claude-resume-controls.ts` (live).
- OpenCode is an operator-installed optional harness, not a shipped dependency
  or browser-image package. It discovers models through `opencode models` and
  negotiates ACP capabilities at startup. Its catalog comes from Models.dev;
  there is no Karmax model allowlist to update. No OpenCode/ACP dependency bump
  is required for these native Claude/Codex releases. Kimi and Grok remain
  disabled as native harnesses under the existing admission policy.

Verification uses real pinned binaries against local model HTTP fixtures,
including Claude SDK MCP tool execution, explicit Opus effort, resume and fork;
Codex model discovery, nested forks, decimal-tail history, stale cloud-home
copies and exports; and adapter permission, cancellation, terminal-result and
credential-isolation regressions. These checks incur no model charges. They do
not prove subscription entitlement or a deployed Tavya rollout.

Sources: [Codex releases](https://github.com/openai/codex/releases),
[Codex 0.156.1 catalog](https://github.com/openai/codex/blob/rust-v0.156.1/codex-rs/models-manager/models.json),
[Claude SDK changelog](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md),
[Claude Code changelog](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md),
[OpenCode models](https://opencode.ai/docs/models/).
