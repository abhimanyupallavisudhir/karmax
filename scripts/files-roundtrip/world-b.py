# Runs in task B's world (the round trip's concurrency step): changes its copy
# of the data as an agent would, and records what it changed. No backslashes
# in this file (it travels through the mock agent's @write).
#   python3 world-b.py <data folder>
import hashlib, os, random, shutil, sys

root = os.path.abspath(sys.argv[1])
NL = chr(10)
rng = random.Random(4242)
rows = []

def record(rel):
    full = os.path.join(root, rel)
    with open(full, 'rb') as handle:
        data = handle.read()
    rows.append('%s	%d	%s' % (hashlib.sha256(data).hexdigest(), len(data), rel))

for i in range(3000):
    rel = 'incoming/batch%02d/item%04d.txt' % (i // 200, i)
    os.makedirs(os.path.dirname(os.path.join(root, rel)), exist_ok=True)
    with open(os.path.join(root, rel), 'wb') as handle:
        handle.write(('incoming %d ' % i).encode() + rng.randbytes(rng.randint(1024, 20 * 1024)))
    record(rel)
changed = 0
for folder, dirs, files in sorted(os.walk(os.path.join(root, 'corpus/s00'))):
    dirs.sort()
    for name in sorted(files):
        if changed >= 100:
            break
        rel = os.path.relpath(os.path.join(folder, name), root)
        with open(os.path.join(root, rel), 'ab') as handle:
            handle.write(('appended by task B ' + str(changed) + NL).encode())
        record(rel)
        changed += 1
deleted = []
for folder, dirs, files in os.walk(os.path.join(root, 'corpus/s01/b00')):
    deleted += [os.path.relpath(os.path.join(folder, name), root) for name in files]
shutil.rmtree(os.path.join(root, 'corpus/s01/b00'))
os.makedirs(os.path.join(root, '.roundtrip'), exist_ok=True)
with open(os.path.join(root, '.roundtrip', 'B.tsv'), 'w') as handle:
    handle.write(NL.join(rows) + NL)
with open(os.path.join(root, '.roundtrip', 'B-deleted.txt'), 'w') as handle:
    handle.write(NL.join(sorted(deleted)) + NL)
print('B: added 3000, changed', changed, 'deleted', len(deleted))
