#!/usr/bin/env bash
# Fails when an image holds an app package at a version its lock file does not name,
# for example because it was built from an older revision.
#
# Usage: ops/check-image-packages.sh LIST LOCKFILE   (LIST from ops/list-packages.cjs)
set -euo pipefail
known=$(grep -oE "^  '?@?[^@' ]+@[0-9][^:'(]*" "$2" | tr -d " '" | sort -u)
have=$(sed -n 's/^app \(.*\) \(.*\)$/\1@\2/p' "$1" | sort -u)
[[ $(wc -l <<< "$have") -ge 20 ]] || { echo "FAIL  the package list is not usable"; exit 1; }
other=$(comm -23 <(echo "$have") <(echo "$known"))
if [[ -n $other ]]; then
  echo "FAIL  not in $2:"
  echo "$other"
  exit 1
fi
echo "PASS  all $(wc -l <<< "$have") app packages are in $2"
