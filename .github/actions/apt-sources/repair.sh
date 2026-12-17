#!/usr/bin/env bash
# Leave the runner with the Ubuntu apt sources it should have, and nothing apt
# does not need. Every step that installs from apt in CI runs after this.
#
# - Some AWS-hosted runners on ubuntu-26.04 image 20261207.23.1 boot with a
#   0-byte /etc/apt/sources.list.d/ubuntu.sources (actions/runner-images#15501:
#   cloud-init logs writing it, the file is empty). apt then knows no Ubuntu
#   package, and `apt-get install` fails with "Unable to locate package"
#   without contacting a mirror, so retrying cannot help (11 failed jobs
#   2026-12-09 → 12-10, task #1142). Write it again: from cloud-init's template
#   (the image copies its configured file there), else a stock deb822 source
#   through the image's mirror list.
# - Nothing installs from the image's Microsoft source, and some runners get a
#   403 for it, which fails every apt step (CI #3132).
#
# APT_ROOT (default /) roots every path, for the test (tests/ci-workflow.test.ts).
set -euo pipefail
root="${APT_ROOT:-}"
sources="$root/etc/apt/sources.list.d"
ubuntu="$sources/ubuntu.sources"
template="$root/etc/cloud/templates/sources.list.ubuntu.deb822.tmpl"
mirrors="$root/etc/apt/apt-mirrors.txt"
as_root() { if [ -n "$root" ] || [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi; }

mapfile -t microsoft < <(grep -lr packages.microsoft.com "$sources" 2>/dev/null || true)
for file in "${microsoft[@]}"; do
  [ "$file" = "$ubuntu" ] && continue
  echo "dropping $file"
  as_root rm -f "$file"
done

# Only an empty file is the fault; 22.04 has none (its sources are in sources.list).
[ -e "$ubuntu" ] && [ ! -s "$ubuntu" ] || exit 0

echo "::warning::$ubuntu is empty on this runner (actions/runner-images#15501); writing it again"
if [ -s "$template" ] && grep -q '^Types: deb' "$template" && ! grep -q '{{' "$template"; then
  as_root cp "$template" "$ubuntu"
else
  # shellcheck disable=SC1091
  codename=$(. "$root/etc/os-release" && echo "${VERSION_CODENAME:-${UBUNTU_CODENAME:-}}")
  [ -n "$codename" ] || { echo "no codename in $root/etc/os-release" >&2; exit 1; }
  uri=http://archive.ubuntu.com/ubuntu/
  [ -s "$mirrors" ] && uri=mirror+file:/etc/apt/apt-mirrors.txt
  printf '%s\n' 'Types: deb' "URIs: $uri" "Suites: $codename $codename-updates $codename-backports $codename-security" \
    'Components: main universe restricted multiverse' 'Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg' \
    | as_root tee "$ubuntu" >/dev/null
fi
cat "$ubuntu"
