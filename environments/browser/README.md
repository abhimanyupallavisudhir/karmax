# Karmax browser environments

`Dockerfile` is the common, versioned headless browser environment. It contains
Node 22, Google Chrome, Playwright's matching Chromium and Linux dependencies,
the pinned Claude Code, Codex, OpenCode and Kimi Code CLIs, and pinned Chrome
DevTools/Playwright MCP executables. (Antigravity's CLI, ~100 MB to download, is fetched by
each sandbox at its first turn from `storage.googleapis.com`, which E2B and
Daytona both reach (checked 2026-11-30); baking it as `/opt/karmax/bin/antigravity`
only saves that download.) Its build fails unless a real headless browser can render and
capture a screenshot. Stock/custom worlds retain the `npx` compatibility path;
this image avoids that first-turn download.

Publish the image by immutable digest. Daytona may use the image directly, but
production should create a Daytona snapshot from it and put that snapshot in the
provider connection's **Headless snapshot** field. Build the E2B provider-native
template with:

```sh
KARMAX_BROWSER_IMAGE=ghcr.io/example/karmax-browser@sha256:... \
KARMAX_E2B_TEMPLATE_TAG=karmax-browser-v1 \
npx tsx environments/browser/e2b-template.ts
```

Put the resulting tag in E2B's **Headless template** field.

The release default for headless E2B worlds is the public package-only template
`uj125w982t7wflqad4ig` (`DEFAULT_E2B_TEMPLATE` in `src/world/e2b.ts`). New
organizations use it with their own E2B credentials; new projects inherit it.
Selection order is project template, organization template, installation
`KARMAX_E2B_TEMPLATE`, then the release default. Desktop selection is separate.
To opt out, select another template explicitly (for example `codex`). Clearing
an override restores inheritance, not the stock image.

When changing pinned packages, build and smoke-test a replacement, verify that
it is public and contains no credentials or task data, and update the release
constant. Publishing/building alone does not activate a replacement. Both
production Compose profiles forward the optional installation override.

Alternatively build directly from E2B's `codex` base, without publishing a Docker
image (`E2B_API_KEY` must be available to the SDK):

```sh
KARMAX_E2B_TEMPLATE_TAG=karmax-browser-v2 npx tsx environments/browser/e2b-prebuilt.ts
```

This installs the runtime's pinned Node/npm pair as well as the browser and native
agents, then runs a real render/screenshot smoke test. It prints the template and
build IDs. Select the verified template only after the runtime changes supporting
the baked Node pair and E2B browser working directory have deployed. Building does
not change any organization or project selector. The template uses 2 CPUs and
2048 MiB; compare cost as well as latency with the current provider plan. The
agent, Chrome and its MCP server use about 0.6 GiB of that, so a project whose
type check or tests need more than ~1.2 GiB should select a larger variant built
with `KARMAX_E2B_MEMORY_MB=4096` (E2B's own default size; about $0.03 more per
running sandbox-hour). A sandbox memory guard kills the largest command before a
2 GiB sandbox freezes, but it cannot make the work fit.

Desktop worlds deliberately use each provider's desktop machinery: E2B's
`desktop` template through `@e2b/desktop`, and Daytona Computer Use on Daytona's
VNC-capable default environment. Karmax installs and probes the same pinned
browser MCP layer inside a desktop world before its first browser-enabled agent
turn. A custom Daytona desktop image must include Daytona's documented VNC
packages; otherwise the provider readiness call fails before the agent starts.
