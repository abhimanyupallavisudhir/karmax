#!/bin/bash
# Builds the workspace cut's demo tavya from nothing and snapshots it (/tmp/demo/pristine.tgz):
# the owner, six projects (repositories tavya hosts, versioned data, a .env), production's
# task lists for tavya and thesis (fetch.py, private ones dropped), the scrubbed project wiki,
# a test card, vault logins. Needs the karmax, panagent and wiki checkouts, and the
# so-arena paper and Drive photos in /tmp/demo (see README.md, "Inputs").
set -euo pipefail
W=$(cd "$(dirname "$0")" && pwd); T=$(cd "$W/.." && pwd); K=$(cd "$T/../.." && pwd); D=/tmp/demo
WIKI=${KARMAX_WIKI:-$(ls -d "$K"/../krmax-wiki-* | head -1)}; PANAGENT=${PANAGENT:-$K/../panagent}
APP=http://127.0.0.1:48950
G=(-c user.name=Abhimanyu -c user.email=abhimanyu@tavya.io)
mkdir -p $D/fakehome $D/laptop
[ -f $D/script.json ] || echo "[]" > $D/script.json
[ -s $D/prod/tasks-tavya.json ] && [ -s $D/prod/private-terms.json ] || python3 $W/fetch.py

# ── repositories ──
rm -rf $D/repos && mkdir -p $D/repos && cd $D/repos
flat() { rm -rf "$2" && mkdir -p "$2" && (cd "$1" && git archive HEAD) | tar -x -C "$2" && git -C "$2" init -q -b master && git -C "$2" add -A && git -C "$2" "${G[@]}" commit -qm "$3"; }
flat $K karmax.git tavya
flat $PANAGENT panagent.git panagent
mkdir -p cv.git/cv && cp $T/assets/cv.tex cv.git/cv/ && git -C cv.git init -q -b master && git -C cv.git add -A && git -C cv.git "${G[@]}" commit -qm CV
mkdir -p so-arena.git/docs/paper so-arena.git/src/so_arena so-arena.git/experiments so-arena.git/configs
cp $D/src/so-arena.pdf so-arena.git/docs/paper/main.pdf
printf '# so-arena\n\nOversight protocols, measured: does training against debate reward honesty?\n' > so-arena.git/README.md
touch so-arena.git/src/so_arena/{__init__,protocols,judges,samplers,psro}.py so-arena.git/experiments/{panel,psro_selfplay}.py so-arena.git/configs/judges.yaml so-arena.git/pyproject.toml
git -C so-arena.git init -q -b master && git -C so-arena.git add -A && git -C so-arena.git "${G[@]}" commit -qm "Paper"
mkdir -p acme-app.git/api/middleware acme-app.git/tests
printf 'import express from "express";\nimport { auth } from "./middleware/auth";\nexport const app = express().use(auth);\n' > acme-app.git/api/server.ts
printf 'export const auth = (req, _res, next) => next();\n' > acme-app.git/api/middleware/auth.ts
printf '{ "name": "acme-app", "scripts": { "test": "vitest run" } }\n' > acme-app.git/package.json
printf '# acme-app\n\nThe Acme public API.\n' > acme-app.git/README.md
git -C acme-app.git init -q -b master && git -C acme-app.git add -A && git -C acme-app.git "${G[@]}" commit -qm "acme-app"

# ── a fresh home and server ──
chmod -R u+w $D/home 2>/dev/null || true; rm -rf $D/home
setsid env -i PATH="$PATH" HOME=$D/fakehome LANG=C.UTF-8 TZ=UTC TEMPORAL_CLI=${TEMPORAL_CLI:-$HOME/.temporalio/bin/temporal} ANTHROPIC_API_KEY=sk-ant-demo-not-a-key OPENAI_API_KEY=sk-demo-not-a-key \
  bash -c "cd $K && KARMAX_HOME=$D/home KARMAX_PORT=48950 KARMAX_AGENT_PROVIDER=mock KARMAX_MOCK_SCRIPT=$D/script.json exec npx tsx src/main.ts" > $D/build-server.log 2>&1 &
