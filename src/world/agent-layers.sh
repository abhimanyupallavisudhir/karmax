#!/usr/bin/env bash
# A called-in agent's view of the checkout's Git-ignored entries (wiki
# planned/concurrent-agents § Decided 1). Run inside the world:
#
#   agent-layers.sh <agent dir> [<kind> <source> <destination> <key>]...
#
# kind `cow`: a copy-on-write view of <source> at <destination>. With root and
# overlayfs (probed once, never assumed from the provider), <source> is
# snapshotted with hard links into <agent dir>/layers/<key>@<n> and mounted as
# the lower of an overlay whose upper and work dirs are the agent's own. The
# lower never changes while mounted: a later prepare remounts on a fresh
# snapshot only when the checkout's entry changed (inode + mtime of it and its
# immediate children) and the agent wrote nothing there (empty upper).
# Without root: a plain copy (`cp -a --reflink=auto`) up to the copy limit,
# larger entries a symbolic link to the checkout's (shared).
# kind `link`: a symbolic link to a shared folder (project data).
#
# Output, one line each: `mode overlay|copy`, `snapshot <key> <ms>`,
# `mounted <key> <ms>`, `kept <key>`, `copied <key> <ms>`, `shared <key>`,
# `data <key>`, `failed <key> <reason>`.
#
#   agent-layers.sh --release <agent dir>   unmounts everything under it.
set -u

as_root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo -n "$@"; fi; }
now() { date +%s%N; }
since() { echo $(( ($(now) - $1) / 1000000 )); }

# Every mount at or below a directory, deepest first.
unmount_under() {
  awk -v d="$1" '$5 == d || index($5, d "/") == 1 { print $5 }' /proc/self/mountinfo | sort -r | while read -r m; do
    as_root umount "$m" 2>/dev/null || as_root umount -l "$m" 2>/dev/null || true
  done
}

if [ "${1:-}" = --release ]; then
  unmount_under "$2"
  exit 0
fi

agentdir=$1; shift
limit=${TAVYA_AGENT_COPY_LIMIT:-5368709120}
mkdir -p "$agentdir/layers" "$agentdir/upper" "$agentdir/work"

mode=copy
probe="$(dirname "$agentdir")/.overlay"
if [ "${TAVYA_AGENT_OVERLAY:-}" = 0 ]; then mode=copy
elif [ -f "$probe" ]; then mode=$(cat "$probe")
else
  if [ "$(id -u)" = 0 ] || sudo -n true 2>/dev/null; then
    p=$(mktemp -d "$agentdir/.probe.XXXXXX")
    mkdir -p "$p/l" "$p/u" "$p/w" "$p/m"
    if as_root mount -t overlay overlay -o "lowerdir=$p/l,upperdir=$p/u,workdir=$p/w" "$p/m" 2>/dev/null; then
      as_root umount "$p/m" && mode=overlay
    fi
    as_root rm -rf "$p" 2>/dev/null || rm -rf "$p"
  fi
  echo "$mode" > "$probe"
fi
echo "mode $mode"

fingerprint() {
  { stat -c '%i %Y' "$1"; find "$1" -mindepth 1 -maxdepth 1 -printf '%f %i %T@\n' 2>/dev/null | LC_ALL=C sort; } | md5sum | cut -c1-32
}

copy_entry() { # source destination key
  if [ -L "$2" ]; then
    [ "$(readlink "$2")" = "$1" ] && echo "shared $3"
    return
  fi
  [ -e "$2" ] && return
  size=0
  if [ -d "$1" ] && [ ! -L "$1" ]; then size=$(du -sb "$1" 2>/dev/null | cut -f1); fi
  mkdir -p "$(dirname "$2")"
  if [ "${size:-0}" -gt "$limit" ]; then ln -s "$1" "$2" && echo "shared $3"; return; fi
  t=$(now)
  if cp -a --reflink=auto "$1" "$2" 2>/dev/null; then echo "copied $3 $(since "$t")"
  else rm -rf "$2"; ln -s "$1" "$2" && echo "shared $3"; fi
}

overlay_entry() { # source destination key
  src=$1 dst=$2 key=$3
  st="$agentdir/layers/$key.state" upper="$agentdir/upper/$key" work="$agentdir/work/$key"
  n=0 fp0='' lower=''
  if [ -f "$st" ]; then read -r n fp0 lower < "$st"; fi
  fp1=$(fingerprint "$src")
  untouched() { [ -z "$(ls -A "$upper" 2>/dev/null)" ]; }
  fresh=0
  if mountpoint -q "$dst"; then
    if [ "$fp1" != "$fp0" ] && untouched && as_root umount "$dst"; then fresh=1
    else echo "kept $key"; return; fi
  elif [ -z "$lower" ] || [ ! -d "$lower" ]; then fresh=1
  elif [ "$fp1" != "$fp0" ] && untouched; then fresh=1
  fi
  if [ "$fresh" = 1 ]; then
    n=$((n + 1)); lower="$agentdir/layers/$key@$n"
    mkdir -p "$(dirname "$lower")"
    as_root rm -rf "$lower"
    t=$(now)
    if ! cp -al "$src" "$lower" 2>/dev/null; then
      as_root rm -rf "$lower"
      echo "failed $key hard links"
      copy_entry "$src" "$dst" "$key"
      return
    fi
    echo "snapshot $key $(since "$t")"
    fp0=$fp1
  fi
  mkdir -p "$upper"
  as_root rm -rf "$work"; mkdir -p "$work"
  if [ -L "$dst" ]; then rm -f "$dst"; fi
  mkdir -p "$dst"
  t=$(now)
  if as_root mount -t overlay overlay -o "lowerdir=$lower,upperdir=$upper,workdir=$work" "$dst"; then
    printf '%s %s %s\n' "$n" "$fp0" "$lower" > "$st"
    echo "mounted $key $(since "$t")"
  else
    echo "failed $key mount"
  fi
}

while [ $# -ge 4 ]; do
  kind=$1 src=$2 dst=$3 key=$4; shift 4
  if [ "$kind" = link ]; then
    if [ -L "$dst" ]; then
      [ "$(readlink "$dst")" = "$src" ] || { rm -f "$dst"; ln -s "$src" "$dst"; }
    elif [ -d "$dst" ] && [ -z "$(ls -A "$dst")" ]; then rmdir "$dst" && ln -s "$src" "$dst"
    elif [ ! -e "$dst" ]; then mkdir -p "$(dirname "$dst")"; ln -s "$src" "$dst"
    fi
    echo "data $key"
    continue
  fi
  [ -e "$src" ] || [ -L "$src" ] || continue
  if [ "$mode" = overlay ] && [ -d "$src" ] && [ ! -L "$src" ]; then overlay_entry "$src" "$dst" "$key"
  else copy_entry "$src" "$dst" "$key"; fi
done

# Snapshots no longer mounted: every layer that is not its entry's current lower.
find "$agentdir/layers" -mindepth 2 -maxdepth 2 -type d -name '*@*' 2>/dev/null | while read -r d; do
  current=''
  if [ -f "${d%@*}.state" ]; then read -r _ _ current < "${d%@*}.state"; fi
  [ "$d" = "$current" ] || as_root rm -rf "$d"
done
exit 0
