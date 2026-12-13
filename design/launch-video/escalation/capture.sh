#!/bin/bash
# Every console screen of the escalation cut: ../workspace/capture.cjs's, then capture-extra.cjs's
# (the triggers list, the relay switch) against the same demo tavya. Restores build.sh's snapshot,
# starts the demo, shoots, stops. Usage: capture.sh OUT_DIR [shot-regex for capture.cjs] [shot-regex for capture-extra.cjs]
# (capture.cjs's tasks always run: a regex that matches nothing, e.g. '^$', re-shoots only the extras)
set -uo pipefail
E=$(cd "$(dirname "$0")" && pwd); W=$(cd "$E/../workspace" && pwd); K=$(cd "$E/../../.." && pwd); D=/tmp/demo; APP=http://127.0.0.1:48950
OUT=${1:-$D/ws-assets}
for pid in $(ss -ltnpH "sport = :48950" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2); do kill -TERM "$pid"; done; sleep 1
chmod -R u+w $D/home $D/repos 2>/dev/null; rm -rf $D/home $D/repos $D/laptop
cd $D && tar -xzf pristine.tgz
mkdir -p $D/gen && cp $W/assets/explainer-cover.jpg $W/assets/narration.mp3 $D/gen/
[ -s $D/gen/explainer.mp4 ] || ffmpeg -loglevel error -y -loop 1 -framerate 30 -i $D/gen/explainer-cover.jpg -i $D/gen/narration.mp3 \
  -vf "scale=2752:-2,zoompan=z='1+0.0009*on':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=1280x714:fps=30" -c:v libx264 -preset veryfast -pix_fmt yuv420p -c:a aac -shortest $D/gen/explainer.mp4
RL_NUM=1 python3 $W/script.py
setsid env -i PATH="$PATH" HOME=$D/fakehome LANG=C.UTF-8 TZ=UTC TEMPORAL_CLI=${TEMPORAL_CLI:-$HOME/.temporalio/bin/temporal} ANTHROPIC_API_KEY=sk-ant-demo-not-a-key OPENAI_API_KEY=sk-demo-not-a-key \
  bash -c "cd $K && KARMAX_HOME=$D/home KARMAX_PORT=48950 KARMAX_AGENT_PROVIDER=mock KARMAX_MOCK_SCRIPT=$D/script.json exec npx tsx src/main.ts" > $D/capture-server.log 2>&1 &
SERVER=$!
for i in $(seq 180); do curl -sf $APP/api/meta >/dev/null && break; sleep 1; done
sleep 4
cd $W && node capture.cjs "$OUT" ${2:-}
CODE=$?
[ $CODE = 0 ] && { cd $E && node capture-extra.cjs "$OUT" ${3:-}; CODE=$?; }
kill -TERM -$SERVER 2>/dev/null; sleep 2
for pid in $(pgrep -f "$D/home/temporal"); do kill -TERM $pid 2>/dev/null; done
echo "capture exit $CODE"
exit $CODE