SERVER=$!
trap 'kill -TERM -$SERVER 2>/dev/null || true' EXIT
for i in $(seq 180); do curl -sf $APP/api/meta >/dev/null && break; sleep 1; done
cd $W && node setup.cjs && node seed.cjs
. $T/api.sh
for id in $(python3 -c "import sqlite3;print(' '.join(r[0] for r in sqlite3.connect('$D/home/state/karmax.db').execute(\"select id from tasks where title like 'Repair GitHub workflow%' or title = 'Repair failed deploys'\")))"); do api DELETE /api/tasks/$id >/dev/null; done
python3 $W/seed-tasks.py
python3 - <<'PY'
import json, sqlite3
db = sqlite3.connect('/tmp/demo/home/state/karmax.db')
db.execute("insert or replace into settings (scopeKey, workflow, json) values ('global','appearance',?)", (json.dumps({'icon': 'royal-gold-arrow', 'siteName': 'tavya'}),))
db.execute("update organizations set name='Abhimanyu' where id='org_personal'")
db.commit()
PY

# Repositories tavya hosts (the Files tab reads them); one commit of each tree.
TOK=$(python3 -c "import json;print(json.load(open('$D/cli-token.json'))['token'])")
hosted() {  # name dir project → repository id
  local P=$(python3 -c "import json;print(json.load(open('$D/projects.json'))['$3'])")
  local RID=$(api POST /api/organizations/org_personal/repositories/create "{\"provider\":\"tavya\",\"name\":\"$1\",\"defaultBranch\":\"master\"}" | python3 -c "import json,sys;print(json.load(sys.stdin)['id'])")
  api POST /api/projects/$P/repositories "{\"repositoryId\":\"$RID\"}" >/dev/null
  git -C "$2" push -q -f "http://x:$TOK@127.0.0.1:48950/git/$RID/$1.git" HEAD:master
  echo $RID
}
hosted karmax $D/repos/karmax.git tavya >/dev/null
hosted panagent $D/repos/panagent.git tavya >/dev/null
hosted cv $D/repos/cv.git personal-website >/dev/null
hosted so-arena $D/repos/so-arena.git thesis > $D/so-arena-repo.txt
# The project wiki: the real one, private names scrubbed (as ../seed-extras.py does).
python3 - <<PY
import json, os, re, subprocess
projects = json.load(open('$D/projects.json'))
W = f"$D/home/content/wiki/project/{projects['tavya']}"
subprocess.run(f"git -C $WIKI archive HEAD | tar -x -C {W} && rm -rf {W}/ops/launch-video", shell=True, check=True)
private = [(rf'{t}[-a-z]*', 'acme') for t in json.load(open('$D/prod/private-terms.json'))] + [(r'Avat[aā]rs?', 'Authorizer'), (r'Pallavi Sudhir|Sudhir', '')]
for root, _, files in os.walk(W):
    if '/.git' in root: continue
    for f in files:
        if not f.endswith('.md'): continue
        p = os.path.join(root, f); s = open(p).read(); t = s
        for a, b in private: t = re.sub(a, b, t, flags=re.I)
        if t != s: open(p, 'w').write(t)
subprocess.run(['git', '-C', W, 'add', '-A'], check=True)
subprocess.run(['git', '-C', W, '-c', 'user.name=tavya', '-c', 'user.email=tavya@localhost', 'commit', '-qm', 'Project wiki'], check=True)
PY

# Data and secrets, pushed by the CLI as a person would.
export KARMAX_GATEWAY_URL=$APP KARMAX_TOKEN=$TOK TAVYA_NO_UPDATE_CHECK=1
tavya() { node $K/bin/tavya.js "$@"; }
cd $D/laptop && rm -rf thesis drive admin-docs
tavya clone personal/thesis >/dev/null && cd thesis/so-arena && mkdir -p data/runs results
python3 - <<'PY'
import json, random, sqlite3
random.seed(7)
with open('data/questions.jsonl', 'w') as f:
    for i in range(927): f.write(json.dumps({'id': i, 'question': f'Conceptual question {i}', 'answer': random.choice('AB')}) + '\n')
