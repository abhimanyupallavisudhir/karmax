# The production task lists the clone shows (the projects this token reads: tavya, thesis), minus anything private (../private.py).
import json, os, re, sys, urllib.parse, urllib.request
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
from private import PRIVATE, TERMS
B, T = os.environ['KARMAX_GATEWAY_URL'], os.environ['KARMAX_TOKEN']
OTHER = re.compile(r'tavya\.io/(?!personal|api|mcp|cli|docs|pricing|policies)[a-z0-9-]+|@[a-z0-9.-]+\.(com|org|io)|sudhir|avat[aā]r', re.I)
def get(p):
    with urllib.request.urlopen(urllib.request.Request(B + p, headers={'Authorization': 'Bearer ' + T}), timeout=120) as r: return json.load(r)
os.makedirs('/tmp/demo/prod', exist_ok=True)
json.dump(TERMS, open('/tmp/demo/prod/private-terms.json', 'w'))
for pid, name in [('proj_mslcziw9448362c77d', 'tavya'), ('proj_mtc2alsy06bd448e6d', 'thesis')]:
    out, lo = [], 0
    while lo < 2000:
        d = get(f"/api/projects/{pid}/search?q={urllib.parse.quote(f'num:>={lo} num:<{lo + 150}')}")
        for t in d['tasks']:
            prompt = (t.get('params') or {}).get('prompt', '')
            if PRIVATE.search(json.dumps({k: t.get(k) for k in ('title', 'params')})) or OTHER.search(f"{t['title']}\n{prompt}"): continue
            lv = t.get('lastView') or {}
            out.append({'num': t['num'], 'title': t['title'], 'workflow': t['workflow'], 'createdAt': t['createdAt'], 'statusChangedAt': t.get('statusChangedAt'),
                        'stage': lv.get('stage'), 'status': lv.get('status'), 'prompt': prompt[:4000], 'parentTaskId': t.get('parentTaskId'), 'id': t['id']})
        lo += 150
    out.sort(key=lambda t: t['num'])
    json.dump(out, open(f'/tmp/demo/prod/tasks-{name}.json', 'w'), indent=0)
    print(name, len(out), 'max', max(t['num'] for t in out))
