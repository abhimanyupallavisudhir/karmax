#!/usr/bin/env bash
# test/screen-gnome.test.cjs against a real, headless GNOME Shell (46 or later) on this machine — for instance in an
# Ubuntu 24.04 chroot: its own D-Bus session, the extension installed as the app installs it, a virtual monitor, and
# Mesa's software renderer (no GPU). desktop.yml's `gnome` job runs it in an Ubuntu 24.04 container.
# In a container, remove /run/systemd/seats first (as root): with it the Shell expects logind and dies without it.
set -euo pipefail
cd "$(dirname "$0")/.."
XDG_RUNTIME_DIR="$(mktemp -d)"
export XDG_RUNTIME_DIR
chmod 700 "$XDG_RUNTIME_DIR"
exec dbus-run-session -- bash -c '
  set -u
  node -e "require(\"./src/screen/linux-gnome.cjs\").installExtension().then((r) => console.log(\"extension\", JSON.stringify(r)))"
  gnome-shell --headless --virtual-monitor 1280x800 --wayland > "$XDG_RUNTIME_DIR/shell.log" 2>&1 &
  shell=$!
  for _ in $(seq 150); do [ -S "$XDG_RUNTIME_DIR/wayland-0" ] && break; sleep 0.2; done
  export WAYLAND_DISPLAY=wayland-0 XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=GNOME
  for _ in $(seq 150); do gdbus introspect --session --dest io.tavya.Screen --object-path /io/tavya/Screen >/dev/null 2>&1 && break; sleep 0.2; done
  # Xwayland, for the test of an X11 app: the display the Shell says it took, and its key.
  DISPLAY="$(sed -n "s/.*Using public X11 display \(:[0-9]*\).*/\1/p" "$XDG_RUNTIME_DIR/shell.log" | head -1)"
  XAUTHORITY="$(ls "$XDG_RUNTIME_DIR"/.mutter-Xwaylandauth.* 2>/dev/null | head -1)"
  export DISPLAY XAUTHORITY
  code=0
  TAVYA_GNOME_TEST=1 node --test test/screen-gnome.test.cjs || code=$?
  [ "$code" = 0 ] || { echo "--- gnome-shell log ---"; cat "$XDG_RUNTIME_DIR/shell.log"; }
  kill "$shell" 2>/dev/null
  exit "$code"'