db = sqlite3.connect('data/runs.sqlite')
db.execute('create table runs (id integer primary key, protocol text, judge text, sampler text, eic real)')
for i in range(4000): db.execute('insert into runs (protocol, judge, sampler, eic) values (?,?,?,?)', (random.choice(['consultancy', 'debate', 'recursive', 'prover-estimator']), random.choice(['llama-3.1-8b', 'gpt-4.1', 'qwen3']), random.choice(['asd', 'bon', 'prompt-opt']), random.random()))
db.commit()
for n in ['psro-selfplay.jsonl', 'panel-20x9.jsonl', 'best-of-n.jsonl']:
    open(f'data/runs/{n}', 'w').write('\n'.join(json.dumps({'i': i, 'r': random.random()}) for i in range(3000)))
for n in ['eic-by-judge.csv', 'panel-brier.csv']:
    open(f'results/{n}', 'w').write('protocol,judge,eic\n' + '\n'.join(f'debate,j{i},{random.random():.3f}' for i in range(50)))
PY
printf 'OPENROUTER_API_KEY=sk-or-demo-not-a-key\nWANDB_API_KEY=demo-not-a-key\n' > .env
tavya add --data data >/dev/null && tavya add --data results >/dev/null && tavya add --secret .env .env >/dev/null
cd $D/laptop && tavya clone personal/Drive drive >/dev/null && cd drive && mkdir -p Photos Documents Videos
python3 - <<'PY'
import json, os, shutil
for f, a in json.load(open('/tmp/demo/photo-albums.json')).items():
    os.makedirs(f'Photos/{a}', exist_ok=True); shutil.copy(f'/tmp/demo/photos-original/{f}', f'Photos/{a}/{f}')
PY
(cd $K && node $W/drive-docs.cjs $D/laptop/drive/Documents)
printf 'month,rent,food,travel\nJan,1450,420,120\nFeb,1450,380,640\n' > "Documents/Budget 2026.csv"
ffmpeg -loglevel error -y -loop 1 -framerate 30 -t 6 -i "Photos/2025-07 Santorini/IMG_4012.jpg" -vf scale=1280:-2 -c:v libx264 -preset ultrafast -pix_fmt yuv420p "Videos/Santorini sunset.mp4"
for d in Photos Documents Videos; do tavya add --data $d >/dev/null; done
cd $D/laptop && tavya clone personal/admin_docs admin-docs >/dev/null && cd admin-docs && mkdir -p documents
printf '%%PDF-1.4\n%% demo\n' > documents/passport.pdf && printf '# Loyalty programmes\n\n- United MileagePlus: XX000000 (demo)\n' > documents/loyalty-programmes.md
tavya add --data documents >/dev/null
cd $W && node vault.cjs
# Task worlds here are local worktrees, which take a path, not a tavya-hosted URL: the projects
# whose tasks the film runs keep local repositories (capture.cjs re-attaches thesis's hosted one).
P=$(python3 -c "import json;print(json.load(open('$D/projects.json'))['thesis'])")
api DELETE /api/projects/$P/repositories/$(cat $D/so-arena-repo.txt) >/dev/null
python3 - <<'PY'
import json, sqlite3
db = sqlite3.connect('/tmp/demo/home/state/karmax.db'); p = json.load(open('/tmp/demo/projects.json'))
for name, repo in [('thesis', 'so-arena'), ('acme-app', 'acme-app')]:
    cfg = json.loads(db.execute('select config from projects where id=?', (p[name],)).fetchone()[0]); cfg['repos'] = [f'/tmp/demo/repos/{repo}.git']
    db.execute('update projects set config=? where id=?', (json.dumps(cfg), p[name]))
db.commit()
PY
sleep 2
kill -TERM -$SERVER; wait $SERVER 2>/dev/null || true
trap - EXIT
pkill -f "$D/home/temporal" 2>/dev/null || true
sleep 2
cd $D && rm -f pristine.tgz && tar -czf pristine.tgz home repos laptop projects.json state.json cli-token.json so-arena-repo.txt
echo "built: $(du -sh pristine.tgz | cut -f1)"
