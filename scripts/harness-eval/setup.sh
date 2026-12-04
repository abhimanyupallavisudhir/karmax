#!/bin/bash
# One-time machine setup for run.py (needs sudo; Linux x64). It creates the
# `agent` user every run works as and installs, outside any home directory and
# at the versions tavya pins: Claude Code (the Agent SDK's claudeCodeVersion),
# Codex (package.json), OpenCode (src/agent/acp-packages.ts) and Freehand
# exactly as tavya installs it (freehandInstall: hash-pinned requirements,
# tavya's patch and entry). Also a read-only copy of karmax's node_modules for
# the karmax tasks, and the karmax_control tool schemas the MCP fixture serves.
# It makes your home directory private, so agents cannot read the graders.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(git -C "$HERE" rev-parse --show-toplevel)
OPT=/opt/harness-eval
NODE=$(node --version)
OPENCODE=$(sed -n "s/^export const OPENCODE_VERSION = '\(.*\)';$/\1/p" "$REPO/src/agent/acp-packages.ts")
CODEX=$(node -p "require('$REPO/package.json').dependencies['@openai/codex']")
SDK=$(node -p "require('$REPO/package.json').dependencies['@anthropic-ai/claude-agent-sdk']")
CLAUDE=$(node -p "require('$REPO/node_modules/@anthropic-ai/claude-agent-sdk/package.json').claudeCodeVersion")

id agent >/dev/null 2>&1 || sudo useradd -m -s /bin/bash agent
sudo mkdir -p "$OPT" /srv/harness-eval
sudo chown "$(id -u):$(id -g)" "$OPT" /srv/harness-eval && sudo chmod 711 /srv/harness-eval

if [ "$("$OPT/node/bin/node" --version 2>/dev/null)" != "$NODE" ]; then
  curl -fsSL "https://nodejs.org/dist/$NODE/node-$NODE-linux-x64.tar.xz" | tar -xJ -C "$OPT"
  rm -rf "$OPT/node" && mv "$OPT/node-$NODE-linux-x64" "$OPT/node"
fi
export PATH="$OPT/node/bin:$PATH"
npm install --silent --no-audit --no-fund --prefix "$OPT/harnesses" \
  "opencode-ai@$OPENCODE" "@openai/codex@$CODEX" "@anthropic-ai/claude-agent-sdk@$SDK"
ln -sfn "$(ls -d "$OPT"/harnesses/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64)/claude" "$OPT/claude"
"$OPT/claude" --version | grep -q "^$CLAUDE " || { echo "Claude Code is not $CLAUDE"; exit 1; }

# OpenCode's model catalogue (models.dev), fetched once: a run starting with an empty cache
# resolves its model before the download lands and fails "Model not found".
mkdir -p "$OPT/opencode-cache" && (cd /tmp && XDG_CACHE_HOME="$OPT/opencode-cache" HOME=/tmp "$OPT/harnesses/node_modules/.bin/opencode" models >/dev/null)
test -s "$OPT/opencode-cache/opencode/models.json"

# Freehand, by tavya's own installer (src/agent/freehand-install.ts freehandInstall).
rm -rf "$OPT/freehand"
(cd "$REPO" && npx tsx -e "
import { freehandInstall } from './src/agent/freehand-install.ts';
process.stdout.write(freehandInstall('$OPT/freehand', '$REPO/src/agent/freehand', 69));
") | bash
"$OPT/freehand/bin/freehand" --version

# The production tool list (src/agent/tools.ts PLATFORM_TOOL_SCHEMAS) and
# Freehand's prompt addendum (freehandInstructions), for the MCP fixture.
(cd "$REPO" && npx tsx "$HERE/export-tools.ts" "$OPT")

# karmax's dependencies, linked rather than copied; vitest writes its caches here.
rm -rf "$OPT/deps" && mkdir -p "$OPT/deps"
cp -al "$REPO/node_modules" "$OPT/deps/node_modules" 2>/dev/null || cp -a "$REPO/node_modules" "$OPT/deps/node_modules"
for cache in .vite-temp .vite .vitest .cache; do mkdir -p "$OPT/deps/node_modules/$cache" && chmod 1777 "$OPT/deps/node_modules/$cache"; done
sudo chmod -R a+rX "$OPT"

chmod 700 "$HOME"
echo "ready: Node $NODE, Claude Code $CLAUDE, Codex $CODEX, OpenCode $OPENCODE, Freehand $("$OPT/freehand/bin/freehand" --version 2>&1 | tail -1). Your home directory is now private."
