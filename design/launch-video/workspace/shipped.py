#!/usr/bin/env python3
"""Which of tavya's tasks shipped: their branch was merged into master (directly, or into a parent's
branch that landed). Writes /tmp/demo/prod/shipped.json ({"tavya": [num, ...]}) for capture.cjs,
which shows only these in "Built with tavya" — the clone marks every task done, finished or not.
Run from the karmax checkout after refreshing origin/master."""
import json, re, subprocess, sys
ref = sys.argv[1] if len(sys.argv) > 1 else 'origin/master'
log = subprocess.run(['git', 'log', ref, '--format=%s'], capture_output=True, text=True, check=True).stdout
landed = set(re.findall(r'tavya/(task_[a-z0-9]+)', log))
tasks = json.load(open('/tmp/demo/prod/tasks-tavya.json'))
nums = sorted(t['num'] for t in tasks if t['id'] in landed and t['stage'] is not None)
json.dump({'tavya': nums, 'ref': ref}, open('/tmp/demo/prod/shipped.json', 'w'))
print(f'{len(nums)} shipped tasks (of {len(tasks)}) on {ref}')
