# Runs in a task's world (the round trip's step A): writes a pramana-like data
# folder deterministically and its manifest. No backslashes in this file: the
# mock agent's @write decodes backslash-n, and this file travels that way.
#   python3 world-gen.py <data folder> <small files> <big MiB> <manifest name>
import hashlib, json, os, random, sys

root, count, big_mb, manifest = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
NL = chr(10)
rng = random.Random(1555)
words = ['sutra', 'pramana', 'nyaya', 'tarka', 'anumana', 'pratyaksa', 'sabda', 'upamana', 'hetu', 'drstanta',
         'paksa', 'sadhya', 'vyapti', 'linga', 'dharma', 'artha', 'karma', 'moksa', 'jnana', 'vada']

def write(rel, data):
    full = os.path.join(root, rel)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    with open(full, 'wb') as handle:
        handle.write(data)

# Small files: 20 x 20 folders of count/400 files, 1-50 KB, 60% JSON text, 40% binary.
per = max(1, count // 400)
made = 0
for a in range(20):
    for b in range(20):
        for c in range(per):
            if made >= count:
                break
            size = rng.randint(1024, 50 * 1024)
            if rng.random() < 0.6:
                lines = []
                total = 0
                while total < size:
                    line = json.dumps({'id': made, 'n': total, 'text': ' '.join(rng.choice(words) for _ in range(12))})
                    lines.append(line)
                    total += len(line) + 1
                data = (NL.join(lines) + NL).encode()[:size]
                name = 'corpus/s%02d/b%02d/doc%03d.json' % (a, b, c)
            else:
                data = rng.randbytes(size)
                name = 'corpus/s%02d/b%02d/blob%03d.bin' % (a, b, c)
            write(name, data)
            made += 1

# A few medium files and one big one.
for index, mb in enumerate([30, 55, 80]):
    write('media/clip-%d.bin' % (index + 1), random.Random(100 + index).randbytes(mb * 1024 * 1024))
big = os.path.join(root, 'media/archive-%dm.bin' % big_mb)
source = random.Random(200)
with open(big, 'wb') as handle:
    for _ in range(big_mb):
        handle.write(source.randbytes(1024 * 1024))

# The manifest: sha256, size, path of every file but .roundtrip/.
rows = []
for folder, dirs, files in os.walk(root):
    dirs[:] = sorted(d for d in dirs if not (folder == root and d == '.roundtrip'))
    for name in sorted(files):
        full = os.path.join(folder, name)
        digest = hashlib.sha256()
        with open(full, 'rb') as handle:
            for chunk in iter(lambda: handle.read(8 * 1024 * 1024), b''):
                digest.update(chunk)
        rows.append('%s	%d	%s' % (digest.hexdigest(), os.path.getsize(full), os.path.relpath(full, root)))
os.makedirs(os.path.join(root, '.roundtrip'), exist_ok=True)
with open(os.path.join(root, '.roundtrip', manifest), 'w') as handle:
    handle.write(NL.join(rows) + NL)
print('files', len(rows), 'bytes', sum(int(row.split(chr(9))[1]) for row in rows))
