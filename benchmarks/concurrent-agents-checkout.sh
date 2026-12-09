#!/bin/bash
B=/tmp/ca-bench; REPO=/home/user/karmax/karmax; D=$B/data
t() { local s=$(date +%s%N); "$@" >/dev/null 2>&1; local rc=$?; awk -v a=$s -v b=$(date +%s%N) -v rc=$rc 'BEGIN{printf "%.2fs rc=%d", (b-a)/1e9, rc}'; }
drop() { sync; echo 3 | sudo tee /proc/sys/vm/drop_caches >/dev/null; }
drop; echo "worktree add (cold): $(t git -C $REPO worktree add -q $B/wt -b ca-bench-wt HEAD)"
echo "merge-tree conflict check: $(t git -C $REPO merge-tree --write-tree HEAD ca-bench-wt)"
NM=$REPO/node_modules
drop; echo "cp -a node_modules 2.3G/36k files (cold): $(t cp -a $NM $B/wt/node_modules)"
rm -rf $B/wt/node_modules; mkdir -p $B/wt/node_modules $B/ov/up $B/ov/work
echo "overlay mount node_modules: $(t sudo mount -t overlay overlay -o lowerdir=$NM,upperdir=$B/ov/up,workdir=$B/ov/work $B/wt/node_modules)"
echo "tsc --version through overlay: $(cd $B/wt && t node node_modules/typescript/bin/tsc --version)"
sudo umount $B/wt/node_modules; rm -rf $B/ov
git -C $REPO worktree remove --force $B/wt; git -C $REPO branch -D ca-bench-wt >/dev/null
drop; echo "full data copy 6.3G/70k files (cold): $(t cp -a $D $B/data-copy)"; rm -rf $B/data-copy
mkdir -p $B/dov/up $B/dov/work $B/dov/merged
echo "overlay mount data: $(t sudo mount -t overlay overlay -o lowerdir=$D,upperdir=$B/dov/up,workdir=$B/dov/work $B/dov/merged)"
drop; echo "copy-up 3 GiB db on 1-byte write: $(t python3 -c "f=open('$B/dov/merged/pramana.db','r+b'); f.seek(5); f.write(b'x'); f.close()")"
echo "copy-up 48 KiB file: $(t python3 -c "f=open('$B/dov/merged/raw_data/d1/f1.bin','r+b'); f.write(b'x'); f.close()")"
sudo umount $B/dov/merged; rm -rf $B/dov
drop; echo "plain copy of the 3 GiB db (shelf cost): $(t cp $D/pramana.db $B/db-copy)"; rm -f $B/db-copy
