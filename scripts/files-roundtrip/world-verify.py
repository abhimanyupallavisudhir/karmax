# Runs in a NEW task's world after its data was restored (the round trip's
# last step): every file's sha256 and size against the expected manifest
# (sha256 TAB size TAB path), the file count, and the deleted paths gone.
# No backslashes in this file (it travels through the mock agent's @write).
#   python3 world-verify.py <data folder> <expected tsv> <deleted list>
import hashlib, json, os, sys

root, expected_file, deleted_file = sys.argv[1], sys.argv[2], sys.argv[3]
expected = {}
for line in open(expected_file):
    line = line.rstrip(chr(10))
    if line:
        digest, size, rel = line.split(chr(9), 2)
        expected[rel] = (digest, int(size))
deleted = [line.rstrip(chr(10)) for line in open(deleted_file) if line.strip()]

found = {}
for folder, dirs, files in os.walk(root):
    dirs[:] = [d for d in dirs if not (folder == root and d == '.roundtrip')]
    for name in files:
        full = os.path.join(folder, name)
        digest = hashlib.sha256()
        with open(full, 'rb') as handle:
            for chunk in iter(lambda: handle.read(8 * 1024 * 1024), b''):
                digest.update(chunk)
        found[os.path.relpath(full, root)] = (digest.hexdigest(), os.path.getsize(full))

missing = sorted(set(expected) - set(found))
extra = sorted(set(found) - set(expected))
mismatched = sorted(rel for rel in expected if rel in found and found[rel] != expected[rel])
still_there = sorted(rel for rel in deleted if os.path.lexists(os.path.join(root, rel)))
report = {'expected': len(expected), 'found': len(found), 'bytes': sum(size for _, size in found.values()),
          'missing': len(missing), 'extra': len(extra), 'mismatched': len(mismatched), 'deletedChecked': len(deleted),
          'deletedStillThere': len(still_there), 'examples': (missing[:3] + extra[:3] + mismatched[:3] + still_there[:3])}
print('VERIFY ' + json.dumps(report))
sys.exit(0 if not (missing or extra or mismatched or still_there) else 1)
